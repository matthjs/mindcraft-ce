import * as mc from '../../utils/mcdata.js';
import * as world from './world.js';
import { assertActionOwner } from '../action_context.js';
import { log, collectBlockResult, craftRecipe, smeltItem, takeFromChest } from './skills.js';
import { chopTree } from './choptree.js';

// Deterministic material logistics: from "I need 40 spruce_stairs, 60 spruce_fence, 8 torch" to gathered raw
// blocks, smelted and crafted items, so the model does not have to plan every log, plank and stick itself.

// Raw items the bot gets by smelting, and what goes into the furnace.
const SMELT = { stone: 'cobblestone', smooth_stone: 'stone', glass: 'sand', iron_ingot: 'raw_iron', gold_ingot: 'raw_gold', copper_ingot: 'raw_copper', charcoal: 'spruce_log', terracotta: 'clay_ball' };
// Raw items the bot gets by breaking a block of another name.
const MINE = { cobblestone: 'stone', coal: 'coal_ore', raw_iron: 'iron_ore', raw_copper: 'copper_ore', raw_gold: 'gold_ore', clay_ball: 'clay', flint: 'gravel' };
const NEVER_CRAFT = new Set(['coal', 'iron_ingot', 'gold_ingot', 'copper_ingot', 'diamond', 'emerald', 'redstone', 'lapis_lazuli', 'wheat', 'raw_iron', 'raw_gold', 'raw_copper']);

const woodOf = name => name.match(/^(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak|bamboo|crimson|warped)_/)?.[1];

// Pick the recipe that fits best: ingredients we already hold, then the same wood as the target or our logs.
function chooseRecipe(item, inventory) {
    const recipes = mc.getItemCraftingRecipes(item);
    if (!recipes?.length) return null;
    const wood = woodOf(item) || Object.keys(inventory).map(woodOf).find(Boolean);
    const score = ([ingredients]) => Object.entries(ingredients).reduce((s, [name, n]) =>
        s + Math.min(inventory[name] || 0, n) * 10 + (wood && woodOf(name) === wood ? 100 : 0) - (woodOf(name) && woodOf(name) !== wood ? 50 : 0), 0);
    return [...recipes].sort((a, b) => score(b) - score(a))[0];
}

// needs {item: count} -> {raw: {item: n}, smelt: [{item, input, n}], crafts: [{item, batches}]} in execution order.
export function resolveNeeds(needs, inventory) {
    const inv = { ...inventory };
    const raw = {}, crafts = [], smelt = [];
    const take = (item, n) => { const have = Math.min(inv[item] || 0, n); inv[item] = (inv[item] || 0) - have; return n - have; };
    const need = (item, n, depth = 0) => {
        const missing = take(item, n);
        if (missing <= 0) return;
        if (depth > 8) { raw[item] = (raw[item] || 0) + missing; return; }
        if (SMELT[item]) {
            const input = item === 'charcoal' ? (Object.keys(inv).find(k => k.endsWith('_log') && inv[k] > 0) || 'spruce_log') : SMELT[item];
            need(input, missing, depth + 1);
            smelt.push({ item, input, n: missing });
            return;
        }
        const recipe = !NEVER_CRAFT.has(item) && chooseRecipe(item, inv);
        if (!recipe) { raw[item] = (raw[item] || 0) + missing; return; }
        const [ingredients, { craftedCount }] = recipe;
        const batches = Math.ceil(missing / craftedCount);
        for (const [name, count] of Object.entries(ingredients)) need(name, count * batches, depth + 1);
        inv[item] = (inv[item] || 0) + batches * craftedCount - missing;
        crafts.push({ item, batches });
    };
    for (const [item, n] of Object.entries(needs)) if (n > 0) need(item, n);
    return { raw, smelt, crafts };
}

const counts = bot => world.getInventoryCounts(bot);
const nightSoon = bot => { const t = bot.time?.timeOfDay ?? 0; return t >= 11500 && t <= 23000; };

export async function gatherMaterials(bot, needs) {
    assertActionOwner(bot);
    const report = [];
    const unknown = [];
    // 0. Chests first: what is already banked in a chest nearby (from the chest memory: viewChest/putInChest/
    // takeFromChest updates it) does not need gathering. Take what the job needs out of the chest, then work
    // out the rest of the plan from what is now carried.
    try {
        const chests = bot._agentRef?.agent?.memory_bank?.chestList?.() || [];
        const p = bot.entity.position;
        const stock = {};
        for (const c of chests) {
            const [cx, , cz] = String(c.pos).split(',').map(Number);
            if (!Number.isFinite(cx) || Math.hypot(cx - p.x, cz - p.z) > 48) continue; // only a chest close by
            for (const [k, n] of Object.entries(c.items || {})) stock[k] = (stock[k] || 0) + n;
        }
        for (const [item, n] of Object.entries(needs || {})) {
            const want = n - (counts(bot)[item] || 0);
            if (want <= 0 || !(stock[item] > 0)) continue;
            const take = Math.min(want, stock[item]);
            try { if (await takeFromChest(bot, item, take)) report.push(`took ${take} ${item} from the chest`); }
            catch (error) { assertActionOwner(bot); }
            bot.output = '';
        }
    } catch (error) { assertActionOwner(bot); }
    const plan = resolveNeeds(needs, counts(bot));
    // 1. Raw blocks from the world.
    for (const [item, n] of Object.entries(plan.raw)) {
        const block = MINE[item] || (item.endsWith('_log') || ['sand', 'dirt', 'gravel', 'clay', 'snow_block'].includes(item) || mc.getBlockId(item) ? item : null);
        if (!block || ['lantern', 'iron_nugget'].includes(item)) { unknown.push(`${n} ${item}`); continue; }
        if (nightSoon(bot)) { report.push('stopped gathering: night is coming - go back to base, continue at morning'); break; }
        const before = counts(bot)[item] || 0;
        const want = Math.ceil(n * 1.1);
        if (/(_log|_stem)$/.test(item)) {
            // Wood comes down as whole trees (chopTree: fells the tree top-down, picks up the drops and replants
            // a sapling where the trunk stood) - never collectBlock, which nibbles a few logs and leaves the
            // rest of the tree floating.
            let guard = 0;
            while ((counts(bot)[item] || 0) - before < want && guard++ < 12 && !nightSoon(bot)) {
                const target = world.getNearestBlock(bot, item, 32);
                if (!target) break;
                try { await chopTree(bot, target.position.x, target.position.y, target.position.z); }
                catch (error) { assertActionOwner(bot); break; }
                bot.output = '';
            }
        } else {
            // Bulk terrain comes from the saved collection spots (quarries / sand pits: rememberHere with a note
            // and the blocks actually dug near it) first. A spot that yields nothing of this material is
            // recorded as tried and the old behaviour - collect the nearest anywhere - takes over.
            const TERRAIN = new Set(['cobblestone', 'stone', 'dirt', 'sand', 'gravel', 'clay', 'granite', 'diorite', 'andesite', 'deepslate', 'cobbled_deepslate']);
            let siteTried = false;
            const bank = bot._agentRef?.agent?.memory_bank;
            if (bank && TERRAIN.has(item)) {
                const here = bot.entity.position;
                const matching = (bank.listPlaces?.() || []).filter(p => {
                    const seen = p.found || {};
                    return (seen[item] || 0) > 0 || (seen[block] || 0) > 0 || /collection_spot|quarry|mine|dig|pit|sand|gravel|clay|stone/i.test(p.name);
                });
                // A collection spot is only worth a detour when it is close by: a spot far away is no reason to march
                // there for stone - the nearest blocks (normal gathering) win instead.
                const SPOT_RANGE = 48;
                const sites = matching.filter(p => Math.hypot(p.pos[0] - here.x, p.pos[2] - here.z) <= SPOT_RANGE);
                for (const far of matching.filter(p => !sites.includes(p)))
                    report.push(`collection spot ${far.name} is ${Math.round(Math.hypot(far.pos[0] - here.x, far.pos[2] - here.z))} blocks away - too far for a stone run, gathering nearby instead`);
                for (const site of sites) {
                    if (nightSoon(bot)) break;
                    const [sx, sy, sz] = site.pos;
                    const within = pos => Math.abs(pos.x - sx) <= 24 && Math.abs(pos.z - sz) <= 24 && Math.abs(pos.y - sy) <= 20;
                    try { await collectBlockResult(bot, block, want, null, { stopWhen: () => nightSoon(bot), within }); }
                    catch (error) { assertActionOwner(bot); }
                    siteTried = true;
                    if ((counts(bot)[item] || 0) - before > 0) break;
                    const seenThere = Object.keys(site.found || {}).slice(0, 5).join(', ');
                    report.push(`${site.name} (${Math.round(sx)},${Math.round(sy)},${Math.round(sz)}) had no ${item}${seenThere ? ` - seen there: ${seenThere}` : ''}; falling back to normal gathering`);
                }
            }
            // Stop collecting the moment dusk starts, not only between raw-material types.
            if ((counts(bot)[item] || 0) - before < want && !nightSoon(bot)) {
                try { await collectBlockResult(bot, block, want, null, { stopWhen: () => nightSoon(bot) }); } catch (error) { assertActionOwner(bot); }
            }
            void siteTried;
        }
        const got = (counts(bot)[item] || 0) - before;
        report.push(`gathered ${got}/${want} ${item}`);
        bot.output = '';
    }
    // 2. Smelting.
    for (const { item, input, n } of plan.smelt) {
        const have = counts(bot)[input] || 0;
        if (have <= 0) continue;
        try { await smeltItem(bot, input, Math.min(n, have)); } catch (error) { assertActionOwner(bot); }
        report.push(`smelted ${input} -> ${item}`);
        bot.output = '';
    }
    // 3. Crafting, ingredients first. Re-resolve so what was actually gathered decides the batches.
    const again = resolveNeeds(needs, counts(bot));
    for (const { item, batches } of again.crafts) {
        try {
            if (await craftRecipe(bot, item, batches)) report.push(`crafted ${item} x${batches}`);
            else report.push(`could not craft ${item}`);
        } catch (error) { assertActionOwner(bot); report.push(`could not craft ${item}: ${error.message}`); }
        bot.output = '';
    }
    const inv = counts(bot);
    const still = Object.entries(needs).map(([item, n]) => [item, n - (inv[item] || 0)]).filter(([, n]) => n > 0);
    let msg = `gatherMaterials: ${report.join('; ') || 'nothing to do'}.`;
    if (unknown.length) msg += ` Cannot gather automatically: ${unknown.join(', ')} (get these yourself, e.g. iron for lanterns, or use torches instead).`;
    msg += still.length ? ` Still missing: ${still.map(([i, n]) => `${n} ${i}`).join(', ')}.` : ' All materials ready.';
    log(bot, msg);
    return still.length === 0;
}

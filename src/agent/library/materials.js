import * as mc from '../../utils/mcdata.js';
import * as world from './world.js';
import { assertActionOwner, actionContext } from '../action_context.js';
import { log, collectBlockResult, craftRecipe, smeltItem, takeFromChest, refreshNearbyChests, placeBlock, breakBlockAt, pickupNearbyItems, goToPosition } from './skills.js';
import { chopTree } from './choptree.js';
import { withinBaseBuffer, isProtected } from '../../utils/protected_areas.js';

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

// needs {item: count} -> {raw: {item: n}, smelt: [{item, input, n}], crafts: [{item, batches}], strips: [{item, input, n}]}
// in execution order. A stripped log is not in any recipe: it is a log put down and used with an axe, so it
// resolves to the plain log plus a stripping step.
const STRIPPED = /^stripped_((?!stripped_)[a-z_]+_(?:log|stem))$/;
export function resolveNeeds(needs, inventory) {
    const inv = { ...inventory };
    const raw = {}, crafts = [], smelt = [], strips = [];
    const take = (item, n) => { const have = Math.min(inv[item] || 0, n); inv[item] = (inv[item] || 0) - have; return n - have; };
    const need = (item, n, depth = 0) => {
        const missing = take(item, n);
        if (missing <= 0) return;
        if (depth > 8) { raw[item] = (raw[item] || 0) + missing; return; }
        const strip = item.match(STRIPPED);
        if (strip) {
            need(strip[1], missing, depth + 1);
            strips.push({ item, input: strip[1], n: missing });
            return;
        }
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
    return { raw, smelt, crafts, strips };
}

const counts = bot => world.getInventoryCounts(bot);
const nightSoon = bot => { const t = bot.time?.timeOfDay ?? 0; return t >= 11500 && t <= 23000; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hasTool = (bot, kind) => bot.inventory.items().some(i => i.name.endsWith('_' + kind));

// What the chest memory says is banked in a chest close enough (48 blocks) to walk to.
function nearbyStock(bot) {
    const stock = {};
    const chests = bot._agentRef?.agent?.memory_bank?.chestList?.() || [];
    const p = bot.entity.position;
    for (const c of chests) {
        const [cx, , cz] = String(c.pos).split(',').map(Number);
        if (!Number.isFinite(cx) || Math.hypot(cx - p.x, cz - p.z) > 48) continue;
        for (const [k, n] of Object.entries(c.items || {})) stock[k] = (stock[k] || 0) + n;
    }
    return stock;
}

async function takeFromNearbyChest(bot, item, want, report) {
    if (want <= 0) return 0;
    const stock = nearbyStock(bot)[item] || 0;
    const take = Math.min(want, stock);
    if (take <= 0) return 0;
    try {
        if (await takeFromChest(bot, item, take)) { report.push(`took ${take} ${item} from the chest`); bot.output = ''; return take; }
    } catch (error) { assertActionOwner(bot); }
    bot.output = '';
    return 0;
}

// Whole trees only (chopTree: felled top-down, replanted), and only trees outside the base + 24-block belt.
// The old code took the nearest log, hit the base-buffer refusal, and retried the same log 12 times.
function woodTargets(bot, item, range = 64) {
    return world.getNearestBlocksWhere(bot, b => b.name === item && !withinBaseBuffer(b.position), range, 24);
}
const WOOD_TYPES = ['spruce_log', 'oak_log', 'birch_log', 'dark_oak_log', 'jungle_log', 'acacia_log', 'mangrove_log', 'cherry_log', 'pale_oak_log', 'crimson_stem', 'warped_stem'];

async function gatherWood(bot, item, want) {
    const before = counts(bot)[item] || 0;
    const tried = new Set();
    let guard = 0;
    while ((counts(bot)[item] || 0) - before < want && guard++ < 16 && !nightSoon(bot)) {
        const target = woodTargets(bot, item).find(b => {
            const k = b.position.toString();
            if (tried.has(k)) return false;
            const cur = bot.blockAt(b.position);
            return cur && cur.name === item;
        });
        if (!target) break;
        tried.add(target.position.toString());
        try { await chopTree(bot, target.position.x, target.position.y, target.position.z); }
        catch (error) { assertActionOwner(bot); }
        bot.output = '';
    }
    return (counts(bot)[item] || 0) - before;
}

// Make sure the bot carries the tool a gathering job needs (pickaxe for stone/ore, axe for stripping logs and
// faster chopping). After a death the bot respawns empty-handed and every stone gather then fails with
// "Missing the required tool to harvest stone" - that was most gatherMaterials runs between 21:17 and 22:16.
async function ensureTool(bot, kind, report) {
    if (hasTool(bot, kind)) return true;
    const tiers = kind === 'pickaxe' ? ['diamond_pickaxe', 'iron_pickaxe', 'stone_pickaxe', 'wooden_pickaxe', 'golden_pickaxe']
                                     : ['iron_axe', 'stone_axe', 'wooden_axe', 'diamond_axe', 'golden_axe'];
    // 1. A tool banked in a nearby chest.
    const stock = nearbyStock(bot);
    for (const t of tiers) {
        if ((stock[t] || 0) > 0 && await takeFromNearbyChest(bot, t, 1, report)) {
            if (hasTool(bot, kind)) return true;
        }
    }
    // 2. Craft one: planks + sticks (+ a crafting table if neither is in reach), then stone if cobblestone is
    //    carried, else wooden.
    try {
        const planksName = () => Object.keys(counts(bot)).find(k => k.endsWith('_planks') && counts(bot)[k] > 0);
        const tableNeeded = () => !(counts(bot)['crafting_table'] > 0 || world.getNearestBlock(bot, 'crafting_table', 16));
        const needPlanks = () => 5 + (tableNeeded() ? 4 : 0); // 3 head + 2 (sticks) + optional 4 (table)
        const totalPlanks = () => Object.entries(counts(bot)).reduce((s, [k, n]) => s + (k.endsWith('_planks') ? n : 0), 0);
        const plainLogs = () => Object.entries(counts(bot)).filter(([k, n]) => n > 0 && /^(?!stripped_)[a-z_]+_(log|stem)$/.test(k));

        // No wood at all? Chop a few logs first (chopTree works without a tool).
        if (totalPlanks() < needPlanks() && plainLogs().length === 0) {
            const type = WOOD_TYPES.find(n => woodTargets(bot, n).length);
            if (type) { await gatherWood(bot, type, 3); report.push(`chopped ${type} for a ${kind}`); }
        }
        for (let round = 0; round < 4 && totalPlanks() < needPlanks(); round++) {
            const logs = plainLogs();
            if (!logs.length) break;
            const [logName, n] = logs.sort((a, b) => b[1] - a[1])[0];
            const ops = Math.min(n, Math.ceil((needPlanks() - totalPlanks()) / 4));
            await craftRecipe(bot, logName.replace(/_(log|stem)$/, '_planks'), ops);
        }
        if (tableNeeded() && totalPlanks() >= 4) await craftRecipe(bot, 'crafting_table', 1);
        const pName = planksName();
        if (pName && (counts(bot)['stick'] || 0) < 2) await craftRecipe(bot, 'stick', 1);
        if ((counts(bot)['stick'] || 0) >= 2) {
            if ((counts(bot)['cobblestone'] || 0) >= 3 && await craftRecipe(bot, 'stone_' + kind, 1)) {
                report.push(`crafted stone_${kind}`); bot.output = ''; return true;
            }
            if (pName && await craftRecipe(bot, 'wooden_' + kind, 1)) {
                report.push(`crafted wooden_${kind}`); bot.output = ''; return true;
            }
        }
    } catch (error) { assertActionOwner(bot); }
    bot.output = '';
    if (hasTool(bot, kind)) { report.push(`crafted ${kind}`); return true; }
    report.push(`no ${kind} and could not make one - get a ${kind} before gathering (a wooden one needs 3 logs; carry a crafting_table or 4 planks)`);
    return false;
}

// A free 1x1 spot with solid ground under it where a block may be placed (not inside the protected base:
// placing there is refused, and gatherMaterials is often called right beside the base chests).
function freeSpot(bot, range = 4) {
    const p = bot.entity.position;
    const air = world.getNearestBlocksWhere(bot, b => {
        if (!b || b.name !== 'air' || isProtected(b.position)) return false;
        const below = bot.blockAt(b.position.offset(0, -1, 0));
        if (!below || below.name === 'air' || below.boundingBox === 'empty') return false;
        return Math.abs(b.position.x - p.x) <= range && Math.abs(b.position.z - p.z) <= range && Math.abs(b.position.y - p.y) <= 2;
    }, range, 32);
    return air[0]?.position?.clone?.() ?? air[0]?.position ?? null;
}

// A place to strip logs: nearby if the bot is already outside the base, else the nearest open ground outside
// the protected area within 24 blocks (walk there once).
async function standSpotForStripping(bot) {
    let spot = freeSpot(bot, 4);
    if (spot) return spot;
    const exit = world.getNearestBlocksWhere(bot, b => {
        if (!b || b.name !== 'air' || isProtected(b.position)) return false;
        const below = bot.blockAt(b.position.offset(0, -1, 0));
        return below && below.name !== 'air' && below.boundingBox !== 'empty';
    }, 24, 8)[0];
    if (!exit) return null;
    try { await goToPosition(bot, exit.position.x, exit.position.y, exit.position.z, 1); } catch {}
    bot.output = '';
    return freeSpot(bot, 5);
}

// A stripped log is made by placing a log and using an axe on it (no recipe). One at a time: place, axe, wait
// for the server to swap the block, break it, pick it up. Failures put the log back in the inventory.
async function stripLogs(bot, logName, strippedName, num) {
    if (!await ensureTool(bot, 'axe', [])) return 0;
    const before = counts(bot)[strippedName] || 0;
    const axe = () => bot.inventory.items().find(i => i.name.endsWith('_axe'));
    let guard = 0;
    let spot = null;
    while ((counts(bot)[strippedName] || 0) - before < num && guard++ < num + 6 && !nightSoon(bot)) {
        if (bot.interrupt_code || actionContext(bot)?.signal.aborted) break;
        assertActionOwner(bot);
        const logItem = bot.inventory.items().find(i => i.name === logName);
        const axeItem = axe();
        if (!logItem || !axeItem) break;
        try {
            if (!spot || isProtected(spot) || bot.blockAt(spot)?.name !== 'air') spot = await standSpotForStripping(bot);
            if (!spot) break;
            if (!await placeBlock(bot, logName, spot.x, spot.y, spot.z, 'bottom', false)) break;
            const placed = bot.blockAt(spot);
            if (!placed || placed.name !== logName) { await breakBlockAt(bot, spot.x, spot.y, spot.z).catch(() => {}); continue; }
            await bot.equip(axeItem, 'hand');
            await bot.lookAt(spot.offset(0.5, 0.5, 0.5));
            await bot.activateBlock(placed);
            let done = false;
            for (let w = 0; w < 1500; w += 50) {
                const b = bot.blockAt(spot);
                if (b && b.name === strippedName) { done = true; break; }
                await sleep(50);
            }
            await breakBlockAt(bot, spot.x, spot.y, spot.z);
            try { await pickupNearbyItems(bot); } catch {}
            if (!done) {
                // The server did not strip it: take the log back and stop rather than looping.
                break;
            }
        } catch (error) {
            assertActionOwner(bot);
            if (spot) { try { await breakBlockAt(bot, spot.x, spot.y, spot.z); await pickupNearbyItems(bot); } catch {} }
            break;
        }
        bot.output = '';
    }
    return (counts(bot)[strippedName] || 0) - before;
}

export async function gatherMaterials(bot, needs) {
    assertActionOwner(bot);
    const report = [];
    const unknown = [];
    // 0. Chests first: open the nearby chests so the chest memory is fresh (the owners add things to them too),
    // then take what the job needs - the finished parts AND their ingredients (cobblestone, logs, coal...):
    // the base chests held ~1600 cobblestone and logs that were being gathered from the world instead.
    try { await refreshNearbyChests(bot, { range: 48, max: 4 }); bot.output = ''; } catch (error) { assertActionOwner(bot); }
    try {
        for (const [item, n] of Object.entries(needs || {})) {
            const want = n - (counts(bot)[item] || 0);
            if (want > 0) await takeFromNearbyChest(bot, item, want, report);
        }
        // Then the raw ingredients the remaining plan needs: two passes (taking raw items changes the plan).
        for (let pass = 0; pass < 2; pass++) {
            const p0 = resolveNeeds(needs, counts(bot));
            const wants = {};
            for (const [item, n] of Object.entries(p0.raw)) wants[item] = (wants[item] || 0) + n;
            for (const { input, n } of p0.smelt) wants[input] = (wants[input] || 0) + n;
            for (const { input, n } of p0.strips || []) wants[input] = (wants[input] || 0) + n;
            let tookAny = false;
            for (const [item, n] of Object.entries(wants)) {
                const want = Math.ceil(n - (counts(bot)[item] || 0));
                if (want <= 0) continue;
                if (await takeFromNearbyChest(bot, item, want, report) > 0) tookAny = true;
            }
            if (!tookAny) break;
        }
    } catch (error) { assertActionOwner(bot); }
    let plan = resolveNeeds(needs, counts(bot));
    // 0b. Tools and furnace fuel. No pickaxe after a respawn used to make every stone gather return 0.
    if (Object.keys(plan.raw).some(i => /cobblestone|stone|_ore$|raw_|deepslate|andesite|diorite|granite|coal$|flint/.test(i)))
        await ensureTool(bot, 'pickaxe', report);
    if ((plan.strips || []).length > 0) await ensureTool(bot, 'axe', report);
    const smeltN = plan.smelt.reduce((s, x) => s + x.n, 0);
    if (smeltN > 0) {
        const wantFuel = Math.ceil(smeltN / 8) + 1;
        let haveFuel = (counts(bot)['coal'] || 0) + (counts(bot)['charcoal'] || 0);
        for (const fuel of ['coal', 'charcoal']) {
            if (haveFuel >= wantFuel) break;
            haveFuel += await takeFromNearbyChest(bot, fuel, wantFuel - haveFuel, report);
        }
    }
    plan = resolveNeeds(needs, counts(bot));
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
            // rest of the tree floating. Trees in the base belt are skipped, not retried.
            await gatherWood(bot, item, want);
        } else {
            // Bulk terrain comes from the saved collection spots (quarries / sand pits: rememberHere with a note
            // and the blocks actually dug near it) first. A spot that yields nothing of this material is
            // recorded as tried and the old behaviour - collect the nearest anywhere - takes over.
            const TERRAIN = new Set(['cobblestone', 'stone', 'dirt', 'sand', 'gravel', 'clay', 'granite', 'diorite', 'andesite', 'deepslate', 'cobbled_deepslate']);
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
                    if ((counts(bot)[item] || 0) - before > 0) break;
                    const seenThere = Object.keys(site.found || {}).slice(0, 5).join(', ');
                    report.push(`${site.name} (${Math.round(sx)},${Math.round(sy)},${Math.round(sz)}) had no ${item}${seenThere ? ` - seen there: ${seenThere}` : ''}; falling back to normal gathering`);
                }
            }
            // Stop collecting the moment dusk starts, not only between raw-material types. If nothing is
            // exposed within 64 blocks, widen the search (up to 192) so the bot walks to stone/trees it knows.
            for (const range of [64, 128, 192]) {
                const got = (counts(bot)[item] || 0) - before;
                if (got >= want || nightSoon(bot)) break;
                try { await collectBlockResult(bot, block, want - got, null, { stopWhen: () => nightSoon(bot), range }); } catch (error) { assertActionOwner(bot); }
                if ((counts(bot)[item] || 0) - before > 0) break;
            }
        }
        const got = (counts(bot)[item] || 0) - before;
        report.push(`gathered ${got}/${want} ${item}` + (got === 0 && !nightSoon(bot) ? ' (nothing reachable nearby)' : ''));
        bot.output = '';
    }
    // 2. Smelting.
    for (const { item, input, n } of plan.smelt) {
        const have = counts(bot)[input] || 0;
        if (have <= 0) continue;
        let ok = false;
        try { ok = await smeltItem(bot, input, Math.min(n, have)); } catch (error) { assertActionOwner(bot); }
        report.push(ok ? `smelted ${input} -> ${item}` : `could not smelt ${input} -> ${item} (fuel or furnace missing)`);
        bot.output = '';
    }
    // 2b. Strip logs for stripped_* items (place + axe + break, one per log).
    const mid = resolveNeeds(needs, counts(bot));
    for (const { item, input, n } of mid.strips || []) {
        const have = counts(bot)[input] || 0;
        if (have <= 0) continue;
        const got = await stripLogs(bot, input, item, Math.min(n, have));
        report.push(got > 0 ? `stripped ${got} ${input} -> ${item}` : `could not strip ${input} -> ${item}`);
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

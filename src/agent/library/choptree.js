import Vec3 from 'vec3';
import pf from 'mineflayer-pathfinder';
import { assertActionOwner } from '../action_context.js';
import { log, breakBlockAt, placeBlock, pickupNearbyItems } from './skills.js';
import { withinBaseBuffer } from '../../utils/protected_areas.js';
import { tunedMovements } from './movements.js';
import { trackScaffolding } from './selfclean.js';

// Fell a whole tree: the model points at a log (or nothing for the nearest log), the code finds every log
// connected to it (same block type, capped at 64) and breaks them from the top down - nothing is left
// floating - then picks up the drops and replants a sapling of the same species on the ground below.
export const isLog = b => !!b && /(_log|_stem)$/.test(b.name);
export const isGround = b => !!b && ['dirt', 'grass_block', 'podzol', 'coarse_dirt', 'rooted_dirt', 'mud', 'mycelium', 'moss_block'].includes(b.name);
export const SAPLING = {
    oak_log: 'oak_sapling', spruce_log: 'spruce_sapling', birch_log: 'birch_sapling', jungle_log: 'jungle_sapling',
    acacia_log: 'acacia_sapling', dark_oak_log: 'dark_oak_sapling', mangrove_log: 'mangrove_propagule',
    cherry_log: 'cherry_sapling', pale_oak_log: 'pale_oak_sapling', crimson_stem: 'crimson_fungus', warped_stem: 'warped_fungus',
};
const keyOf = p => `${p.x},${p.y},${p.z}`;
const dx0 = (a, b) => a.x === b.x && a.z === b.z;

// Out-of-reach log: a plain GoalNear fails for a log high in the canopy or inside a pit. Try to get a line of
// sight to it, else stand next to it (digging the way if needed), then look again.
async function approachLog(bot, p) {
    const close = () => bot.entity.position.distanceTo(p) <= 4.5;
    if (close()) return true;
    try { await bot.pathfinder.goto(new pf.goals.GoalLookAtBlock(p, bot.world, { reach: 4.0 })); } catch {}
    if (close()) return true;
    try {
        await bot.pathfinder.goto(new pf.goals.GoalGetToBlock(p.x, p.y, p.z));
        await bot.pathfinder.goto(new pf.goals.GoalLookAtBlock(p, bot.world, { reach: 4.0 }));
    } catch {}
    return close();
}

function nearestLog(bot) {
    const p = bot.entity.position;
    const x0 = Math.floor(p.x), y0 = Math.floor(p.y), z0 = Math.floor(p.z);
    let best = null, bestD = 16;
    for (let dx = -16; dx <= 16; dx++) for (let dy = -4; dy <= 12; dy++) for (let dz = -16; dz <= 16; dz++) {
        const b = bot.blockAt(new Vec3(x0 + dx, y0 + dy, z0 + dz));
        if (!isLog(b)) continue;
        const d = b.position.distanceTo(p);
        if (d < bestD) { bestD = d; best = b; }
    }
    return best;
}

export async function chopTree(bot, x = null, y = null, z = null) {
    assertActionOwner(bot);
    // Every outcome is logged: a plain `return "..."` never reached the tool result (bot.output was empty),
    // so a refusal or "no log" looked like the call silently did nothing.
    const out = (msg) => { log(bot, msg); return msg; };
    let start;
    if (x !== null && x !== undefined && y !== null && y !== undefined && z !== null && z !== undefined) {
        const b = bot.blockAt(new Vec3(Math.floor(Number(x)), Math.floor(Number(y)), Math.floor(Number(z))));
        if (!isLog(b)) return out(`chopTree: no log at (${x},${y},${z})${b ? ` (it is ${b.name})` : ''}. Give the position of a log block of the tree, or leave x/y/z out for the nearest log.`);
        start = b;
    } else {
        start = nearestLog(bot);
        if (!start) return out('chopTree: no log within 16 blocks. Walk to a tree first, or give the log coordinates.');
    }
    if (withinBaseBuffer(start.position))
        return out(`Refused: ${start.name} at (${start.position.x},${start.position.y},${start.position.z}) is inside or within 24 blocks of the protected base - trees there are kept natural.`);
    const type = start.name;
    const scaffold = trackScaffolding(bot);

    // Every log connected to this one (same type, 26-neighbourhood, at most 64).
    const logs = new Map();
    const queue = [start.position.clone()];
    while (queue.length && logs.size < 64) {
        const p = queue.shift();
        const k = keyOf(p);
        if (logs.has(k)) continue;
        logs.set(k, p);
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
            if (!dx && !dy && !dz) continue;
            const nb = bot.blockAt(new Vec3(p.x + dx, p.y + dy, p.z + dz));
            if (nb && nb.name === type && !logs.has(keyOf(nb.position))) queue.push(nb.position.clone());
        }
    }
    // Top-down so the trunk never floats.
    const ordered = [...logs.values()].sort((a, b) => b.y - a.y || a.distanceTo(start.position) - b.distanceTo(start.position));
    let chopped = 0, failed = 0;
    log(bot, `chopTree: felling ${type} tree at (${start.position.x},${start.position.y},${start.position.z}): ${ordered.length} logs`);
    const tryBreak = async (p) => {
        const b = bot.blockAt(p);
        if (!b || b.name !== type) return true; // already gone (broke off / fell)
        try {
            if (bot.entity.position.distanceTo(p) > 4.5) {
                try { bot.pathfinder.setMovements(tunedMovements(bot)); } catch {}
                await approachLog(bot, p);
            }
            return await breakBlockAt(bot, p.x, p.y, p.z);
        } catch (e) { log(bot, `chopTree: could not reach ${type} at (${p.x},${p.y},${p.z}): ${e.message}`); return false; }
    };
    const remaining = [];
    for (const p of ordered) {
        if (bot.interrupt_code) break;
        if (await tryBreak(p)) chopped++; else remaining.push(p);
    }
    // Second pass for logs that were out of reach the first time (high in a canopy, inside a pit): walk (or
    // dig) up to each one again before giving up on it.
    for (const p of remaining) {
        if (bot.interrupt_code) break;
        if (await tryBreak(p)) chopped++;
    }
    failed = ordered.length - chopped;
    try { await scaffold.cleanup(); } catch (e) { assertActionOwner(bot); }
    try { await pickupNearbyItems(bot); } catch {}

    // Replant the matching sapling where the trunk stood (same species only). Try the trunk's base first, then
    // the ground cells right beside it (a placement can fail if the spot is blocked or the server refuses it).
    let replanted = '';
    const sapling = SAPLING[type];
    const byY = [...logs.values()].sort((a, b) => a.y - b.y);
    const carriesSapling = () => !!sapling && bot.inventory.items().some(i => i.name === sapling);
    let leafNote = '';
    let leafPosForSpare = null;
    const leavesName = sapling ? (type === 'crimson_stem' ? 'nether_wart_block' : type === 'warped_stem' ? 'warped_wart_block' : type.replace(/_log$/, '_leaves')) : null;
    if (sapling && !carriesSapling()) {
        // No sapling carried: the felled tree's own leaves drop saplings. Break a few (up to 48) until one drops.
        const top = byY[byY.length - 1] ?? start.position;
        // Searched from the tree top (the bot stands at the trunk base; the canopy is out of its own search range).
        const leafPos = bot.findBlocks({ point: top, matching: b => b.name === leavesName, maxDistance: 10, count: 96 });
        leafPosForSpare = leafPos;
        let brokenLeaves = 0;
        for (const lp of leafPos) {
            if (bot.interrupt_code || carriesSapling()) break;
            const b = bot.blockAt(lp);
            if (!b || b.name !== leavesName) continue;
            try { if (await breakBlockAt(bot, lp.x, lp.y, lp.z)) brokenLeaves++; } catch (e) { assertActionOwner(bot); if (bot.interrupt_code) break; }
            if (brokenLeaves % 6 === 0) { try { await pickupNearbyItems(bot); } catch {} }
        }
        try { await pickupNearbyItems(bot); } catch {}
        leafNote = ` (broke ${brokenLeaves} leaves for a sapling${carriesSapling() ? '' : ' - none dropped'})`;
        if (!carriesSapling() && brokenLeaves === 0) leafNote += ' [no leaves of this tree nearby - was it already cut?]';
    }
    if (!sapling) replanted = `, no sapling is known for ${type} - not replanted`;
    else if (!carriesSapling()) replanted = `, no ${sapling} in the inventory - NOT replanted${leafNote} (carry ${sapling} and plant one where the trunk stood: (${byY[0].x},${byY[0].y},${byY[0].z}))`;
    else {
        const spots = [];
        for (const p of byY) { // lowest log on soil first (a tree that grew from a pit has logs below the ground)
            const below = bot.blockAt(new Vec3(p.x, p.y - 1, p.z));
            if (isGround(below)) { spots.push(p); break; }
        }
        const base = spots[0] || byY[0];
        for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const c = new Vec3(base.x + dx, base.y, base.z + dz);
            const below = bot.blockAt(new Vec3(c.x, c.y - 1, c.z));
            const here = bot.blockAt(c);
            if (here && /air/.test(here.name) && isGround(below) && !spots.some(s => s.x === c.x && s.y === c.y && s.z === c.z)) spots.push(c);
        }
        if (!spots.length) replanted = `, no soil spot to replant the ${sapling} on`;
        else {
            for (const c of spots.slice(0, 5)) {
                let ok = false;
                try { ok = await placeBlock(bot, sapling, c.x, c.y, c.z, 'bottom'); } catch {}
                if (ok) { replanted = `, replanted a ${sapling} at (${c.x},${c.y},${c.z})${dx0(c, base) ? ' where the trunk stood' : ' beside the old trunk'}`; break; }
            }
            if (!replanted) replanted = `, could not place the ${sapling} (tried ${Math.min(5, spots.length)} spot(s) around (${base.x},${base.y},${base.z})) - plant it by hand`;
            else {
                // Keep one spare sapling of the species: break a few more leaves so the next tree of this kind is
                // replanted from the inventory without relying on a leaf drop at that moment.
                if (!carriesSapling() && leafPosForSpare) {
                    for (const lp of leafPosForSpare.slice(0, 32)) {
                        if (bot.interrupt_code || carriesSapling()) break;
                        const b = bot.blockAt(lp);
                        if (!b || b.name !== leavesName) continue;
                        try { await breakBlockAt(bot, lp.x, lp.y, lp.z); } catch (e) { assertActionOwner(bot); if (bot.interrupt_code) break; }
                    }
                    try { await pickupNearbyItems(bot); } catch {}
                    if (carriesSapling()) replanted += ' (spare sapling in inventory)';
                }
            }
        }
    }
    const left = ordered.length - chopped;
    return out(`chopTree: felled ${chopped}/${ordered.length} ${type} logs${left ? ` (${left} left, unreachable or failed${failed ? `, ${failed} failed` : ''})` : ''}${left ? ' - the tree may be partly left standing' : ', nothing left floating'}; drops picked up${replanted}.`);
}

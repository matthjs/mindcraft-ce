import Vec3 from 'vec3';
import { assertActionOwner } from '../action_context.js';
import { log, breakBlockAt, placeBlock, pickupNearbyItems } from './skills.js';
import { withinBaseBuffer } from '../../utils/protected_areas.js';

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
    let start;
    if (x !== null && x !== undefined && y !== null && y !== undefined && z !== null && z !== undefined) {
        const b = bot.blockAt(new Vec3(Math.floor(Number(x)), Math.floor(Number(y)), Math.floor(Number(z))));
        if (!isLog(b)) return `chopTree: no log at (${x},${y},${z})${b ? ` (it is ${b.name})` : ''}. Give the position of a log block of the tree, or leave x/y/z out for the nearest log.`;
        start = b;
    } else {
        start = nearestLog(bot);
        if (!start) return 'chopTree: no log within 16 blocks. Walk to a tree first, or give the log coordinates.';
    }
    if (withinBaseBuffer(start.position))
        return `Refused: ${start.name} at (${start.position.x},${start.position.y},${start.position.z}) is inside or within 24 blocks of the protected base - trees there are kept natural.`;
    const type = start.name;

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
    for (const p of ordered) {
        const b = bot.blockAt(p);
        if (!b || b.name !== type) continue; // already gone (fell)
        try { if (await breakBlockAt(bot, p.x, p.y, p.z)) chopped++; else failed++; }
        catch (e) { failed++; log(bot, `chopTree: could not break ${type} at (${p.x},${p.y},${p.z}): ${e.message}`); }
    }
    try { await pickupNearbyItems(bot); } catch {}

    // Replant a sapling where the trunk stood.
    let replanted = '';
    const bottom = [...logs.values()].sort((a, b) => a.y - b.y)[0];
    const ground = bottom && bot.blockAt(new Vec3(bottom.x, bottom.y - 1, bottom.z));
    const sapling = SAPLING[type];
    if (bottom) {
        const here = bot.blockAt(bottom);
        const carry = bot.inventory.items();
        // The same species first; if we carry none of it, any sapling/fungus/propagule will do rather than
        // leaving the spot bare.
        const same = sapling && carry.some(i => i.name === sapling);
        const other = carry.find(i => /(sapling|propagule|fungus)$/.test(i.name));
        const pick = same ? sapling : (other ? other.name : null);
        if (!ground || !isGround(ground)) replanted = ', no soil under the trunk to replant on';
        else if (!pick) replanted = `, no sapling in the inventory to replant (carry ${sapling || 'a sapling'})`;
        else if (here && !/air/.test(here.name)) replanted = `, could not replant: (${bottom.x},${bottom.y},${bottom.z}) is occupied by ${here.name}`;
        else {
            try { if (await placeBlock(bot, pick, bottom.x, bottom.y, bottom.z, 'bottom')) replanted = same ? `, replanted a ${pick} where the trunk stood` : `, replanted a ${pick} (no ${sapling} carried) where the trunk stood`; }
            catch (e) { replanted = `, could not replant: ${e.message}`; }
        }
    }
    const left = ordered.length - chopped;
    return `chopTree: felled ${chopped}/${ordered.length} ${type} logs${left ? ` (${left} left, unreachable or failed${failed ? `, ${failed} failed` : ''})` : ''}${left ? ' - the tree may be partly left standing' : ', nothing left floating'}; drops picked up${replanted}.`;
}

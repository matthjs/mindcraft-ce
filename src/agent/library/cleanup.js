import Vec3 from 'vec3';
import { assertActionOwner } from '../action_context.js';
import { log, breakBlockAt, pickupNearbyItems } from './skills.js';
import { isProtected } from '../../utils/protected_areas.js';

// Clean up scattered scaffolding the pathfinder left behind: loose cobblestone / dirt pillars and bridges.
// Dry run by default: it only lists the clusters it finds (so an owner can approve them first). With
// dryRun: false it breaks the clusters in the box top-down, a capped number per call (resumable: scan again
// to continue). Never touches the protected base (those blocks cannot be broken anyway).
const LITTER = new Set(['cobblestone', 'dirt']);
const KEY = p => `${p.x},${p.y},${p.z}`;

export async function cleanupLitter(bot, x1, y1, z1, x2, y2, z2, { dryRun = true, maxBlocks = 40, maxClusters = 40 } = {}) {
    const out = (msg) => { log(bot, msg); return msg; };
    assertActionOwner(bot);
    const r = await cleanupLitterInner(bot, x1, y1, z1, x2, y2, z2, { dryRun, maxBlocks, maxClusters });
    return out(r);
}

async function cleanupLitterInner(bot, x1, y1, z1, x2, y2, z2, { dryRun = true, maxBlocks = 40, maxClusters = 40 } = {}) {
    assertActionOwner(bot);
    const minX = Math.floor(Math.min(x1, x2)), maxX = Math.floor(Math.max(x1, x2));
    const minY = Math.floor(Math.min(y1, y2)), maxY = Math.floor(Math.max(y1, y2));
    const minZ = Math.floor(Math.min(z1, z2)), maxZ = Math.floor(Math.max(z1, z2));
    const volume = (maxX - minX + 1) * (maxY - minY + 1) * (maxZ - minZ + 1);
    if (volume > 1500000) return `cleanupLitter: box is too big (${volume} cells); keep it under 1500000 (e.g. 110x85x120).`;

    // Scan: collect loose cobblestone/dirt cells.
    const cells = new Map();
    let unloaded = 0;
    for (let x = minX; x <= maxX; x++) for (let z = minZ; z <= maxZ; z++) for (let y = minY; y <= maxY; y++) {
        const b = bot.blockAt(new Vec3(x, y, z));
        if (!b) { unloaded++; continue; }
        if (!LITTER.has(b.name)) continue;
        if (isProtected(b.position)) continue;
        cells.set(KEY(b.position), b);
    }
    if (!cells.size) return `cleanupLitter: no loose cobblestone or dirt found in (${minX},${minY},${minZ})..(${maxX},${maxY},${maxZ})${unloaded ? ` (${unloaded} cells not loaded)` : ''}.`;

    // Group into 6-connected clusters.
    const seen = new Set(); const clusters = [];
    for (const [k, b] of cells) {
        if (seen.has(k)) continue;
        const stack = [b]; const members = [];
        seen.add(k);
        while (stack.length) {
            const c = stack.pop();
            members.push(c);
            for (const [dx, dy, dz] of [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]]) {
                const p = c.position.offset(dx, dy, dz);
                const nk = KEY(p);
                if (!cells.has(nk) || seen.has(nk)) continue;
                seen.add(nk); stack.push(cells.get(nk));
            }
        }
        clusters.push(members);
    }
    clusters.sort((a, b) => b.length - a.length);
    const describe = (members, i) => {
        const xs = members.map(m => m.position.x), ys = members.map(m => m.position.y), zs = members.map(m => m.position.z);
        const names = [...new Set(members.map(m => m.name))].join('/');
        let floating = 0;
        for (const m of members) { const below = bot.blockAt(m.position.offset(0, -1, 0)); if (!below || !below.boundingBox || below.boundingBox !== 'block') floating++; }
        const box = `${Math.min(...xs)}..${Math.max(...xs)}, ${Math.min(...ys)}..${Math.max(...ys)}, ${Math.min(...zs)}..${Math.max(...zs)}`;
        return `${i + 1}. ${names} x${members.length} in box (${box})${floating === members.length ? ', all floating' : floating ? `, ${floating} floating` : ', on the ground'}`;
    };

    if (dryRun) {
        const total = clusters.reduce((n, c) => n + c.length, 0);
        const lines = clusters.slice(0, maxClusters).map(describe).join('\n');
        return `cleanupLitter DRY RUN (nothing broken) in (${minX},${minY},${minZ})..(${maxX},${maxY},${maxZ})${unloaded ? ` (${unloaded} cells not loaded)` : ''}: ${total} loose cobblestone/dirt blocks in ${clusters.length} cluster(s).\n${lines}${clusters.length > maxClusters ? `\n... and ${clusters.length - maxClusters} more.` : ''}\nAsk the owner which of these to remove (kinds, coordinates), then call cleanupLitter with dryRun false for an approved box.`;
    }

    // Removal: top-down, nearest cluster first, capped blocks per call.
    let broken = 0; const left = [];
    const order = clusters.slice().sort((a, b) => Math.min(...a.map(m => m.position.distanceTo(bot.entity.position))) - Math.min(...b.map(m => m.position.distanceTo(bot.entity.position))));
    outer: for (const members of order) {
        members.sort((a, b) => b.position.y - a.position.y);
        for (const m of members) {
            if (broken >= maxBlocks) { left.push(m); continue; }
            const cur = bot.blockAt(m.position);
            if (!cur || !LITTER.has(cur.name)) continue;
            try { if (await breakBlockAt(bot, m.position.x, m.position.y, m.position.z)) broken++; }
            catch (e) { log(bot, `cleanupLitter: could not break ${cur.name} at (${m.position.x},${m.position.y},${m.position.z}): ${e.message}`); }
        }
    }
    try { await pickupNearbyItems(bot); } catch {}
    const leftCount = [...cells.values()].length - broken;
    const note = leftCount > 0 ? ` ${leftCount} blocks remain in this box - call cleanupLitter again with the same box to continue.` : ' The box is clean.';
    return `cleanupLitter: removed ${broken} loose cobblestone/dirt blocks (top-down) from (${minX},${minY},${minZ})..(${maxX},${maxY},${maxZ}).${broken ? ' Drops picked up (cobble without a pickaxe drops nothing).' : ''}${note}`;
}

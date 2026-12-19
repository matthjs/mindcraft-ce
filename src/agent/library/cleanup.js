import Vec3 from 'vec3';
import { assertActionOwner } from '../action_context.js';
import { log, breakBlockAt, placeBlock, pickupNearbyItems } from './skills.js';
import { isProtected } from '../../utils/protected_areas.js';
import { SAPLING, isLog, isGround } from './choptree.js';

// Clean up litter left by the bot, dry run by default (it only lists what it finds, so an owner can approve
// first). Litter is:
//   - loose cobblestone / dirt (the pathfinder's scaffolding blocks: pillars, little bridges);
//   - floating logs: the top of a half-cut tree - a group of logs with no ground under its lowest block.
// With dryRun: false it breaks the clusters in the box top-down, a capped number per call (resumable).
// Standing trees (logs on dirt), the protected base and real builds are never touched (those are not listed).
const LITTER = new Set(['cobblestone', 'dirt']);
const GROUND = new Set(['dirt', 'grass_block', 'podzol', 'coarse_dirt', 'rooted_dirt', 'mud', 'mycelium', 'moss_block', 'snow_block', 'sand', 'red_sand', 'gravel', 'stone', 'granite', 'diorite', 'andesite', 'tuff']);
const KEY = p => `${p.x},${p.y},${p.z}`;
const NB6 = [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]];

const open = b => !b || b.boundingBox !== 'block'; // air, water, plants, torches...
function exposed(bot, b) {
    let air = 0;
    for (const [dx, dy, dz] of NB6) if (open(bot.blockAt(b.position.offset(dx, dy, dz)))) air++;
    return air >= 2 || open(bot.blockAt(b.position.offset(0, -1, 0)));
}

function cluster(cells, keyFn) {
    const seen = new Set(); const out = [];
    for (const [k, b] of cells) {
        if (seen.has(k)) continue;
        const stack = [b]; const members = []; seen.add(k);
        while (stack.length) {
            const c = stack.pop(); members.push(c);
            for (const [dx, dy, dz] of NB6) {
                const nk = keyFn(c.position.offset(dx, dy, dz));
                if (!cells.has(nk) || seen.has(nk)) continue;
                seen.add(nk); stack.push(cells.get(nk));
            }
        }
        out.push(members);
    }
    return out;
}

export async function cleanupLitter(bot, x1, y1, z1, x2, y2, z2, { dryRun = true, maxBlocks = 40, maxClusters = 40, maxMs = 240000 } = {}) {
    assertActionOwner(bot);
    const msg = await run(bot, x1, y1, z1, x2, y2, z2, { dryRun, maxBlocks, maxClusters, maxMs });
    log(bot, msg);
    return msg;
}

async function run(bot, x1, y1, z1, x2, y2, z2, { dryRun, maxBlocks, maxClusters, maxMs = 240000 }) {
    const minX = Math.floor(Math.min(x1, x2)), maxX = Math.floor(Math.max(x1, x2));
    const minY = Math.floor(Math.min(y1, y2)), maxY = Math.floor(Math.max(y1, y2));
    const minZ = Math.floor(Math.min(z1, z2)), maxZ = Math.floor(Math.max(z1, z2));
    const volume = (maxX - minX + 1) * (maxY - minY + 1) * (maxZ - minZ + 1);
    if (volume > 1500000) return `cleanupLitter: box is too big (${volume} cells); keep it under 1500000 (e.g. 110x85x120).`;

    const cells = new Map(); const logCells = new Map();
    let unloaded = 0;
    for (let x = minX; x <= maxX; x++) for (let z = minZ; z <= maxZ; z++) for (let y = minY; y <= maxY; y++) {
        const b = bot.blockAt(new Vec3(x, y, z));
        if (!b) { unloaded++; continue; }
        if ((LITTER.has(b.name) || isLog(b)) && isProtected(b.position)) continue;
        if (LITTER.has(b.name)) {
            // Only blocks that stand out of the terrain: natural dirt/cobblestone underground or under grass
            // (surrounded by solid blocks) is not litter. Litter is exposed to air on 2+ sides or floating.
            if (exposed(bot, b)) cells.set(KEY(b.position), b);
        } else if (isLog(b)) logCells.set(KEY(b.position), b);
    }

    // Loose cobblestone/dirt clusters.
    const clusters = cluster(cells, KEY).map(members => ({ kind: 'scaffold', members }));
    // Floating log groups = half-cut trees: a group of logs whose lowest block has no ground under it.
    for (const members of cluster(logCells, KEY)) {
        const lowest = members.reduce((a, b) => (b.position.y < a.position.y ? b : a));
        const below = bot.blockAt(lowest.position.offset(0, -1, 0));
        if (below && GROUND.has(below.name)) continue; // a standing tree (or a stump on ground): not litter
        if (below && isLog(below)) continue;           // connected to a grounded part (same-cluster check would catch it)
        clusters.push({ kind: 'logs', members });
    }

    if (!clusters.length) {
        return `cleanupLitter: nothing to clean in (${minX},${minY},${minZ})..(${maxX},${maxY},${maxZ})${unloaded ? ` (${unloaded} cells not loaded)` : ''}: no loose cobblestone/dirt and no floating logs (half-cut trees).`;
    }
    clusters.sort((a, b) => b.members.length - a.members.length);

    const describe = (c, i) => {
        const ms = c.members;
        const xs = ms.map(m => m.position.x), ys = ms.map(m => m.position.y), zs = ms.map(m => m.position.z);
        const names = [...new Set(ms.map(m => m.name))].join('/');
        const box = `${Math.min(...xs)}..${Math.max(...xs)}, ${Math.min(...ys)}..${Math.max(...ys)}, ${Math.min(...zs)}..${Math.max(...zs)}`;
        if (c.kind === 'logs') return `${i + 1}. FLOATING LOGS (half-cut tree) ${names} x${ms.length} in box (${box})`;
        let floating = 0;
        for (const m of ms) { const below = bot.blockAt(m.position.offset(0, -1, 0)); if (!below || below.boundingBox !== 'block') floating++; }
        return `${i + 1}. ${names} x${ms.length} in box (${box})${floating === ms.length ? ', all floating' : floating ? `, ${floating} floating` : ', on the ground'}`;
    };

    if (dryRun) {
        const scaffold = clusters.filter(c => c.kind === 'scaffold'), logs = clusters.filter(c => c.kind === 'logs');
        const nScaffold = scaffold.reduce((n, c) => n + c.members.length, 0);
        const nLogs = logs.reduce((n, c) => n + c.members.length, 0);
        const lines = clusters.slice(0, maxClusters).map(describe).join('\n');
        return `cleanupLitter DRY RUN (nothing broken) in (${minX},${minY},${minZ})..(${maxX},${maxY},${maxZ})${unloaded ? ` (${unloaded} cells not loaded)` : ''}: ${nScaffold} loose cobblestone/dirt in ${scaffold.length} cluster(s), ${nLogs} floating logs (half-cut trees) in ${logs.length} cluster(s).\n${lines}${clusters.length > maxClusters ? `\n... and ${clusters.length - maxClusters} more.` : ''}\nAsk the owner which of these to remove, then call cleanupLitter with dryRun false for an approved box.`;
    }

    let broken = 0; let replanted = 0; let unreachable = 0; const noSapling = new Set();
    const deadline = Date.now() + maxMs; // hand-breaking cobble takes 10 s a block: stop in time to report
    const near = p => p.distanceTo(bot.entity.position);
    const order = clusters.slice().sort((a, b) => Math.min(...a.members.map(m => near(m.position))) - Math.min(...b.members.map(m => near(m.position))));
    let timedOut = false;
    outer: for (const c of order) {
        if (Date.now() > deadline) { timedOut = true; break; }
        const ms = c.members.slice().sort((a, b) => b.position.y - a.position.y); // top-down
        const lowest = c.members.reduce((a, b) => (b.position.y < a.position.y ? b : a));
        const logType = c.kind === 'logs' ? c.members[0].name : null;
        let brokeThis = 0;
        for (const m of ms) {
            if (broken >= maxBlocks) break;
            if (Date.now() > deadline) { timedOut = true; break outer; }
            const cur = bot.blockAt(m.position);
            if (!cur || !(LITTER.has(cur.name) || isLog(cur))) continue;
            try { if (await breakBlockAt(bot, m.position.x, m.position.y, m.position.z)) { broken++; brokeThis++; } else unreachable++; }
            catch (e) { unreachable++; log(bot, `cleanupLitter: could not break ${cur.name} at (${m.position.x},${m.position.y},${m.position.z}): ${e.message}`); }
        }
        // A felled half-cut tree: put a sapling of the same species on the ground under it, where it stood.
        if (c.kind === 'logs' && brokeThis === c.members.length) {
            const sapling = SAPLING[logType];
            const carry = bot.inventory.items();
            const pick = sapling && carry.some(i => i.name === sapling) ? sapling : (carry.find(i => /(sapling|propagule|fungus)$/.test(i.name))?.name || null);
            if (!pick) { noSapling.add(logType); continue; }
            let gy = null;
            for (let y = lowest.position.y - 1; y >= lowest.position.y - 24; y--) {
                const g = bot.blockAt(new Vec3(lowest.position.x, y, lowest.position.z));
                if (!g) break;
                if (isGround(g)) { gy = y; break; }
                if (g.boundingBox === 'block' && !isGround(g) && y < lowest.position.y - 4) break; // solid rock: not soil
            }
            if (gy === null) continue;
            const spot = new Vec3(lowest.position.x, gy + 1, lowest.position.z);
            const at = bot.blockAt(spot);
            if (at && /air/.test(at.name)) {
                try { if (await placeBlock(bot, pick, spot.x, spot.y, spot.z, 'bottom')) replanted++; } catch {}
            }
        }
    }
    try { await pickupNearbyItems(bot); } catch {}
    const total = clusters.reduce((n, c) => n + c.members.length, 0);
    const left = total - broken;
    const why = timedOut ? ' Stopped at the time limit - call cleanupLitter again with the same box to continue.' : (left > 0 ? ` ${left} remain - call cleanupLitter again with the same box to continue.` : ' The box is clean.');
    return `cleanupLitter: removed ${broken} of ${total} litter blocks (loose cobblestone/dirt and floating logs), top-down, from (${minX},${minY},${minZ})..(${maxX},${maxY},${maxZ}).${broken ? ' Drops picked up (cobble without a pickaxe drops nothing).' : ''}${unreachable ? ` ${unreachable} block(s) could not be reached this pass (too high or blocked) - they stay in the list for the next call.` : ''}${replanted ? ` Replanted ${replanted} sapling(s) under the felled half-cut trees.` : ''}${noSapling.size ? ` No sapling carried for: ${[...noSapling].join(', ')}.` : ''}${why}`;
}

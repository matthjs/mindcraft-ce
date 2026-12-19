import Vec3 from 'vec3';
import { assertActionOwner } from '../action_context.js';
import { log, breakBlockAt, placeBlock, pickupNearbyItems } from './skills.js';
import { inExcavation, isProtected } from '../../utils/protected_areas.js';
import settings from '../settings.js';

// Carve a big chamber (an enclosed cave) out of the rock: only blocks inside the box are broken - the rock
// around it (roof, floor, walls) stays, so it remains a closed cave. Works in resumable batches; nearest
// blocks first, so the open space grows from where the bot stands. Never digs water or lava (those cells are
// left as they are), needs a pickaxe for stone (passes noHand), picks the drops up and lights the floor.
const SKIP = /water|lava|bedrock|barrier|chest|barrel|furnace|crafting_table|_bed$|torch|_door$|_gate$|lantern|lectern|smithing|anvil|grindstone|loom|composter|campfire/i;

export async function excavateBox(bot, agentName, name, x1, y1, z1, x2, y2, z2, { maxBlocks = 60, maxMs = 240000 } = {}) {
    assertActionOwner(bot);
    const minX = Math.floor(Math.min(x1, x2)), maxX = Math.floor(Math.max(x1, x2));
    const minY = Math.floor(Math.min(y1, y2)), maxY = Math.floor(Math.max(y1, y2));
    const minZ = Math.floor(Math.min(z1, z2)), maxZ = Math.floor(Math.max(z1, z2));
    const volume = (maxX - minX + 1) * (maxY - minY + 1) * (maxZ - minZ + 1);
    if (volume > 8000) return `excavate: box too big (${volume} cells); keep it under 8000.`;
    // Only a box the owners configured (settings.excavations) may be hollowed out: the tool cannot be pointed
    // at the base or anywhere else by mistake - a wrong box is refused, not dug.
    const allowed = (settings.excavations ?? []).some(e =>
        minX >= Math.min(e.x1, e.x2) && maxX <= Math.max(e.x1, e.x2) &&
        minY >= Math.min(e.y1, e.y2) && maxY <= Math.max(e.y1, e.y2) &&
        minZ >= Math.min(e.z1, e.z2) && maxZ <= Math.max(e.z1, e.z2));
    if (!allowed) {
        const list = (settings.excavations ?? []).map(e => `${e.name} x ${Math.min(e.x1, e.x2)}..${Math.max(e.x1, e.x2)}, y ${Math.min(e.y1, e.y2)}..${Math.max(e.y1, e.y2)}, z ${Math.min(e.z1, e.z2)}..${Math.max(e.z1, e.z2)}`).join('; ');
        const msg = `excavate: box (${minX},${minY},${minZ})..(${maxX},${maxY},${maxZ}) is not an approved excavation box - refused. Approved: ${list || '(none)'}.`;
        log(bot, msg); return msg;
    }

    const cells = [];
    let skipped = 0, protectedCells = 0;
    for (let x = minX; x <= maxX; x++) for (let z = minZ; z <= maxZ; z++) for (let y = minY; y <= maxY; y++) {
        const b = bot.blockAt(new Vec3(x, y, z));
        if (!b || /air/.test(b.name)) continue;
        if (SKIP.test(b.name)) { skipped++; continue; }
        if (!inExcavation(b.position) && isProtected(b.position)) { protectedCells++; continue; }
        cells.push({ pos: new Vec3(x, y, z), d: b.position.distanceTo(bot.entity.position) });
    }
    if (!cells.length) {
        const msg = `excavate "${name}" COMPLETE: the box (${minX},${minY},${minZ})..(${maxX},${maxY},${maxZ}) is hollow${skipped ? ` (${skipped} cells left alone: water/lava/blocked)` : ''}.`;
        log(bot, msg); return msg;
    }
    cells.sort((a, b) => a.d - b.d);
    const deadline = Date.now() + maxMs;
    let broken = 0, failed = 0, streak = 0, torches = 0;
    for (const c of cells) {
        if (broken >= maxBlocks || Date.now() > deadline || bot.interrupt_code) break;
        let ok = false;
        try { ok = await breakBlockAt(bot, c.pos.x, c.pos.y, c.pos.z, { noHand: true }); } catch { ok = false; }
        if (ok) { broken++; streak = 0; } else { failed++; if (++streak >= 6) break; }
    }
    // Light the floor of the chamber (every ~6 blocks) when torches are carried.
    const torchCount = () => bot.inventory.items().filter(i => i.name === 'torch').reduce((n, i) => n + i.count, 0);
    if (torchCount() > 0) {
        for (let x = minX; x <= maxX && torchCount() > 0 && torches < 8; x += 6) for (let z = minZ; z <= maxZ && torchCount() > 0 && torches < 8; z += 6) {
            const at = bot.blockAt(new Vec3(x, minY, z));
            const below = bot.blockAt(new Vec3(x, minY - 1, z));
            if (at && /^air|cave_air$/.test(at.name) && below && below.boundingBox === 'block') {
                try { if (await placeBlock(bot, 'torch', x, minY, z, 'bottom')) torches++; } catch {}
            }
        }
    }
    try { await pickupNearbyItems(bot); } catch {}
    const left = cells.length - broken;
    const msg = `excavate "${name}": cleared ${broken} blocks this call (${failed} not reachable - bring a pickaxe/stand closer${streak >= 6 ? ', stopped: nearest blocks out of reach' : ''}), ${left} left in (${minX},${minY},${minZ})..(${maxX},${maxY},${maxZ})${skipped ? `, ${skipped} cells skipped (water/lava/blocked)` : ''}${protectedCells ? `, ${protectedCells} protected cells left` : ''}. ${torches ? `Lit ${torches} torches (${torchCount()} left).` : ''} Drops picked up. ${left ? 'Call excavate again with the same box to continue.' : 'COMPLETE - the chamber is dug out.'}`;
    log(bot, msg);
    return msg;
}

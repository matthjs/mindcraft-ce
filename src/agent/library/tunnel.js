import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import Vec3 from 'vec3';
import { assertActionOwner } from '../action_context.js';
import { log, placeBlock, breakBlockAt } from './skills.js';
import { isProtected } from '../../utils/protected_areas.js';

// Deterministic tunnel digging: the model gives the two ends (and how wide), the code cuts a straight,
// lit, walkable corridor along the line and remembers how far it got, so the job can be done in several
// calls (and days). Floor y values at the two ends may differ: the corridor is a gentle staircase.
// Safety: never carves into water or lava (stops and reports where), never touches a protected area (the
// part inside the base zone is left alone, so the tunnel starts at the zone edge).

const countItem = (bot, item) => bot.inventory.items().filter(i => i.name === item).reduce((n, i) => n + i.count, 0);
const isLiquid = name => /water|lava/.test(name || '');
const isSolid = b => b && b.boundingBox === 'block';

// Axis-aligned (Manhattan) route: straight along one axis, then straight along the other (an L).
// Not diagonal: the corridor is easy to walk, easy to light and the centre line takes minecart rails.
function lineCells(from, to, firstAxis) {
    const dx = to[0] - from[0], dy = to[1] - from[1], dz = to[2] - from[2];
    const ax = Math.abs(dx), az = Math.abs(dz);
    const n = ax + az;
    if (n === 0) return [{ x: from[0], y: from[1], z: from[2], axis: 'x' }];
    if (Math.abs(dy) > n) throw new Error(`to is too steep: y changes by ${Math.abs(dy)} over only ${n} blocks of tunnel; pick an end y within 1 per block`);
    const first = firstAxis === 'x' || firstAxis === 'z' ? firstAxis : (ax >= az ? 'x' : 'z');
    const second = first === 'x' ? 'z' : 'x';
    let x = from[0], z = from[2];
    const cells = [{ x, y: from[1], z, axis: first }];
    const remaining = a => (a === 'x' ? x !== to[0] : z !== to[2]);
    while (remaining(first) || remaining(second)) {
        const a = remaining(first) ? first : second;
        if (a === 'x') x += Math.sign(to[0] - x); else z += Math.sign(to[2] - z);
        cells.push({ x, y: Math.round(from[1] + dy * (cells.length) / n), z, axis: a });
    }
    // The floor may never jump more than one block per step (keeps every step walkable).
    for (let i = 1; i < cells.length; i++) cells[i].y = Math.max(cells[i - 1].y - 1, Math.min(cells[i - 1].y + 1, cells[i].y));
    return cells;
}

const isInt3 = a => Array.isArray(a) && a.length === 3 && a.every(v => Number.isFinite(Number(v)));

export async function digTunnel(bot, agentName, name, from, to, { width = 3, height = 3, maxSteps = 10, firstAxis = '' } = {}) {
    assertActionOwner(bot);
    if (!isInt3(from) || !isInt3(to)) throw new Error('from and to must be [x, y, z] arrays; y is the floor block you walk on');
    from = from.map(Math.round); to = to.map(Math.round);
    width = Math.max(1, Math.min(5, Math.floor(Number(width) || 3)));
    height = Math.max(2, Math.min(4, Math.floor(Number(height) || 3)));
    maxSteps = Math.max(1, Math.min(60, Math.floor(Number(maxSteps) || 10)));
    const dir = `./bots/${agentName}/tunnels`;
    mkdirSync(dir, { recursive: true });
    const path = `${dir}/${name}.json`;
    let st = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
    if (firstAxis !== 'x' && firstAxis !== 'z') firstAxis = Math.abs(to[0] - from[0]) >= Math.abs(to[2] - from[2]) ? 'x' : 'z';
    if (!st || String(st.from) !== String(from) || String(st.to) !== String(to) || st.width !== width || st.height !== height || st.firstAxis !== firstAxis)
        st = { from, to, width, height, firstAxis, done: 0 };
    const cells = lineCells(from, to, firstAxis);
    const total = cells.length - 1;
    const half = Math.floor(width / 2);
    let carved = 0, torches = 0, steps = 0, note = '';
    log(bot, `digTunnel ${name}: ${st.done}/${total} done, digging ${maxSteps} steps`);

    while (steps < maxSteps && st.done < total) {
        const i = st.done + 1;
        const c = cells[i];
        const cols = []; // straight along x -> widen in z, straight along z -> widen in x
        for (let o = -half; o <= half; o++) cols.push(c.axis === 'x' ? { x: c.x, z: c.z + o } : { x: c.x + o, z: c.z });

        // 1) Liquids anywhere in the cross-section ahead: stop, don't flood the tunnel.
        const liquid = cols.flatMap(col => {
            const hit = [];
            for (let y = c.y + 1; y <= c.y + height; y++) {
                const b = bot.blockAt(new Vec3(col.x, y, col.z));
                if (b && isLiquid(b.name)) hit.push(`${b.name} at (${col.x},${y},${col.z})`);
            }
            return hit;
        })[0];
        if (liquid) { note = `STOPPED ${total - i + 1} blocks before the end: water/lava in the way (${liquid}). Route around it or pick a different line.`; break; }

        // 2) Floor: every column needs a solid block to walk on; fill small gaps with cobblestone.
        let floorFail = '';
        for (const col of cols) {
            const fb = bot.blockAt(new Vec3(col.x, c.y, col.z));
            if (isSolid(fb)) continue;
            const p = new Vec3(col.x, c.y, col.z);
            if (isProtected(p)) continue;
            if (countItem(bot, 'cobblestone') > 0 && await placeBlock(bot, 'cobblestone', col.x, c.y, col.z, 'bottom')) carved++;
            else { floorFail = `no floor at (${col.x},${c.y},${col.z})${countItem(bot, 'cobblestone') > 0 ? '' : ' and no cobblestone to fill it'}`; break; }
        }
        if (floorFail) { note = `STOPPED: ${floorFail}. Bring cobblestone and call digTunnel again.`; break; }

        // 3) Carve the cross-section. A step only counts as done when every block in it is really gone.
        let unbreakable = '', failed = 0;
        try {
            for (const col of cols) {
                for (let y = c.y + height; y >= c.y + 1; y--) {
                    const p = new Vec3(col.x, y, col.z);
                    if (isProtected(p)) continue;
                    const b = bot.blockAt(p);
                    if (!b || b.name === 'air' || isLiquid(b.name)) continue;
                    if (b.name === 'bedrock' || b.name === 'barrier') { unbreakable = `${b.name} at (${col.x},${y},${col.z})`; break; }
                    let ok = false, err = '';
                    try { ok = await breakBlockAt(bot, col.x, y, col.z, { noHand: true }); } catch (e) { err = e.message; }
                    if (ok) carved++;
                    else { failed++; if (err && !note) note = `STOPPED at (${col.x},${y},${col.z}): ${err}. Walk to the tunnel face or fix the tool, then call digTunnel again with the same arguments.`; }
                    if (failed > 2) break;
                }
                if (unbreakable || failed > 2) break;
            }
        } catch (e) { note = `STOPPED: ${e.message}`; }
        if (unbreakable) { note = `STOPPED ${total - i + 1} blocks before the end: ${unbreakable} cannot be dug. Pick another line.`; break; }
        if (failed > 2) {
            // Which blocks are still there? Usually stone with no pickaxe in the inventory.
            for (const col of cols) for (let y = c.y + 1; y <= c.y + height; y++) {
                const p = new Vec3(col.x, y, col.z);
                const b = isProtected(p) ? null : bot.blockAt(p);
                if (b && b.name !== 'air' && !isLiquid(b.name)) { if (!note) note = `STOPPED: could not break ${b.name} at (${col.x},${y},${col.z}) - missing the right tool (a pickaxe for stone) or blocked. Craft/equip one, stand at the tunnel face, then call digTunnel again.`; }
            }
            if (!note) note = 'STOPPED: could not break the blocks ahead (no path to them or missing the right tool).';
            break;
        }

        // 4) Light: one torch every 8 blocks on the floor of the centre column.
        if (i % 8 === 0 || i === total) {
            const tp = new Vec3(c.x, c.y + 1, c.z);
            const tb = bot.blockAt(tp);
            if (!isProtected(tp) && tb?.name === 'air') {
                if (countItem(bot, 'torch') > 0 && await placeBlock(bot, 'torch', tp.x, tp.y, tp.z, 'bottom')) torches++;
                else if (!note) note = '(out of torches - the tunnel is dark beyond here; bring torches and place them every 8 blocks)';
            }
        }

        st.done = i; steps++;
        writeFileSync(path, JSON.stringify(st));
        if (st.done % 8 === 0) log(bot, `digTunnel ${name}: ${st.done}/${total}`);
    }

    writeFileSync(path, JSON.stringify(st));
    const end = cells[st.done], next = cells[Math.min(total, st.done + 1)];
    const where = `(${end.x},${end.y},${end.z})`;
    const perStep = width * height;
    const picks = bot.inventory.items().filter(i => i.name.endsWith('_pickaxe'));
    const usesLeft = picks.reduce((n, i) => n + Math.max(0, (i.maxDurability || 0) - (i.durabilityUsed || 0)), 0);
    const toolLine = `The rest is about ${(total - st.done) * perStep} blocks of stone (${perStep} per step). Pickaxes now: ${picks.length ? picks.map(i => `${i.name} x${i.count}`).join(', ') + ` (~${usesLeft} blocks of use left)` : 'NONE'}. One stone pickaxe lasts 131 blocks (about ${Math.max(1, Math.floor(131 / perStep))} steps of this tunnel), an iron one 251 (about ${Math.max(1, Math.floor(251 / perStep))} steps).`;
    const info = `${total} blocks long (straight along ${firstAxis} first, then the other axis; ${width} wide), ${carved} blocks carved, ${torches} torches placed, torches left: ${countItem(bot, 'torch')}`;
    if (st.done >= total) return `digTunnel "${name}" COMPLETE: ${total} blocks long, from (${from.join(',')}) to (${to.join(',')}), ${width} wide and ${height} high floor-to-ceiling +1. ${info}${note ? ' ' + note : ''} Walk it end to end (or observeFrom) to check it, then update the plan.`;
    return `digTunnel "${name}": ${st.done}/${total} done, tunnel face now at ${where}, next step at (${next.x},${next.y},${next.z}). ${info}.${note ? ' ' + note : ''} ${toolLine} Call digTunnel again with the same arguments to continue.`;
}

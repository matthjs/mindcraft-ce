import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import Vec3 from 'vec3';
import * as mc from '../../utils/mcdata.js';
import { assertActionOwner } from '../action_context.js';
import { log, placeBlock, breakBlockAt, placementMatches } from './skills.js';

// Deterministic building: the model designs a structure once as a few parts, the code expands it to exact
// block positions and builds it bottom-up. Building is resumable: blocks already right are skipped, so the
// same blueprint can be built in several calls, between which the model gathers the missing materials.
//
// Part forms (absolute coordinates, inclusive):
//   {"box":[x1,y1,z1,x2,y2,z2], "block":"stone_bricks", "hollow":false, "replace":false}
//   {"pillar":[x,y,z], "block":"stone_bricks"}   column from y down to the ground (resolved when saved)
//   {"repeat":{"count":4,"step":[6,0,0]}, "parts":[...]}   copies the inner parts, shifted by step each time
// "block" may carry states: "spruce_stairs[facing=east,half=bottom]". "air" clears the spot.
// Later parts win where they overlap, so "deck, then trim on its edges" works.

const PASSABLE = ['air', 'cave_air', 'void_air', 'water', 'lava', 'grass', 'short_grass', 'tall_grass', 'snow',
    'dead_bush', 'fern', 'large_fern', 'vine', 'seagrass', 'tall_seagrass', 'kelp', 'kelp_plant', 'bubble_column'];
const isPassable = name => PASSABLE.includes(name) || name?.endsWith('_leaves') || name?.endsWith('_sapling') || name?.endsWith('_flower') || ['dandelion', 'poppy', 'sweet_berry_bush'].includes(name);
const MAX_CELLS = 6000;

const dir = agentName => `./bots/${agentName}/blueprints`;
const fileOf = (agentName, name) => `${dir(agentName)}/${String(name).replace(/[^a-zA-Z0-9_-]/g, '_')}.json`;

export function parseBlock(spec, registry = null) {
    const m = String(spec ?? '').trim().match(/^([a-z0-9_:]+)(?:\[(.*)\])?$/i);
    if (!m) throw new Error(`Bad block "${spec}". Use a name like stone_bricks or spruce_stairs[facing=east].`);
    const name = mc.normalizeMinecraftName(m[1].replace(/^minecraft:/, ''));
    const props = {};
    for (const kv of (m[2] || '').split(',').map(s => s.trim()).filter(Boolean)) {
        const [k, v] = kv.split('=').map(s => s.trim());
        if (!k || v == null) throw new Error(`Bad state "${kv}" in ${spec}.`);
        props[k] = v;
    }
    if (registry && name !== 'air' && !registry.blocksByName?.[mc.placedBlockName(name)]) throw new Error(`Unknown block "${name}".`);
    return { name, props };
}

const nums = (a, n, what) => {
    if (!Array.isArray(a) || a.length !== n || a.some(v => !Number.isFinite(Number(v)))) throw new Error(`${what} needs ${n} numbers.`);
    return a.map(v => Math.floor(Number(v)));
};

// Resolve pillars to boxes against the current world and flatten repeats, so the stored blueprint is fixed.
function resolveParts(bot, parts, shift = [0, 0, 0], depth = 0) {
    if (!Array.isArray(parts)) throw new Error('parts must be a list.');
    if (depth > 3) throw new Error('repeat nested too deep.');
    const out = [];
    for (const p of parts) {
        if (p?.repeat) {
            const count = Math.floor(Number(p.repeat.count));
            const step = nums(p.repeat.step, 3, 'repeat.step');
            if (!(count >= 1 && count <= 64)) throw new Error('repeat.count must be 1-64.');
            for (let i = 0; i < count; i++)
                out.push(...resolveParts(bot, p.parts, [shift[0] + step[0] * i, shift[1] + step[1] * i, shift[2] + step[2] * i], depth + 1));
            continue;
        }
        parseBlock(p?.block, bot.registry);
        if (p?.box) {
            const b = nums(p.box, 6, 'box');
            out.push({ box: [b[0] + shift[0], b[1] + shift[1], b[2] + shift[2], b[3] + shift[0], b[4] + shift[1], b[5] + shift[2]], block: p.block, hollow: !!p.hollow, replace: !!p.replace });
        } else if (p?.pillar) {
            const [x, y, z] = nums(p.pillar, 3, 'pillar').map((v, i) => v + shift[i]);
            let bottom = y;
            for (let yy = y - 1; yy >= y - 64; yy--) {
                const b = bot.blockAt(new Vec3(x, yy, z));
                if (!b) throw new Error(`Pillar at ${x},${y},${z}: the ground below is not loaded - go closer and save again.`);
                if (!isPassable(b.name)) break;
                bottom = yy;
            }
            out.push({ box: [x, bottom, z, x, y, z], block: p.block, hollow: false, replace: !!p.replace });
        } else {
            throw new Error('Each part needs "box", "pillar" or "repeat".');
        }
    }
    return out;
}

function expand(parts) {
    const cells = new Map();
    parts.forEach((p, idx) => {
        const { name, props } = parseBlock(p.block);
        const [x1, y1, z1, x2, y2, z2] = p.box;
        const [ax, bx] = [Math.min(x1, x2), Math.max(x1, x2)], [ay, by] = [Math.min(y1, y2), Math.max(y1, y2)], [az, bz] = [Math.min(z1, z2), Math.max(z1, z2)];
        for (let x = ax; x <= bx; x++) for (let y = ay; y <= by; y++) for (let z = az; z <= bz; z++) {
            if (p.hollow && x !== ax && x !== bx && y !== ay && y !== by && z !== az && z !== bz) continue;
            const key = `${x},${y},${z}`, prev = cells.get(key);
            // A spot an earlier part clears (air) or marks replace stays replaceable when a later part overrides it.
            cells.set(key, { pos: new Vec3(x, y, z), name, props, replace: !!(p.replace || prev?.replace || prev?.name === 'air'), idx });
            if (cells.size > MAX_CELLS) throw new Error(`Blueprint too big (over ${MAX_CELLS} blocks); split it into several blueprints.`);
        }
    });
    return [...cells.values()];
}

function cellDone(bot, c) {
    const b = bot.blockAt(c.pos);
    if (!b) return null; // not loaded
    if (c.name === 'air') return isPassable(b.name) && !['water', 'lava'].includes(b.name) || b.name.endsWith('air');
    if (!placementMatches(b.name, c.name)) return false;
    const have = b.getProperties?.() ?? {};
    return Object.entries(c.props).every(([k, v]) => have[k] === undefined || String(have[k]) === v);
}

const countItem = (bot, item) => bot.inventory.items().filter(i => i.name === item).reduce((n, i) => n + i.count, 0);

function summary(bot, cells) {
    let done = 0, unloaded = 0;
    const need = {};
    for (const c of cells) {
        const d = cellDone(bot, c);
        if (d === null) { unloaded++; continue; }
        if (d) { done++; continue; }
        if (c.name === 'air') continue;
        const item = mc.placingItemName(c.name);
        need[item] = (need[item] ?? 0) + 1;
    }
    const missing = Object.entries(need).map(([item, n]) => [item, n - countItem(bot, item)]).filter(([, n]) => n > 0);
    return { done, total: cells.length, unloaded, need, missing };
}

const fmt = obj => Object.entries(obj).map(([k, v]) => `${v} ${k}`).join(', ') || 'nothing';

export function saveBlueprint(bot, agentName, name, parts, description = '') {
    if (!name || !/^[a-zA-Z0-9_-]{1,40}$/.test(name)) throw new Error('name: 1-40 letters, digits, _ or -.');
    if (typeof parts === 'string') parts = JSON.parse(parts);
    const resolved = resolveParts(bot, parts);
    const cells = expand(resolved);
    if (!existsSync(dir(agentName))) mkdirSync(dir(agentName), { recursive: true });
    const xs = cells.map(c => c.pos.x), ys = cells.map(c => c.pos.y), zs = cells.map(c => c.pos.z);
    const bounds = [Math.min(...xs), Math.min(...ys), Math.min(...zs), Math.max(...xs), Math.max(...ys), Math.max(...zs)];
    writeFileSync(fileOf(agentName, name), JSON.stringify({ name, description: String(description).slice(0, 500), bounds, parts: resolved, saved: new Date().toISOString() }, null, 1));
    const s = summary(bot, cells);
    return `Blueprint "${name}" saved: ${s.total} blocks in bounds ${bounds.join(',')}; ${s.done} already in place. Needs: ${fmt(s.need)}. Missing from inventory: ${fmt(Object.fromEntries(s.missing))}. Build it with buildBlueprint("${name}").`;
}

export function loadBlueprint(agentName, name) {
    const f = fileOf(agentName, name);
    if (!existsSync(f)) throw new Error(`No blueprint "${name}". Save it first with saveBlueprint.`);
    return JSON.parse(readFileSync(f, 'utf8'));
}

export async function buildBlueprint(bot, agentName, name, maxBlocks = 150) {
    assertActionOwner(bot);
    const bp = loadBlueprint(agentName, name);
    const cells = expand(bp.parts);
    const me = bot.entity.position;
    // Clear first (top-down), then place bottom-up so every block has support; nearest first within a layer.
    const todo = cells.filter(c => cellDone(bot, c) === false);
    const clears = todo.filter(c => c.name === 'air').sort((a, b) => b.pos.y - a.pos.y || a.pos.distanceTo(me) - b.pos.distanceTo(me));
    const places = todo.filter(c => c.name !== 'air').sort((a, b) => a.pos.y - b.pos.y || a.pos.distanceTo(me) - b.pos.distanceTo(me));
    let placed = 0, cleared = 0, failed = 0, blocked = 0, work = 0;
    const lacking = new Set();
    for (const c of [...clears, ...places]) {
        if (work >= maxBlocks) break;
        assertActionOwner(bot);
        if (cellDone(bot, c) !== false) continue;
        const current = bot.blockAt(c.pos);
        try {
            if (c.name === 'air') {
                work++;
                if (await breakBlockAt(bot, c.pos.x, c.pos.y, c.pos.z, { noHand: true })) cleared++; else failed++;
                continue;
            }
            const item = mc.placingItemName(c.name);
            if (countItem(bot, item) <= 0) { lacking.add(item); continue; }
            if (!isPassable(current.name)) {
                if (!c.replace) { blocked++; continue; }
                work++;
                if (!(await breakBlockAt(bot, c.pos.x, c.pos.y, c.pos.z, { noHand: true }))) { failed++; continue; }
            }
            work++;
            if (await placeBlock(bot, c.name, c.pos.x, c.pos.y, c.pos.z, 'bottom', false, c.props)) placed++; else failed++;
        } catch (error) {
            assertActionOwner(bot);
            failed++;
        }
        bot.output = '';
    }
    const s = summary(bot, cells);
    let msg = `buildBlueprint "${name}": placed ${placed}, cleared ${cleared}` + (failed ? `, ${failed} failed (no support/reach - they are retried next call)` : '') +
        (blocked ? `, ${blocked} spots hold other blocks (add "replace":true to that part to swap them)` : '') +
        `. Progress ${s.done}/${s.total}.`;
    if (s.unloaded) msg += ` ${s.unloaded} blocks are out of loaded range - go closer.`;
    if (s.done === s.total) msg += ' Blueprint COMPLETE.';
    else if (s.missing.length) msg += ` Missing materials: ${s.missing.map(([i, n]) => `${n} ${i}`).join(', ')} - get them, then call buildBlueprint again.`;
    else msg += ' Call buildBlueprint again to continue.';
    log(bot, msg);
    return s.done === s.total || placed + cleared > 0;
}

// ---- Templates: the model picks what and where, the code lays out a correct, good-looking structure. ----

const DEFAULT_BRIDGE = { deck: 'spruce_planks', edge: 'stripped_spruce_log', pillar: 'cobblestone', railing: 'spruce_fence',
    post: 'spruce_log', light: 'torch', stairs: 'spruce_stairs', slab: 'spruce_slab', tower: 'cobblestone', towerTrim: 'cobblestone_wall' };

// A straight bridge between two deck end points (same y, along x or z): deck with trim edges, pillars to the
// ground with stair brackets, fence railings with posts and lights, and a gateway tower pair at each end.
export function bridgeParts(from, to, { width = 5, spacing = 5, palette = {} } = {}) {
    const P = { ...DEFAULT_BRIDGE, ...palette };
    const [x1, y, z1] = from.map(Math.floor), [x2, , z2] = to.map(Math.floor);
    const alongX = Math.abs(x2 - x1) >= Math.abs(z2 - z1);
    if (alongX ? z1 !== z2 : x1 !== x2) throw new Error('The bridge must be straight: give two end points with the same z (east-west) or the same x (north-south).');
    width = Math.max(3, Math.min(9, Math.floor(width) | 1));
    const h = (width - 1) / 2;
    const [a0, a1] = alongX ? [Math.min(x1, x2), Math.max(x1, x2)] : [Math.min(z1, z2), Math.max(z1, z2)];
    const c0 = alongX ? z1 : x1;
    if (a1 - a0 < 4) throw new Error('Bridge too short (needs at least 5 blocks between the end points).');
    // Map (along, up, cross) to world coordinates.
    const at = (a, yy, c) => alongX ? [a, yy, c] : [c, yy, a];
    const box = (aA, yA, cA, aB, yB, cB, block, extra = {}) => ({ box: [...at(aA, yA, cA), ...at(aB, yB, cB)], block, ...extra });
    const face = (dirAlong) => alongX ? (dirAlong > 0 ? 'east' : 'west') : (dirAlong > 0 ? 'south' : 'north');
    const parts = [];
    // Clear the walkway (old shelters, snow, leaves) and lay the deck, swapping old deck blocks.
    parts.push(box(a0, y + 1, c0 - h, a1, y + 4, c0 + h, 'air'));
    parts.push(box(a0, y, c0 - h, a1, y, c0 + h, P.deck, { replace: true }));
    parts.push(box(a0, y, c0 - h, a1, y, c0 - h, P.edge, { replace: true }));
    parts.push(box(a0, y, c0 + h, a1, y, c0 + h, P.edge, { replace: true }));
    // Railings along both edges.
    parts.push(box(a0, y + 1, c0 - h, a1, y + 1, c0 - h, P.railing));
    parts.push(box(a0, y + 1, c0 + h, a1, y + 1, c0 + h, P.railing));
    // Pillars, stair brackets under the edges, posts with lights.
    for (let a = a0 + spacing; a <= a1 - 2; a += spacing) {
        for (const c of [c0 - h, c0 + h]) {
            parts.push({ pillar: at(a, y - 1, c), block: P.pillar });
            parts.push(box(a - 1, y - 1, c, a - 1, y - 1, c, `${P.stairs}[half=top,facing=${face(1)}]`));
            parts.push(box(a + 1, y - 1, c, a + 1, y - 1, c, `${P.stairs}[half=top,facing=${face(-1)}]`));
            parts.push(box(a, y + 1, c, a, y + 1, c, P.post));
            parts.push(box(a, y + 2, c, a, y + 2, c, P.light));
        }
    }
    // Gateway at each end: two towers on the edges, a beam over the walkway, slab cap and lights.
    for (const a of [a0, a1]) {
        for (const c of [c0 - h, c0 + h]) {
            parts.push({ pillar: at(a, y - 1, c), block: P.tower });
            parts.push(box(a, y + 1, c, a, y + 4, c, P.tower, { replace: true }));
            parts.push(box(a, y + 5, c, a, y + 5, c, P.towerTrim));
            parts.push(box(a, y + 6, c, a, y + 6, c, P.light));
        }
        parts.push(box(a, y + 4, c0 - h + 1, a, y + 4, c0 + h - 1, P.post));
        parts.push(box(a, y + 5, c0 - h + 1, a, y + 5, c0 + h - 1, P.slab));
    }
    return parts;
}

export function designStructure(bot, agentName, type, name, params = {}) {
    if (type !== 'bridge') throw new Error(`Unknown structure type "${type}". Available: bridge. For anything else design the parts yourself with saveBlueprint.`);
    const parts = bridgeParts(params.from, params.to, params);
    return saveBlueprint(bot, agentName, name, parts, `bridge ${JSON.stringify(params.from)} -> ${JSON.stringify(params.to)}`);
}

export function blueprintNeeds(bot, agentName, name) {
    const s = summary(bot, expand(loadBlueprint(agentName, name).parts));
    return s.need; // everything still to place; gatherMaterials subtracts the inventory itself
}

import { Movements } from 'mineflayer-pathfinder';
import settings from '../agent/settings.js';
import { existsSync, readdirSync, readFileSync } from 'fs';

// The base area (settings.protected_areas): the bot must never change it on its own - no breaking (dig,
// collectBlocks, pathfinder tunnelling) and no placing (placeBlock, pathfinder towers/bridging) inside it.
// Ripe crops away from villagers may still be harvested (farm use). An owner can lift the protection for a
// while ("unlock base") and restore it ("lock base"); see agent.js. The box itself is config, not code.
let unlockedUntil = 0;
export function setProtectionUnlocked(ms) { unlockedUntil = ms > 0 ? Date.now() + ms : 0; }

// Saved blueprints are no-dig zones: the bot may place blocks there (buildBlueprint) but never dig, tunnel,
// quarry or take blocks out of them. On 20 Dec it ran a digTunnel straight through the banzai_bridge deck to
// reach an iron vein (broke the deck planks and a torch). buildBlueprint itself clears wrong blocks with the
// construction flag set (setConstructing), so replacing a wrong block still works.
let constructing = 0;
export function setConstructing(on) { constructing = on ? constructing + 1 : Math.max(0, constructing - 1); }
let bpCache = { at: 0, name: null, boxes: [] };
function blueprintBoxes(agentName) {
    if (!agentName) return [];
    const now = Date.now();
    if (bpCache.name === agentName && now - bpCache.at < 30000) return bpCache.boxes;
    const boxes = [];
    try {
        const dir = `./bots/${agentName}/blueprints`;
        if (existsSync(dir)) for (const f of readdirSync(dir)) {
            if (!f.endsWith('.json')) continue;
            try {
                const bp = JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'));
                if (Array.isArray(bp.bounds) && bp.bounds.length === 6) boxes.push({ name: bp.name || f.replace(/\.json$/, ''), b: bp.bounds }); // [minX,minY,minZ,maxX,maxY,maxZ]
            } catch {}
        }
    } catch {}
    bpCache = { at: now, name: agentName, boxes };
    return boxes;
}
export function blueprintAt(agentRef, pos) {
    if (!pos || constructing > 0) return null;
    for (const { name, b } of blueprintBoxes(agentRef?.agent?.name)) {
        const [x1, y1, z1, x2, y2, z2] = b;
        if (pos.x >= Math.min(x1, x2) && pos.x <= Math.max(x1, x2) && pos.y >= Math.min(y1, y2) && pos.y <= Math.max(y1, y2) &&
            pos.z >= Math.min(z1, z2) && pos.z <= Math.max(z1, z2)) return name;
    }
    return null;
}

export function isProtected(pos) {
    if (!pos || Date.now() < unlockedUntil) return null;
    for (const a of settings.protected_areas ?? []) {
        if (pos.x >= Math.min(a.x1, a.x2) && pos.x <= Math.max(a.x1, a.x2) &&
            pos.y >= Math.min(a.y1, a.y2) && pos.y <= Math.max(a.y1, a.y2) &&
            pos.z >= Math.min(a.z1, a.z2) && pos.z <= Math.max(a.z1, a.z2)) return a;
    }
    return null;
}

// The 24-block belt around a protected area: kept natural (no trees cut, no digging, no building) and the
// base's livestock lives there - never killed for food.
export function withinBaseBuffer(pos, margin = 24) {
    if (!pos) return null;
    for (const a of settings.protected_areas ?? []) {
        if (pos.x >= Math.min(a.x1, a.x2) - margin && pos.x <= Math.max(a.x1, a.x2) + margin &&
            pos.y >= Math.min(a.y1, a.y2) - margin && pos.y <= Math.max(a.y1, a.y2) + margin &&
            pos.z >= Math.min(a.z1, a.z2) - margin && pos.z <= Math.max(a.z1, a.z2) + margin) return a;
    }
    return null;
}

// Harvesting ripe crops is normal farm use, not breaking the base - except next to villagers (breeder food).
const CROPS = { wheat: 7, carrots: 7, potatoes: 7, beetroots: 3, melon: null, pumpkin: null, sweet_berry_bush: 2, cocoa: 2 };
export function isHarvestable(bot, block) {
    if (!block?.position || !(block.name in CROPS)) return false;
    const ripe = CROPS[block.name];
    if (ripe !== null) {
        const p = block.getProperties?.() ?? {};
        if (Number(p.age) < ripe) return false;
    }
    return !Object.values(bot?.entities ?? {}).some(e => e.name === 'villager' && e.position && e.position.distanceTo(block.position) <= 8);
}

// Sprinting burns hunger about 10x faster than walking; with little food around, walk unless allowed.
// As in vanilla, a nearly starving player (food 6 or less) cannot sprint either. An explicit
// movements.allowSprinting = false (walkToCoordinates) still turns it off.
Object.defineProperty(Movements.prototype, 'allowSprinting', {
    configurable: true,
    get() {
        if (settings.allow_sprinting === false) return false;
        if ((this.bot?.food ?? 20) <= 6) return false;
        return this._allowSprinting ?? true;
    },
    set(value) { this._allowSprinting = value; },
});

const safeToBreak = Movements.prototype.safeToBreak;
Movements.prototype.safeToBreak = function (block) {
    if (isProtected(block?.position) && !isHarvestable(this.bot, block)) return false;
    return safeToBreak.call(this, block);
};

// The pathfinder may not build inside the protected base either (1x1 towers of dirt/cobble, bridging blocks
// to get out). The pathfinder drops any move whose cost reaches 100, so this adds 100; the override is
// empty while the owner has unlocked the base (isProtected returns null then).
const exclusionPlace = Movements.prototype.exclusionPlace;
Movements.prototype.exclusionPlace = function (block) {
    return exclusionPlace.call(this, block) + (isProtected(block?.position) ? 100 : 0);
};

// Open doors/gates on every planned move: the pathfinder only adds the click (useOne) for a same-level step
// (getMoveForward). Coming down stairs to the closed stairwell gate, or stepping up to the base door, it
// planned the move as though the gate were not there, and the bot walked into the closed door and stopped.
// For the moves the other generators produce, add the click when the way goes through a closed wooden
// door or fence gate (the pathfinder's `openable` set).
const closedGate = cell => cell?.openable && cell.getProperties?.().open === false;
function addGateClicks(movements, node, dir, neighbors, before) {
    if (!movements.canOpenDoors) return;
    const pending = [];
    const side = dir && movements.getBlock(node, dir.x, 0, dir.z);
    if (closedGate(side)) pending.push(side.position);
    for (const move of neighbors.slice(before)) {
        const cell = movements.getBlock(move, 0, 0, 0);
        for (const pos of closedGate(cell) ? [...pending, cell.position] : pending) {
            if (!move.toPlace.some(p => p.useOne && p.x === pos.x && p.y === pos.y && p.z === pos.z))
                move.toPlace.push({ x: pos.x, y: pos.y, z: pos.z, dx: 0, dy: 0, dz: 0, useOne: true });
        }
    }
}
for (const name of ['getMoveDropDown', 'getMoveDown', 'getMoveJumpUp', 'getMoveDiagonal']) {
    const original = Movements.prototype[name];
    if (typeof original !== 'function') continue;
    Movements.prototype[name] = function (...args) {
        const node = args[0], dir = args.length >= 3 ? args[1] : null, list = args[args.length - 1];
        const before = list.length;
        original.apply(this, args);
        addGateClicks(this, node, dir, list, before);
    };
}

// Wraps a bot method that mineflayer plugins assign after login, whenever it is (re)assigned.
function guardMethod(bot, name, check, after = null) {
    let guarded;
    const wrap = fn => async (...args) => {
        const refusal = check(...args);
        if (refusal) throw new Error(refusal);
        const result = await fn.call(bot, ...args);
        if (after) { try { after(...args); } catch {} }
        return result;
    };
    if (typeof bot[name] === 'function') guarded = wrap(bot[name]);
    Object.defineProperty(bot, name, {
        configurable: true, enumerable: true,
        get: () => guarded,
        set: fn => { guarded = typeof fn === 'function' ? wrap(fn) : fn; },
    });
}

// "Close what you open": gates, doors and trapdoors the bot opens (by hand or while pathfinding) are closed
// again once it has walked past them, so animals and villagers cannot wander out behind it.
const OPENABLE = name => /(_fence_gate|_door|_trapdoor)$/.test(name || '');
function closeWhatYouOpen(bot, agentRef) {
    const opened = new Map(); // "x,y,z" -> { pos, at, passed, nagged }
    const after = block => {
        if (!OPENABLE(block?.name) || !block.position) return;
        setTimeout(() => { // read the new state once the server has answered
            const now = bot.blockAt(block.position);
            const key = `${block.position.x},${block.position.y},${block.position.z}`;
            const prev = opened.get(key);
            if (now?.getProperties?.().open === true) opened.set(key, {
                pos: block.position.clone?.() ?? block.position, at: Date.now(),
                passed: prev?.passed ?? false, nagged: prev?.nagged ?? 0, nags: prev?.nags ?? 0,
            });
            else opened.delete(key);
        }, 300);
    };
    let busy = false;
    // Every physics tick, not every 10th: a walking bot crosses the old 2-4.5 block closing window in under
    // half a second, so the check missed it and the door stayed open behind it.
    bot.on('physicsTick', async () => {
        if (busy || !opened.size || !bot.entity) return;
        busy = true;
        try {
            for (const [key, item] of [...opened]) {
                const { pos, at } = item;
                const block = bot.blockAt(pos);
                if (!block || !OPENABLE(block.name) || block.getProperties?.().open !== true) { opened.delete(key); continue; }
                if (Date.now() - at < 400) continue; // the server may not have applied the click yet
                const d = bot.entity.position.distanceTo(pos.offset(0.5, 0, 0.5));
                // In or right at the doorway (a door is 0.5 from its centre when standing in it): the bot is
                // passing through - leave it open until it is out again.
                if (d <= 1.5) { item.passed = true; continue; }
                // Opened it and walked off without going through: nothing to wait for.
                if (!item.passed && d > 4.5) item.passed = true;
                if (!item.passed) continue; // still on the side it opened from
                if (d <= 4.5) {
                    // Out of the doorway and within reach: close it. Taken out of the map first so a lagging
                    // block state cannot make the next tick click it again (which would reopen it); the
                    // after-hook re-adds it in 300 ms if the server did not close it after all.
                    opened.delete(key);
                    try {
                        await bot.activateBlock(block); // our own wrapper: records it as closed
                        console.log(`[close] closed ${block.name} at ${pos}`);
                    } catch (error) { console.warn('[close] failed:', error.message); opened.set(key, item); }
                } else if ((item.nags || 0) < 3 && Date.now() - (item.nagged || 0) > 30000) {
                    // At most 3 reminders per opening: when the bot cannot close it (stuck useOn, door blocked)
                    // the old endless 30 s nags burned a whole daylight window on 20 Dec.
                    item.nagged = Date.now();
                    item.nags = (item.nags || 0) + 1;
                    console.log(`[close] left ${block.name} open at ${pos} - telling the bot to go back`);
                    agentRef.agent?.agentSystem?.handleMessage('system', `You opened the ${block.name} at (${pos.x}, ${pos.y}, ${pos.z}) and walked away leaving it OPEN. Go back and close it now (villagers/animals can escape), then continue.`, () => false).catch(() => {});
                }
            }
        } catch (error) { console.warn('[close] failed:', error.message); }
        finally { busy = false; }
    });
    return after;
}

const PROTECTED_MOBS = new Set(['villager', 'zombie_villager', 'wandering_trader', 'iron_golem']);

export function protectAreas(bot, agentRef = {}) {
    guardMethod(bot, 'dig', block => {
        const bpn = blueprintAt(agentRef, block?.position);
        if (bpn) return `Refused: ${block.name} at ${block.position} is inside the ${bpn} build footprint - never dig, tunnel, quarry or take blocks from a blueprint (the bridge is not a mine). Dig shafts and gather materials OUTSIDE it; buildBlueprint clears wrong blocks by itself.`;
        const area = isProtected(block?.position);
        if (area && isHarvestable(bot, block)) return null;
        // Doors and gates in the base belt (the 24-block margin around the protected box, which includes the
        // base entrance at (-324,101,346)) are never broken - the bot broke its own front door with
        // collectBlocks when useOn failed. Only an owner unlocking the base lifts this.
        if (OPENABLE(block?.name) && block.position && withinBaseBuffer(block.position) && Date.now() >= unlockedUntil)
            return `Refused: ${block.name} at ${block.position} is a door or gate at the base - never break it. To close it, useOn it (stand beside it, not inside the doorway).`;
        return area && `Refused: ${block.name} at ${block.position} is part of the protected ${area.name ?? 'area'}. Never break blocks there; gather materials elsewhere or from chests.`;
    });
    // The base is not changed unless an owner unlocks it ("unlock base"): no block may be placed inside a
    // protected area (beds, torches, scaffolding, bridging - anything).
    const placeRefusal = (refBlock, faceVector) => {
        const dest = refBlock?.position && faceVector ? refBlock.position.plus(faceVector) : null;
        const area = isProtected(dest);
        return area && `Refused: placing a block inside the protected ${area.name ?? 'area'} at (${dest.x}, ${dest.y}, ${dest.z}) is not allowed. Only an owner can unlock the base ("unlock base"); ask an owner if you need to build there.`;
    };
    guardMethod(bot, 'placeBlock', placeRefusal);
    guardMethod(bot, '_placeBlockWithOptions', placeRefusal);
    // Beds with villagers nearby are theirs (breeders, trading halls): never sleep in or click them.
    const villagerBed = block => block?.name?.endsWith('_bed') && block.position &&
        Object.values(bot.entities ?? {}).some(e => e.name === 'villager' && e.position && e.position.distanceTo(block.position) <= 8);
    const bedRefusal = block => villagerBed(block) &&
        `Refused: the ${block.name} at ${block.position} belongs to the villagers (one is nearby). Use your own bed, or wait out the night in the base.`;
    guardMethod(bot, 'sleep', bedRefusal);
    guardMethod(bot, 'activateBlock', bedRefusal, closeWhatYouOpen(bot, agentRef));
    // Villagers (and their golems) are never hit, whatever the reason.
    guardMethod(bot, 'attack', entity => PROTECTED_MOBS.has(entity?.name) &&
        `Refused: never attack a ${entity.name}. Villagers must not be harmed.`);
}

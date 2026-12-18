import { Movements } from 'mineflayer-pathfinder';
import settings from '../agent/settings.js';

// Boxes (settings.protected_areas) whose blocks the bot must never break: no dig call, no collectBlocks
// target, no pathfinder tunnelling. Placing blocks there is still allowed.
// An owner can lift the protection for a while ("unlock base") and restore it ("lock base"); see agent.js.
let unlockedUntil = 0;
export function setProtectionUnlocked(ms) { unlockedUntil = ms > 0 ? Date.now() + ms : 0; }

export function isProtected(pos) {
    if (!pos || Date.now() < unlockedUntil) return null;
    for (const a of settings.protected_areas ?? []) {
        if (pos.x >= Math.min(a.x1, a.x2) && pos.x <= Math.max(a.x1, a.x2) &&
            pos.y >= Math.min(a.y1, a.y2) && pos.y <= Math.max(a.y1, a.y2) &&
            pos.z >= Math.min(a.z1, a.z2) && pos.z <= Math.max(a.z1, a.z2)) return a;
    }
    return null;
}

const safeToBreak = Movements.prototype.safeToBreak;
Movements.prototype.safeToBreak = function (block) {
    if (isProtected(block?.position)) return false;
    return safeToBreak.call(this, block);
};

// Wraps a bot method that mineflayer plugins assign after login, whenever it is (re)assigned.
function guardMethod(bot, name, check) {
    let guarded;
    const wrap = fn => async (...args) => {
        const refusal = check(...args);
        if (refusal) throw new Error(refusal);
        return fn.call(bot, ...args);
    };
    if (typeof bot[name] === 'function') guarded = wrap(bot[name]);
    Object.defineProperty(bot, name, {
        configurable: true, enumerable: true,
        get: () => guarded,
        set: fn => { guarded = typeof fn === 'function' ? wrap(fn) : fn; },
    });
}

const PROTECTED_MOBS = new Set(['villager', 'zombie_villager', 'wandering_trader', 'iron_golem']);
let gatesUnlockedUntil = 0;
export function setGatesUnlocked(ms) { gatesUnlockedUntil = ms > 0 ? Date.now() + ms : 0; }

export function protectAreas(bot) {
    guardMethod(bot, 'dig', block => {
        const area = isProtected(block?.position);
        return area && `Refused: ${block.name} at ${block.position} is part of the protected ${area.name ?? 'area'}. Never break blocks there; gather materials elsewhere or from chests.`;
    });
    // Villagers (and their golems) are never hit, whatever the reason.
    guardMethod(bot, 'attack', entity => PROTECTED_MOBS.has(entity?.name) &&
        `Refused: never attack a ${entity.name}. Villagers must not be harmed.`);
    // Locked gates/doors (settings.locked_gates) may be closed but not opened, unless an owner said "unlock gate".
    guardMethod(bot, 'activateBlock', block => {
        const p = block?.position;
        if (!p || Date.now() < gatesUnlockedUntil) return null;
        if (!(settings.locked_gates ?? []).some(g => g.x === p.x && g.y === p.y && g.z === p.z)) return null;
        const open = block.getProperties?.().open;
        return open === false && `Refused: the ${block.name} at ${p} is locked to keep the villagers in. Leave it closed; only an owner can unlock it.`;
    });
}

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

const safeToBreak = Movements.prototype.safeToBreak;
Movements.prototype.safeToBreak = function (block) {
    if (isProtected(block?.position) && !isHarvestable(this.bot, block)) return false;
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

export function protectAreas(bot) {
    guardMethod(bot, 'dig', block => {
        const area = isProtected(block?.position);
        if (area && isHarvestable(bot, block)) return null;
        return area && `Refused: ${block.name} at ${block.position} is part of the protected ${area.name ?? 'area'}. Never break blocks there; gather materials elsewhere or from chests.`;
    });
    // Beds with villagers nearby are theirs (breeders, trading halls): never sleep in or click them.
    const villagerBed = block => block?.name?.endsWith('_bed') && block.position &&
        Object.values(bot.entities ?? {}).some(e => e.name === 'villager' && e.position && e.position.distanceTo(block.position) <= 8);
    const bedRefusal = block => villagerBed(block) &&
        `Refused: the ${block.name} at ${block.position} belongs to the villagers (one is nearby). Use your own bed, or wait out the night in the base.`;
    guardMethod(bot, 'sleep', bedRefusal);
    guardMethod(bot, 'activateBlock', bedRefusal);
    // Villagers (and their golems) are never hit, whatever the reason.
    guardMethod(bot, 'attack', entity => PROTECTED_MOBS.has(entity?.name) &&
        `Refused: never attack a ${entity.name}. Villagers must not be harmed.`);
}

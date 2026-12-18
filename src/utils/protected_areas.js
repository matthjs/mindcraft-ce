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

export function protectAreas(bot) {
    // mineflayer's digging plugin assigns bot.dig after login, so wrap it whenever it is (re)assigned.
    let guarded;
    const wrap = dig => async (block, ...args) => {
        const area = isProtected(block?.position);
        if (area) throw new Error(`Refused: ${block.name} at ${block.position} is part of the protected ${area.name ?? 'area'}. Never break blocks there; gather materials elsewhere or from chests.`);
        return dig.call(bot, block, ...args);
    };
    if (bot.dig) guarded = wrap(bot.dig);
    Object.defineProperty(bot, 'dig', {
        configurable: true, enumerable: true,
        get: () => guarded,
        set: dig => { guarded = typeof dig === 'function' ? wrap(dig) : dig; },
    });
}

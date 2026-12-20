import pf from 'mineflayer-pathfinder';
import settings from '../../../settings.js';

// One rule for every pathfinder walk that is not the plain goToPosition route: prefer a detour over changing
// the world. Placing a block costs settings.place_cost (default 40), digging one settings.dig_cost (default
// 10); with the stock cost of 1 the pathfinder towers up on dirt/cobblestone and tunnels through terrain at
// the slightest slope, which is where the scattered scaffold blocks came from.
export function tunedMovements(bot, { canDig = true } = {}) {
    const m = new pf.Movements(bot);
    m.placeCost = Number.isFinite(Number(settings.place_cost)) ? Number(settings.place_cost) : 40;
    m.digCost = Number.isFinite(Number(settings.dig_cost)) ? Number(settings.dig_cost) : 10;
    m.canDig = canDig;
    return m;
}

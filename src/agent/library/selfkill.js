import pf from 'mineflayer-pathfinder';
import { assertActionOwner } from '../action_context.js';
import { log } from './skills.js';
import * as world from './world.js';

// Die on purpose (an owner asked: "kill yourself, respawn at base"). Suffocation by placing blocks
// on your own head does not work - the game pushes you up. What does work:
//   1) nearby lava / fire / cactus / berry bush: one touch hurts (at low health one touch kills);
//   2) a 1x1 tower of blocks with the pathfinder's tower move, then walk off the top:
//      fall damage is (blocks fallen - 3) HP, so the tower is just a little taller than your health.
const HAZARD = new Set(['lava', 'fire', 'soul_fire', 'cactus', 'sweet_berry_bush', 'magma_block', 'campfire', 'wither_rose']);
const BLOCKS = ['cobblestone', 'dirt', 'stone', 'cobbled_deepslate', 'andesite', 'diorite', 'granite', 'netherrack'];
const count = (bot, name) => bot.inventory.items().filter(i => i.name === name).reduce((n, i) => n + i.count, 0);
const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function killSelf(bot) {
    assertActionOwner(bot);
    if (!bot.health || bot.health <= 0) return 'Already dead.';
    const startHealth = bot.health;

    // 1) Nearest hazard within 20 blocks.
    const hazard = world.getNearestBlocksWhere(bot, b => HAZARD.has(b?.name), 20, 1)[0];
    if (hazard) {
        log(bot, `killSelf: walking into ${hazard.name} at (${hazard.position.x}, ${hazard.position.y}, ${hazard.position.z})`);
        try {
            const moves = new pf.Movements(bot);
            moves.allow1by1towers = false;
            moves.scafoldingBlocks = [];
            bot.pathfinder.setMovements(moves);
            await bot.pathfinder.goto(new pf.goals.GoalNear(hazard.position.x, hazard.position.y, hazard.position.z, 0));
        } catch (e) { log(bot, `killSelf: could not walk into the ${hazard.name} (${e.message}); trying a tower.`); }
        await sleep(1500);
        if (!bot.health || bot.health <= 0) return 'Died in the hazard - you respawn at your spawn point.';
    }

    // 2) Tower up and step off the top.
    const block = BLOCKS.find(n => count(bot, n) > 0);
    const H = Math.max(5, Math.ceil(Math.max(bot.health, startHealth)) + 4); // blocks of fall needed to die
    if (!block) return `killSelf: no hazard nearby and no blocks to build a tower (need about ${H} of cobblestone or dirt). Get blocks first.`;
    const feet = bot.entity.position.floored();
    // Headroom check: the tower column plus the bot needs to be open air above.
    for (let y = feet.y; y <= feet.y + H; y++) {
        const b = bot.blockAt(feet.position.offset(0, y - feet.y, 0));
        if (b && b.name !== 'air' && b.name !== 'cave_air' && !b.name.includes('grass') && !b.name.endsWith('_sign') && b.boundingBox === 'block') {
            return `killSelf: no room to tower up here (${b.name} at y=${y}); go outside or find open sky first.`;
        }
    }
    log(bot, `killSelf: building a ${H}-block tower of ${block} at (${feet.x}, ${feet.z}) and dropping off the top.`);
    const moves = new pf.Movements(bot);
    moves.allow1by1towers = true;
    moves.allowParkour = false;
    moves.canDig = false;
    moves.scafoldingBlocks = [bot.registry.itemsByName[block].id];
    bot.pathfinder.setMovements(moves);
    try {
        await bot.pathfinder.goto(new pf.goals.GoalBlock(feet.x, feet.y + H, feet.z));
    } catch (e) {
        return `killSelf: could not tower up (${e.message}). Try an open spot outside, then call killSelf again.`;
    }
    const top = bot.entity.position.y;
    log(bot, `killSelf: at the top (y=${top.toFixed(1)}), stepping off.`);
    // Walk off the 1x1 tower and let the fall do the rest.
    bot.setControlState('forward', true);
    await sleep(900);
    bot.setControlState('forward', false);
    await sleep(3000);
    if (!bot.health || bot.health <= 0) return 'Died from the fall - you respawn at your spawn point.';
    return `killSelf: fell from y=${top.toFixed(1)} to y=${bot.entity.position.y.toFixed(1)} but survived (health ${Math.round(bot.health * 10) / 10}). Call killSelf again for a taller drop.`;
}

import pf from 'mineflayer-pathfinder';
import Vec3 from 'vec3';
import { assertActionOwner } from '../action_context.js';
import { log } from './skills.js';
import * as world from './world.js';

// Die on purpose (an owner asked: "kill yourself, respawn at base"). Suffocation by placing blocks on your
// own head does not work - the game pushes you up. What does work, tried in this order:
//   1) a nearby hazard: lava, fire, cactus, berry bush, magma, campfire (one touch hurts; at low health it kills);
//   2) a cliff: walk off a drop higher than (health + 4) blocks - fall damage is (blocks fallen - 3) HP;
//   3) deep water: wade in, hold sneak to sink, and drown (air runs out in ~15 s, then damage);
//   4) a 1x1 tower of blocks with the pathfinder's tower move, then walk off the top (needs open sky).
const HAZARD = new Set(['lava', 'fire', 'soul_fire', 'cactus', 'sweet_berry_bush', 'magma_block', 'campfire', 'wither_rose']);
const BLOCKS = ['cobblestone', 'dirt', 'stone', 'cobbled_deepslate', 'andesite', 'diorite', 'granite', 'netherrack'];
const count = (bot, name) => bot.inventory.items().filter(i => i.name === name).reduce((n, i) => n + i.count, 0);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const solid = b => !!b && b.boundingBox === 'block';
const airLike = b => !!b && !solid(b) && !/water|lava/.test(b.name);

const fallen = (bot, startY) => !bot.health || bot.health <= 0 || bot.entity.position.y < startY - 1.5;
const dead = bot => !bot.health || bot.health <= 0;

// Fall = blocks between the feet now and the landing: from feet.y down to top of the block fy+1.
function firstSolidBelow(bot, x, yStart, z, depth) {
    for (let y = yStart; y >= yStart - depth; y--) {
        const b = bot.blockAt(new Vec3(x, y, z));
        if (solid(b)) return y;
    }
    return null;
}

function findCliff(bot, need) {
    const p = bot.entity.position.floored();
    for (let r = 2; r <= 24; r++) {
        for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) {
            if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
            const x = p.x + dx, z = p.z + dz;
            // open at walking height and no floor at our level -> there, next to it, is the edge
            if (!airLike(bot.blockAt(new Vec3(x, p.y, z))) || !airLike(bot.blockAt(new Vec3(x, p.y + 1, z)))) continue;
            if (solid(bot.blockAt(new Vec3(x, p.y - 1, z)))) continue;
            const fy = firstSolidBelow(bot, x, p.y - 2, z, need + 6);
            if (fy === null) continue;
            if ((p.y - (fy + 1)) >= need) return { drop: { x, y: fy + 1, z }, from: { x: p.x, y: p.y, z: p.z } };
        }
    }
    return null;
}

function findWater(bot) {
    const p = bot.entity.position.floored();
    for (let r = 1; r <= 20; r++) {
        for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) {
            if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
            const x = p.x + dx, z = p.z + dz;
            for (let y = p.y + 1; y >= p.y - 12; y--) {
                const w = bot.blockAt(new Vec3(x, y, z));
                if (!w || !/water/.test(w.name)) continue;
                const w2 = bot.blockAt(new Vec3(x, y + 1, z));      // head also under water
                const floor = bot.blockAt(new Vec3(x, y - 1, z));   // something to stand on
                if (w2 && /water/.test(w2.name) && solid(floor)) return { x, y, z };
            }
        }
    }
    return null;
}

export async function killSelf(bot) {
    assertActionOwner(bot);
    if (dead(bot)) return 'Already dead.';
    const startHealth = bot.health;
    const need = Math.max(5, Math.ceil(startHealth) + 4);

    // 1) Nearby hazard.
    const hazard = world.getNearestBlocksWhere(bot, b => HAZARD.has(b?.name), 20, 1)[0];
    if (hazard) {
        log(bot, `killSelf: walking into ${hazard.name} at (${hazard.position.x}, ${hazard.position.y}, ${hazard.position.z})`);
        try {
            const moves = new pf.Movements(bot);
            moves.allow1by1towers = false; moves.scafoldingBlocks = [];
            bot.pathfinder.setMovements(moves);
            await bot.pathfinder.goto(new pf.goals.GoalNear(hazard.position.x, hazard.position.y, hazard.position.z, 0));
        } catch (e) { log(bot, `killSelf: could not walk into the ${hazard.name} (${e.message}).`); }
        await sleep(1500);
        if (dead(bot)) return 'Died in the hazard - you respawn at your spawn point.';
    }

    // 2) A cliff to walk off.
    const cliff = findCliff(bot, need);
    if (cliff) {
        log(bot, `killSelf: cliff nearby - drop at (${cliff.drop.x}, ${cliff.drop.y}, ${cliff.drop.z}), need ${need} blocks.`);
        try {
            const moves = new pf.Movements(bot);
            moves.allow1by1towers = false; moves.scafoldingBlocks = []; moves.canDig = false;
            bot.pathfinder.setMovements(moves);
            await bot.pathfinder.goto(new pf.goals.GoalNear(cliff.drop.x, bot.entity.position.floored().y, cliff.drop.z, 1));
            await bot.lookAt(new Vec3(cliff.drop.x + 0.5, bot.entity.position.y + 1.5, cliff.drop.z + 0.5), true);
            bot.setControlState('forward', true); await sleep(1400); bot.setControlState('forward', false);
            await sleep(2500);
            if (dead(bot)) return 'Fell off the cliff and died - you respawn at your spawn point.';
        } catch (e) { log(bot, `killSelf: could not reach the cliff edge (${e.message}).`); }
    }

    // 3) Deep water: wade in and sink.
    const water = findWater(bot);
    if (water) {
        log(bot, `killSelf: water at (${water.x}, ${water.y}, ${water.z}) - wading in to drown.`);
        try {
            const moves = new pf.Movements(bot);
            moves.allow1by1towers = false; moves.scafoldingBlocks = []; moves.canDig = false;
            bot.pathfinder.setMovements(moves);
            await bot.pathfinder.goto(new pf.goals.GoalBlock(water.x, water.y, water.z));
        } catch (e) { log(bot, `killSelf: could not get into the water (${e.message}).`); }
        bot.setControlState('sneak', true);
        for (let t = 0; t < 50 && !dead(bot); t += 2) await sleep(2000);
        bot.setControlState('sneak', false);
        if (dead(bot)) return 'Drowned - you respawn at your spawn point.';
    }

    // 4) Tower up and step off the top.
    const block = BLOCKS.find(n => count(bot, n) > 0);
    if (!block) return `killSelf: no hazard, cliff or deep water nearby, and no blocks to build a tower (need about ${need} of cobblestone or dirt). Get blocks first or go to a cliff / water.`;
    const feet = bot.entity.position.floored();
    for (let y = feet.y; y <= feet.y + need; y++) {
        const b = bot.blockAt(feet.offset(0, y - feet.y, 0));
        if (solid(b)) return `killSelf: no clay to tower up here (${b.name} above at y=${y}); climb to the surface first (dig a stair up), then call killSelf.`;
    }
    log(bot, `killSelf: building a ${need}-block tower of ${block} at (${feet.x}, ${feet.z}) and dropping off the top.`);
    const moves = new pf.Movements(bot);
    moves.allow1by1towers = true; moves.allowParkour = false; moves.canDig = false;
    moves.scafoldingBlocks = [bot.registry.itemsByName[block].id];
    bot.pathfinder.setMovements(moves);
    try {
        await bot.pathfinder.goto(new pf.goals.GoalBlock(feet.x, feet.y + need, feet.z));
    } catch (e) {
        return `killSelf: could not tower up (${e.message}). Try an open spot outside, then call killSelf again.`;
    }
    const top = bot.entity.position.y;
    log(bot, `killSelf: at the top (y=${top.toFixed(1)}), stepping off.`);
    bot.setControlState('forward', true); await sleep(900); bot.setControlState('forward', false);
    await sleep(3000);
    if (dead(bot)) return 'Died from the fall - you respawn at your spawn point.';
    return `killSelf: fell from y=${top.toFixed(1)} to y=${bot.entity.position.y.toFixed(1)} but survived (health ${Math.round(bot.health * 10) / 10}). Call killSelf again.`;
}

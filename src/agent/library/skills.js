import * as mc from "../../utils/mcdata.js";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { dirname } from 'path';
import * as world from "./world.js";
import { collectBlocks, isUnripeCrop } from './mining.js';
import { assertActionOwner, actionContext, onActionCleanup, cancellable } from '../action_context.js';
import pf from 'mineflayer-pathfinder';
import recipeLoader from 'prismarine-recipe';
import Vec3 from 'vec3';
import settings from "../../../settings.js";
import { trace } from '../../utils/trace.js';
import { withinBaseBuffer, blueprintAt } from '../../utils/protected_areas.js';

const blockPlaceDelay = settings.block_place_delay == null ? 0 : settings.block_place_delay;
const useDelay = blockPlaceDelay > 0;

export function log(bot, message) {
    if (actionContext(bot)?.signal.aborted) {
        console.debug('Cancelled action output:', message);
        return;
    }
    bot.output += message + '\n';
}

async function autoLight(bot) {
    if (world.shouldPlaceTorch(bot)) {
        try {
            const pos = world.getPosition(bot);
            return await placeBlock(bot, 'torch', pos.x, pos.y, pos.z, 'bottom', true);
        } catch (err) {return false;}
    }
    return false;
}

async function equipHighestAttack(bot) {
    let weapons = bot.inventory.items().filter(item => item.name.includes('sword') || (item.name.includes('axe') && !item.name.includes('pickaxe')));
    if (weapons.length === 0)
        weapons = bot.inventory.items().filter(item => item.name.includes('pickaxe') || item.name.includes('shovel'));
    if (weapons.length === 0)
        return;
    weapons.sort((a, b) => b.attackDamage - a.attackDamage);
    let weapon = weapons[0];
    if (weapon)
        await bot.equip(weapon, 'hand');
}

export async function craftRecipe(bot, itemName, num=1) {
    assertActionOwner(bot);
    /**
     * Attempt to craft the given item name from a recipe. May craft many items.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item name to craft.
     * @returns {Promise<boolean>} true if the recipe was crafted, false otherwise.
     * @example
     * await skills.craftRecipe(bot, "stick");
     **/
    let placedTable = false;

    // An item with no crafting recipe, or a name that is no item, gets null here, not an empty list.
    if (!mc.getItemCraftingRecipes(itemName)?.length) {
        log(bot, `${itemName} is either not an item, or it does not have a crafting recipe!`);
        return false;
    }

    // mineflayer's own requirement check sometimes says "no resources" for ingredients we clearly hold
    // (oak_log x3 in the inventory while crafting oak_planks). Fall back to its no-requirement recipe list
    // and check the ingredients ourselves against the same inventory counts the inventory tool shows.
    const findRecipes = (tableArg) => {
        let r = bot.recipesFor(mc.getItemId(itemName), null, 1, tableArg);
        if (r && r.length) return r;
        try {
            const inv = world.getInventoryCounts(bot);
            const all = bot.recipesAll ? (bot.recipesAll(mc.getItemId(itemName), null, tableArg === null ? null : true) || []) : [];
            return all.filter(rec => (rec.delta || []).every(d => d.count >= 0 || (inv[mc.getItemName(d.id)] || 0) + d.count >= 0));
        } catch { return r || []; }
    };

    // get recipes that don't require a crafting table
    let recipes = findRecipes(null);
    let craftingTable = null;
    const craftingTableRange = 16;
    placeTable: if (!recipes || recipes.length === 0) {
        recipes = findRecipes(true);
        if(!recipes || recipes.length === 0) break placeTable; //Don't bother going to the table if we don't have the required resources.

        // Look for crafting table
        craftingTable = world.getNearestBlock(bot, 'crafting_table', craftingTableRange);
        if (craftingTable === null){

            // Try to place crafting table
            let hasTable = world.getInventoryCounts(bot)['crafting_table'] > 0;
            if (hasTable) {
                // Without a spot, or with a table that didn't go down, a table recipe can't be crafted.
                let pos = world.getNearestFreeSpace(bot, 1, 6);
                if (!pos) {
                    log(bot, `Could not find a free space to place a crafting table for ${itemName}.`);
                    return false;
                }
                if (!await placeBlock(bot, 'crafting_table', pos.x, pos.y, pos.z)) {
                    log(bot, `Could not place a crafting table for ${itemName}.`);
                    return false;
                }
                craftingTable = world.getNearestBlock(bot, 'crafting_table', craftingTableRange);
                if (!craftingTable) {
                    log(bot, `Could not find the crafting table placed for ${itemName}.`);
                    return false;
                }
                recipes = findRecipes(craftingTable);
                placedTable = true;
            }
            else {
                log(bot, `Crafting ${itemName} requires a crafting table, and you have none and none is nearby. Make one on the spot: craftRecipe 'crafting_table' (4 planks, no table needed) - then call craftRecipe '${itemName}' again: it places your table, crafts, and picks the table back up.`)
                return false;
            }
        }
        else {
            recipes = findRecipes(craftingTable);
        }
    }
    // From here on, a table we placed (from the bot's own inventory) must always be taken back - also when
    // crafting fails or throws. The bot carries its own crafting table, so it can craft anywhere.
    const reclaimTable = async () => {
        if (!placedTable) return;
        placedTable = false;
        try { await collectBlock(bot, 'crafting_table', 1); } catch {}
        if ((world.getInventoryCounts(bot)['crafting_table'] || 0) === 0 && craftingTable) {
            try {
                await breakBlockAt(bot, craftingTable.position.x, craftingTable.position.y, craftingTable.position.z);
                await pickupNearbyItems(bot);
            } catch {}
        }
    };
    try {
    if (!recipes || recipes.length === 0) {
        // Say what this version's recipes really need. The old wording came from a recipe table that lists
        // only oak_planks (and "any planks" recipes were reported as "oak_planks"), which sent the bot hunting
        // for oak logs while it carried spruce planks.
        let need = '';
        try {
            const { Recipe } = recipeLoader(bot.registry);
            const opts = [...new Set(Recipe.find(mc.getItemId(itemName), null).map(r =>
                Object.entries(mc.ingredientsFromPrismarineRecipe(r)).map(([n, c]) => `${Math.abs(c)} ${n}`).join(' + ')).filter(s => s && !/^0 /.test(s)))];
            if (opts.length) need = ' Recipes need: ' + (opts.length > 4 ? opts.slice(0, 3).join('  OR  ') + '  OR  another wood variant (e.g. any planks/logs of the same kind).' : opts.join('  OR  ') + '.');
        } catch {}
        log(bot, `You do not have the resources to craft a ${itemName}.${need || ` It requires: ${Object.entries(mc.getItemCraftingRecipes(itemName)[0][0]).map(([key, value]) => `${key}: ${value}`).join(', ')}.`}`);
        return false;
    }
    
    if (craftingTable && bot.entity.position.distanceTo(craftingTable.position) > 4) {
        if (!await goToNearestBlock(bot, 'crafting_table', 4, craftingTableRange)) {
            log(bot, `Could not get to the crafting table to craft ${itemName}.`);
            return false;
        }
    }

    console.log('crafting...');
    // An item can have several recipes, and the bot may hold enough for some of them more times than others.
    // Use the first recipe that can be made `num` times, or else the one that can be made the most times and
    // the others for the rest: sticks from oak planks and then birch planks.
    const inventory = world.getInventoryCounts(bot); //Items in the agents inventory
    const plan = mc.planCrafts(inventory, recipes.map(recipe => mc.ingredientsFromPrismarineRecipe(recipe)), num);
    for (const step of plan.crafts) {
        try { await bot.craft(recipes[step.recipe], step.num, craftingTable); }
        catch (error) {
            if (String(error?.message) === 'missing ingredient') {
                // Diagnose: bot.craft looks ingredients up in the inventory window; say exactly what it saw.
                const r = recipes[step.recipe];
                const nm = x => x == null ? '?' : `${mc.getItemName(x.id)}${x.metadata == null ? '' : '@' + x.metadata}${x.count ? 'x' + x.count : ''}`;
                const shape = r.inShape ? r.inShape.map(row => row.map(nm).join(',')).join(' / ') : '';
                const ing = r.ingredients ? r.ingredients.map(nm).join(',') : '';
                const inv = bot.inventory;
                console.warn(`[craft] ${itemName} x${step.num} failed: missing ingredient; recipe shape=[${shape}] ing=[${ing}] delta=[${(r.delta || []).map(nm).join(',')}]; counts=${JSON.stringify(world.getInventoryCounts(bot))}; selected=${inv?.selectedItem ? inv.selectedItem.name : 'none'}; invWindow=${inv ? `${inv.inventoryStart}..${inv.inventoryEnd} slots=${inv.slots?.length}` : 'none'}; slots: ${(inv?.slots || []).map((it, i) => it ? `${i}:${it.name}x${it.count}` : null).filter(Boolean).slice(0, 50).join(' ')}`);
            }
            throw error;
        }
    }
    if (plan.num < num) {
        const missing = plan.limitingResources.join(' and ');
        log(bot, `Not enough ${missing} to craft ${num}, crafted ${plan.num}. You now have ${world.getInventoryCounts(bot)[itemName]} ${itemName}.`);
    }
    else log(bot, `Successfully crafted ${itemName}, you now have ${world.getInventoryCounts(bot)[itemName]} ${itemName}.`);
    await reclaimTable();

    //Equip any armor the bot may have crafted.
    //There is probablly a more efficient method than checking the entire inventory but this is all mineflayer-armor-manager provides. :P
    // It is awaited so the next action doesn't start while the bot is still moving armor around. The craft
    // has already succeeded, so armor that fails to go on is only reported.
    try {
        await bot.armorManager.equipAll();
    } catch (err) {
        log(bot, `Could not put on armor: ${err.message}`);
    }

    return true;
    } finally { await reclaimTable(); }
}

export async function wait(bot, milliseconds) {
    assertActionOwner(bot);
    /**
     * Waits for the given number of milliseconds.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} milliseconds, the number of milliseconds to wait.
     * @returns {Promise<boolean>} true if the wait was successful, false otherwise.
     * @example
     * await skills.wait(bot, 1000);
     **/
    // setTimeout is disabled to prevent unawaited code, so this is a safe alternative that enables interrupts
    let timeLeft = milliseconds;
    let startTime = Date.now();
    
    while (timeLeft > 0) {
        if (bot.interrupt_code) return false;
        
        let waitTime = Math.min(2000, timeLeft);
        await new Promise(resolve => setTimeout(resolve, waitTime));
        
        let elapsed = Date.now() - startTime;
        timeLeft = milliseconds - elapsed;
    }
    return true;
}

export async function smeltItem(bot, itemName, num=1) {
    assertActionOwner(bot);
    /**
     * Puts 1 coal in furnace and smelts the given item name, waits until the furnace runs out of fuel or input items.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item name to smelt. Ores must contain "raw" like raw_iron.
     * @param {number} num, the number of items to smelt. Defaults to 1.
     * @returns {Promise<boolean>} true if the item was smelted, false otherwise. Fail
     * @example
     * await skills.smeltItem(bot, "raw_iron");
     * await skills.smeltItem(bot, "beef");
     **/

    if (!mc.isSmeltable(itemName)) {
        log(bot, `Cannot smelt ${itemName}. Hint: make sure you are smelting the 'raw' item.`);
        return false;
    }

    let placedFurnace = false;
    let furnaceBlock = undefined;
    const furnaceRange = 16;
    furnaceBlock = world.getNearestBlock(bot, 'furnace', furnaceRange);
    if (!furnaceBlock){
        // Try to place furnace
        let hasFurnace = world.getInventoryCounts(bot)['furnace'] > 0;
        if (hasFurnace) {
            // Without a spot, or with a furnace that didn't go down, there is nothing to smelt in.
            let pos = world.getNearestFreeSpace(bot, 1, furnaceRange);
            if (!pos) {
                log(bot, `Could not find a free space to place a furnace for ${itemName}.`);
                return false;
            }
            if (!await placeBlock(bot, 'furnace', pos.x, pos.y, pos.z)) {
                log(bot, `Could not place a furnace for ${itemName}.`);
                return false;
            }
            furnaceBlock = world.getNearestBlock(bot, 'furnace', furnaceRange);
            if (!furnaceBlock) {
                log(bot, `Could not find the furnace placed for ${itemName}.`);
                return false;
            }
            placedFurnace = true;
        }
    }
    if (!furnaceBlock){
        log(bot, `There is no furnace nearby and you have no furnace.`)
        return false;
    }
    if (bot.entity.position.distanceTo(furnaceBlock.position) > 4) {
        if (!await goToNearestBlock(bot, 'furnace', 4, furnaceRange)) {
            log(bot, `Could not get to the furnace to smelt ${itemName}.`);
            return false;
        }
    }
    bot.modes.pause('unstuck');
    await bot.lookAt(furnaceBlock.position);

    console.log('smelting...');
    const furnace = await bot.openFurnace(furnaceBlock);
    // check if the furnace is already smelting something
    let input_item = furnace.inputItem();
    if (input_item && input_item.type !== mc.getItemId(itemName) && input_item.count > 0) {
        // TODO: check if furnace is currently burning fuel. furnace.fuel is always null, I think there is a bug.
        // This only checks if the furnace has an input item, but it may not be smelting it and should be cleared.
        log(bot, `The furnace is currently smelting ${mc.getItemName(input_item.type)}.`);
        if (placedFurnace)
            await collectBlock(bot, 'furnace', 1);
        return false;
    }
    // check if the bot has enough items to smelt
    let inv_counts = world.getInventoryCounts(bot);
    if (!inv_counts[itemName] || inv_counts[itemName] < num) {
        log(bot, `You do not have enough ${itemName} to smelt.`);
        if (placedFurnace)
            await collectBlock(bot, 'furnace', 1);
        return false;
    }

    // fuel the furnace
    if (!furnace.fuelItem()) {
        let fuel = mc.getSmeltingFuel(bot, itemName);
        if (!fuel) {
            log(bot, `You have no fuel to smelt ${itemName}, you need coal, charcoal, or wood.`);
            if (placedFurnace)
                await collectBlock(bot, 'furnace', 1);
            return false;
        }
        log(bot, `Using ${fuel.name} as fuel.`);

        const put_fuel = Math.ceil(num / mc.getFuelSmeltOutput(fuel.name));

        // Count every stack, and when the fuel is the input itself, keep the items to smelt out of the fuel.
        const fuel_total = (world.getInventoryCounts(bot)[fuel.name] || 0) - (fuel.name === itemName ? num : 0);
        if (fuel_total < put_fuel) {
            log(bot, fuel.name === itemName
                ? `Not enough ${itemName}: smelting ${num} also needs ${put_fuel} more as fuel. Smelt fewer, or get coal/charcoal/planks as fuel.`
                : `You don't have enough ${fuel.name} to smelt ${num} ${itemName}; you need ${put_fuel}.`);
            if (placedFurnace)
                await collectBlock(bot, 'furnace', 1);
            return false;
        }
        await furnace.putFuel(fuel.type, null, put_fuel);
        log(bot, `Added ${put_fuel} ${mc.getItemName(fuel.type)} to furnace fuel.`);
        console.log(`Added ${put_fuel} ${mc.getItemName(fuel.type)} to furnace fuel.`)
    }
    // put the items in the furnace
    await furnace.putInput(mc.getItemId(itemName), null, num);
    // wait for the items to smelt
    let total = 0;
    let smelted_item = null;
    await new Promise(resolve => setTimeout(resolve, 200));
    let last_collected = Date.now();
    while (total < num) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        if (furnace.outputItem()) {
            smelted_item = await furnace.takeOutput();
            if (smelted_item) {
                total += smelted_item.count;
                last_collected = Date.now();
            }
        }
        if (Date.now() - last_collected > 11000) {
            break; // if nothing has been collected in 11 seconds, stop
        }
        if (bot.interrupt_code) {
            break;
        }
    }
    // take all remaining in input/fuel slots
    if (furnace.inputItem()) {
        await furnace.takeInput();
    }
    if (furnace.fuelItem()) {
        await furnace.takeFuel();
    }

    await bot.closeWindow(furnace);

    if (placedFurnace) {
        await collectBlock(bot, 'furnace', 1);
    }
    if (total === 0) {
        log(bot, `Failed to smelt ${itemName}.`);
        return false;
    }
    if (total < num) {
        log(bot, `Only smelted ${total} ${mc.getItemName(smelted_item.type)}.`);
        return false;
    }
    log(bot, `Successfully smelted ${itemName}, got ${total} ${mc.getItemName(smelted_item.type)}.`);
    return true;
}

export async function clearNearestFurnace(bot) {
    assertActionOwner(bot);
    /**
     * Clears the nearest furnace of all items.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true if the furnace was cleared, false otherwise.
     * @example
     * await skills.clearNearestFurnace(bot);
     **/
    let furnaceBlock = world.getNearestBlock(bot, 'furnace', 32);
    if (!furnaceBlock) {
        log(bot, `No furnace nearby to clear.`);
        return false;
    }
    if (bot.entity.position.distanceTo(furnaceBlock.position) > 4) {
        await goToNearestBlock(bot, 'furnace', 4, 32);
    }

    console.log('clearing furnace...');
    const furnace = await bot.openFurnace(furnaceBlock);
    console.log('opened furnace...')
    // take the items out of the furnace
    let smelted_item, intput_item, fuel_item;
    if (furnace.outputItem())
        smelted_item = await furnace.takeOutput();
    if (furnace.inputItem())
        intput_item = await furnace.takeInput();
    if (furnace.fuelItem())
        fuel_item = await furnace.takeFuel();
    console.log(smelted_item, intput_item, fuel_item)
    let smelted_name = smelted_item ? `${smelted_item.count} ${smelted_item.name}` : `0 smelted items`;
    let input_name = intput_item ? `${intput_item.count} ${intput_item.name}` : `0 input items`;
    let fuel_name = fuel_item ? `${fuel_item.count} ${fuel_item.name}` : `0 fuel items`;
    log(bot, `Cleared furnace, received ${smelted_name}, ${input_name}, and ${fuel_name}.`);
    return true;

}


export async function attackNearest(bot, mobType, kill=true) {
    assertActionOwner(bot);
    /**
     * Attack mob of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} mobType, the type of mob to attack.
     * @param {boolean} kill, whether or not to continue attacking until the mob is dead. Defaults to true.
     * @returns {Promise<boolean>} true if the mob was attacked, false if the mob type was not found.
     * @example
     * await skills.attackNearest(bot, "zombie", true);
     **/
    // Checked before anything is paused: a model that leaves the type out shouldn't turn off a reflex.
    if (typeof mobType !== 'string' || mobType.trim() === '') {
        log(bot, 'Please provide a mob type to attack.');
        return false;
    }
    bot.modes.pause('cowardice');
    if (mobType === 'drowned' || mobType === 'cod' || mobType === 'salmon' || mobType === 'tropical_fish' || mobType === 'squid')
        bot.modes.pause('self_preservation'); // so it can go underwater. TODO: have an drowning mode so we don't turn off all self_preservation
    const mob = world.getNearbyEntities(bot, 24).find(entity => entity.name === mobType);
    if (mob) {
        return await attackEntity(bot, mob, kill);
    }
    const near = [...new Set(world.getNearbyEntities(bot, 24).map(e => e.name))].slice(0, 10);
    log(bot, 'Could not find any ' + mobType + ' to attack.' +
        (near.length ? ` Entities nearby: ${near.join(', ')}. Do not retry ${mobType}.` : ' Nothing nearby - do not retry.'));
    return false;
}

export async function attackEntity(bot, entity, kill=true) {
    assertActionOwner(bot);
    /**
     * Attack mob of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Entity} entity, the entity to attack.
     * @returns {Promise<boolean>} true if the entity was attacked, false if interrupted, or if the bot lost
     *   sight of it before it saw it die
     * @example
     * await skills.attackEntity(bot, entity);
     **/

    // The base's animals (sheep, cows, pigs, chickens...) are livestock, not food: never kill them.
    if (mc.isHuntable(entity) && withinBaseBuffer(entity.position)) {
        log(bot, `Refused: ${entity.name} near the base is one of the base's animals - never kill animals at the base for food. Eat from the base farm, or hunt wild animals far from the base (20+ blocks past the base zone).`);
        return false;
    }
    let pos = entity.position;
    await equipHighestAttack(bot)

    if (!kill) {
        if (bot.entity.position.distanceTo(pos) > 5) {
            console.log('moving to mob...')
            await goToPosition(bot, pos.x, pos.y, pos.z);
        }
        console.log('attacking mob...')
        await bot.attack(entity);
    }
    else {
        // Whether the bot knows of the mob (null when it doesn't), and if so whether it is the live mob in view
        // (true) or a stand-in for one that just slipped out of view (false). By id: a provider may hand out a
        // stand-in.
        const inView = () => {
            const known = world.getNearbyEntities(bot, 24).find(e => e.id === entity.id);
            return known === undefined ? null : known === bot.entities[entity.id];
        };
        let seen = inView() === true;
        bot.pvp.attack(entity);
        for (let now = inView(); now !== null; now = inView()) {
            seen = now;
            await new Promise(resolve => setTimeout(resolve, 1000));
            if (bot.interrupt_code) {
                bot.pvp.stop();
                return false;
            }
        }
        // The fight ends here either way, so the bot doesn't go on chasing a mob it can't see.
        await bot.pvp.stop();
        const name = entity.username || entity.name; // a player by name, not as "player"
        // Killed: the server stopped tracking it while the bot was watching. Still tracked, or gone while out
        // of view (or out of range), it may well be alive.
        if (!seen || bot.entities[entity.id]) {
            log(bot, `Lost sight of ${name}; it may still be alive.`);
            return false;
        }
        log(bot, `Successfully killed ${name}.`);
        await pickupNearbyItems(bot);
        return true;
    }
}

// Eat in the middle of a fight: a golden apple when badly hurt, otherwise the best ordinary food, so that
// natural regeneration keeps running (it needs hunger 18+). Stops the pvp swing while eating (a swing
// cancels eating); the caller re-arms the weapon and attacks again.
async function combatEat(bot) {
    const h = bot.health ?? 20, f = bot.food ?? 20;
    if (h >= 14 && f >= 18) return false;
    const items = bot.inventory.items();
    let pick = null;
    if (h <= 10) pick = items.find(i => i.name === 'enchanted_golden_apple') || items.find(i => i.name === 'golden_apple') || null;
    if (!pick) {
        const banned = new Set(['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish', 'chicken']);
        const foods = items.filter(i => bot.registry.foodsByName?.[i.name] && !banned.has(i.name));
        foods.sort((a, b) => (bot.registry.foodsByName[b.name]?.foodPoints ?? 0) - (bot.registry.foodsByName[a.name]?.foodPoints ?? 0));
        pick = foods[0] || null;
    }
    if (!pick) return false;
    try { bot.pvp?.stop?.(); } catch {}
    try { return await consume(bot, pick.name); } catch { return false; }
}

// Who to hit first: archers shoot while you fight someone else, so they go down first.
const COMBAT_PRIORITY = { skeleton: 0, stray: 0, bogged: 0, pillager: 0, witch: 0, zombie: 1, husk: 1, drowned: 1, spider: 2, cave_spider: 2 };
function pickCombatTarget(bot, shouldFight, range) {
    const mobs = world.getNearbyEntities(bot, range).filter(e => shouldFight(e) && e.isValid !== false);
    if (!mobs.length) return null;
    const prio = e => COMBAT_PRIORITY[e.name] ?? 3;
    const rangePenalty = e => (prio(e) === 0 && e.position.distanceTo(bot.entity.position) > 10 ? 0.5 : 0);
    mobs.sort((a, b) => (prio(a) + rangePenalty(a)) - (prio(b) + rangePenalty(b)) || a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position));
    return mobs[0];
}

export async function defendSelf(bot, range=9) {
    assertActionOwner(bot);
    /**
     * Defend yourself from all nearby hostile mobs until there are no more.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} range, the range to look for mobs. Defaults to 8.
     * @returns {Promise<boolean>} true if the bot found any enemies and has killed them, false if no entities were found.
     * @example
     * await skills.defendSelf(bot);
     **/
    bot.modes.pause('self_defense');
    bot.modes.pause('cowardice');
    let attacked = false;
    const shouldFight = entity => mc.isHostile(entity) && entity.name !== 'creeper';
    // Shield in the off-hand and the best armor in the inventory put on (after a respawn or looting a chest the
    // bot used to fight bare until the model remembered to equip).
    try {
        const shield = bot.inventory.items().find(i => i.name === 'shield');
        if (shield) await bot.equip(shield, 'off-hand');
    } catch {}
    try { await bot.armorManager?.equipAll?.(); } catch {}
    // The custom-pvp plugin (@nxg-org/mineflayer-custom-pvp) does the sword work when it loaded: AABB reach,
    // critical-hit timing (hop), intelligent strafing, w-taps, shield handling and follow. Without it, fall back
    // to mineflayer-pvp with a simple hop/strafe.
    const useSword = !!(bot.swordpvp && bot.util && bot.tracker && bot.smoothLook);
    let strafeDir = 'left';
    const strafeTimer = useSword ? null : setInterval(() => {
        try {
            bot.setControlState(strafeDir, false);
            strafeDir = strafeDir === 'left' ? 'right' : 'left';
            if (bot.pathfinder.goal) bot.setControlState(strafeDir, true);
        } catch {}
    }, 600);
    const stopAll = () => {
        try { if (strafeTimer) clearInterval(strafeTimer); bot.setControlState('left', false); bot.setControlState('right', false); bot.setControlState('jump', false); } catch {}
        try { bot.swordpvp?.stop?.(); } catch {}
        try { bot.deactivateItem(); } catch {}
        try { bot.pvp.stop(); } catch {}
    };
    let enemy = pickCombatTarget(bot, shouldFight, range);
    try {
    while (enemy) {
        await combatEat(bot);
        await equipHighestAttack(bot);
        if (useSword) {
            try { await bot.swordpvp.attack(enemy); }
            catch (error) { console.warn('swordpvp failed, using pvp:', error.message); try { bot.pvp.attack(enemy); } catch {} }
        } else {
            const dist = bot.entity.position.distanceTo(enemy.position);
            try { if (dist > 3) bot.activateItem(true); else bot.deactivateItem(); } catch {}
            if (dist >= 4 && enemy.name !== 'phantom') {
                try {
                    bot.pathfinder.setMovements(new pf.Movements(bot));
                    await bot.pathfinder.goto(new pf.goals.GoalFollow(enemy, 3.5), true);
                } catch (err) {/* might error if entity dies, ignore */}
            }
            else if (dist <= 2) {
                try {
                    bot.pathfinder.setMovements(new pf.Movements(bot));
                    let inverted_goal = new pf.goals.GoalInvert(new pf.goals.GoalFollow(enemy, 2));
                    await bot.pathfinder.goto(inverted_goal, true);
                } catch (err) {/* might error if entity dies, ignore */}
            }
            else {
                try { bot.setControlState('jump', true); setTimeout(() => { try { bot.setControlState('jump', false); } catch {} }, 250); } catch {}
            }
            if (!bot.pathfinder.goal) { try { bot.setControlState(strafeDir, true); } catch {} }
            bot.pvp.attack(enemy);
        }
        attacked = true;
        await new Promise(resolve => setTimeout(resolve, 500));
        enemy = pickCombatTarget(bot, shouldFight, range);
        if (bot.interrupt_code) { stopAll(); return false; }
    }
    } finally { stopAll(); }
    if (attacked)
        log(bot, `Successfully defended self.`);
    else
        log(bot, `No enemies nearby to defend self from.`);
    return attacked;
}

export async function collectBlockResult(bot, blockType, num=1, exclude=null, options={}) {
    assertActionOwner(bot);
    const movements = new pf.Movements(bot);
    movements.dontCreateFlow = true;
    const searchRange = options.range || 64;
    const result = await collectBlocks(bot, mc.normalizeMinecraftName(blockType), num, {
        find: predicate => world.getNearestBlocksWhere(bot, block => predicate(block) &&
            (!options.within || options.within(block.position)) &&
            (!block.position || movements.safeToBreak(block) || block.name === 'obsidian'), searchRange, 128)
            .filter(block => predicate(block) && (!options.within || options.within(block.position)) && (movements.safeToBreak(block) || block.name === 'obsidian')),
        // A plant's drops land where the bot can walk. Digging for them would dig through the farmland and the
        // young crops beside it, so only a solid block's drops may be dug for.
        pickup: target => pickupNearbyItems(bot, target?.boundingBox !== 'empty'),
        afterBreak: () => autoLight(bot),
        liquid: block => useToolOnBlock(bot, 'bucket', block), exclude,
        stopWhen: options.stopWhen,
    });
    // Unripe crops in the protected base are filtered out before collectBlocks sees them, so say why.
    if (/No reachable/.test(result.text) && world.getNearestBlocksWhere(bot, b => b.name === mc.normalizeMinecraftName(blockType) && isUnripeCrop(b), 32, 1).length)
        result.text = result.text.replace(/No reachable \S+ found nearby\./, `The ${blockType} nearby is not fully grown yet and cannot be harvested now; get food elsewhere (animals, base chests) and come back later.`);
    log(bot, result.text);
    return result;
}

export async function collectBlock(bot, blockType, num=1, exclude=null) {
    assertActionOwner(bot);
    /**
     * Collect nearby blocks with the correct tool and pick up their drops.
     * @param {MinecraftBot} bot, reference to the Minecraft bot.
     * @param {string} blockType, block type to collect.
     * @param {number} num, number of blocks to collect. Defaults to 1.
     * @param {list} exclude, optional positions to exclude.
     * @returns {Promise<boolean>} true when at least partial progress was made.
     * @example
     * await skills.collectBlock(bot, "oak_log", 3);
     **/
    const result = await collectBlockResult(bot, blockType, num, exclude);
    return result.status === 'ok' || result.status === 'partial';
}


// The goal for fetching a dropped item: be close enough to pick it up, not in the item's own cell.
//
// A player picks an item up from about a block away. The pickup box is the player's own, one block wider on
// each side and half a block taller and deeper. So any cell in the 3 by 3 columns round the item will do, at
// the item's own height or one block below it: one below covers an item at rest on the lip of the hole its ore
// left. One block above it will not do, since the box reaches only half a block under the feet, so an item in
// a pit beside the bot still means stepping down into the pit. Two blocks below it will do for an item lying on
// a full block: the box reaches half a block over the bot's head, so an item on top of a wall two blocks high
// is picked up from the wall's foot.
//
// GoalFollow keeps track of the item if it slides, and plans again once it has moved more than a block.
const OVER_HEAD = 2.2;   // how far over the bot's feet an item may lie and be picked up: a little under the box's top
class GoalPickUp extends pf.goals.GoalFollow {
    constructor(item, previousApproach, inLiquid = () => false) {
        super(item, 1);
        this.previousApproach = previousApproach;
        this.inLiquid = inLiquid;
    }

    isEnd(node) {
        // Once an approach stalls, try a different column around the drop.
        if (node.x === this.previousApproach?.x && node.z === this.previousApproach?.z) return false;
        if (Math.abs(this.x - node.x) > 1 || Math.abs(this.z - node.z) > 1) return false;
        const below = this.y - node.y; // how far the bot's feet are under the item's cell
        // An item lying on a block lower than a full one (farmland, a slab, a path) is in the cell under the
        // feet of a bot standing beside it, and still within reach: the pickup box goes half a block below the
        // feet.
        const atTheFeet = below === -1 && node.y - this.entity.position.y <= 0.5;
        const overHead = below === 2 && this.entity.position.y - node.y <= OVER_HEAD;
        if (below !== 0 && below !== 1 && !atTheFeet && !overHead) return false;
        // Standing in water ends the walk only for an item that is in water itself: one lying beside the water
        // is fetched from the bank.
        return !this.inLiquid(node) || this.inLiquid(this.entity.position.floored());
    }
}

// Walks the last half step to an item the bot stands next to but can't quite reach.
//
// "Next to" is counted in whole cells, but neither the bot nor the item has to be in the middle of its cell. An
// item that slid to the back of a notch in a wall can sit just out of reach of a bot stopped at the near edge of
// the cell beside it. A player walks on into the wall; so does the bot, for a moment, looking at the item.
// It sneaks while it does, which keeps it from stepping off an edge, and a wall simply stops it.
async function stepToward(bot, item, maxMs = 800) {
    await bot.lookAt(item.position.offset(0, 0.1, 0), true);
    bot.setControlState('sneak', true);
    bot.setControlState('forward', true);
    try {
        const until = Date.now() + maxMs;
        while (Date.now() < until && bot.entities[item.id] && !bot.interrupt_code) {
            const dx = item.position.x - bot.entity.position.x, dz = item.position.z - bot.entity.position.z;
            if (dx * dx + dz * dz < 0.25) break; // on top of it: nowhere further to go
            await new Promise(resolve => setTimeout(resolve, 50));
        }
    } finally {
        bot.setControlState('forward', false);
        bot.setControlState('sneak', false);
    }
}

// What a step taken in water adds to the cost of a pick-up walk, in steps on dry ground.
const WADING_COST = 4;

export async function pickupNearbyItems(bot, allowDig=false) {
    assertActionOwner(bot);
    /**
     * Pick up nearby dropped items with bounded navigation and cancellation.
     * @param {MinecraftBot} bot, reference to the Minecraft bot.
     * @param {boolean} allowDig, allow digging or placing blocks to reach an item that walking can't get close to. Defaults to false.
     * @returns {Promise<boolean>} whether any item pickup was attempted.
     * @example
     * await skills.pickupNearbyItems(bot);
     **/
    const previous = bot.pathfinder.movements;
    // The first try for each item only walks: no digging, no placing. Most drops lie within a step or two,
    // and changing the world to fetch one (a block placed to climb onto a ledge, a hole dug under it) is
    // work nobody asked for. The second try may dig and place, and only when the caller allows it.
    const walking = new pf.Movements(bot);
    walking.canDig = false;
    walking.scafoldingBlocks = [];
    walking.allow1by1towers = false;
    walking.placeCost = Number.isFinite(Number(settings.place_cost)) ? Number(settings.place_cost) : 40;
    const digging = new pf.Movements(bot);
    digging.canDig = true;
    digging.allow1by1towers = false;
    digging.placeCost = walking.placeCost;
    digging.digCost = Number.isFinite(Number(settings.dig_cost)) ? Number(settings.dig_cost) : 10;
    // Each step taken in water costs a pick-up walk a few steps on dry ground, so it goes round a pond to an
    // item on the far bank, and still swims to one out in the water.
    walking.liquidCost = WADING_COST;
    digging.liquidCost = WADING_COST;
    const inLiquid = cell => Boolean(bot.pathfinder.movements?.getBlock?.(cell, 0, 0, 0)?.liquid);
    let pickedUp = 0;
    const restore = () => { if (previous) bot.pathfinder.setMovements(previous); };
    const unregister = onActionCleanup(bot, restore);
    try {
        // The block update can arrive before the drop entity; do not leave immediately.
        await new Promise(resolve => setTimeout(resolve, 350));
        const deadline = Date.now() + 7000;
        const attempts = new Map();
        const approaches = new Map();
        while (Date.now() < deadline && !bot.interrupt_code) {
            assertActionOwner(bot);
            const nearest = world.getNearestEntityWhere(bot, entity => entity.name === 'item' &&
                (attempts.get(entity.id) || 0) < 2, 8);
            if (!nearest) break;
            const tries = attempts.get(nearest.id) || 0;
            attempts.set(nearest.id, tries + 1);
            bot.pathfinder.setMovements(tries > 0 && allowDig ? digging : walking);
            try {
                await cancellable(bot, () => bot.pathfinder.goto(new GoalPickUp(nearest, approaches.get(nearest.id), inLiquid)),
                    3000, () => bot.pathfinder.setGoal(null));
                await new Promise(resolve => setTimeout(resolve, 400));
                if (bot.entities[nearest.id]) {
                    approaches.set(nearest.id, bot.entity.position.floored());
                    await stepToward(bot, nearest);
                    await new Promise(resolve => setTimeout(resolve, 250));
                }
                if (!bot.entities[nearest.id]) pickedUp++;
            } catch (error) {
                if (bot.interrupt_code) break;
            }
        }
    } finally {
        unregister();
        if (!actionContext(bot)?.signal.aborted) restore();
    }
    log(bot, `Picked up ${pickedUp} item entities.`);
    return true;
}


export async function breakBlockAt(bot, x, y, z, { noHand = false } = {}) {
    assertActionOwner(bot);
    /**
     * Break the block at the given position. Will use the bot's equipped item.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} x, the x coordinate of the block to break.
     * @param {number} y, the y coordinate of the block to break.
     * @param {number} z, the z coordinate of the block to break.
     * @returns {Promise<boolean>} true if the block was broken, false otherwise.
     * @example
     * let position = world.getPosition(bot);
     * await skills.breakBlockAt(bot, position.x, position.y - 1, position.x);
     **/
    if (x == null || y == null || z == null) throw new Error('Invalid position to break block at.');
    let block = bot.blockAt(Vec3(x, y, z));
    if (block.name !== 'air' && block.name !== 'water' && block.name !== 'lava') {
        if (bot.modes.isOn('cheat')) {
            if (useDelay) { await new Promise(resolve => setTimeout(resolve, blockPlaceDelay)); }
            let msg = '/setblock ' + Math.floor(x) + ' ' + Math.floor(y) + ' ' + Math.floor(z) + ' air';
            bot.chat(msg);
            log(bot, `Used /setblock to break block at ${x}, ${y}, ${z}.`);
            return true;
        }

        if (bot.entity.position.distanceTo(block.position) > 4.5) {
            let pos = block.position;
            let movements = new pf.Movements(bot);
            movements.canPlaceOn = false;
            movements.allow1by1towers = false;
            bot.pathfinder.setMovements(movements);
            await goToGoal(bot, new pf.goals.GoalNear(pos.x, pos.y, pos.z, 4));
        }
        if (bot.game.gameMode !== 'creative') {
            await bot.tool.equipForBlock(block);
            const itemId = bot.heldItem ? bot.heldItem.type : null
            if (!block.canHarvest(itemId)) {
                // No proper tool: a player can still punch most blocks out by hand - slowly, and they drop
                // nothing. Worth it to escape or clear a spot; not worth it for obsidian-class blocks
                // (minutes by hand) or bulk digging (bulk callers pass noHand).
                const handMs = bot.digTime(block);
                if (noHand || !(handMs <= 20000)) {
                    log(bot, `Don't have right tools to break ${block.name}.`);
                    return false;
                }
                log(bot, `No right tool for ${block.name} - breaking by hand (slow, drops nothing).`);
            }
        }
        await bot.dig(block, true);
        log(bot, `Broke ${block.name} at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);
    }
    else {
        log(bot, `Skipping block at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)} because it is ${block.name}.`);
        return false;
    }
    return true;
}


// A torch, sign, banner, head or coral fan placed against a wall becomes its
// wall variant: oak_sign -> oak_wall_sign, soul_torch -> soul_wall_torch,
// oak_hanging_sign -> oak_wall_hanging_sign, tube_coral_fan -> tube_coral_wall_fan.
const wallVariant = name => name?.replace(/(^|_)(torch|hanging_sign|sign|banner|skull|head|fan)$/, '$1wall_$2');

export const placementMatches = (actual, expected) => actual === expected ||
    (actual === 'grass_block' && expected === 'dirt') ||
    (actual != null && actual !== expected && actual === wallVariant(expected));

export async function placeBlock(bot, blockType, x, y, z, placeOn='bottom', dontCheat=false, desiredProperties={}) {
    assertActionOwner(bot);
    /**
     * Place the given block type at the given position. It will build off from any adjacent blocks. Will fail if there is a block in the way or nothing to build off of.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} blockType, the type of block to place, which can be a block or item name.
     * @param {number} x, the x coordinate of the block to place.
     * @param {number} y, the y coordinate of the block to place.
     * @param {number} z, the z coordinate of the block to place.
     * @param {string} placeOn, the preferred side of the block to place on. Can be 'top', 'bottom', 'north', 'south', 'east', 'west', or 'side'. Defaults to bottom. Will place on first available side if not possible.
     * @param {boolean} dontCheat, overrides cheat mode to place the block normally. Defaults to false.
     * @returns {Promise<boolean>} true if the block was placed, false otherwise.
     * @example
     * let p = world.getPosition(bot);
     * await skills.placeBlock(bot, "oak_log", p.x + 2, p.y, p.x);
     * await skills.placeBlock(bot, "torch", p.x + 1, p.y, p.x, 'side');
     **/
    blockType = mc.normalizeMinecraftName(blockType);
    const target_dest = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));

    if (blockType === 'air') {
        log(bot, `Placing air (removing block) at ${target_dest}.`);
        return await breakBlockAt(bot, x, y, z);
    }

    if (bot.modes.isOn('cheat') && !dontCheat) {
        // The inventory holds redstone; /setblock places redstone_wire.
        if (bot.restrict_to_inventory) {
            let block = bot.inventory.findInventoryItem(mc.placingItemName(blockType));
            if (!block) {
                log(bot, `Cannot place ${blockType}, you are restricted to your current inventory.`);
                return false;
            }
        }
        blockType = mc.placedBlockName(blockType);

        // invert the facing direction
        let face = placeOn === 'north' ? 'south' : placeOn === 'south' ? 'north' : placeOn === 'east' ? 'west' : 'east';
        if (blockType.includes('torch') && placeOn !== 'bottom') {
            // insert wall_ before torch
            blockType = blockType.replace('torch', 'wall_torch');
            if (placeOn !== 'side' && placeOn !== 'top') {
                blockType += `[facing=${face}]`;
            }
        }
        if (blockType.includes('button') || blockType === 'lever') {
            if (placeOn === 'top') {
                blockType += `[face=ceiling]`;
            }
            else if (placeOn === 'bottom') {
                blockType += `[face=floor]`;
            }
            else {
                blockType += `[facing=${face}]`;
            }
        }
        if (blockType === 'ladder' || blockType === 'repeater' || blockType === 'comparator') {
            blockType += `[facing=${face}]`;
        }
        if (blockType.includes('stairs')) {
            blockType += `[facing=${face}]`;
        }
        if (useDelay) { await new Promise(resolve => setTimeout(resolve, blockPlaceDelay)); }
        let msg = '/setblock ' + Math.floor(x) + ' ' + Math.floor(y) + ' ' + Math.floor(z) + ' ' + blockType;
        bot.chat(msg);
        if (blockType.endsWith('_door')) {
            if (useDelay) { await new Promise(resolve => setTimeout(resolve, blockPlaceDelay)); }
            bot.chat('/setblock ' + Math.floor(x) + ' ' + Math.floor(y+1) + ' ' + Math.floor(z) + ' ' + blockType + '[half=upper]');
        }
        if (blockType.endsWith('_bed')) {
            if (useDelay) { await new Promise(resolve => setTimeout(resolve, blockPlaceDelay)); }
            bot.chat('/setblock ' + Math.floor(x) + ' ' + Math.floor(y) + ' ' + Math.floor(z-1) + ' ' + blockType + '[part=head]');
        }
        log(bot, `Used /setblock to place ${blockType} at ${target_dest}.`);
        return true;
    }

    const targetBlock = bot.blockAt(target_dest);
    if (!targetBlock) {
        log(bot, `Cannot place ${blockType} at ${target_dest}: area is not loaded.`);
        return false;
    }
    // Placement describes the desired world state. An existing matching block
    // satisfies it without another item, click, or model recovery attempt.
    const desiredMatches = block => placementMatches(block?.name, blockType) && Object.entries(desiredProperties).every(([key, value]) => String(block.getProperties?.()[key]) === value);
    if (desiredMatches(targetBlock)) {
        log(bot, `${blockType} is already in place at ${target_dest}. No placement needed.`);
        return true;
    }

    let item_name = mc.placingItemName(blockType);
    let block_item = bot.inventory.findInventoryItem(item_name);
    if (!block_item && bot.game.gameMode === 'creative' && !bot.restrict_to_inventory) {
        await bot.creative.setInventorySlot(36, mc.makeItem(item_name, 1)); // 36 is first hotbar slot
        block_item = bot.inventory.findInventoryItem(item_name);
    }
    if (!block_item) {
        log(bot, `Don't have any ${item_name} to place.`);
        return false;
    }

    const empty_blocks = ['air', 'water', 'lava', 'grass', 'short_grass', 'tall_grass', 'snow', 'dead_bush', 'fern'];
    if (Object.keys(desiredProperties).length && blockType.endsWith('_stairs')) {
        const candidates = [new Vec3(0,-1,0), new Vec3(0,1,0), new Vec3(1,0,0), new Vec3(-1,0,0), new Vec3(0,0,1), new Vec3(0,0,-1)];
        const supported = candidates.some(d => {
            if (desiredProperties.half === 'top' && d.y < 0) return false;
            if (desiredProperties.half === 'bottom' && d.y > 0) return false;
            const block = bot.blockAt(target_dest.plus(d));
            return block && !empty_blocks.includes(block.name);
        });
        if (!supported) {
            log(bot, `Cannot place requested stair half at ${target_dest}: no suitable support block.`);
            return false;
        }
    }
    if (!empty_blocks.includes(targetBlock.name)) {
        log(bot, `${targetBlock.name} in the way at ${targetBlock.position}.`);
        const removed = await breakBlockAt(bot, x, y, z);
        if (!removed) {
            log(bot, `Cannot place ${blockType} at ${targetBlock.position}: block in the way.`);
            return false;
        }
        await new Promise(resolve => setTimeout(resolve, 200)); // wait for block to break
    }
    // get the buildoffblock and facevec based on whichever adjacent block is not empty
    let buildOffBlock = null;
    let faceVec = null;
    const dir_map = {
        'top': Vec3(0, 1, 0),
        'bottom': Vec3(0, -1, 0),
        'north': Vec3(0, 0, -1),
        'south': Vec3(0, 0, 1),
        'east': Vec3(1, 0, 0),
        'west': Vec3(-1, 0, 0),
    }
    let dirs = [];
    if (placeOn === 'side') {
        dirs.push(dir_map['north'], dir_map['south'], dir_map['east'], dir_map['west']);
    }
    else if (dir_map[placeOn] !== undefined) {
        dirs.push(dir_map[placeOn]);
    }
    else {
        dirs.push(dir_map['bottom']);
        log(bot, `Unknown placeOn value "${placeOn}". Defaulting to bottom.`);
    }
    const preferredDirs = new Set(dirs);
    dirs.push(...Object.values(dir_map).filter(d => !dirs.includes(d)));
    // A torch stands on a floor or hangs on a wall, never under a ceiling.
    if (item_name.endsWith('torch')) dirs = dirs.filter(d => d.y !== 1);

    // Favor the requested face first. Within each group of faces, use plain supports before clickable ones.
    let clickableSide = null;
    for (const d of dirs) {
        if (desiredProperties.half === 'top' && d.y < 0) continue;
        if (desiredProperties.half === 'bottom' && d.y > 0) continue;
        if (clickableSide && !preferredDirs.has(d) && clickableSide.preferred) break;
        const block = bot.blockAt(target_dest.plus(d));
        if (!block || empty_blocks.includes(block.name)) continue;
        const side = { buildOffBlock: block, faceVec: new Vec3(-d.x, -d.y, -d.z) }; // invert
        if (!mc.actsWhenClicked(block.name)) {
            ({ buildOffBlock, faceVec } = side);
            break;
        }
        clickableSide ??= { ...side, preferred: preferredDirs.has(d) };
    }
    if (!buildOffBlock && clickableSide) ({ buildOffBlock, faceVec } = clickableSide);
    if (!buildOffBlock) {
        log(bot, `Cannot place ${blockType} at ${targetBlock.position}: nothing to place on.`);
        return false;
    }

    const pos = bot.entity.position;
    const pos_above = pos.plus(Vec3(0,1,0));
    const dont_move_for = ['torch', 'redstone_torch', 'redstone', 'lever', 'button', 'rail', 'detector_rail', 
        'powered_rail', 'activator_rail', 'tripwire_hook', 'tripwire', 'water_bucket', 'string'];
    if (!dont_move_for.includes(item_name) && (pos.distanceTo(targetBlock.position) < 1.1 || pos_above.distanceTo(targetBlock.position) < 1.1)) {
        // too close
        let goal = new pf.goals.GoalNear(targetBlock.position.x, targetBlock.position.y, targetBlock.position.z, 2);
        let inverted_goal = new pf.goals.GoalInvert(goal);
        bot.pathfinder.setMovements(new pf.Movements(bot));
        // With no way to step back, the block can't go in: say so like any other placement that can't be
        // made. A stop during the walk still stops the skill.
        try {
            await bot.pathfinder.goto(inverted_goal);
        } catch (err) {
            assertActionOwner(bot);
            log(bot, `Cannot place ${blockType} at ${targetBlock.position}: could not step back from the spot (${err.message}).`);
            return false;
        }
    }
    if (bot.entity.position.distanceTo(targetBlock.position) > 4.5) {
        // too far
        let pos = targetBlock.position;
        let movements = new pf.Movements(bot);
        bot.pathfinder.setMovements(movements);
        await goToGoal(bot, new pf.goals.GoalNear(pos.x, pos.y, pos.z, 4));
    }

    // will throw error if an entity is in the way, and sometimes even if the block was placed
    try {
        if (item_name.includes('bucket')) {
            if (!await useToolOnBlock(bot, item_name, buildOffBlock)) return false;
            log(bot, `Placed ${blockType} at ${target_dest}.`);
            return true;
        }
        else {
            await bot.equip(block_item, 'hand');
            const explicitStairs = Object.keys(desiredProperties).length && item_name.endsWith('_stairs');
            if (explicitStairs) {
                assertActionOwner(bot);
                const yaw = {north: 0, south: Math.PI, east: -Math.PI / 2, west: Math.PI / 2}[desiredProperties.facing];
                // Wait for the server-bound rotation before the placement packet.
                if (yaw !== undefined) await bot.look(yaw, 0, false);
                else await bot.lookAt(buildOffBlock.position.offset(0.5, 0.5, 0.5));
            } else await bot.lookAt(buildOffBlock.position.offset(0.5, 0.5, 0.5));
            // A click on a chest, a table, a door or a bed uses it rather than building off it, so the bot
            // sneaks for that click, as a player would. The sneak it had before is put back after: a bot
            // may be sneaking for a reason of its own.
            const wasSneaking = Boolean(bot.getControlState?.('sneak'));
            const sneak = !wasSneaking && mc.actsWhenClicked(buildOffBlock.name);
            try {
                if (sneak) {
                    bot.setControlState('sneak', true);
                    // The sneak reaches the server with the next tick; the click must come after it.
                    if (bot.waitForTicks) await bot.waitForTicks(1);
                    else await new Promise(resolve => setTimeout(resolve, 50));
                }
                assertActionOwner(bot);
                // Mineflayer's public placeBlock takes no options. Its internal
                // _placeBlockWithOptions is the only way to aim the click at the top
                // or bottom of the face (half) without turning the bot back toward the
                // block, which would undo the facing set above (forceLook: 'ignore').
                if (explicitStairs)
                    await bot._placeBlockWithOptions(buildOffBlock, faceVec, {forceLook:'ignore', half:desiredProperties.half, swingArm:'right'});
                else await bot.placeBlock(buildOffBlock, faceVec);
            } finally {
                if (sneak) bot.setControlState('sneak', false);
            }
            log(bot, `Placed ${blockType} at ${target_dest}.`);
            await new Promise(resolve => setTimeout(resolve, 200));
            return true;
        }
    } catch (err) {
        assertActionOwner(bot);
        if (desiredMatches(bot.blockAt(target_dest))) {
            log(bot, `Confirmed ${blockType} at ${target_dest} after placement feedback: ${err.message}.`);
            return true;
        }
        log(bot, `Failed to place ${blockType} at ${target_dest}: ${err.message}`);
        return false;
    }
}

export async function equip(bot, itemName) {
    assertActionOwner(bot);
    /**
     * Equip the given item to the proper body part, like tools or armor.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item or block name to equip.
     * @returns {Promise<boolean>} true if the item was equipped, false otherwise.
     * @example
     * await skills.equip(bot, "iron_pickaxe");
     **/
    if (itemName === 'hand') {
        await bot.unequip('hand');
        log(bot, `Unequipped hand.`);
        return true;
    }
    let item = bot.inventory.slots.find(slot => slot && slot.name === itemName);
    if (!item) {
        if (bot.game.gameMode === "creative") {
            await bot.creative.setInventorySlot(36, mc.makeItem(itemName, 1));
            item = bot.inventory.findInventoryItem(itemName);
        }
        else {
            log(bot, `You do not have any ${itemName} to equip.`);
            return false;
        }
    }
    if (itemName.includes('leggings')) {
        await bot.equip(item, 'legs');
    }
    else if (itemName.includes('boots')) {
        await bot.equip(item, 'feet');
    }
    else if (itemName.includes('helmet')) {
        await bot.equip(item, 'head');
    }
    else if (itemName.includes('chestplate') || itemName.includes('elytra')) {
        await bot.equip(item, 'torso');
    }
    else if (itemName.includes('shield')) {
        await bot.equip(item, 'off-hand');
    }
    else {
        await bot.equip(item, 'hand');
    }
    log(bot, `Equipped ${itemName}.`);
    return true;
}

// Worn armor and the off-hand item are not in the normal inventory. Giving or dropping one of them means
// taking it off first.
const WORN_SLOTS = { 5: 'head', 6: 'torso', 7: 'legs', 8: 'feet', 45: 'off-hand' };
async function takeOffIfWorn(bot, itemName) {
    for (const [slot, destination] of Object.entries(WORN_SLOTS)) {
        if (bot.inventory.slots[slot]?.name === itemName) {
            await bot.unequip(destination);
            log(bot, `Took off ${itemName} (${destination}).`);
            return true;
        }
    }
    return false;
}

export async function discard(bot, itemName, num=-1) {
    assertActionOwner(bot);
    /**
     * Discard the given item.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item or block name to discard.
     * @param {number} num, the number of items to discard. Defaults to -1, which discards all items.
     * @returns {Promise<boolean>} true if the item was discarded, false otherwise.
     * @example
     * await skills.discard(bot, "oak_log");
     **/
    let discarded = 0;
    if (!bot.inventory.findInventoryItem(itemName)) await takeOffIfWorn(bot, itemName);
    while (true) {
        let item = bot.inventory.findInventoryItem(itemName);
        if (!item) {
            break;
        }
        let to_discard = num === -1 ? item.count : Math.min(num - discarded, item.count);
        await bot.toss(item.type, null, to_discard);
        discarded += to_discard;
        if (num !== -1 && discarded >= num) {
            break;
        }
    }
    if (discarded === 0) {
        log(bot, `You do not have any ${itemName} to discard.`);
        return false;
    }
    log(bot, `Discarded ${discarded} ${itemName}.`);
    return true;
}

// The containers the chest skills use: chests, trapped chests and barrels all hold 27 stacks and open the same
// way. Only chests were searched for, so a bot standing by a barrel said there was no chest nearby.
const CHEST_BLOCKS = ['chest', 'trapped_chest', 'barrel'];
// Remember what a chest holds, so banked materials (for the bridge, say) are known to be in the chest and not
// gathered all over again. Shown to the bot as <chests>.
function recordChest(bot, chest, container) {
    try {
        const counts = {};
        for (const it of container.containerItems()) counts[it.name] = (counts[it.name] || 0) + it.count;
        bot._agentRef?.agent?.memory_bank?.rememberChest?.(chest.position, counts);
    } catch {}
}

function nearestChest(bot) {
    return world.getNearestBlocks(bot, CHEST_BLOCKS, 32, 1)[0] ?? null;
}

// Open the nearest chests/barrels (within `range`, at most `max`) once and record what they hold in the chest
// memory. The memory is only as fresh as the last view/take/put: the owners also put things in the base chests,
// and the bot had been deciding from stale lists (e.g. "no iron gear in the chest" when the chest had changed).
export async function refreshNearbyChests(bot, { range = 32, max = 4 } = {}) {
    assertActionOwner(bot);
    const chests = world.getNearestBlocks(bot, CHEST_BLOCKS, range, max);
    const seen = [];
    for (const chest of chests) {
        if (bot.interrupt_code) break;
        try {
            if (bot.entity.position.distanceTo(chest.position) > 3) {
                if (!await goToPosition(bot, chest.position.x, chest.position.y, chest.position.z, 2)) continue;
            }
            const container = await bot.openContainer(chest);
            recordChest(bot, chest, container);
            const counts = {};
            for (const it of container.containerItems()) counts[it.name] = (counts[it.name] || 0) + it.count;
            seen.push({ pos: chest.position, items: counts });
            await container.close();
        } catch (error) { if (bot.interrupt_code || /interrupt|cancel/i.test(String(error?.message))) break; }
    }
    return seen;
}

export async function putInChest(bot, itemName, num=-1) {
    assertActionOwner(bot);
    /**
     * Put the given item in the nearest chest.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item or block name to put in the chest.
     * @param {number} num, the number of items to put in the chest. Defaults to -1, which puts all items.
     * @returns {Promise<boolean>} true if the item was put in the chest, false otherwise.
     * @example
     * await skills.putInChest(bot, "oak_log");
     **/
    // Try the nearby chests in turn: when the nearest one is full ("destination full" - the base chests held
    // ~1600 cobblestone and refused more) the item goes into the next chest or barrel within 32 blocks.
    const chests = world.getNearestBlocks(bot, CHEST_BLOCKS, 32, 6);
    if (!chests.length) {
        log(bot, `Could not find a chest or barrel nearby.`);
        return false;
    }
    let item = bot.inventory.findInventoryItem(itemName);
    if (!item) {
        log(bot, `You do not have any ${itemName} to put in the chest.`);
        return false;
    }
    let to_put = num === -1 ? item.count : Math.min(num, item.count);
    for (const chest of chests) {
        assertActionOwner(bot);
        await goToPosition(bot, chest.position.x, chest.position.y, chest.position.z, 2);
        const chestContainer = await bot.openContainer(chest);
        try {
            await chestContainer.deposit(item.type, null, to_put);
            recordChest(bot, chest, chestContainer);
            await chestContainer.close();
            log(bot, `Successfully put ${to_put} ${itemName} in the chest at (${chest.position.x}, ${chest.position.y}, ${chest.position.z}).`);
            return true;
        } catch (error) {
            await chestContainer.close().catch(() => {});
            if (!/full|destination|space|room/i.test(String(error?.message))) throw error;
        }
    }
    log(bot, `All ${chests.length} nearby chests are full - could not store ${to_put} ${itemName}. Place a new chest or barrel (or clear space in one) and store it there.`);
    return false;
}

export async function takeFromChest(bot, itemName, num=-1) {
    assertActionOwner(bot);
    /**
     * Take the given item from the nearest chest, potentially from multiple slots.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item or block name to take from the chest.
     * @param {number} num, the number of items to take from the chest. Defaults to -1, which takes all items.
     * @returns {Promise<boolean>} true if the item was taken from the chest, false otherwise.
     * @example
     * await skills.takeFromChest(bot, "oak_log");
     * **/
    // Several chests sit around the base: look through the nearest ones until one actually holds the item
    // (the nearest chest was wrong about what the bot needed - taking "spruce_log" from a chest without any).
    const chests = world.getNearestBlocks(bot, CHEST_BLOCKS, 32, 6);
    if (!chests.length) {
        log(bot, `Could not find a chest or barrel nearby.`);
        return false;
    }
    let totalTaken = 0;
    let wanted = num;
    let looked = 0;
    for (const chest of chests) {
        if (bot.interrupt_code) break;
        assertActionOwner(bot);
        await goToPosition(bot, chest.position.x, chest.position.y, chest.position.z, 2);
        const chestContainer = await bot.openContainer(chest);
        looked++;
        const matchingItems = chestContainer.containerItems().filter(item => item.name === itemName);
        if (matchingItems.length === 0) { await chestContainer.close(); continue; }
        const totalAvailable = matchingItems.reduce((sum, item) => sum + item.count, 0);
        let remaining = wanted === -1 ? totalAvailable : Math.min(wanted, totalAvailable);
        let takenHere = 0;
        for (const item of matchingItems) {
            if (remaining <= 0) break;
            const toTakeFromSlot = Math.min(remaining, item.count);
            await chestContainer.withdraw(item.type, null, toTakeFromSlot);
            takenHere += toTakeFromSlot;
            totalTaken += toTakeFromSlot;
            remaining -= toTakeFromSlot;
        }
        recordChest(bot, chest, chestContainer);
        await chestContainer.close();
        if (wanted !== -1) wanted -= takenHere;
        if (wanted <= 0) break;
    }
    if (totalTaken === 0) {
        log(bot, `Could not find any ${itemName} in the ${looked} nearby chest${looked > 1 ? 's' : ''}.`);
        return false;
    }
    log(bot, `Successfully took ${totalTaken} ${itemName} from the chest.`);
    return totalTaken > 0;
}

export async function viewChest(bot) {
    assertActionOwner(bot);
    /**
     * View the contents of the nearest chest.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true if the chest was viewed, false otherwise.
     * @example
     * await skills.viewChest(bot);
     * **/
    let chest = nearestChest(bot);
    if (!chest) {
        log(bot, `Could not find a chest or barrel nearby.`);
        return false;
    }
    await goToPosition(bot, chest.position.x, chest.position.y, chest.position.z, 2);
    const chestContainer = await bot.openContainer(chest);
    recordChest(bot, chest, chestContainer);
    let items = chestContainer.containerItems();
    if (items.length === 0) {
        log(bot, `The chest is empty.`);
    }
    else {
        log(bot, `The chest contains:`);
        for (let item of items) {
            log(bot, `${item.count} ${item.name}`);
        }
    }
    await chestContainer.close();
    return true;
}

export async function consume(bot, itemName="") {
    assertActionOwner(bot);
    /**
     * Eat/drink the given item.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item to eat/drink.
     * @returns {Promise<boolean>} true if the item was eaten, false otherwise.
     * @example
     * await skills.eat(bot, "apple");
     **/
    let item, name;
    if (itemName) {
        item = bot.inventory.findInventoryItem(itemName);
        name = itemName;
    }
    if (!item) {
        log(bot, `You do not have any ${name} to eat.`);
        return false;
    }
    // Only food and drinks can be consumed; anything else just hangs until the timeout.
    const drinkable = ['potion', 'milk_bucket', 'honey_bottle'].includes(item.name);
    if (!drinkable && !bot.registry.foodsByName?.[item.name]) {
        const hint = item.name === 'wheat' ? ' Craft bread from 3 wheat and eat that.' : '';
        log(bot, `${item.name} is not food and cannot be eaten.${hint}`);
        return false;
    }
    await bot.equip(item, 'hand');
    await bot.consume();
    log(bot, `Consumed ${item.name}.`);
    return true;
}


// A stack tossed level lands 2.3 to 4 blocks off: the game gives each throw a lift of its own. A
// player who stays still picks it up from about 1.4 blocks, so from 2.6 to 3.6 blocks off every
// throw lands in their reach, and out of the bot's own.
//
// The pathfinder's goals count in whole blocks. An approach stops in the first cell within
// `approach` of the player, which can be a block nearer; the bot then backs off to the first cell
// more than `backoff` away, set a little under three so a cell exactly three blocks off counts.
const GIVE_STAND_LEVEL = { min: 2.6, max: 3.6, approach: 3.2, backoff: 2.9 };
// A player up on a block or a pillar needs the stack to drop onto what they stand on: from right
// below them it sails over the top, and from 2.5 blocks off it comes down on it.
const GIVE_STAND_ELEVATED = { min: 2.2, max: 3.5, approach: 2.5, backoff: 2.5 };
const GIVE_COLLECT_TIMEOUT_MS = 10000;
const GIVE_POLL_MS = 100;

export function giveStandingPlan(distance, { elevated = false } = {}) {
    const stand = elevated ? GIVE_STAND_ELEVATED : GIVE_STAND_LEVEL;
    if (distance < stand.min) return { action: 'backoff', distance: stand.backoff };
    if (distance > stand.max) return { action: 'approach', distance: stand.approach };
    return { action: 'toss', distance };
}

// A GoalFollow on the player measures 3D distance, so it is already "satisfied" when the player is
// two blocks above the bot. Walk to a point the same distance away horizontally instead.
async function backOffHorizontally(bot, player, distance) {
    const dx = bot.entity.position.x - player.position.x;
    const dz = bot.entity.position.z - player.position.z;
    const length = Math.hypot(dx, dz);
    const ux = length > 0.001 ? dx / length : 1;
    const uz = length > 0.001 ? dz / length : 0;
    await goToPosition(bot, player.position.x + ux * distance, bot.entity.position.y,
        player.position.z + uz * distance, 0.25);
}

function inventoryCount(bot, itemName) {
    return bot.inventory.items()
        .filter(item => item.name === itemName)
        .reduce((total, item) => total + item.count, 0);
}

export async function giveToPlayer(bot, itemType, username, num=1, options={}) {
    assertActionOwner(bot);
    /**
     * Give one of the specified item to the specified player
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemType, the name of the item to give.
     * @param {string} username, the username of the player to give the item to.
     * @param {number} num, the number of items to give. Defaults to 1.
     * @returns {Promise<boolean>} true if the item was given, false otherwise.
     * @example
     * await skills.giveToPlayer(bot, "oak_log", "player1");
     **/
    const timeoutMs = options.collectTimeoutMs ?? GIVE_COLLECT_TIMEOUT_MS;
    const pollMs = options.pollMs ?? GIVE_POLL_MS;
    // Names in any case, as a player is found by them.
    if (String(bot.username).toLowerCase() === String(username).toLowerCase()) {
        log(bot, `You cannot give items to yourself.`);
        return false;
    }
    let player = world.getPlayerEntity(bot, username);
    if (!player) {
        log(bot, `Could not find ${username}.`);
        return false;
    }
    if (player.id === bot.entity.id || player.username === bot.username) {
        log(bot, `You cannot give items to yourself.`);
        return false;
    }
    if (inventoryCount(bot, itemType) === 0) await takeOffIfWorn(bot, itemType);
    const available = inventoryCount(bot, itemType);
    if (available === 0) {
        log(bot, `You do not have any ${itemType} to give ${username}.`);
        return false;
    }
    const requested = num === -1 ? available : Math.min(num, available);
    if (num !== -1 && requested < num) {
        log(bot, `You only have ${available} ${itemType}; giving ${requested}.`);
    }

    // Measure the gap horizontally: a player two blocks up a pillar is only 1 block away in 3D when
    // the bot is at their feet, and a 1-block throw carries the stack right over the pillar.
    // Recheck once after moving: a 3D GoalFollow can stop short of the horizontal toss distance
    // when the player is above the bot.
    const planFor = target => {
        const { x, y, z } = bot.entity.position;
        const horizontal = Math.hypot(x - target.position.x, z - target.position.z);
        return giveStandingPlan(horizontal, { elevated: target.position.y > y + 1.2 });
    };
    for (let attempt = 0; attempt < 2; attempt++) {
        const current = world.getPlayerEntity(bot, username);
        if (!current) break;
        const plan = planFor(current);
        if (plan.action === 'toss') break;
        if (current.position.y > bot.entity.position.y + 1.2) await backOffHorizontally(bot, current, plan.distance);
        else if (plan.action === 'approach') await goToPlayer(bot, username, plan.distance);
        else await moveAwayFromEntity(bot, current, plan.distance);
    }
    player = world.getPlayerEntity(bot, username);
    if (!player || planFor(player).action !== 'toss') {
        log(bot, `Could not get into tossing range of ${username}.`);
        return false;
    }

    // Aim at the player's eyes rather than their feet, so the arc still reaches them when they
    // stand on a block or a pillar.
    const eyeHeight = player.eyeHeight ?? Math.min(player.height ?? 1.62, 1.62);
    await bot.lookAt(player.position.offset(0, eyeHeight, 0));
    assertActionOwner(bot);
    if (world.getPlayerEntity(bot, username) !== player || planFor(player).action !== 'toss') {
        log(bot, `${username} moved out of tossing range.`);
        return false;
    }

    // Watch for our own stacks landing, and for the target player picking them up. Both listeners
    // go on before the toss: the drop can land and be collected before discard() has even returned.
    const origin = bot.entity.position.clone();
    const known = new Set();
    for (const entity of Object.values(bot.entities ?? {})) {
        if (entity?.name === 'item') known.add(entity.id);
    }
    const dropped = new Map(); // item entity id -> stack size
    const pending = new Set(); // spawned near us, item metadata not seen yet
    const dropCount = entity => {
        // entitySpawn arrives before the item metadata packet, and getDroppedItem() throws while
        // the stack is still missing. Treat that as "wait for itemDrop" rather than crashing the bot.
        try {
            const item = typeof entity?.getDroppedItem === 'function' ? entity.getDroppedItem() : null;
            return item?.name === itemType ? (item.count ?? 1) : 0;
        }
        catch {
            return 0;
        }
    };
    const trackDrop = entity => {
        if (!entity || entity.name !== 'item' || entity.id == null) return;
        if (known.has(entity.id) || dropped.has(entity.id)) return;
        if (entity.position && entity.position.distanceTo(origin) > 4) return;
        const count = dropCount(entity);
        if (count > 0) {
            dropped.set(entity.id, count);
            pending.delete(entity.id);
        }
        else {
            pending.add(entity.id);
        }
    };
    let received = 0;
    const onCollect = (collector, collected) => {
        if (collector?.username !== player.username) return; // count only the resolved recipient
        const id = collected?.id;
        if (id == null) return;
        let count = dropped.get(id);
        if (count == null && pending.has(id)) {
            count = dropCount(collected);
            if (count > 0) pending.delete(id);
        }
        if (!count) return;
        dropped.delete(id);
        received += count;
    };

    bot.on('entitySpawn', trackDrop);
    bot.on('itemDrop', trackDrop);
    bot.on('playerCollect', onCollect);
    try {
        if (!await discard(bot, itemType, requested)) {
            log(bot, `You do not have any ${itemType} to give ${username}.`);
            return false;
        }
        // Stay put while the player collects: walking over our own stack would pick it back up.
        bot.pathfinder?.setGoal?.(null);
        const start = Date.now();
        while (received < requested && !bot.interrupt_code) {
            const remaining = timeoutMs - (Date.now() - start);
            if (remaining <= 0) break;
            await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, remaining)));
        }
    }
    finally {
        bot.off('entitySpawn', trackDrop);
        bot.off('itemDrop', trackDrop);
        bot.off('playerCollect', onCollect);
    }

    if (received >= requested) {
        log(bot, `${username} received ${received} ${itemType}.`);
        return true;
    }
    log(bot, `${username} received ${received} of ${requested} ${itemType}; ${requested - received} still on the ground near you.`);
    return false;
}

// Searches for a path to the goal for up to timeoutMs, and returns the pathfinder's last result.
//
// bot.pathfinder.getPathTo(movements, goal, timeout) looks like it searches for `timeout` ms, but it runs
// only the first slice of the search: the pathfinder stops after bot.pathfinder.tickTimeout (40 ms) and
// reports "partial", expecting to be called again. So any route that takes longer than 40 ms to find came
// back as not found. This keeps going until the search succeeds, fails or runs out of time, and lets the
// game run between slices so the bot does not freeze while it thinks.
//
// The comment sits outside the function body on purpose: only functions with a doc block inside are
// described to the model as skills, and this is a helper, not a skill.
export async function searchPath(bot, movements, goal, timeoutMs) {
    movements.updateLavaAvoidance?.(); // getPathTo does this before searching; keep the same behavior
    let last = null;
    for (const { result } of bot.pathfinder.getPathFromTo(movements, bot.entity.position, goal, { timeout: timeoutMs })) {
        last = result;
        if (result.status !== 'partial' || bot.interrupt_code) break;
        await new Promise(resolve => setImmediate(resolve));
        if (bot.interrupt_code) break;
    }
    return last;
}

// Snow drops nothing without a shovel, but it breaks by hand in a moment, and snowy ground is full of it: a walk
// that stopped for snow ended at the first snow layer in its way. So snow is dug whatever is in hand. Only snow:
// another block the tool can't harvest still stops the walk, however quickly it would break, since digging it
// wastes it (diamond ore with a gold pickaxe breaks in about a second and drops nothing).
const SNOW = new Set(['snow', 'snow_block', 'powder_snow']);

/**
 * Would goToPosition stop a walk that digs this block with the best tool the bot has: one it can't harvest, and
 * not snow? Route planning leaves such blocks out, so a route goes round stone the bot has no pickaxe for instead
 * of planning through it and being stopped at the first block, again on every try.
 *
 * The A* asks this for every candidate block of every expanded node, and answering calls bestHarvestTool
 * (nbt.simplify and digTime for each held item). The answer depends only on the block type and the tool set,
 * so it is cached per block type until the inventory changes.
 */
function walkStopCheck(bot) {
    let signature = null, byType = new Map();
    return block => {
        if (!block?.type || typeof block.canHarvest !== 'function' || SNOW.has(block.name)) return false;
        const tools = (bot.inventory?.items?.() ?? []).map(item => item.type).sort((a, b) => a - b).join(',');
        if (tools !== signature) { signature = tools; byType = new Map(); }
        let stops = byType.get(block.type);
        if (stops === undefined) {
            const tool = bot.pathfinder?.bestHarvestTool?.(block) ?? null;
            stops = !block.canHarvest(tool ? tool.type : null);
            byType.set(block.type, stops);
        }
        return stops;
    };
}

// How long the path search may think for a goal this far away. The A* has to expand a corridor of cells, so a
// long trip needs far more nodes than the fixed 1 s goToGoal's pre-search allowed or the pathfinder's own
// thinkTimeout (5 s) during goto: far goToCoordinates came back "Path not found ... Took to long to decide path
// to goal" and the bot crept there in small hops. Scaled by distance and capped so an impossible goal is not
// waited on for minutes.
export function pathSearchBudget(bot, goal) {
    const target = goal?.pos ?? goal?.entity?.position
        ?? (Number.isFinite(goal?.x) && Number.isFinite(goal?.z)
            ? new Vec3(goal.x, Number.isFinite(goal.y) ? goal.y : bot.entity.position.y, goal.z) : null);
    const dist = target ? bot.entity.position.distanceTo(target) : 0;
    return Math.max(1000, Math.min(15000, Math.round(1500 + dist * 60)));
}

// The unstuck mode interrupts any action after 20 s without the bot reaching a new block (modes.js). A route
// search can legitimately think longer than that without the bot moving (budget up to 15 s, plus goto's own
// search), and digging a staircase out of a cave is slow by hand, so those skills count themselves here and
// the mode stands aside instead of cancelling the action with moveAway.
let navigationWork = 0;
export function isDoingNavigationWork() {
    return navigationWork > 0;
}

export async function goToGoal(bot, goal) {
    assertActionOwner(bot);
    /**
     * Navigate to the given goal. Use doors and attempt minimally destructive movements.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {pf.goals.Goal} goal, the goal to navigate to.
     **/
    navigationWork++;
    try {
        return await goToGoalForReal(bot, goal);
    } finally { navigationWork--; }
}

async function goToGoalForReal(bot, goal) {
    if (bot.interrupt_code) return false;

    const nonDestructiveMovements = new pf.Movements(bot);
    const dontBreakBlocks = ['glass', 'glass_pane'];
    for (let block of dontBreakBlocks) {
        nonDestructiveMovements.blocksCantBreak.add(mc.getBlockId(block));
    }
    // Walking prefers a detour over changing the world: placing a block costs place_cost, digging dig_cost.
    // The fallback (destructive) pass gets the same costs, so it only digs/places when there is no other way.
    const placeCost = Number.isFinite(Number(settings.place_cost)) ? Number(settings.place_cost) : 40;
    const digCost = Number.isFinite(Number(settings.dig_cost)) ? Number(settings.dig_cost) : 10;
    nonDestructiveMovements.placeCost = placeCost;
    nonDestructiveMovements.digCost = digCost;

    const destructiveMovements = new pf.Movements(bot);
    destructiveMovements.placeCost = placeCost;
    destructiveMovements.digCost = digCost;
    const stopsAt = walkStopCheck(bot);
    // Neither digs what goToPosition would stop it digging (walkStopsAt): the route goes round it instead.
    // Parkour and sprinting stay on as the game's and the base bot's default (sprinting also follows
    // settings.allow_sprinting, see protected_areas.js).
    for (const movements of [nonDestructiveMovements, destructiveMovements]) {
        movements.exclusionAreasBreak?.push(block => (stopsAt(block) ? 100 : 0));
    }

    let final_movements = destructiveMovements;

    const pathfind_timeout = pathSearchBudget(bot, goal); // 1 s was too short for far goals (see pathSearchBudget)
    const nonDestructivePath = await searchPath(bot, nonDestructiveMovements, goal, pathfind_timeout);
    if (bot.interrupt_code) return false;
    if (nonDestructivePath?.status === 'success') {
        final_movements = nonDestructiveMovements;
        log(bot, `Found non-destructive path.`);
    } else {
        const destructivePath = await searchPath(bot, destructiveMovements, goal, pathfind_timeout);
        if (bot.interrupt_code) return false;
        if (destructivePath?.status === 'success') {
            log(bot, `Found destructive path.`);
        } else {
            // No route was found within the budget (common in hilly or snowy terrain, where the A* needs far
            // more nodes than the search has time for). Keep the game's and the base bot's behaviour: goto()
            // starts walking the best partial route toward the goal while its own search keeps thinking, so the
            // bot still makes progress; it stops again as soon as goto()'s search runs out (a full route found
            // later is followed to the end). Removing this walk left the bot standing still in rough terrain.
            log(bot, `Path not found (non-destructive search: ${nonDestructivePath?.status ?? 'none'}, destructive search: ${destructivePath?.status ?? 'none'}, budget ${Math.round(pathfind_timeout / 100) / 10} s), attempting to navigate anyway using destructive movements.`);
        }
    }

    const doorCheckInterval = startDoorInterval(bot);
    const unregister = onActionCleanup(bot, () => clearInterval(doorCheckInterval));

    // goto runs its own search while walking with thinkTimeout (5 s by default): give it the same distance-based
    // budget as the pre-search, and put the old value back afterwards.
    const thinkTimeout = bot.pathfinder.thinkTimeout;
    bot.pathfinder.thinkTimeout = Math.max(thinkTimeout ?? 0, pathfind_timeout);
    bot.pathfinder.setMovements(final_movements);
    // Record what the walk changes in the world (pathfinder digging / placing blocks) for tuning the costs.
    const changed = { dug: [], placed: [] };
    const onBlockUpdate = (oldBlock, newBlock) => {
        try {
            if (!oldBlock || !newBlock || !newBlock.position) return;
            const wasOpen = /^(air|cave_air|void_air)$/.test(oldBlock.name) || /water|lava/.test(oldBlock.name);
            const isOpen = /^(air|cave_air|void_air)$/.test(newBlock.name);
            const p = newBlock.position;
            if (wasOpen && !isOpen && newBlock.boundingBox === 'block') changed.placed.push(`${newBlock.name}@${p.x},${p.y},${p.z}`);
            else if (!wasOpen && isOpen) changed.dug.push(`${oldBlock.name}@${p.x},${p.y},${p.z}`);
        } catch {}
    };
    bot.on('blockUpdate', onBlockUpdate);
    // Wall-clock limit on the walk itself. pathfinder.goto() can keep "thinking and walking anyway" forever
    // when no goal can be reached (it hung a goToRememberedPlace for 6+ minutes at the bridge site): give it a
    // generous time based on the distance, then stop the search and report instead of hanging the action.
    const gx = Number.isFinite(goal?.x) ? goal.x : bot.entity.position.x;
    const gz = Number.isFinite(goal?.z) ? goal.z : bot.entity.position.z;
    const gy = Number.isFinite(goal?.y) ? goal.y : bot.entity.position.y;
    // Climbing out of a cave is slow: count the vertical climb too (a 34-block bed walk from y62 gave 69 s and
    // stopped a third of the way up the stairs), and allow up to 4 minutes.
    const climb = Math.abs(gy - bot.entity.position.y);
    const walkMs = Math.max(30000, Math.min(240000, Math.ceil(Math.hypot(gx - bot.entity.position.x, gz - bot.entity.position.z) * 2000 + climb * 3000)));
    let walkTimer;
    try {
        await Promise.race([
            bot.pathfinder.goto(goal),
            new Promise((_, reject) => { walkTimer = setTimeout(() => {
                try { bot.pathfinder.stop(); } catch {}
                reject(new Error(`walk took too long (${Math.round(walkMs / 1000)} s) - stopped`));
            }, walkMs); }),
        ]);
        clearInterval(doorCheckInterval);
        return true;
    } catch (err) {
        clearInterval(doorCheckInterval);
        // we need to catch so we can clean up the door check interval, then rethrow the error
        throw err;
    } finally {
        clearTimeout(walkTimer);
        bot.removeListener('blockUpdate', onBlockUpdate);
        if (changed.placed.length || changed.dug.length) trace('walk_changes', { goal: { x: Math.round(goal?.x), y: Math.round(goal?.y), z: Math.round(goal?.z) }, placed: changed.placed.slice(0, 20), dug: changed.dug.slice(0, 20) });
        bot.pathfinder.thinkTimeout = thinkTimeout; unregister();
    }
}

let _doorInterval = null;
export function startDoorInterval(bot) {
    // Start helper interval that opens nearby doors if the bot is stuck. Returns the interval id.
    // It is exported for tests only. Its comment is not a doc comment, so it stays out of the skill docs
    // the model reads: a walk starts and stops it.
    if (_doorInterval) {
        clearInterval(_doorInterval);
    }
    let prev_pos = bot.entity.position.clone();
    let prev_check = Date.now();
    let stuck_time = 0;


    const doorCheckInterval = setInterval(() => {
        if (bot.interrupt_code) return;
        const now = Date.now();
        if (bot.entity.position.distanceTo(prev_pos) >= 0.1) {
            stuck_time = 0;
        } else {
            stuck_time += now - prev_check;
        }
        
        if (stuck_time > 1200) {
            // shuffle positions so we're not always opening the same door
            const positions = [
                bot.entity.position.clone(),
                bot.entity.position.offset(0, 0, 1),
                bot.entity.position.offset(0, 0, -1), 
                bot.entity.position.offset(1, 0, 0),
                bot.entity.position.offset(-1, 0, 0),
            ]
            let elevated_positions = positions.map(position => position.offset(0, 1, 0));
            positions.push(...elevated_positions);
            positions.push(bot.entity.position.offset(0, 2, 0)); // above head
            positions.push(bot.entity.position.offset(0, -1, 0)); // below feet
            
            let currentIndex = positions.length;
            while (currentIndex != 0) {
                let randomIndex = Math.floor(Math.random() * currentIndex);
                currentIndex--;
                [positions[currentIndex], positions[randomIndex]] = [
                positions[randomIndex], positions[currentIndex]];
            }
            
            for (let position of positions) {
                let block = bot.blockAt(position);
                if (block && block.name &&
                    !block.name.includes('iron') &&
                    (block.name.includes('door') ||
                     block.name.includes('fence_gate') ||
                     block.name.includes('trapdoor'))) 
                {
                    // An open door isn't in the way, and clicking it would shut it on the bot.
                    if (block.getProperties?.()?.open === true) continue;
                    bot.activateBlock(block).catch(error => console.warn('Door interaction:', error.message));
                    break;
                }
            }
            stuck_time = 0;
        }
        prev_pos = bot.entity.position.clone();
        prev_check = now;
    }, 200);
    _doorInterval = doorCheckInterval;
    return doorCheckInterval;
}

export async function goToPosition(bot, x, y, z, min_distance=2) {
    assertActionOwner(bot);
    /**
     * Navigate to the given position.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} x, the x coordinate to navigate to. If null, the bot's current x coordinate will be used.
     * @param {number} y, the y coordinate to navigate to. If null, the bot's current y coordinate will be used.
     * @param {number} z, the z coordinate to navigate to. If null, the bot's current z coordinate will be used.
     * @param {number} distance, the distance to keep from the position. Defaults to 2.
     * @returns {Promise<boolean>} true if the position was reached, false otherwise.
     * @example
     * let position = world.world.getNearestBlock(bot, "oak_log", 64).position;
     * await skills.goToPosition(bot, position.x, position.y, position.x + 20);
     **/
    if (x == null || y == null || z == null) {
        log(bot, `Missing coordinates, given x:${x} y:${y} z:${z}`);
        return false;
    }
    if (bot.modes.isOn('cheat')) {
        bot.chat('/tp @s ' + x + ' ' + y + ' ' + z);
        log(bot, `Teleported to ${x}, ${y}, ${z}.`);
        return true;
    }
    
    // Snow drops nothing without a shovel, but it breaks by hand in a moment, and snowy ground is full of it: a
    // walk that stopped for snow ended at the first snow layer in its way. So snow is dug whatever is in hand. Only
    // snow: another block the tool can't harvest still stops the walk, however quickly it would break, since
    // digging it wastes it (diamond ore with a gold pickaxe breaks in about a second and drops nothing).
    const SNOW = new Set(['snow', 'snow_block', 'powder_snow']);
    const checkDigProgress = () => {
        if (bot.interrupt_code) return;
        if (bot.targetDigBlock) {
            const targetBlock = bot.targetDigBlock;
            const itemId = bot.heldItem ? bot.heldItem.type : null;
            if (!targetBlock.canHarvest(itemId) && !SNOW.has(targetBlock.name)) {
                log(bot, `Pathfinding stopped: Cannot break ${targetBlock.name} with current tools.`);
                bot.pathfinder.stop();
                bot.stopDigging();
            }
        }
    };
    
    const progressInterval = setInterval(checkDigProgress, 1000);
    const unregister = onActionCleanup(bot, () => clearInterval(progressInterval));
    
    try {
        await goToGoal(bot, new pf.goals.GoalNear(x, y, z, min_distance));
        clearInterval(progressInterval);
        const distance = bot.entity.position.distanceTo(new Vec3(x, y, z));
        if (distance <= min_distance+1) {
            log(bot, `You have reached at ${x}, ${y}, ${z}.`);
            return true;
        }
        else {
            log(bot, `Unable to reach ${x}, ${y}, ${z}, you are ${Math.round(distance)} blocks away.`);
            return false;
        }
    } catch (err) {
        log(bot, `Pathfinding stopped: ${err.message}.`);
        clearInterval(progressInterval);
        return false;
    } finally { unregister(); }
}

export async function goToNearestBlock(bot, blockType,  min_distance=2, range=64) {
    assertActionOwner(bot);
    /**
     * Navigate to the nearest block of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} blockType, the type of block to navigate to.
     * @param {number} min_distance, the distance to keep from the block. Defaults to 2.
     * @param {number} range, the range to look for the block. Defaults to 64.
     * @returns {Promise<boolean>} true if the block was reached, false otherwise.
     * @example
     * await skills.goToNearestBlock(bot, "oak_log", 64, 2);
     * **/
    const MAX_RANGE = 512;
    if (range > MAX_RANGE) {
        log(bot, `Maximum search range capped at ${MAX_RANGE}. `);
        range = MAX_RANGE;
    }
    let block = null;
    if (blockType === 'water' || blockType === 'lava') {
        let blocks = world.getNearestBlocksWhere(bot, block => block.name === blockType && block.metadata === 0, range, 1);
        if (blocks.length === 0) {
            log(bot, `Could not find any source ${blockType} in ${range} blocks, looking for uncollectable flowing instead...`);
            blocks = world.getNearestBlocksWhere(bot, block => block.name === blockType, range, 1);
        }
        block = blocks[0];
    }
    else {
        block = world.getNearestBlock(bot, blockType, range);
    }
    if (!block) {
        // e.g. no oak_log nearby: name the nearest same-kind blocks (spruce_log, dark_oak_log...) instead of
        // letting the model repeat the same search.
        const suffix = blockType.includes('_') ? blockType.slice(blockType.indexOf('_')) : '';
        let alts = [];
        if (suffix) {
            const seen = new Set();
            for (const b of world.getNearestBlocksWhere(bot, b => b && b.name !== blockType && b.name.endsWith(suffix), range, 24)) {
                seen.add(b.name);
                if (seen.size >= 5) break;
            }
            alts = [...seen];
        }
        log(bot, `Could not find any ${blockType} in ${range} blocks.` +
            (alts.length ? ` Similar blocks nearby: ${alts.join(', ')}. Use one of those or look somewhere else - do not repeat this search.`
                         : ` Do not repeat this search - look somewhere else or use something else.`));
        return false;
    }
    log(bot, `Found ${blockType} at ${block.position}. Navigating...`);
    return await goToPosition(bot, block.position.x, block.position.y, block.position.z, min_distance);
}

export async function goToNearestEntity(bot, entityType, min_distance=2, range=64) {
    assertActionOwner(bot);
    /**
     * Navigate to the nearest entity of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} entityType, the type of entity to navigate to.
     * @param {number} min_distance, the distance to keep from the entity. Defaults to 2.
     * @param {number} range, the range to look for the entity. Defaults to 64.
     * @returns {Promise<boolean>} true if the entity was reached, false otherwise.
     **/
    let entity = world.getNearestEntityWhere(bot, entity => entity.name === entityType, range);
    if (!entity) {
        // Say what IS around, so the model stops repeating a search that cannot succeed.
        const near = [...new Set(world.getNearbyEntities(bot, Math.min(range, 64)).map(e => e.name))].slice(0, 10);
        log(bot, `Could not find any ${entityType} in ${range} blocks.` +
            (near.length ? ` Entities nearby: ${near.join(', ')}. Do not search for ${entityType} again in this area - use one that is listed or do something else.`
                         : ` Nothing is nearby. Do not repeat this search - do something else.`));
        return false;
    }
    let distance = bot.entity.position.distanceTo(entity.position);
    log(bot, `Found ${entityType} ${distance} blocks away.`);
    return await goToPosition(bot, entity.position.x, entity.position.y, entity.position.z, min_distance);
}

export async function goToPlayer(bot, username, distance=3) {
    assertActionOwner(bot);
    /**
     * Navigate to the given player.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} username, the username of the player to navigate to.
     * @param {number} distance, the goal distance to the player.
     * @returns {Promise<boolean>} true if the player was found, false otherwise.
     * @example
     * await skills.goToPlayer(bot, "player");
     **/
    if (bot.username === username) {
        log(bot, `You are already at ${username}.`);
        return true;
    }
    if (bot.modes.isOn('cheat')) {
        bot.chat('/tp @s ' + username);
        log(bot, `Teleported to ${username}.`);
        return true;
    }

    bot.modes.pause('self_defense');
    bot.modes.pause('cowardice');
    let player = world.getPlayerEntity(bot, username)
    if (!player) {
        log(bot, `Could not find ${username}.`);
        return false;
    }

    distance = Math.max(distance, 0.5);
    const goal = new pf.goals.GoalFollow(player, distance);

    // Only a walk that got there is reported as reaching the player. A walk that found no way says so; a
    // stop during the walk still stops the skill.
    let reached;
    try {
        reached = await goToGoal(bot, goal, true);
    } catch (err) {
        assertActionOwner(bot);
        log(bot, `Could not reach ${username}: ${err.message}`);
        return false;
    }
    if (!reached) {
        log(bot, `Could not reach ${username}.`);
        return false;
    }
    log(bot, `You have reached ${username}.`);
    return true;
}


// How long followPlayer waits for a player who is online but out of view to come into view.
const FOLLOW_WAIT_MS = 15000;

export async function followPlayer(bot, username, distance=4) {
    assertActionOwner(bot);
    /**
     * Follow the given player endlessly. Will not return until the code is manually stopped.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} username, the username of the player to follow.
     * @returns {Promise<boolean>} true if the player was found, false otherwise.
     * @example
     * await skills.followPlayer(bot, "player");
     **/
    // Give an online player time to come into the bot's view.
    let player = world.getPlayerEntity(bot, username);
    for (let waited = 0; !player && world.getPlayerEntry(bot, username) && waited < FOLLOW_WAIT_MS && !bot.interrupt_code; waited += 500) {
        await new Promise(resolve => setTimeout(resolve, 500));
        player = world.getPlayerEntity(bot, username);
    }
    assertActionOwner(bot);
    if (!player) {
        if (world.getPlayerEntry(bot, username))
            log(bot, `${username} is too far away to see. Ask them to come closer, or go to their coordinates.`);
        else
            log(bot, `${username} is not online.`);
        return false;
    }

    const move = new pf.Movements(bot);
    move.digCost = 10;
    bot.pathfinder.setMovements(move);
    let doorCheckInterval = startDoorInterval(bot);

    bot.pathfinder.setGoal(new pf.goals.GoalFollow(player, distance), true);
    log(bot, `You are now actively following player ${username}.`);


    while (!bot.interrupt_code) {
        await new Promise(resolve => setTimeout(resolve, 500));
        // The player as the bot knows them now. Under fair play, out of view they are a stand-in left where
        // they were last seen; back in view, the live player, whom the follow then goes after.
        const now = world.getPlayerEntity(bot, username);
        if (now && now !== player) {
            player = now;
            bot.pathfinder.setGoal(new pf.goals.GoalFollow(player, distance), true);
        }
        // in cheat mode, if the distance is too far, teleport to the player
        const distance_from_player = bot.entity.position.distanceTo(player.position);

        const teleport_distance = 100;
        const ignore_modes_distance = 30; 
        const nearby_distance = distance + 2;

        if (distance_from_player > teleport_distance && bot.modes.isOn('cheat')) {
            // teleport with cheat mode
            await goToPlayer(bot, username);
        }
        else if (distance_from_player > ignore_modes_distance) {
            // these modes slow down the bot, and we want to catch up
            bot.modes.pause('item_collecting');
            bot.modes.pause('hunting');
            bot.modes.pause('torch_placing');
        }
        else if (distance_from_player <= ignore_modes_distance) {
            bot.modes.unpause('item_collecting');
            bot.modes.unpause('hunting');
            bot.modes.unpause('torch_placing');
        }

        if (distance_from_player <= nearby_distance) {
            clearInterval(doorCheckInterval);
            doorCheckInterval = null;
            bot.modes.pause('unstuck');
            bot.modes.pause('elbow_room');
        }
        else {
            if (!doorCheckInterval) {
                doorCheckInterval = startDoorInterval(bot);
            }
            bot.modes.unpause('unstuck');
            bot.modes.unpause('elbow_room');
        }
    }
    clearInterval(doorCheckInterval);
    return true;
}


export async function moveAway(bot, distance) {
    assertActionOwner(bot);
    /**
     * Move away from current position in any direction.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} distance, the distance to move away.
     * @returns {Promise<boolean>} true if the bot moved away, false otherwise.
     * @example
     * await skills.moveAway(bot, 8);
     **/
    const pos = bot.entity.position;
    let goal = new pf.goals.GoalNear(pos.x, pos.y, pos.z, distance);
    let inverted_goal = new pf.goals.GoalInvert(goal);
    bot.pathfinder.setMovements(new pf.Movements(bot));

    if (bot.modes.isOn('cheat')) {
        const move = new pf.Movements(bot);
        const path = await bot.pathfinder.getPathTo(move, inverted_goal, 10000);
        let last_move = path.path[path.path.length-1];
        if (last_move) {
            let x = Math.floor(last_move.x);
            let y = Math.floor(last_move.y);
            let z = Math.floor(last_move.z);
            bot.chat('/tp @s ' + x + ' ' + y + ' ' + z);
            return true;
        }
    }

    await goToGoal(bot, inverted_goal);
    let new_pos = bot.entity.position;
    log(bot, `Moved away from ${pos.floored()} to ${new_pos.floored()}.`);
    return true;
}

export async function moveAwayFromEntity(bot, entity, distance=16) {
    assertActionOwner(bot);
    /**
     * Move away from the given entity.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Entity} entity, the entity to move away from.
     * @param {number} distance, the distance to move away.
     * @returns {Promise<boolean>} true if the bot moved away, false otherwise.
     **/
    let goal = new pf.goals.GoalFollow(entity, distance);
    let inverted_goal = new pf.goals.GoalInvert(goal);
    bot.pathfinder.setMovements(new pf.Movements(bot));
    await bot.pathfinder.goto(inverted_goal);
    return true;
}

const activeFlees = new WeakMap();

// Used by self-preservation to keep an active retreat from being replaced by another low-health retreat.
export function isFleeing(bot) {
    return activeFlees.has(bot);
}

export async function avoidEnemies(bot, distance=16) {
    assertActionOwner(bot);
    /**
     * Move a given distance away from all nearby enemy mobs.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} distance, the distance to move away.
     * @returns {Promise<boolean>} true if the bot moved away, false otherwise.
     * @example
     * await skills.avoidEnemies(bot, 8);
     **/
    const flee = {};
    const clearFlee = () => {
        if (activeFlees.get(bot) === flee) activeFlees.delete(bot);
    };
    activeFlees.set(bot, flee);
    const unregister = onActionCleanup(bot, clearFlee);
    try {
        // Flee on foot only: never run off a ledge (a 17-block fall killed it while fleeing a skeleton), no
        // parkour, no pillar towers.
        const fleeMoves = new pf.Movements(bot);
        fleeMoves.maxDropDown = 2;
        fleeMoves.allowParkour = false;
        fleeMoves.allow1by1towers = false;
        fleeMoves.scafoldingBlocks = [];
        bot.pathfinder.setMovements(fleeMoves);
        let enemy = world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), distance);
        while (enemy && !bot.interrupt_code) {
            const follow = new pf.goals.GoalFollow(enemy, distance + 1);
            bot.pathfinder.setMovements(fleeMoves);
            bot.pathfinder.setGoal(new pf.goals.GoalInvert(follow), true);
            await new Promise(resolve => setTimeout(resolve, 500));
            if (bot.interrupt_code) break;
            enemy = world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), distance);
            if (enemy && enemy.name !== 'creeper' && bot.entity.position.distanceTo(enemy.position) < 3) {
                await attackEntity(bot, enemy, false);
            }
        }
    } finally {
        unregister();
        if (activeFlees.get(bot) === flee) {
            clearFlee();
            bot.pathfinder.stop();
        }
    }
    log(bot, `Moved ${distance} away from enemies.`);
    return true;
}

export async function stay(bot, seconds=30) {
    assertActionOwner(bot);
    /**
     * Stay in the current position until interrupted. Disables all modes.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} seconds, the number of seconds to stay. Defaults to 30. -1 for indefinite.
     * @returns {Promise<boolean>} true if the bot stayed, false otherwise.
     * @example
     * await skills.stay(bot);
     **/
    bot.modes.pause('self_preservation');
    bot.modes.pause('unstuck');
    bot.modes.pause('cowardice');
    bot.modes.pause('self_defense');
    bot.modes.pause('hunting');
    bot.modes.pause('torch_placing');
    bot.modes.pause('item_collecting');
    let start = Date.now();
    while (!bot.interrupt_code && (seconds === -1 || Date.now() - start < seconds*1000)) {
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    log(bot, `Stayed for ${(Date.now() - start)/1000} seconds.`);
    return true;
}

export async function useDoor(bot, door_pos=null) {
    assertActionOwner(bot);
    /**
     * Use the door at the given position.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Vec3} door_pos, the position of the door to use. If null, the nearest door will be used.
     * @returns {Promise<boolean>} true if the door was used, false otherwise.
     * @example
     * let door = world.getNearestBlock(bot, "oak_door", 16).position;
     * await skills.useDoor(bot, door);
     **/
    if (!door_pos) {
        // One search for every kind of door at once, which also finds the nearest door, not the nearest of
        // the first kind listed. A search per kind scanned the area once for each of them.
        door_pos = world.getNearestBlocks(bot, mc.HAND_OPENED_DOORS, 16, 1)[0]?.position;
    } else {
        door_pos = Vec3(door_pos.x, door_pos.y, door_pos.z);
    }
    if (!door_pos) {
        log(bot, `Could not find a door to use.`);
        return false;
    }

    bot.pathfinder.setGoal(new pf.goals.GoalNear(door_pos.x, door_pos.y, door_pos.z, 1));
    await new Promise((resolve) => setTimeout(resolve, 1000));
    while (bot.pathfinder.isMoving()) {
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    
    let door_block = bot.blockAt(door_pos);
    // Face the middle of the doorway: the walk below is straight ahead. A block's position is its corner,
    // and facing that, the bot walks into the edge of a door that is already open.
    await bot.lookAt(door_pos.offset(0.5, 0.5, 0.5));
    if (!door_block._properties.open)
        await bot.activateBlock(door_block);
    
    bot.setControlState("forward", true);
    await new Promise((resolve) => setTimeout(resolve, 600));
    bot.setControlState("forward", false);
    await bot.activateBlock(door_block);

    log(bot, `Used door at ${door_pos}.`);
    return true;
}

const latestSleeps = new WeakMap();

export async function goToBed(bot) {
    assertActionOwner(bot);
    /**
     * Sleep in the nearest bed.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true if the bed was found, false otherwise.
     * @example
     * await skills.goToBed(bot);
     **/
    // Sleeping only works at night (or in a thunderstorm): the same range mineflayer's bot.sleep accepts.
    // Checking here, before walking to a bed, saves the trip and stops the daytime goToBed loop cold.
    // Sleeping only works at night (or in a thunderstorm): the same range mineflayer's bot.sleep accepts.
    // timeOfDay runs 0..24000: 0 is sunrise, 6000 noon, 12541 sunset/dusk, 18000 midnight, 23458 the end of night.
    const canSleepNow = () => {
        const t = bot.time?.timeOfDay;
        return t == null || (t >= 12541 && t <= 23458) || (bot.isRaining && bot.thunderState > 0);
    };
    if (!canSleepNow()) {
        const t = bot.time?.timeOfDay ?? 0;
        const ticksToDusk = (12541 - t + 24000) % 24000;
        if (ticksToDusk > 0 && ticksToDusk <= 600) {
            // The model calls goToBed a few seconds before dusk (time 11854-12290 in the trace, 35 s early). Wait
            // for night to fall instead of refusing and making it go round again.
            log(bot, `Dusk is about ${Math.ceil(ticksToDusk / 20)} s away - waiting for night to fall, then sleeping.`);
            const until = Date.now() + ticksToDusk * 50 + 500;
            while (Date.now() < until && !bot.interrupt_code && !canSleepNow()) await new Promise(r => setTimeout(r, 500));
            if (bot.interrupt_code) return false;
        }
    }
    if (!canSleepNow()) {
        bot._daytimeBedRefusals = (bot._daytimeBedRefusals || 0) + 1;
        const t = bot.time?.timeOfDay ?? 0;
        const secToDusk = Math.round(((12541 - t + 24000) % 24000) / 20);
        log(bot, `It is daytime (time ${Math.round(t)}; dusk in about ${secToDusk} s) - sleeping is impossible now. Do NOT call goToBed again before dusk: do the daytime steps of <task_plan> instead.` +
            (bot._daytimeBedRefusals >= 2 ? ` (goToBed has now been refused ${bot._daytimeBedRefusals} times today - calling it again is a mistake.)` : ''));
        return false;
    }
    bot._daytimeBedRefusals = 0;
    // Occupancy is recorded on the head half. Discard foot halves before limiting the search.
    const freeBed = block => {
        if (!block?.name.endsWith('_bed')) return false;
        const { part, occupied } = block.getProperties?.() ?? {};
        return part !== 'foot' && occupied !== true && !world.isVillagerBed(bot, block);
    };
    const [found] = world.getNearestBlocksWhere(bot, freeBed, 80, 1);
    if (!found) {
        log(bot, `No free bed of your own within 80 blocks (beds near villagers are theirs and never count). Do not retry goToBed tonight: wait out the night inside the base doing safe work, and get your own bed (3 wool + 3 planks) by day.`);
        return false;
    }
    const loc = found.position;
    if (!await goToPosition(bot, loc.x, loc.y, loc.z)) {
        log(bot, `Could not reach the bed.`);
        return false;
    }
    assertActionOwner(bot);
    const bed = bot.blockAt(loc);
    if (!freeBed(bed)) {
        log(bot, `The bed is no longer available.`);
        return false;
    }
    // The night can last until morning on a server where not enough players sleep. When the action is
    // stopped, the bot gets out of bed at once, so the next action doesn't start with it lying down. A stop
    // can come before the server says the bot is asleep, and that answer can arrive once a newer action has
    // begun: the bot then gets up only if no newer sleep has lain down since, and only once.
    const sleep = {};
    const getUp = () => {
        if (latestSleeps.get(bot) !== sleep || !bot.isSleeping) return;
        latestSleeps.delete(bot);
        bot.wake().catch(err => console.warn('Getting out of bed:', err.message));
    };
    latestSleeps.set(bot, sleep);
    const unregister = onActionCleanup(bot, getUp);
    try {
        try {
            await bot.sleep(bed);
        } catch (error) {
            if (/not night|not a thunderstorm/i.test(error.message)) {
                log(bot, `It is daytime - no need to sleep. Do the daytime steps of <task_plan> instead.`);
                return false;
            }
            throw error;
        }
        if (!bot.interrupt_code) {
            log(bot, `You are in bed.`);
            bot.modes.pause('unstuck');
        }
        while (bot.isSleeping && !bot.interrupt_code) {
            await new Promise(resolve => setTimeout(resolve, 500));
        }
        if (bot.interrupt_code) {
            getUp();
            log(bot, `You got out of bed: the sleep was stopped.`);
            return false;
        }
    } finally { unregister(); }
    log(bot, `You have woken up.`);
    return true;
}

export async function tillAndSow(bot, x, y, z, seedType=null) {
    assertActionOwner(bot);
    /**
     * Till the ground at the given position and plant the given seed type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} x, the x coordinate to till.
     * @param {number} y, the y coordinate to till.
     * @param {number} z, the z coordinate to till.
     * @param {string} plantType, the type of plant to plant. Defaults to none, which will only till the ground.
     * @returns {Promise<boolean>} true if the ground was tilled, false otherwise.
     * @example
     * let position = world.getPosition(bot);
     * await skills.tillAndSow(bot, position.x, position.y - 1, position.x, "wheat");
     **/
    let pos = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));
    let block = bot.blockAt(pos);
    log(bot, `Planting ${seedType} at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);

    if (bot.modes.isOn('cheat')) {
        let to_remove = ['_seed', '_seeds'];
        for (let remove of to_remove) {
            if (seedType?.endsWith(remove)) {
                seedType = seedType.replace(remove, '');
            }
        }
        if (!await placeBlock(bot, 'farmland', x, y, z)) return false;
        return seedType ? await placeBlock(bot, seedType, x, y+1, z) : true;
    }

    if (block.name !== 'grass_block' && block.name !== 'dirt' && block.name !== 'farmland') {
        log(bot, `Cannot till ${block.name}, must be grass_block or dirt.`);
        return false;
    }
    let above = bot.blockAt(new Vec3(x, y+1, z));
    if (above.name !== 'air') {
        if (block.name === 'farmland') {
            log(bot, `Land is already farmed with ${above.name}.`);
            return true;
        }
        let broken = await breakBlockAt(bot, x, y+1, z);
        if (!broken) {
            log(bot, `Cannot cannot break above block to till.`);
            return false;
        }
    }
    // if distance is too far, move to the block
    if (bot.entity.position.distanceTo(block.position) > 4.5) {
        let pos = block.position;
        bot.pathfinder.setMovements(new pf.Movements(bot));
        await goToGoal(bot, new pf.goals.GoalNear(pos.x, pos.y, pos.z, 4));
    }
    if (block.name !== 'farmland') {
        let hoe = bot.inventory.items().find(item => item.name.includes('hoe'));
        let to_equip = hoe?.name || 'diamond_hoe';
        if (!await equip(bot, to_equip)) {
            log(bot, `Cannot till, no hoes.`);
            return false;
        }
        await bot.activateBlock(block);
        // The server turns the ground a moment after the click, and a seed sown before then falls on grass.
        if (!await blockBecomes(bot, pos, b => b?.name === 'farmland')) {
            log(bot, `Could not till the block at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}: it did not turn to farmland.`);
            return false;
        }
        block = bot.blockAt(pos);
        log(bot, `Tilled block x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);
    }
    
    if (seedType) {
        if (seedType.endsWith('seed') && !seedType.endsWith('seeds'))
            seedType += 's'; // fixes common mistake
        let equipped_seeds = await equip(bot, seedType);
        if (!equipped_seeds) {
            log(bot, `No ${seedType} to plant.`);
            return false;
        }

        await bot.activateBlock(block);
        if (!await blockBecomes(bot, pos.offset(0, 1, 0), b => b && b.name !== 'air')) {
            log(bot, `Could not plant ${seedType} at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}: nothing grew there.`);
            return false;
        }
        log(bot, `Planted ${seedType} at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);
    }
    return true;
}

// Waits up to `ms` for the block at `pos` to pass `isDone`, as the server answers a click a moment after it.
async function blockBecomes(bot, pos, isDone, ms = 1500) {
    const end = Date.now() + ms;
    while (!isDone(bot.blockAt(pos))) {
        if (Date.now() > end) return false;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    return true;
}

export async function activateNearestBlock(bot, type) {
    assertActionOwner(bot);
    /**
     * Activate the nearest block of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} type, the type of block to activate.
     * @returns {Promise<boolean>} true if the block was activated, false otherwise.
     * @example
     * await skills.activateNearestBlock(bot, "lever");
     * **/
    let block = world.getNearestBlock(bot, type, 16);
    if (!block) {
        log(bot, `Could not find any ${type} to activate.`);
        return false;
    }
    if (bot.entity.position.distanceTo(block.position) > 4.5) {
        let pos = block.position;
        bot.pathfinder.setMovements(new pf.Movements(bot));
        await goToGoal(bot, new pf.goals.GoalNear(pos.x, pos.y, pos.z, 4));
    }
    await bot.activateBlock(block);
    log(bot, `Activated ${type} at x:${block.position.x.toFixed(1)}, y:${block.position.y.toFixed(1)}, z:${block.position.z.toFixed(1)}.`);
    return true;
}

/**
 * Helper function to find and navigate to a villager for trading
 * @param {MinecraftBot} bot - reference to the minecraft bot
 * @param {number} id - the entity id of the villager
 * @returns {Promise<Object|null>} the villager entity if found and reachable, null otherwise
 */
async function findAndGoToVillager(bot, id) {
    id = id+"";
    const entity = world.getNearbyEntities(bot, Infinity).find(entity => entity.id + "" === id);
    
    if (!entity) {
        log(bot, `Cannot find villager with id ${id}`);
        let entities = world.getNearbyEntities(bot, 16);
        let villager_list = "Available villagers:\n";
        for (let entity of entities) {
            if (entity.name === 'villager') {
                if (entity.metadata && entity.metadata[16] === true) {
                    villager_list += `${entity.id}: baby villager\n`;
                } else {
                    const profession = world.getVillagerProfession(entity);
                    villager_list += `${entity.id}: ${profession}\n`;
                }
            }
        }
        if (villager_list === "Available villagers:\n") {
            log(bot, "No villagers found nearby.");
            return null;
        }
        log(bot, villager_list);
        return null;
    }
    
    if (entity.entityType !== bot.registry.entitiesByName.villager.id) {
        log(bot, 'Entity is not a villager');
        return null;
    }
    
    if (entity.metadata && entity.metadata[16] === true) {
        log(bot, 'This is either a baby villager or a villager with no job - neither can trade');
        return null;
    }
    
    const distance = bot.entity.position.distanceTo(entity.position);
    if (distance > 4) {
        log(bot, `Villager is ${distance.toFixed(1)} blocks away, moving closer...`);
        try {
            bot.modes.pause('unstuck');
            const goal = new pf.goals.GoalFollow(entity, 2);
            await goToGoal(bot, goal);
            
            
            log(bot, 'Successfully reached villager');
        } catch (err) {
            log(bot, 'Failed to reach villager - pathfinding error or villager moved');
            console.log(err);
            return null;
        } finally {
            bot.modes.unpause('unstuck');
        }
    }
    
    return entity;
}

/**
 * Show available trades for a specified villager
 * @param {MinecraftBot} bot - reference to the minecraft bot
 * @param {number} id - the entity id of the villager to show trades for
 * @returns {Promise<boolean>} true if trades were shown successfully, false otherwise
 * @example
 * await skills.showVillagerTrades(bot, "123");
 */
export async function showVillagerTrades(bot, id) {
    assertActionOwner(bot);
    const villagerEntity = await findAndGoToVillager(bot, id);
    if (!villagerEntity) {
        return false;
    }
    
    try {
        const villager = await bot.openVillager(villagerEntity);
        
        if (!villager.trades || villager.trades.length === 0) {
            log(bot, 'This villager has no trades available - might be sleeping, a baby, or jobless');
            villager.close();
            return false;
        }
        
        log(bot, `Villager has ${villager.trades.length} available trades:`);
        stringifyTrades(bot, villager.trades).forEach((trade, i) => {
            const tradeInfo = `${i + 1}: ${trade}`;
            console.log(tradeInfo);
            log(bot, tradeInfo);
        });
        
        villager.close();
        return true;
    } catch (err) {
        log(bot, 'Failed to open villager trading interface - they might be sleeping, a baby, or jobless');
        console.log('Villager trading error:', err.message);
        return false;
    }
}

/**
 * Trade with a specified villager
 * @param {MinecraftBot} bot - reference to the minecraft bot
 * @param {number} id - the entity id of the villager to trade with
 * @param {number} index - the index (1-based) of the trade to execute
 * @param {number} count - how many times to execute the trade (optional)
 * @returns {Promise<boolean>} true if trade was successful, false otherwise
 * @example
 * await skills.tradeWithVillager(bot, "123", "1", "2");
 */
export async function tradeWithVillager(bot, id, index, count) {
    assertActionOwner(bot);
    const villagerEntity = await findAndGoToVillager(bot, id);
    if (!villagerEntity) {
        return false;
    }
    
    try {
        const villager = await bot.openVillager(villagerEntity);
        
        if (!villager.trades || villager.trades.length === 0) {
            log(bot, 'This villager has no trades available - might be sleeping, a baby, or jobless');
            villager.close();
            return false;
        }
        
        const tradeIndex = parseInt(index) - 1; // Convert to 0-based index
        const trade = villager.trades[tradeIndex];
        
        if (!trade) {
            log(bot, `Trade ${index} not found. This villager has ${villager.trades.length} trades available.`);
            villager.close();
            return false;
        }
        
        if (trade.disabled) {
            log(bot, `Trade ${index} is currently disabled`);
            villager.close();
            return false;
        }

        const item_2 = trade.inputItem2 ? stringifyItem(bot, trade.inputItem2)+' ' : '';
        log(bot, `Trading ${stringifyItem(bot, trade.inputItem1)} ${item_2}for ${stringifyItem(bot, trade.outputItem)}...`);
        
        const maxPossibleTrades = trade.maximumNbTradeUses - trade.nbTradeUses;
        const requestedCount = count;
        const actualCount = Math.min(requestedCount, maxPossibleTrades);
        
        if (actualCount <= 0) {
            log(bot, `Trade ${index} has been used to its maximum limit`);
            villager.close();
            return false;
        }
        
        if (!hasResources(villager.slots, trade, actualCount)) {
            log(bot, `Don't have enough resources to execute trade ${index} ${actualCount} time(s)`);
            villager.close();
            return false;
        }
        
        log(bot, `Executing trade ${index} ${actualCount} time(s)...`);
        
        try {
            await bot.trade(villager, tradeIndex, actualCount);
            log(bot, `Successfully traded ${actualCount} time(s)`);
            villager.close();
            return true;
        } catch (tradeErr) {
            log(bot, 'An error occurred while trying to execute the trade');
            console.log('Trade execution error:', tradeErr.message);
            villager.close();
            return false;
        }
    } catch (err) {
        log(bot, 'Failed to open villager trading interface');
        console.log('Villager interface error:', err.message);
        return false;
    }
}

function hasResources(window, trade, count) {
    const first = enough(trade.inputItem1, count);
    const second = !trade.inputItem2 || enough(trade.inputItem2, count);
    return first && second;

    function enough(item, count) {
        let c = 0;
        window.forEach((element) => {
            if (element && element.type === item.type && element.metadata === item.metadata) {
                c += element.count;
            }
        });
        return c >= item.count * count;
    }
}

function stringifyTrades(bot, trades) {
    return trades.map((trade) => {
        let text = stringifyItem(bot, trade.inputItem1);
        if (trade.inputItem2) text += ` & ${stringifyItem(bot, trade.inputItem2)}`;
        if (trade.disabled) text += ' x '; else text += ' » ';
        text += stringifyItem(bot, trade.outputItem);
        return `(${trade.nbTradeUses}/${trade.maximumNbTradeUses}) ${text}`;
    });
}

function stringifyItem(bot, item) {
    if (!item) return 'nothing';
    let text = `${item.count} ${item.displayName}`;
    if (item.nbt && item.nbt.value) {
        const ench = item.nbt.value.ench;
        const StoredEnchantments = item.nbt.value.StoredEnchantments;
        const Potion = item.nbt.value.Potion;
        const display = item.nbt.value.display;

        if (Potion) text += ` of ${Potion.value.replace(/_/g, ' ').split(':')[1] || 'unknown type'}`;
        if (display) text += ` named ${display.value.Name.value}`;
        if (ench || StoredEnchantments) {
            text += ` enchanted with ${(ench || StoredEnchantments).value.value.map((e) => {
                const lvl = e.lvl.value;
                const id = e.id.value;
                return bot.registry.enchantments[id].displayName + ' ' + lvl;
            }).join(' ')}`;
        }
    }
    return text;
}

// ---- Straight-down dig holes: recorded and capped again ------------------------------------------------
// digDown leaves a 1x1 hole in the ground. The surface cell of each shaft is written to
// bots/<name>/holes.json; capShafts puts a filler block back in that cell once the bot is back on the surface
// (called at the end of goToSurface), so no open holes are left behind.
const holeFile = bot => {
    const name = bot?._agentRef?.agent?.name;
    return name ? `./bots/${name}/holes.json` : null;
};
function loadShafts(bot) {
    const f = holeFile(bot);
    if (!f) return [];
    try { if (existsSync(f)) return JSON.parse(readFileSync(f, 'utf8')) || []; } catch {}
    return [];
}
function saveShafts(bot, list) {
    const f = holeFile(bot);
    if (!f) return;
    try { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, JSON.stringify(list.slice(-40), null, 1)); } catch {}
}
export function recordShaft(bot, top) {
    if (!top) return;
    const list = loadShafts(bot);
    if (list.some(h => h.x === top.x && h.y === top.y && h.z === top.z)) return;
    list.push({ x: top.x, y: top.y, z: top.z, at: Date.now() });
    saveShafts(bot, list);
}
export async function capShafts(bot, { range = 48, max = 4 } = {}) {
    let list = loadShafts(bot);
    if (!list.length) return 0;
    const FILLER = ['cobblestone', 'dirt', 'stone', 'cobbled_deepslate', 'andesite', 'diorite', 'granite', 'netherrack', 'sand', 'gravel'];
    let capped = 0;
    const keep = [];
    for (const h of list) {
        if (capped >= max) { keep.push(h); continue; }
        const pos = new Vec3(h.x, h.y, h.z);
        const me = bot.entity.position;
        const d = me.distanceTo(pos);
        if (d > range) { keep.push(h); continue; }
        const b = bot.blockAt(pos);
        if (!b) { keep.push(h); continue; }                       // not loaded: try another time
        if (b.name !== 'air' && b.name !== 'cave_air') continue;  // already covered
        // Never seal ourselves in: the bot must not stand in or below the shaft.
        if (Math.abs(me.x - (h.x + 0.5)) < 1 && Math.abs(me.z - (h.z + 0.5)) < 1 && me.y < h.y + 1) { keep.push(h); continue; }
        const filler = FILLER.find(n => bot.inventory.items().some(i => i.name === n));
        if (!filler) { keep.push(h); continue; }
        try {
            assertActionOwner(bot);
            if (d > 4) await goToPosition(bot, h.x, h.y + 1, h.z, 2);
            const ok = await placeBlock(bot, filler, h.x, h.y, h.z, 'bottom', false);
            if (ok) { capped++; log(bot, `Filled in the dig hole at (${h.x}, ${h.y}, ${h.z}) with ${filler}.`); continue; }
        } catch (error) { assertActionOwner(bot); }
        keep.push(h);
    }
    saveShafts(bot, keep);
    return capped;
}

export async function digDown(bot, distance = 10) {
    assertActionOwner(bot);
    /**
     * Digs down a specified distance. Will stop if it reaches lava, water, or a fall of >=4 blocks below the bot.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {int} distance, distance to dig down.
     * @returns {Promise<boolean>} true if successfully dug all the way down.
     * @example
     * await skills.digDown(bot, 10);
     **/

    let start_block_pos = bot.blockAt(bot.entity.position).position;
    let topBroken = null;
    const done = (result) => {
        if (topBroken) {
            recordShaft(bot, topBroken);
            log(bot, `Note: the hole at (${topBroken.x}, ${topBroken.y}, ${topBroken.z}) is filled in again when you are back at the surface (goToSurface).`);
        }
        return result;
    };
    for (let i = 1; i <= distance; i++) {
        const targetBlock = bot.blockAt(start_block_pos.offset(0, -i, 0));
        let belowBlock = bot.blockAt(start_block_pos.offset(0, -i-1, 0));

        if (!targetBlock || !belowBlock) {
            log(bot, `Dug down ${i-1} blocks, but reached the end of the world.`);
            return done(true);
        }

        // Check for lava, water
        if (targetBlock.name === 'lava' || targetBlock.name === 'water' || 
            belowBlock.name === 'lava' || belowBlock.name === 'water') {
            log(bot, `Dug down ${i-1} blocks, but reached ${belowBlock ? belowBlock.name : '(lava/water)'}`)
            return done(false);
        }

        const MAX_FALL_BLOCKS = 2;
        let num_fall_blocks = 0;
        for (let j = 0; j <= MAX_FALL_BLOCKS; j++) {
            if (!belowBlock || (belowBlock.name !== 'air' && belowBlock.name !== 'cave_air')) {
                break;
            }
            num_fall_blocks++;
            belowBlock = bot.blockAt(belowBlock.position.offset(0, -1, 0));
        }
        if (num_fall_blocks > MAX_FALL_BLOCKS) {
            log(bot, `Dug down ${i-1} blocks, but reached a drop below the next block.`);
            return done(false);
        }

        if (targetBlock.name === 'air' || targetBlock.name === 'cave_air') {
            log(bot, 'Skipping air block');
            console.log(targetBlock.position);
            continue;
        }

        let dug = await breakBlockAt(bot, targetBlock.position.x, targetBlock.position.y, targetBlock.position.z);
        if (!dug) {
            log(bot, 'Failed to dig block at position:' + targetBlock.position);
            return done(false);
        }
        if (!topBroken) topBroken = targetBlock.position.clone ? targetBlock.position.clone() : targetBlock.position;
    }
    log(bot, `Dug down ${distance} blocks.`);
    return done(true);
}

// Cave escape: a cave of stone has no walkable way out when the bot has no pickaxe (walkStopsAt refuses to
// plan through blocks it cannot harvest), so the pathfinder exhausts the cave pocket and returns noPath - no
// search budget would find a route because none exists. GoToSurface therefore digs a staircase up instead:
// clear the two blocks in front and one level up, step up onto the block in front, repeat.
const ESCAPE_LIQUIDS = new Set(['water', 'lava', 'flowing_water', 'flowing_lava', 'bubble_column']);
const ESCAPE_FALLING = new Set(['sand', 'gravel', 'red_sand', 'suspicious_sand', 'suspicious_gravel']);
const isAirName = name => !name || name === 'air' || name === 'cave_air' || name === 'void_air';

// Out of the cave: sky all the way up above the bot's head, and a way out of the stairwell onto the surface
// (a free cell to walk into, or a block one up to jump onto).
function hasOpenSky(bot, p) {
    const top = bot.game?.buildHeight ?? 320;
    for (let y = p.y + 2; y <= top; y++) {
        const block = bot.blockAt(new Vec3(p.x, y, p.z));
        if (block && !isAirName(block.name)) return false;
    }
    return true;
}
function canStepOut(bot, p) {
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const bx = p.x + dx, bz = p.z + dz;
        const atFeet = bot.blockAt(new Vec3(bx, p.y, bz));
        const atHead = bot.blockAt(new Vec3(bx, p.y + 1, bz));
        if (!atFeet || !atHead) continue;
        if (isAirName(atFeet.name) && isAirName(atHead.name)) {
            const floor = bot.blockAt(new Vec3(bx, p.y - 1, bz));
            if (floor && !isAirName(floor.name) && !ESCAPE_LIQUIDS.has(floor.name)) return true; // walk out
        } else if (!isAirName(atFeet.name) && !ESCAPE_LIQUIDS.has(atFeet.name) && isAirName(atHead.name)) {
            const above = bot.blockAt(new Vec3(bx, p.y + 2, bz));
            if (above && isAirName(above.name)) return true; // jump onto it and out
        }
    }
    return false;
}

// How long this block takes to break with the best thing the bot carries (hand included).
function escapeDigMs(bot, block) {
    if (isAirName(block?.name)) return 0;
    let tool = null;
    try { tool = bot.pathfinder?.bestHarvestTool?.(block) ?? null; } catch {}
    try {
        return block.digTime(tool ? tool.type : null, false, false, false, [], bot.entity?.effects ?? {});
    } catch { return Infinity; }
}

// Can the bot dig its way one block up in this direction? The block in front (its top is the new floor) must
// be solid, the two cells above it openable, and nothing above them may be water/lava (it would pour in) or
// sand/gravel (it would fall on the bot). Rock that would take forever by hand (obsidian) is skipped too.
function canDigStaircaseStep(bot, feet, [dx, dz]) {
    const bx = feet.x + dx, bz = feet.z + dz;
    const floor = bot.blockAt(new Vec3(bx, feet.y, bz));
    if (!floor || isAirName(floor.name) || ESCAPE_LIQUIDS.has(floor.name)) return false;
    for (const y of [feet.y + 1, feet.y + 2]) {
        const cell = bot.blockAt(new Vec3(bx, y, bz));
        if (!cell || ESCAPE_LIQUIDS.has(cell.name)) return false;
        if (!isAirName(cell.name) && escapeDigMs(bot, cell) > 15000) return false;
    }
    const above = bot.blockAt(new Vec3(bx, feet.y + 3, bz));
    if (above && (ESCAPE_LIQUIDS.has(above.name) || ESCAPE_FALLING.has(above.name))) return false;
    return true;
}

// How many air cells are there in a row above the bot's feet (up to 64): a shaft it could pillar up.
function openAbove(bot, p) {
    let n = 0;
    for (let y = p.y; y < p.y + 64; y++) {
        const b = bot.blockAt(new Vec3(p.x, y, p.z));
        if (!b || !isAirName(b.name)) break;
        n++;
    }
    return n;
}

// No pickaxe in the inventory? Make one on the spot before hand-digging stone (7.5 s a block by hand against
// 0.4 s with a stone pickaxe): planks from a log, sticks, then stone (if there is cobblestone) or wooden.
async function ensurePickaxe(bot) {
    if (bot.inventory.items().some(i => i.name.endsWith('_pickaxe'))) return true;
    const inv = () => world.getInventoryCounts(bot);
    try {
        if (!Object.keys(inv()).some(k => k.endsWith('_planks') && inv()[k] > 0)) {
            const logName = Object.keys(inv()).find(k => /_(log|stem)$/.test(k) && inv()[k] > 0);
            if (logName) await craftRecipe(bot, logName.replace(/_(log|stem)$/, '_planks'), 1);
        }
        if ((inv()['stick'] || 0) < 2) await craftRecipe(bot, 'stick', 2);
        if ((inv()['cobblestone'] || 0) >= 3 && await craftRecipe(bot, 'stone_pickaxe', 1)) return true;
        await craftRecipe(bot, 'wooden_pickaxe', 1);
    } catch {}
    const ok = bot.inventory.items().some(i => i.name.endsWith('_pickaxe'));
    if (ok) log(bot, 'Crafted a pickaxe on the spot to dig upward.');
    return ok;
}

// If there is a 1x1 shaft of air straight above the bot and it carries blocks, pillar up it with the
// pathfinder's tower move (jump and place a block under itself) - much faster than stair-case digging from a
// hole. Returns true when it climbed.
async function pillarUp(bot, maxUp = 48) {
    const counts = world.getInventoryCounts(bot);
    const block = ['cobblestone', 'dirt', 'netherrack', 'stone', 'cobbled_deepslate', 'andesite', 'diorite', 'granite'].find(n => (counts[n] || 0) > 0);
    if (!block) return false;
    const p = bot.entity.position.floored();
    const up = Math.min(maxUp, openAbove(bot, p) - 2); // feet land one below the shaft's topmost air cell (head room)
    if (up < 2) return false;
    navigationWork++;
    try {
        const moves = new pf.Movements(bot);
        moves.allow1by1towers = true;
        moves.allowParkour = false;
        moves.canDig = false;
        moves.scafoldingBlocks = [bot.registry.itemsByName[block].id];
        bot.pathfinder.setMovements(moves);
        await bot.pathfinder.goto(new pf.goals.GoalBlock(p.x, p.y + up, p.z));
        const climbed = bot.entity.position.floored().y > p.y + 1;
        if (climbed) log(bot, `Pillared up ${bot.entity.position.floored().y - p.y} blocks with ${block}.`);
        return climbed;
    } catch { return false; }
    finally { navigationWork--; }
}

async function digStaircaseUp(bot, maxSteps = 96, maxMs = 150000) {
    const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
    let last = null, dug = 0, pickChecked = false;
    const deadline = Date.now() + maxMs;
    navigationWork++; // digging by hand takes seconds per block; do not let unstuck "move away" mid-step
    try {
        for (let step = 0; step < maxSteps; step++) {
            if (bot.interrupt_code) return false;
            if (Date.now() > deadline) {
                const p = bot.entity.position.floored();
                log(bot, `Stopped digging upward at the time limit: at (${p.x}, ${p.y}, ${p.z}) after digging ${dug} blocks. Call goToSurface again to continue.`);
                return false;
            }
            const p = bot.entity.position.floored();
            if (hasOpenSky(bot, p) && canStepOut(bot, p)) {
                log(bot, `Reached the surface at (${p.x}, ${p.y}, ${p.z}) after digging ${dug} blocks.`);
                return true;
            }
            const order = last ? [last, ...dirs.filter(d => d[0] !== last[0] || d[1] !== last[1])] : dirs;
            const dir = order.find(d => canDigStaircaseStep(bot, p, d));
            if (!dir) {
                log(bot, `Cannot dig upward from (${p.x}, ${p.y}, ${p.z}): water, lava, falling sand or unbreakable rock is in the way here. Try another spot or find the cave opening.`);
                return false;
            }
            last = dir;
            const bx = p.x + dir[0], bz = p.z + dir[1];
            for (const y of [p.y + 1, p.y + 2]) {
                const cell = bot.blockAt(new Vec3(bx, y, bz));
                if (!cell || isAirName(cell.name)) continue;
                // Stone by hand takes 7.5 s: make a pickaxe on the spot first if we have none.
                if (!pickChecked && escapeDigMs(bot, cell) > 1200 && !bot.inventory.items().some(i => i.name.endsWith('_pickaxe'))) {
                    pickChecked = true;
                    await ensurePickaxe(bot);
                }
                try {
                    try { await bot.tool?.equipForBlock?.(cell); } catch {}
                    await bot.dig(cell, true);
                    dug++;
                } catch (error) {
                    log(bot, `Could not dig ${cell.name} at (${bx}, ${y}, ${bz}): ${error.message}`);
                    return false;
                }
            }
            try {
                await goToGoal(bot, new pf.goals.GoalBlock(bx, p.y + 1, bz));
            } catch (error) {
                // Fallback for a plain 1-block hop the pathfinder failed to plan (the bot often straddles
                // block edges in a 1-wide staircase): face the step, jump and walk onto it.
                let hopped = false;
                try {
                    await bot.lookAt(new Vec3(bx + 0.5, p.y + 2, bz + 0.5), true);
                    bot.setControlState('jump', true); bot.setControlState('forward', true);
                    await new Promise(r => setTimeout(r, 700));
                    bot.setControlState('jump', false); bot.setControlState('forward', false);
                    await new Promise(r => setTimeout(r, 250));
                    hopped = bot.entity.position.floored().y >= p.y + 1;
                } catch {}
                if (!hopped) {
                    log(bot, `Dug the step at (${bx}, ${p.y + 1}, ${bz}) but could not climb onto it: ${error.message}`);
                    return false;
                }
            }
            if (step % 4 === 3) {
                const q = bot.entity.position.floored();
                log(bot, `Digging up: at y=${q.y}, ${dug} blocks dug, ${Math.max(0, Math.round((deadline - Date.now()) / 1000))} s left.`);
            }
        }
        log(bot, `Still underground after digging ${dug} blocks; stopping.`);
        return false;
    } finally {
        navigationWork--;
    }
}

export async function goToSurface(bot) {
    assertActionOwner(bot);
    /**
     * Navigate to the surface (highest non-air block at current x,z). Walks there when a way exists; if none
     * does (trapped in a cave), pillars up an open shaft when there is one, else digs a staircase up to the
     * open air (time-limited: call again to continue).
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true if the surface was reached, false otherwise.
     **/
    // Under/inside a blueprint footprint (e.g. the tunnel cut under the bridge) digging upward is refused by the
    // blueprint no-dig guard: say so at once instead of a 130 s failed walk/dig attempt, and tell it to walk out.
    const here = bot.entity.position;
    const fp = blueprintAt(bot._agentRef, { x: here.x, y: here.y + 1, z: here.z }) || blueprintAt(bot._agentRef, { x: here.x, y: here.y + 2, z: here.z });
    if (fp) {
        log(bot, `You are under or inside the ${fp} blueprint footprint - digging up here is refused (blueprints are no-dig zones; see <saved_blueprints> for its bounds). Walk OUT of the footprint first (to a column outside the box), then call goToSurface again.`);
        return false;
    }
    const pos = bot.entity.position;
    for (let y = 360; y > -64; y--) { // probably not the best way to find the surface but it works
        const block = bot.blockAt(new Vec3(pos.x, y, pos.z));
        if (!block || block.name === 'air' || block.name === 'cave_air') {
            continue;
        }
        if (await goToPosition(bot, block.position.x, block.position.y + 1, block.position.z, 0)) {
            log(bot, `Going to the surface at y=${y+1}.`);
            try { await capShafts(bot); } catch (error) { assertActionOwner(bot); }
            return true;
        }
        log(bot, `No walk to the surface at y=${y+1} exists.`);
        // 1) A shaft of air straight above the bot: pillar up it (jump-place) - fast, no digging.
        if (await pillarUp(bot)) {
            const p = bot.entity.position.floored();
            if (hasOpenSky(bot, p) && canStepOut(bot, p)) { log(bot, `Reached the surface at (${p.x}, ${p.y}, ${p.z}) by pillaring up.`); try { await capShafts(bot); } catch (error) { assertActionOwner(bot); } return true; }
            log(bot, `Pillared up to (${p.x}, ${p.y}, ${p.z}); digging the rest of the way.`);
        }
        // 2) Otherwise dig a staircase up, within a time budget.
        const up = await digStaircaseUp(bot);
        if (up) { try { await capShafts(bot); } catch (error) { assertActionOwner(bot); } }
        return up;
    }
    log(bot, 'Could not find the surface above here.');
    return false;
}

export async function useToolOn(bot, toolName, targetName) {
    assertActionOwner(bot);
    /**
     * Equip a tool and use it on the nearest target.
     * @param {MinecraftBot} bot
     * @param {string} toolName - item name of the tool to equip, or "hand" for no tool.
     * @param {string} targetName - entity type, block type, or "nothing" for no target
     * @returns {Promise<boolean>} true if action succeeded
     */
    if (toolName !== 'hand' && bot.game.gameMode !== 'creative' &&
        !bot.inventory.slots.some(slot => slot?.name === toolName)) {
        log(bot, `You do not have any ${toolName} to use.`);
        return false;
    }

    targetName = targetName.toLowerCase();
    if (targetName === 'nothing') {
        const equipped = await equip(bot, toolName);
        if (!equipped) {
            return false;
        }
        await bot.activateItem();
        log(bot, `Used ${toolName}.`);
    } else if (world.isEntityType(targetName)) {
        const entity = world.getNearestEntityWhere(bot, e => e.name === targetName, 64);
        if (!entity) {
            log(bot, `Could not find any ${targetName}.`);
            return false;
        }
        await goToPosition(bot, entity.position.x, entity.position.y, entity.position.z);
        if (toolName === 'hand') {
            await bot.unequip('hand');
        }
        else {
            const equipped = await equip(bot, toolName);
            if (!equipped) return false;
        }
        await bot.useOn(entity);
        log(bot, `Used ${toolName} on ${targetName}.`);
    } else {
        let block = null;
        if (targetName === 'water' || targetName === 'lava') {
            // we want to get liquid source blocks, not flowing blocks
            // so search for blocks with metadata 0 (not flowing)
            let blocks = world.getNearestBlocksWhere(bot, block => block.name === targetName && block.metadata === 0, 64, 1);
            if (blocks.length === 0) {
                log(bot, `Could not find any source ${targetName}.`);
                return false;
            }
            block = blocks[0];
        }
        else {
            block = world.getNearestBlock(bot, targetName, 64);
        }
        if (!block) {
            log(bot, `Could not find any ${targetName}.`);
            return false;
        }
        return await useToolOnBlock(bot, toolName, block);
    }

    return true;
 }

 export async function useToolOnBlock(bot, toolName, block) {
    assertActionOwner(bot);
    /**
     * Use a tool on a specific block.
     * @param {MinecraftBot} bot
     * @param {string} toolName - item name of the tool to equip, or "hand" for no tool.
     * @param {Block} block - the block reference to use the tool on.
     * @returns {Promise<boolean>} true if action succeeded
     */

    const distance = toolName === 'water_bucket' && block.name !== 'lava' ? 1.5 : 2;
    await goToPosition(bot, block.position.x, block.position.y, block.position.z, distance);
    await bot.lookAt(block.position.offset(0.5, 0.5, 0.5));

    // if block in view is closer than the target block, it is in our way. try to move closer
    const viewBlocked = () => {
        const blockInView = bot.blockAtCursor(5);
        const headPos = bot.entity.position.offset(0, bot.entity.height, 0);
        if (!blockInView || blockInView.position.equals(block.position)) return false;
        // A door is two blocks tall: looking at the lower half from standing height the ray hits the UPPER
        // half first. That other half of the same door is not "in the way" - clicking either half opens or
        // closes it. (This was why useOn on the base door failed with "Block spruce_door is in the way".)
        if (/_door$/.test(block.name) && blockInView.name === block.name &&
            blockInView.position.x === block.position.x && blockInView.position.z === block.position.z &&
            Math.abs(blockInView.position.y - block.position.y) === 1) return false;
        return blockInView.position.distanceTo(headPos) < block.position.distanceTo(headPos);
    }
    const blockInView = bot.blockAtCursor(5);
    if (viewBlocked()) {
        log(bot, `Block ${blockInView.name} is in the way, moving closer...`);
        // choose random block next to target block, go to it
        const nearbyPos = block.position.offset(Math.random() * 2 - 1, 0, Math.random() * 2 - 1);
        await goToPosition(bot, nearbyPos.x, nearbyPos.y, nearbyPos.z, 1);
        await bot.lookAt(block.position.offset(0.5, 0.5, 0.5));
        if (viewBlocked()) {
            const blockInView = bot.blockAtCursor(5);
            log(bot, `Block ${blockInView.name} is in the way, not using ${toolName}.`);
            return false;
        }
    }

    const equipped = await equip(bot, toolName);

    if (!equipped) {
        log(bot, `Could not equip ${toolName}.`);
        return false;
    }
    if (toolName.includes('bucket')) {
        await bot.activateItem();
    }
    else {
        await bot.activateBlock(block);
    }
    log(bot, `Used ${toolName} on ${block.name}.`);
    return true;
 }

export async function fillBox(bot, blockType, x1, y1, z1, x2, y2, z2, { hollow = false, maxBlocks = 128 } = {}) {
    assertActionOwner(bot);
    /**
     * Fill a rectangular box between two corners with one block type in a single action: floors, walls,
     * ceilings and room shells. Only empty spots (air, water, plants) are filled; blocks already of the
     * type are skipped, other blocks are left alone. Blocks are placed bottom-up, nearest first.
     * @returns {Promise<boolean>} true when the work it planned was done (false if nothing could be placed).
     */
    blockType = mc.normalizeMinecraftName(blockType);
    const minX = Math.floor(Math.min(x1, x2)), maxX = Math.floor(Math.max(x1, x2));
    const minY = Math.floor(Math.min(y1, y2)), maxY = Math.floor(Math.max(y1, y2));
    const minZ = Math.floor(Math.min(z1, z2)), maxZ = Math.floor(Math.max(z1, z2));
    const empty = ['air', 'cave_air', 'void_air', 'water', 'lava', 'grass', 'short_grass', 'tall_grass', 'snow', 'dead_bush', 'fern'];
    const itemName = mc.placingItemName(blockType);

    let present = 0, occupied = 0;
    const todo = [];
    for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
            for (let z = minZ; z <= maxZ; z++) {
                if (hollow && x !== minX && x !== maxX && y !== minY && y !== maxY && z !== minZ && z !== maxZ) continue;
                const block = bot.blockAt(new Vec3(x, y, z));
                if (!block) continue;
                if (block.name === blockType) { present++; continue; }
                if (!empty.includes(block.name)) { occupied++; continue; }
                todo.push(new Vec3(x, y, z));
            }
        }
    }
    if (!todo.length) {
        log(bot, `fillBlocks ${blockType}: nothing to place (${present} already there, ${occupied} other blocks left alone).`);
        return true;
    }
    const available = bot.inventory.items().filter(i => i.name === itemName).reduce((n, i) => n + i.count, 0);
    if (available <= 0) {
        log(bot, `Don't have any ${itemName} to place.`);
        return false;
    }
    const planned = todo.length;
    const work = todo.slice(0, Math.min(maxBlocks, available));
    const pos = bot.entity.position;
    work.sort((a, b) => a.y - b.y || a.distanceTo(pos) - b.distanceTo(pos));
    let placed = 0;
    bot.output = '';
    for (const p of work) {
        assertActionOwner(bot);
        try {
            if (await placeBlock(bot, blockType, p.x, p.y, p.z, 'bottom')) placed++;
        } catch (error) {
            assertActionOwner(bot);
        }
        bot.output = '';
    }
    const left = planned - placed;
    log(bot, `fillBlocks ${blockType}: placed ${placed} of ${planned} empty spots (${present} already there, ${occupied} other blocks left alone)` + (left ? `; ${left} not placed - call fillBlocks again to continue.` : '.'));
    return left === 0 || placed > 0;
}

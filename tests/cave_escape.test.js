// A stone cave has no walkable way out for a bot with no pickaxe: the pathfinder may not plan through rock
// it cannot harvest, so the search exhausts the cave and reports noPath. goToSurface then digs a staircase
// up: two blocks cleared one level up in front, step up, repeat. Water, lava or falling sand above stops it.
import test from 'node:test';
import assert from 'node:assert/strict';
import minecraftData from 'minecraft-data';
import pf from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import settings from '../settings.js';
import { setSettings } from '../src/agent/settings.js';
import { initBot } from '../src/utils/mcdata.js';
import { goToSurface } from '../src/agent/library/skills.js';

const version = '1.21.11';

// Solid stone up to y=70, open air above; `special` puts other blocks (water, gravel, ...) at a position.
function caveBot({ special = {} } = {}) {
    const registry = minecraftData(version);
    const broken = new Set();
    const bot = {
        registry, version, game: { minY: -64, buildHeight: 320 }, output: '', interrupt_code: false,
        entity: { position: new Vec3(0.5, 64, 0.5), isInLava: false, effects: {} },
        modes: { isOn: () => false, pause() {}, unpause() {} },
        blockAt(pos) {
            const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z);
            const key = `${x},${y},${z}`;
            if (broken.has(key)) return { name: 'air', position: new Vec3(x, y, z), digTime: () => 0 };
            const name = special[key] ?? (y <= 70 ? 'stone' : 'air');
            return { name, position: new Vec3(x, y, z), digTime: () => (name === 'stone' ? 7500 : 0) };
        },
        dig: async block => { broken.add(`${block.position.x},${block.position.y},${block.position.z}`); },
        pathfinder: {
            // Walking to the surface finds no route; the one-block step up onto a dug ledge does.
            *getPathFromTo(_movements, _start, goal) {
                yield { result: { status: goal instanceof pf.goals.GoalBlock ? 'success' : 'noPath', path: [] } };
            },
            thinkTimeout: 5000, setMovements() {}, setGoal() {}, stop() {},
            goto: async goal => {
                // No route to the surface: goto rejects as the pathfinder does when its search finds no way.
                if (!(goal instanceof pf.goals.GoalBlock)) throw Object.assign(new Error('No path to the goal!'), { name: 'NoPath' });
                bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
            },
        },
    };
    return { bot, broken };
}

test('trapped in stone with no way to walk out, goToSurface digs a staircase to the open air', async () => {
    setSettings({ ...settings, minecraft_version: version, minecraft_edition: 'java', host: '127.0.0.1', port: 1, auth: 'offline' });
    const loader = initBot('GameData');
    loader.on('error', () => {});
    loader.emit('login');
    loader.end();
    const { bot, broken } = caveBot();
    assert.equal(await goToSurface(bot), true);
    // Feet at y=70, the surface block layer: the stairwell is open to the sky above and the block at (7,70)
    // can be stepped onto to leave it.
    assert.deepEqual(bot.entity.position.floored(), new Vec3(6, 70, 0));
    assert.equal(bot.blockAt(new Vec3(7, 70, 0)).name, 'stone');
    assert.equal(bot.blockAt(new Vec3(7, 71, 0)).name, 'air');
    assert.equal(broken.size, 11, 'two blocks per step for five steps, one for the last (its head cell was air)');
    assert.match(bot.output, /digging a staircase up/);
    assert.match(bot.output, /Reached the surface/);
});

test('the staircase stops when water sits right above the step instead of flooding the shaft', async () => {
    setSettings({ ...settings, minecraft_version: version, minecraft_edition: 'java', host: '127.0.0.1', port: 1, auth: 'offline' });
    const loader = initBot('GameData');
    loader.on('error', () => {});
    loader.emit('login');
    loader.end();
    // Water just above head height all around: anywhere the bot digs up would pour in on it.
    const special = {};
    for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) special[`${x},67,${z}`] = 'water';
    const { bot, broken } = caveBot({ special });
    assert.equal(await goToSurface(bot), false);
    assert.equal(broken.size, 0, 'nothing is dug under water');
    assert.equal(Math.floor(bot.entity.position.y), 64, 'the bot stays where it was');
    assert.match(bot.output, /Cannot dig upward/);
});

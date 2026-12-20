import { assertActionOwner } from '../action_context.js';
import { log, breakBlockAt, pickupNearbyItems } from './skills.js';
import { isProtected } from '../../utils/protected_areas.js';

// The pathfinder may still place scaffolding blocks while a skill runs (a dirt/cobblestone tower to reach a
// high log, a block to bridge a gap). Track every scaffold block that appears near the bot during the call and
// take it down again afterwards, so the bot never leaves towers or stray blocks behind. Only blocks that were
// air/natural ground cover before and are plain scaffolding (cobblestone, dirt) and outside the base count.
// Any plain block the pathfinder tends to grab for scaffolding. Only blocks that were air/open before and were
// placed during this one skill call are tracked, so natural terrain is never touched.
const SCAFFOLD = new Set(['cobblestone', 'dirt', 'stone', 'cobbled_deepslate', 'netherrack', 'andesite', 'diorite', 'granite', 'sand', 'gravel', 'oak_planks', 'spruce_planks']);
const wasOpen = b => !b || b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air' ||
    /grass$|snow$|fern$|_flower$|_sapling$|dead_bush$/.test(b.name || '');

export function trackScaffolding(bot) {
    const placed = new Map();
    const near = p => bot.entity && p.distanceTo(bot.entity.position) < 24;
    const onBlockUpdate = (oldBlock, newBlock) => {
        if (!newBlock?.position || !newBlock.name) return;
        if (!wasOpen(oldBlock)) return;
        if (!SCAFFOLD.has(newBlock.name) || isProtected(newBlock.position) || !near(newBlock.position)) return;
        placed.set(`${newBlock.position.x},${newBlock.position.y},${newBlock.position.z}`, newBlock.position.clone());
    };
    bot.on('blockUpdate', onBlockUpdate);
    return {
        placed,
        async cleanup() {
            bot.off('blockUpdate', onBlockUpdate);
            if (!placed.size) return 0;
            let removed = 0;
            // Top-down so a tower comes down from the top.
            const positions = [...placed.values()].sort((a, b) => b.y - a.y);
            for (const p of positions) {
                if (bot.interrupt_code) break;
                const b = bot.blockAt(p);
                if (!b || !SCAFFOLD.has(b.name) || isProtected(p)) continue;
                try { if (await breakBlockAt(bot, p.x, p.y, p.z)) removed++; } catch (e) { assertActionOwner(bot); }
            }
            if (removed) {
                try { await pickupNearbyItems(bot); } catch {}
                log(bot, `Took down ${removed} scaffold block${removed > 1 ? 's' : ''} it had placed while reaching the target.`);
            }
            return removed;
        },
    };
}

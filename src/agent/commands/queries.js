import * as world from '../library/world.js';
import * as mc from '../../utils/mcdata.js';
import { getCommandDocs } from './index.js';
import convoManager from '../conversation.js';
import { checkLevelBlueprint, checkBlueprint } from '../tasks/construction_tasks.js';
import { load } from 'cheerio';

const pad = (str) => {
    return '\n' + str + '\n';
}

// Plain GET with an honest user agent. Sites that refuse bots are reported as such, not worked around.
async function webGet(url, headers = {}) {
    const response = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Mindcraft-bot/1.0)', 'Accept': 'text/html,application/json;q=0.9,*/*;q=0.8', ...headers },
        redirect: 'follow', signal: AbortSignal.timeout(20000),
    });
    if (response.status === 403 || response.status === 429) throw new Error(`HTTP ${response.status} (this site refuses automated clients; try another result)`);
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return await response.text();
}

// queries are commands that just return strings and don't affect anything in the world
export const queryList = [
    {
        name: "!stats",
        description: "Get your bot's location, health, hunger, and time of day.", 
        perform: function (agent) {
            let bot = agent.bot;
            let res = 'STATS';
            let pos = bot.entity.position;
            // display position to 2 decimal places
            res += `\n- Position: x: ${pos.x.toFixed(2)}, y: ${pos.y.toFixed(2)}, z: ${pos.z.toFixed(2)}`;
            // Gameplay
            res += `\n- Gamemode: ${bot.game.gameMode}`;
            res += `\n- Health: ${(Math.round((bot.health ?? 0) * 10) / 10)} / 20`;
            res += `\n- Hunger: ${Math.round(bot.food)} / 20`;
            res += `\n- Biome: ${world.getBiomeName(bot)}`;
            let weather = "Clear";
            if (bot.rainState > 0)
                weather = "Rain";
            if (bot.thunderState > 0)
                weather = "Thunderstorm";
            res += `\n- Weather: ${weather}`;
            // let block = bot.blockAt(pos);
            // res += `\n- Artficial light: ${block.skyLight}`;
            // res += `\n- Sky light: ${block.light}`;
            // light properties are bugged, they are not accurate


            // Real minutes matter for planning trips: a day is 20 min, dark from 12542 to 23459 ticks (20 ticks/s).
            const t = bot.time.timeOfDay;
            const dark = t >= 12542 && t < 23459;
            const mins = ticks => Math.max(0, Math.round(ticks / 1200));
            res += dark ? `\n- Time: Night (about ${mins(23459 - t)} min until sunrise)`
                : `\n- Time: ${t < 6000 || t >= 23459 ? 'Morning' : 'Afternoon'} (about ${mins((12542 - t + 24000) % 24000)} min of daylight left)`;

            // get the bot's current action
            let action = agent.actions.currentActionLabel;
            if (agent.isIdle())
                action = 'Idle';
            res += `\n- Current Action: ${action}`;


            let players = world.getNearbyPlayerNames(bot);
            let bots = convoManager.getInGameAgents().filter(b => b !== agent.name);
            players = players.filter(p => !bots.includes(p));

            res += '\n- Nearby Human Players: ' + (players.length > 0 ? players.join(', ') : 'None.');
            res += '\n- Nearby Bot Players: ' + (bots.length > 0 ? bots.join(', ') : 'None.');

            res += '\n' + agent.bot.modes.getMiniDocs() + '\n';
            return pad(res);
        }
    },
    {
        name: "!inventory",
        description: "Get your bot's inventory.",
        perform: function (agent) {
            let bot = agent.bot;
            let inventory = world.getInventoryCounts(bot);
            let res = 'INVENTORY';
            for (const item in inventory) {
                if (inventory[item] && inventory[item] > 0)
                    res += `\n- ${item}: ${inventory[item]}`;
            }
            if (res === 'INVENTORY') {
                res += ': Nothing';
            }
            else if (agent.bot.game.gameMode === 'creative') {
                res += '\n(You have infinite items in creative mode. You do not need to gather resources!!)';
            }

            let helmet = bot.inventory.slots[5];
            let chestplate = bot.inventory.slots[6];
            let leggings = bot.inventory.slots[7];
            let boots = bot.inventory.slots[8];
            res += '\nWEARING: ';
            if (helmet)
                res += `\nHead: ${helmet.name}`;
            if (chestplate)
                res += `\nTorso: ${chestplate.name}`;
            if (leggings)
                res += `\nLegs: ${leggings.name}`;
            if (boots)
                res += `\nFeet: ${boots.name}`;
            if (!helmet && !chestplate && !leggings && !boots)
                res += 'Nothing';

            return pad(res);
        }
    },
    {
        name: "!nearbyBlocks",
        description: "Get the blocks near the bot.",
        perform: function (agent) {
            let bot = agent.bot;
            let res = 'NEARBY_BLOCKS';
            let blocks = world.getNearestBlocks(bot);
            let block_details = new Set();
            
            for (let block of blocks) {
                let details = block.name;
                if (block.name === 'water' || block.name === 'lava') {
                    details += block.metadata === 0 ? ' (source)' : ' (flowing)';
                }
                block_details.add(details);
            }
            for (let details of block_details) {
                res += `\n- ${details}`;
            }
            if (block_details.size === 0) {
                res += ': none';
            } 
            else {
                res += '\n- ' + world.getSurroundingBlocks(bot).join('\n- ');
                res += `\n- First Solid Block Above Head: ${world.getFirstBlockAboveHead(bot, null, 32)}`;
            }
            return pad(res);
        }
    },
    {
        name: "!craftable",
        description: "Get the craftable items with the bot's inventory.",
        perform: function (agent) {
            let craftable = world.getCraftableItems(agent.bot);
            let res = 'CRAFTABLE_ITEMS';
            for (const item of craftable) {
                res += `\n- ${item}`;
            }
            if (res == 'CRAFTABLE_ITEMS') {
                res += ': none';
            }
            return pad(res);
        }
    },
    {
        name: "!entities",
        description: "Get the nearby players and entities.",
        perform: function (agent) {
            let bot = agent.bot;
            let res = 'NEARBY_ENTITIES';
            let players = world.getNearbyPlayerNames(bot);
            let bots = convoManager.getInGameAgents().filter(b => b !== agent.name);
            players = players.filter(p => !bots.includes(p));

            for (const player of players) {
                res += `\n- Human player: ${player}`;
            }
            for (const bot of bots) {
                res += `\n- Bot player: ${bot}`;
            }

            let nearbyEntities = world.getNearbyEntities(bot);
            let entityCounts = {};
            let villagerIds = [];
            let babyVillagerIds = [];
            let villagerDetails = []; // Store detailed villager info including profession
            
            for (const entity of nearbyEntities) {
                if (entity.type === 'player' || entity.name === 'item')
                    continue;
                    
                if (!entityCounts[entity.name]) {
                    entityCounts[entity.name] = 0;
                }
                entityCounts[entity.name]++;
                
                if (entity.name === 'villager') {
                    if (entity.metadata && entity.metadata[16] === true) {
                        babyVillagerIds.push(entity.id);
                    } else {
                        const profession = world.getVillagerProfession(entity);
                        villagerIds.push(entity.id);
                        villagerDetails.push({
                            id: entity.id,
                            profession: profession
                        });
                    }
                }
            }
            
            for (const [entityType, count] of Object.entries(entityCounts)) {
                if (entityType === 'villager') {
                    let villagerInfo = `${count} ${entityType}(s)`;
                    if (villagerDetails.length > 0) {
                        const detailStrings = villagerDetails.map(v => `(${v.id}:${v.profession})`);
                        villagerInfo += ` - Adults: ${detailStrings.join(', ')}`;
                    }
                    if (babyVillagerIds.length > 0) {
                        villagerInfo += ` - Baby IDs: ${babyVillagerIds.join(', ')} (babies cannot trade)`;
                    }
                    res += `\n- entities: ${villagerInfo}`;
                } else {
                    res += `\n- entities: ${count} ${entityType}(s)`;
                }
            }
            
            if (res == 'NEARBY_ENTITIES') {
                res += ': none';
            }
            return pad(res);
        }
    },
    {
        name: "!modes",
        description: "Get all available modes and their docs and see which are on/off.",
        perform: function (agent) {
            return agent.bot.modes.getDocs();
        }
    },
    {
        name: '!savedPlaces',
        description: 'List all saved locations.',
        perform: async function (agent) {
            const list = agent.memory_bank.listPlaces?.() || [];
            if (!list.length) return 'No saved places yet (save one with rememberHere name).';
            const fmt = p => `- ${p.name} (${p.pos.map(v => Math.round(v)).join(',')})${p.note ? ` - ${p.note}` : ''}${Object.keys(p.found || {}).length ? ` | seen: ${Object.entries(p.found).map(([k, n]) => `${k} x${n}`).join(', ')}` : ''}`;
            const owner = list.filter(p => p.source === 'owner'), bot = list.filter(p => p.source !== 'owner');
            let out = 'Saved places:';
            if (owner.length) out += '\nOwner-set places (set by the owners:\n' + owner.map(fmt).join('\n');
            if (bot.length) out += '\nBot-remembered places (saved by you):\n' + bot.map(fmt).join('\n');
            return out;
        }
    }, 
    {
        name: '!checkBlueprintLevel',
        description: 'Check if the level is complete and what blocks still need to be placed for the blueprint',
        params: {
            'levelNum': { type: 'int', description: 'The level number to check.', domain: [0, Number.MAX_SAFE_INTEGER] }
        },
        perform: function (agent, levelNum) {
            let res = checkLevelBlueprint(agent, levelNum);
            console.log(res);
            return pad(res);
        }
    }, 
    {
        name: '!checkBlueprint',
        description: 'Check what blocks still need to be placed for the blueprint',
        perform: function (agent) {
            let res = checkBlueprint(agent);
            return pad(res);
        }
    }, 
    {
        name: '!getBlueprint',
        description: 'Get the blueprint for the building',
        perform: function (agent) {
            let res = agent.task.blueprint.explain();
            return pad(res);
        }
    }, 
    {
        name: '!getBlueprintLevel',
        description: 'Get the blueprint for the building',
        params: {
            'levelNum': { type: 'int', description: 'The level number to check.', domain: [0, Number.MAX_SAFE_INTEGER] }
        },
        perform: function (agent, levelNum) {
            let res = agent.task.blueprint.explainLevel(levelNum);
            console.log(res);
            return pad(res);
        }
    },
    {
        name: '!getCraftingPlan',
        description: "Provides a comprehensive crafting plan for a specified item. This includes a breakdown of required ingredients, the exact quantities needed, and an analysis of missing ingredients or extra items needed based on the bot's current inventory.",
        params: {
            targetItem: { 
                type: 'string', 
                description: 'The item that we are trying to craft' 
            },
            quantity: { 
                type: 'int',
                description: 'The quantity of the item that we are trying to craft',
                optional: true,
                domain: [1, Infinity, '[)'], // Quantity must be at least 1,
                default: 1
            }
        },
        perform: function (agent, targetItem, quantity = 1) {
            let bot = agent.bot;

            // Fetch the bot's inventory
            const curr_inventory = world.getInventoryCounts(bot); 
            const target_item = targetItem;
            let existingCount = curr_inventory[target_item] || 0;
            let prefixMessage = '';
            if (existingCount > 0) {
                curr_inventory[target_item] -= existingCount;
                prefixMessage = `You already have ${existingCount} ${target_item} in your inventory. If you need to craft more,\n`;
            }

            // Generate crafting plan
            try {
                let craftingPlan = mc.getDetailedCraftingPlan(target_item, quantity, curr_inventory);
                craftingPlan = prefixMessage + craftingPlan;
                return pad(craftingPlan);
            } catch (error) {
                console.error("Error generating crafting plan:", error);
                return `An error occurred while generating the crafting plan: ${error.message}`;
            }
            
            
        },
    },
    {
        name: '!searchWiki',
        description: 'Search the Minecraft Wiki for the given query.',
        params: {
            'query': { type: 'string', description: 'The query to search for.' }
        },
        perform: async function (agent, query) {
            const url = `https://minecraft.wiki/w/${query}`
            try {
                const response = await fetch(url);
                if (response.status === 404) {
                  return `${query} was not found on the Minecraft Wiki. Try adjusting your search term.`;
                }
                const html = await response.text();
                const $ = load(html);
            
                const parserOutput = $("div.mw-parser-output");
                
                parserOutput.find("table.navbox").remove();

                const divContent = parserOutput.text();
            
                return divContent.trim();
              } catch (error) {
                console.error("Error fetching or parsing HTML:", error);
                return `The following error occurred: ${error}`
              }
        }
    },
    {
        name: '!askClaude',
        description: 'Ask Claude Code - an external AI assistant with live web search - for information the game does not give you: latest Minecraft mechanics or changes, Minecraft Wiki lookups, crafting and smelting recipes, drop rates, mob behavior, or any general question. Returns Claude\'s answer as text. Use it when you are unsure about a fact.',
        params: {
            'question': { type: 'string', description: 'A clear, self-contained question or lookup request.' }
        },
        perform: async function (agent, question) {
            const os = await import('node:os');
            const path = await import('node:path');
            const { execFile } = await import('node:child_process');
            const { promisify } = await import('node:util');
            const execFileP = promisify(execFile);
            const claude = path.join(os.homedir(), '.local', 'bin', 'claude');
            const env = { ...process.env, HOME: os.homedir() };
            delete env.CLAUDECODE;
            delete env.CLAUDE_CODE_ENTRYPOINT;
            console.log('[askClaude] question:', String(question).slice(0, 200));
            try {
                const { stdout } = await execFileP(claude, ['-p', question, '--allowedTools', 'WebSearch,WebFetch', '--max-turns', '6'], {
                    cwd: process.cwd(), timeout: 120000, maxBuffer: 2 * 1024 * 1024, env
                });
                const answer = String(stdout).trim();
                console.log('[askClaude] answer length:', answer.length);
                return pad(answer ? answer.slice(0, 6000) : 'Claude returned no answer.');
            } catch (error) {
                return pad('askClaude failed: ' + (error.stderr ? String(error.stderr).slice(0, 500) : error.message));
            }
        }
    },
    {
        name: '!webSearch',
        description: 'Search the web. Returns the top results as title, URL and snippet. Use fetchPage on a result URL to read it. Good for Minecraft mechanics, recent version changes, build designs and farm/trading hall layouts.',
        params: {
            'query': { type: 'string', description: 'The search query, e.g. "minecraft villager trading hall design 1.21".' }
        },
        perform: async function (agent, query) {
            console.log('[webSearch]', String(query).slice(0, 200));
            const { hasKey, getKey } = await import('../../utils/keys.js');
            if (!hasKey('BRAVE_API_KEY')) return pad('webSearch is not set up (no BRAVE_API_KEY in keys.json). Use askClaude instead.');
            try {
                const data = JSON.parse(await webGet('https://api.search.brave.com/res/v1/web/search?count=8&q=' + encodeURIComponent(query),
                    { 'Accept': 'application/json', 'X-Subscription-Token': getKey('BRAVE_API_KEY') }));
                const strip = t => String(t || '').replace(/<[^>]+>/g, '').replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
                const results = (data.web?.results || []).slice(0, 8)
                    .map((r, n) => `${n + 1}. ${strip(r.title)}\n   ${r.url}\n   ${strip(r.description).slice(0, 300)}`);
                return pad(results.length ? results.join('\n') : 'No results. Try other words.');
            } catch (error) {
                return pad('webSearch failed: ' + error.message);
            }
        }
    },
    {
        name: '!fetchPage',
        description: 'Read a web page as plain text (scripts, menus and footers removed). Long pages come in parts of about 6000 characters; ask for the next part with part=2, 3, ...',
        params: {
            'url': { type: 'string', description: 'The full http(s) URL, e.g. from webSearch.' },
            'part': { type: 'int', description: 'Which part of a long page to read, starting at 1 (default 1).', optional: true }
        },
        perform: async function (agent, url, part) {
            const PART = 6000;
            part = Math.max(1, Number(part) || 1);
            console.log('[fetchPage]', String(url).slice(0, 200), 'part', part);
            if (!/^https?:\/\//i.test(String(url))) return pad('fetchPage needs a full http(s) URL.');
            try {
                const body = (await webGet(url)).slice(0, 3_000_000);
                let text;
                if (/^\s*</.test(body)) {
                    const $ = load(body);
                    $('script, style, noscript, svg, nav, footer, header, aside, form, iframe, table.navbox, .navbox, .mw-editsection, .reference, #toc').remove();
                    const wiki = $('div.mw-parser-output').toArray().sort((a, b) => $(b).text().length - $(a).text().length)[0];
                    const main = wiki ? $(wiki)
                        : $('article').first().length ? $('article').first()
                        : $('main').first().length ? $('main').first() : $('body');
                    main.find('br, p, div, li, tr, h1, h2, h3, h4, h5, h6').each((_, el) => { $(el).append('\n'); });
                    main.find('td, th').each((_, el) => { $(el).append(' | '); });
                    text = `${$('title').text().trim()}\n\n${main.text()}`;
                } else {
                    text = body;
                }
                text = text.replace(/[ \t\u00a0]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
                const parts = Math.max(1, Math.ceil(text.length / PART));
                if (part > parts) return pad(`The page has only ${parts} part(s).`);
                const chunk = text.slice((part - 1) * PART, part * PART);
                return pad(`[part ${part} of ${parts}]\n${chunk}` + (part < parts ? `\n[more: fetchPage with part=${part + 1}]` : ''));
            } catch (error) {
                return pad('fetchPage failed: ' + error.message);
            }
        }
    },
    {
        name: '!askDeepSeek',
        description: 'Ask DeepSeek - an external AI expert that does NOT have internet access but knows a lot of general and Minecraft knowledge. Use it for a second opinion, planning help, calculations, or questions about Minecraft mechanics/redstone/farming when the wiki result is unclear. Returns DeepSeek\'s answer as text.',
        params: {
            'question': { type: 'string', description: 'A clear, self-contained question.' }
        },
        perform: async function (agent, question) {
            console.log('[askDeepSeek] question:', String(question).slice(0, 200));
            try {
                const { getKey } = await import('../../utils/keys.js');
                const key = getKey('DEEPSEEK_API_KEY');
                const response = await fetch('https://api.deepseek.com/chat/completions', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key },
                    body: JSON.stringify({
                        model: 'deepseek-chat',
                        messages: [
                            { role: 'system', content: 'You are a concise Minecraft expert helping a Minecraft bot. Answer briefly and factually; say so when unsure.' },
                            { role: 'user', content: question }
                        ],
                        max_tokens: 800,
                        temperature: 0.3,
                        stream: false
                    }),
                    signal: AbortSignal.timeout(60000)
                });
                if (!response.ok) {
                    const body = await response.text();
                    console.log('[askDeepSeek] HTTP error', response.status);
                    return pad('askDeepSeek failed: HTTP ' + response.status + ' ' + body.slice(0, 300));
                }
                const data = await response.json();
                const answer = data?.choices?.[0]?.message?.content?.trim();
                console.log('[askDeepSeek] answer length:', answer ? answer.length : 0);
                return pad(answer ? answer.slice(0, 6000) : 'DeepSeek returned no answer.');
            } catch (error) {
                return pad('askDeepSeek failed: ' + error.message);
            }
        }
    },
    {
        name: '!help',
        description: 'Lists all available commands and their descriptions.',
        perform: async function (agent) {
            return getCommandDocs(agent);
        }
    },
];

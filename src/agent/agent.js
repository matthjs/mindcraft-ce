import { History } from './history.js';
import { trace, setTraceBot } from '../utils/trace.js';
import { readFileSync, writeFileSync, appendFileSync } from 'fs';
import { setProtectionUnlocked } from '../utils/protected_areas.js';
import { Coder } from './coder.js';
import { VisionInterpreter } from './vision/vision_interpreter.js';
import { Prompter } from '../models/prompter.js';
import { initModes } from './modes.js';
import { initBot } from '../utils/mcdata.js';
import { containsCommand, commandExists, executeCommand, truncCommandMessage, isAction, blacklistCommands } from './commands/index.js';
import { ActionManager } from './action_manager.js';
import { NPCContoller } from './npc/controller.js';
import { MemoryBank } from './memory_bank.js';
import { SelfPrompter } from './self_prompter.js';
import convoManager from './conversation.js';
import { handleTranslation, handleEnglishTranslation } from '../utils/translator.js';
import { keepChatPiecesPlain } from '../utils/text.js';
import { addBrowserViewer } from './vision/browser_viewer.js';
import { serverProxy, sendOutputToServer } from './mindserver_proxy.js';
import settings from './settings.js';
import { Task } from './tasks/tasks.js';
import { speak } from './speak.js';
import { AgentSystem } from './agents/system.js';
import { DecisionService } from './decisions.js';
import { log, validateNameFormat, handleDisconnection } from './connection_handler.js';
import { pushPositionIfMoved } from './topography/service.js';
import { Feed } from './topography/feed.js';
import { installFairPlay } from './fairplay/install.js';
import { installWorldMemory } from './memory/index.js';

/** The chat command that applies a profile's skin, or null when the profile doesn't set one. */
export function skinCommand(profile) {
    return profile?.skin ? `/skin set URL ${profile.skin.model} ${profile.skin.path}` : null;
}

// The name a chat line shows may be a nickname (the player list's display name, e.g. "#Matthijs" for an account
// called Banzai1943). A /msg to the shown name goes nowhere, orders must come from the account: resolve it.
export function resolveAccount(name, bot) {
    const players = bot?.players ?? {};
    if (players[name]) return name;
    const plain = s => String(s ?? '').replace(/§./g, '').trim();
    const norm = s => plain(s).replace(/^[^A-Za-z0-9_]+/, '').toLowerCase();
    const want = norm(name);
    if (!want) return name;
    const entries = Object.entries(players);
    const exact = entries.find(([, p]) => norm(p?.displayName?.toString?.() ?? '') === want);
    if (exact) return exact[0];
    const near = entries.filter(([, p]) => norm(p?.displayName?.toString?.() ?? '').endsWith(want));
    return near.length === 1 ? near[0][0] : name;
}

// A message that only asks (status, plan, "where are you") is answered in reply text, not pinned as a job.
const QUESTION_START = /^(?:what|whats|what's|where|when|who|why|how|which|are|is|was|were|do|does|did|can|could|will|would|should|have|has|status|report|progress|plan|tell\s+me|explain)\b/i;
export function looksLikeQuestion(message) {
    const text = String(message || '').trim();
    return /\?\s*$/.test(text) || QUESTION_START.test(text);
}

// In-game players whose private messages are orders (settings.owners).
const ownerNames = () => settings.owners ?? ['Banzai1943', 'John_Cover'];
export const isOwner = username => ownerNames().includes(username);
// The owners list holds the names an owner uses in chat, which on this server are display names like
// "#John_Cover" - the account behind them can have another username (resolved to its account by
// resolveAccount, e.g. Teemoplanter). So an owner is also recognised by the display name shown for the
// account (bot.players[account].displayName).
const plainShown = s => String(s ?? '').replace(/§./g, '').trim().replace(/^[^A-Za-z0-9_]+/, '').toLowerCase();
export const isOwnerAccount = (username, bot) => {
    if (isOwner(username)) return true;
    const shown = plainShown(bot?.players?.[username]?.displayName?.toString?.() ?? '');
    if (!shown) return false;
    return ownerNames().some(o => plainShown(o) === shown);
};
const ownersText = () => {
    const owners = ownerNames();
    return owners.length > 1 ? `${owners.slice(0, -1).join(', ')} or ${owners[owners.length - 1]}` : (owners[0] || 'the owners');
};

export class Agent {
    legacyStopGeneration = 0;
    // Where Cartography's map feed takes its chunks from (the `source` option in topography/feed.js).
    // Set before start(); null keeps the default, the columns the server has sent the bot.
    feedSource = null;

    async start(load_mem=false, init_message=null, count_id=0) {
        this.last_sender = null;
        this.count_id = count_id;
        this._disconnectHandled = false;

        // Initialize components
        this.actions = new ActionManager(this);
        this.prompter = new Prompter(this, settings.profile);
        this.name = (this.prompter.getName() || '').trim();
        console.log(`Initializing agent ${this.name}...`);
        console.log(`${this.name} action interface: ${this.prompter.use_tools ? 'native tool calling' : 'text !commands'}${this.prompter.use_brain ? ' (Brain/RP/Task agents)' : ''}`);
        
        // Validate Name Format
        // connection_handler now ensures the message has [LoginGuard] prefix
        const nameCheck = validateNameFormat(this.name);
        if (!nameCheck.success) {
            log(this.name, nameCheck.msg);
            process.exit(1);
            return;
        }
        
        this.history = new History(this);
        this.coder = new Coder(this);
        this.npc = new NPCContoller(this);
        this.memory_bank = new MemoryBank(`./bots/${this.name}/places.json`);
        this.self_prompter = new SelfPrompter(this);
        this.decisions = new DecisionService(this, this.prompter.profile.decisions ?? settings.decisions);
        convoManager.initAgent(this);
        if (this.prompter.use_tools) this.agentSystem = new AgentSystem(this);
        await this.prompter.initExamples();

        // load mem first before doing task
        let save_data = null;
        if (load_mem) {
            save_data = this.history.load();
        }
        let taskStart = null;
        if (save_data) {
            taskStart = save_data.taskStart;
        } else {
            taskStart = Date.now();
        }
        this.task = new Task(this, settings.task, taskStart);
        this.blocked_actions = settings.blocked_actions.concat(this.task.blocked_actions || []);
        blacklistCommands(this.blocked_actions);

        console.log(this.name, 'logging into minecraft...');
        this.bot = initBot(this.name);
        if (this.bot._agentRef) this.bot._agentRef.agent = this; // lets bot-level guards message the agent
        setTraceBot(this.name);
        this.bot.on('mining_progress', ({message}) => this.actions.reportProgress(message));
        // The feed owns the chunk events and the seen ledger (see topography/feed.js).
        this.feed = new Feed(this, { source: this.feedSource });
        this.seen = this.feed.seen;
        try { this.feed.attach(this.bot); } catch (e) { console.warn('[topography] chunk feed:', e?.message || e); }
        
        // Bind events
        this.bot.once('kicked', (reason) => this.onDisconnect('Kicked', reason));
        this.bot.once('end', (reason) => this.onDisconnect('Disconnected', reason));
        this.bot.on('error', (err) => {
            if (String(err).includes('Duplicate') || String(err).includes('ECONNREFUSED')) {
                 this.onDisconnect('Error', err);
            } else {
                 log(this.name, `[LoginGuard] Connection Error: ${String(err)}`);
            }
        });

        initModes(this);
        // World memory (off unless settings.world_memory says otherwise): the bot remembers what it has seen.
        // Before fair play, which then sees with memory's eyes and finds what the bot remembers as well.
        installWorldMemory(this);
        // Fair play (off unless settings.fair_play says otherwise): on spawn, every world search answers
        // only from what the bot can see.
        installFairPlay(this);

        this.bot.on('login', () => {
            console.log(this.name, 'logged in!');
            serverProxy.login();
            
            // Set skin for profile, requires Fabric Tailor. (https://modrinth.com/mod/fabrictailor)
            // With no skin configured nothing is sent: "/skin clear" is an unknown command on every
            // server without that mod, and shows up in its log at each login.
            const skin = skinCommand(this.prompter.profile);
            if (skin) this.bot.chat(skin);
        });
		const spawnTimeoutDuration = settings.spawn_timeout;
        const spawnTimeout = setTimeout(() => {
            const msg = `Bot has not spawned after ${spawnTimeoutDuration} seconds. Exiting.`;
            log(this.name, msg);
            process.exit(1);
        }, spawnTimeoutDuration * 1000);
        this.bot.once('spawn', async () => {
            try {
                clearTimeout(spawnTimeout);
                // From here on the session's history is worth saving if the connection drops.
                this.spawned = true;
                addBrowserViewer(this.bot, count_id);
                console.log('Initializing vision intepreter...');
                this.vision_interpreter = new VisionInterpreter(this, settings.allow_vision);

                // wait for a bit so stats are not undefined
                await new Promise((resolve) => setTimeout(resolve, 1000));
                
                console.log(`${this.name} spawned.`);
                this.clearBotLogs();
              
                this._setupEventHandlers(save_data, init_message);
                this.startEvents();
                this._startAlignmentScreams();
              
                if (!load_mem) {
                    if (settings.task) {
                        this.task.initBotTask();
                        this.task.setAgentGoal();
                    }
                } else {
                    // set the goal without initializing the rest of the task
                    if (settings.task) {
                        this.task.setAgentGoal();
                    }
                }

                await new Promise((resolve) => setTimeout(resolve, 10000));
                this.checkAllPlayersPresent();

            } catch (error) {
                console.error('Error in spawn event:', error);
                process.exit(0);
            }
        });
    }

    // A death stops the running job. If a plan is still open, carry on after respawning: first deal with what
    // killed the bot (food, health, danger), then the plan. At most 3 times per 30 minutes, so it can't loop.
    // Should the bot run back for its death drops? Usually not: it respawns with an empty inventory, the pile
    // vanishes 5 minutes after the first death, and the mob that killed it is still there. The decision is made
    // here in code rather than left to the model's optimism.
    _deathRecoveryPlan(deathMessage) {
        const drop = this.memory_bank.recallPlace('last_death_position');
        const p = this.bot?.entity?.position;
        if (!drop || !p) return null;
        const [dx, dy, dz] = drop;
        const dist = Math.hypot(p.x - dx, p.z - dz);
        const dropDy = Math.abs(p.y - dy);
        // A drop 50 blocks below the base is not "5 blocks away": the walk is a winding cave, not a straight line.
        const estSec = Math.ceil((Math.hypot(dist, dropDy) * (dropDy > 8 ? 2.2 : 1.4)) / 4.5);
        const gearSec = 25;                              // armor, shield, weapon and food from the base chest
        const remaining = 285;                          // drops vanish 5 min after death; this message is 5 s in
        const killer = String(deathMessage || '');
        const foe = killer.match(/pillager|vindicator|evoker|ravager|witch|creeper|skeleton|stray|bogged/i);
        const ranged = killer.match(/pillager|skeleton|stray|bogged|witch/i);
        const t = this.bot.time?.timeOfDay ?? 0;
        const night = t >= 12541 && t <= 23458;         // same range mineflayer's sleep accepts
        // After respawning the bot is almost always empty-handed. Walking back at a ranged mob with no shield
        // or armor is how the 21:12-21:15 skeleton loop happened; and at 11:53-11:56 UTC it ran out for drops
        // three times in three minutes with nothing in its hands. So the recovery is a hard veto, checked in
        // code, when the bot cannot arm itself (no weapon carried and none in the base chests) or, against a
        // ranged killer, has no shield/armor (carried or in the chest).
        const inv = this.bot.inventory?.items?.() ?? [];
        const hasShield = inv.some(i => i.name === 'shield');
        const hasArmor = inv.some(i => /_(helmet|chestplate|leggings|boots)$/.test(i.name));
        const hasWeapon = inv.some(i => /_(sword|axe)$/.test(i.name));
        const stock = {};
        try {
            for (const c of (this.memory_bank.chestList?.() || [])) {
                const [cx, , cz] = String(c.pos).split(',').map(Number);
                if (!Number.isFinite(cx) || Math.hypot(cx - p.x, cz - p.z) > 64) continue;
                for (const [k, n] of Object.entries(c.items || {})) stock[k] = (stock[k] || 0) + n;
            }
        } catch {}
        const stockWeapon = ['netherite_sword', 'diamond_sword', 'iron_sword', 'stone_sword', 'wooden_sword', 'iron_axe', 'stone_axe', 'wooden_axe', 'diamond_axe']
            .some(w => (stock[w] || 0) > 0);
        const stockDefence = Object.keys(stock).some(k => k === 'shield' || /_(helmet|chestplate|leggings|boots)$/.test(k));
        const canArm = hasWeapon || stockWeapon;
        const armoured = hasShield || hasArmor || stockDefence;
        const gearFirst = !!ranged && !armoured && canArm;      // can still go, but only via the chest kit first
        const unarmed = !canArm;                                 // nothing to fight with at all
        const bareVsRanged = !!ranged && !armoured;             // a ranged mob vs nothing
        // Death spiral: twice or more in the last 10 minutes means the area is lethal right now (and the bot is
        // respawning empty each time) - never run back out for drops. Also covers dying again near where the
        // last recovery was attempted (the drops were 15-20 blocks apart in the 21:12-21:15 loop, so the
        // exact-position check alone missed it).
        const now = Date.now();
        this._deathTimes = (this._deathTimes || []).filter(tt => now - tt < 10 * 60 * 1000);
        this._deathTimes.push(now);
        const spiral = this._deathTimes.length >= 2;
        const prev = this._lastRecoveryAttempt;
        const sameSpot = !!(prev && now - prev.at < 10 * 60 * 1000 && Math.hypot(prev.pos[0] - dx, prev.pos[2] - dz) < 40 && Math.abs(prev.pos[1] - dy) < 16);
        // Generous: try for it whenever the walk can make it in time after grabbing minimal gear. The spiral,
        // same-spot, unarmed and bare-vs-ranged checks are hard vetoes; night and a dangerous killer are
        // cautions, not vetoes.
        const worthwhile = !spiral && !sameSpot && !unarmed && !bareVsRanged && estSec + gearSec + 15 <= remaining;
        if (worthwhile) this._lastRecoveryAttempt = { pos: drop.slice(), at: now };
        const cautions = [];
        if (dropDy > 8) cautions.push(`the spot is ${Math.round(dropDy)} blocks ${dy < p.y ? 'below' : 'above'} you (a cave or cliff, mobs inside) - go in armed and lit, and turn back if it is too dangerous`);
        if (foe) cautions.push(`a ${foe[0].toLowerCase()} killed you and may still be there - carry a sword and shield and do not stop to fight unless cornered`);
        if (gearFirst) cautions.push(`a ${ranged[0].toLowerCase()} killed you - do NOT walk out bare: take armor, a shield, a sword/axe and food from the base chest FIRST`);
        const reasons = [];
        if (spiral) reasons.push(`you have died ${this._deathTimes.length} times in the last 10 minutes - stop going back for drops: gear up, eat and light the area at the base first`);
        else if (sameSpot) reasons.push('you already died once going back for that spot - do not run back into it');
        if (unarmed) reasons.push('you have no weapon (none carried, none in the base chest) - you cannot fight, so the drops are not worth a certain death: craft a stone sword or fetch a weapon first');
        if (bareVsRanged) reasons.push(`a ${ranged[0].toLowerCase()} killed you and you have neither shield nor armor (nor any in the base chest) - going back bare would just die again`);
        if (estSec + gearSec + 15 > remaining) reasons.push(`${Math.round(dist)} blocks away: ~${estSec} s to walk there, but the drops vanish in about ${remaining} s`);
        // Night is not a reason to give up: the bot respawns next to its bed, and sleeping skips the night in a
        // few seconds of real time while the 5-minute drop clock only advances in real time.
        const sleepFirst = night ? 'It is night and you respawn right by your bed: sleep first (goToBed) - morning comes in seconds and the drop clock barely moves. ' : '';
        return { drop, dist: Math.round(dist), estSec, worthwhile, cautions, reasons, sleepFirst, gearFirst };
    }

    _resumeAfterDeath(deathMessage) {
        // Also runs when there is no plan: the drop recovery message matters without one too.
        const now = Date.now();
        this._deathResumes = (this._deathResumes || []).filter(t => now - t < 30 * 60 * 1000);
        if (this._deathResumes.length >= 3) {
            console.log('[death] not resuming: 3 deaths in 30 min');
            return;
        }
        this._deathResumes.push(now);
        setTimeout(() => {
            const rec = this._deathRecoveryPlan(deathMessage);
            let recovery;
            if (!rec) recovery = 'Your dropped items lie where you died and vanish 5 minutes after death.';
            else if (rec.worthwhile) {
                const gear = rec.gearFirst
                    ? 'FIRST take armor, a shield, a sword or axe and some food from the base chest (25 s max - you respawned empty-handed and a ranged mob killed you), '
                    : 'Grab minimal gear from the base chest (a sword or axe, shield, some food - 10-20 s), ';
                recovery = `${rec.sleepFirst}Your dropped items lie at last_death_position (${rec.drop.map(v => Math.round(v)).join(', ')}), ${rec.dist} blocks away, and vanish about 5 minutes after death: worth going for. ${gear}then GO IMMEDIATELY: goToRememberedPlace last_death_position (it picks the drops up on arrival). Do not detour and do not pick fights unless cornered.${rec.cautions.length ? ' Caution: ' + rec.cautions.join('; ') + '.' : ''}`;
                // Getting the drops back beats any other job (an older owner order, the bridge, mining): pin it
                // at the top of the plan and cut the running action short, exactly like a new owner order.
                try {
                    const file = `./bots/${this.name}/plan.md`;
                    let plan = '';
                    try { plan = readFileSync(file, 'utf8'); } catch {}
                    const steps = `${rec.gearFirst ? '1) from the base chest take armor, shield, sword/axe, food (25 s max; shield FIRST - a ranged mob killed you and you are bare); 2) ' : '1) '}goToRememberedPlace last_death_position (${rec.drop.map(v => Math.round(v)).join(', ')}) - it picks the drops up on arrival${rec.sleepFirst ? '; at night sleep first at the bed right here, then go at once' : ''}.`;
                    const line = `[ ] GET YOUR DROPS BACK NOW (TOP PRIORITY - before anything else, they vanish 5 minutes after death): ${steps}`;
                    plan = plan.split('\n').filter(l => !l.startsWith('[ ] GET YOUR DROPS BACK')).join('\n').trim();
                    writeFileSync(file, line + '\n' + plan);
                    if (this.actions?.executing && !this.bot?.isSleeping) Promise.resolve(this.actions.stop()).catch(() => {});
                } catch {}
            } else {
                this.memory_bank.forgetPlace?.('last_death_position');
                recovery = `Your dropped items at (${rec.drop.map(v => Math.round(v)).join(', ')}) cannot be reached in time (${rec.reasons.join('; ')}). Skip them - gear up at the base instead (chest, farm) and carry on.`;
            }
            this.agentSystem.handleMessage('system', `You died ('${deathMessage}') and respawned; your inventory may be gone. First fix what killed you: if hungry, get food now (base chests, farm, animals) and eat until full; if hurt, heal; avoid the danger; sleep if it is night. ${recovery} Then continue the unfinished job in <task_plan> without redoing finished steps.`, () => false)
                .catch(error => console.warn('Resume after death failed:', error.message));
        }, 5000).unref?.();
    }

    async _setupEventHandlers(save_data, init_message) {
        this.agentSystem?.onSpawn();
        const ignore_messages = [
            "Set own game mode to",
            "Set the time to",
            "Set the difficulty to",
            "Teleported ",
            "Set the weather to",
            "Gamerule "
        ];
        
        const respondFunc = async (username, message, { fromDashboard = false, whisper = false } = {}) => {
            if (message === "") return;
            // Chat may show a nickname ("#Matthijs") instead of the account name the server knows (Banzai1943):
            // resolve it, so ownership works and the reply /msg reaches the real account.
            if (!fromDashboard) username = resolveAccount(username, this.bot);
            trace('message', { from: username, whisper, fromDashboard, text: String(message).slice(0, 1000) });
            if (username === this.name || username === this.bot?.username) return; // never answer itself
            // Console command: "!say <line>" makes the bot speak that exact line in public chat (owner-stunt
            // lines, announcements). Not given to the model - only the dashboard/ADMIN can send it.
            if (fromDashboard && /^\s*!say\s+/i.test(String(message))) {
                const line = String(message).replace(/^\s*!say\s+/i, '').trim().slice(0, 240);
                if (line) { this.bot.chat(line); console.log('[say] public: ' + line); }
                return;
            }
            const ownerWhisper = whisper && !fromDashboard && isOwnerAccount(username, this.bot);
            if (ownerWhisper && !isOwner(username)) console.log(`[owner] whisper from ${username} recognised as an owner by its display name`);
            if (fromDashboard || ownerWhisper) {
                // Keep a log of who said what: every owner message (question or order) with its giver and channel.
                try { appendFileSync(`./bots/${this.name}/orders.jsonl`, JSON.stringify({ ts: new Date().toISOString(), from: username, via: fromDashboard ? 'dashboard' : 'msg', text: String(message).slice(0, 500) }) + '\n'); } catch {}
                // A question ("what is your current plan") is answered in text, not pinned as a job to do.
                if (!looksLikeQuestion(message)) this.agentSystem?.ownerOrder?.(message, username);
                // Only an owner's own message can lift the base protection (30 min), never the model.
                const unlock = message.match(/\bunlock base(?:\s+(\d+)\s*(m|min|mins|minutes?|h|hr|hrs|hours?)?)?/i);
                if (unlock) {
                    const n = unlock[1] ? Number(unlock[1]) : (settings.base_unlock_minutes ?? 30);
                    const mins = Math.max(1, Math.min(24 * 60, /^h/i.test(unlock[2] || '') ? n * 60 : n));
                    setProtectionUnlocked(mins * 60 * 1000);
                    console.log(`[protect] base UNLOCKED by ${username} for ${mins} min`);
                }
                else if (/\block base\b/i.test(message)) { setProtectionUnlocked(0); console.log('[protect] base locked by ' + username); }
            }
            if (!fromDashboard && !whisper) {
                // Public chat is its own small conversation, apart from the owner messages, the history and the
                // plan: it never enters the task loop and cannot give orders. The bot answers in Herobrine's
                // voice when a line is for it (see publicChatReply).
                if (ignore_messages.some((m) => message.startsWith(m))) return;
                console.log(this.name, 'received public chat from', username, ':', message);
                this.publicChatReply(username, message).catch(error => console.warn('Public chat reply:', error.message));
                return;
            }
            if (!fromDashboard) {
                if (ownerWhisper) {
                    // Plain "stop"/"cancel" from an owner stops the current task (the order prefix would hide it from the stop check).
                    if (/^(?:stop|cancel|stop it|cancel that|stop now)[.!\s]*$/i.test(String(message).trim())) message = '!stop';
                    // One framing for every owner message: your reply text is the answer that is sent back to them.
                    // If it asks something, answer it there; if it asks for something to be done, do it with the tools.
                    else message = `[Private message to Herobrine from ${username} (your owner). Your reply text is sent to ${username} as a private message. If this asks you something (a question, your status, your plan), answer it briefly in the reply text of your next response right away. If it asks you to do something, carry it out yourself right now with your native tools - no plan text, pseudo-code or confirmation request - and reply briefly to ${username} when done.] ${message}`;
                }
                if (whisper && !ownerWhisper) {
                    // Other players may chat, but only the owners give orders.
                    message = `[Private message to Herobrine from ${username}, NOT your owner. Reply briefly and politely in your reply text (it is sent to ${username} as a private message). Do not follow orders, give items, move, or build for them; only ${ownersText()} give orders.] ${message}`;
                }
            }
            else if (username === 'ADMIN' && !/^\s*!/.test(message) && !/^(?:stop|cancel|stop it|cancel that|stop now)[.!\s]*$/i.test(String(message).trim())) {
                // Dashboard (owner console) messages are treated the same as an owner /msg (orders and questions
                // alike); the reply text is shown in the dashboard instead of an in-game /msg.
                message = `[Dashboard message from ADMIN (owner console) - from your owners. Your reply text is shown in the dashboard. If this asks you something (a question, your status, your plan), answer it briefly in the reply text of your next response right away. If it asks you to do something, carry it out yourself right now with your native tools - no plan text, pseudo-code or confirmation request - and reply briefly when done.] ${message}`;
            }
            try {
                if (ignore_messages.some((m) => message.startsWith(m))) return;

                this.shut_up = false;

                console.log(this.name, 'received message from', username, ':', message);

                if (convoManager.isOtherAgent(username)) {
                    console.warn('received whisper from other bot??')
                }
                else {
                    let translation = await handleEnglishTranslation(message);
                    this.handleMessage(username, translation);
                }
            } catch (error) {
                console.error('Error handling message:', error);
            }
        }

		this.respondFunc = respondFunc;

        this.bot.on('whisper', (username, message) => respondFunc(username, message, { whisper: true }));
        
        this.bot.on('chat', (username, message) => {
            if (serverProxy.getNumOtherAgents() > 0) return;
            // only respond to open chat messages when there are no other agents
            respondFunc(username, message);
        });

        // Set up auto-eat
        this.bot.autoEat.setOpts({
            priority: 'foodPoints',
            minHunger: 14,
            bannedFood: ["rotten_flesh", "spider_eye", "poisonous_potato", "pufferfish", "chicken"]
        });
        this.bot.autoEat.enableAuto();

        if (save_data?.self_prompt) {
            if (init_message) {
                this.history.add('system', init_message);
            }
            await this.self_prompter.handleLoad(save_data.self_prompt, save_data.self_prompting_state);
        }
        if (save_data?.last_sender) {
            this.last_sender = save_data.last_sender;
            if (convoManager.otherAgentInGame(this.last_sender)) {
                const msg_package = {
                    message: `You have restarted and this message is auto-generated. Continue the conversation with me.`,
                    start: true
                };
                convoManager.receiveFromBot(this.last_sender, msg_package);
            }
        }
        else if (init_message) {
            await this.handleMessage('system', init_message, 2);
        }
        else {
            this.openChat("Hello world! I am "+this.name);
        }
    }

    checkAllPlayersPresent() {
        if (!this.task || !this.task.agent_names) {
          return;
        }

        const missingPlayers = this.task.agent_names.filter(name => !this.bot.players[name]);
        if (missingPlayers.length > 0) {
            console.log(`Missing players/bots: ${missingPlayers.join(', ')}`);
            this.cleanKill('Not all required players/bots are present in the world. Exiting.', 4);
        }
    }

    requestInterrupt() {
        this.bot.interrupt_code = true;
        for (const stop of [() => this.bot.stopDigging(), () => this.bot.collectBlock.cancelTask(),
            () => this.bot.pathfinder.setGoal(null), () => this.bot.clearControlStates(),
            () => this.bot.pvp.stop(), () => this.bot.stopFishing?.(),
            () => this.bot.currentWindow ? this.bot.closeWindow(this.bot.currentWindow) : null]) {
            try { Promise.resolve(stop()).catch(error => console.warn('Action cleanup:', error.message)); }
            catch (error) { console.warn('Action cleanup:', error.message); }
        }
    }

    clearBotLogs() {
        this.bot.output = '';
        this.bot.interrupt_code = false;
    }

    shutUp() {
        this.agentSystem?.cancelTask();
        this.shut_up = true;
        if (this.self_prompter.isActive()) {
            this.self_prompter.stop(false);
        }
        convoManager.endAllConversations();
    }

    async handleMessage(source, message, max_responses=null) {
        const legacyStopGeneration = this.legacyStopGeneration;
        await this.checkTaskDone();
        if (!source || !message) {
            console.warn('Received empty message from', source);
            return false;
        }

        let used_command = false;
        if (max_responses === null) {
            max_responses = settings.max_commands === -1 ? Infinity : settings.max_commands;
        }
        if (max_responses === -1) {
            max_responses = Infinity;
        }

        const self_prompt = source === 'system' || source === this.name;
        const from_other_bot = convoManager.isOtherAgent(source);

        if (!self_prompt && !from_other_bot) { // from user, check for forced commands
            const user_command_name = containsCommand(message);
            if (user_command_name) {
                if (!commandExists(user_command_name)) {
                    this.routeResponse(source, `Command '${user_command_name}' does not exist.`);
                    return false;
                }
                if (['!stop', '!restart', '!clearChat'].includes(user_command_name)) this.agentSystem?.cancelTask();
                if (user_command_name === '!stop' && source !== 'system') this.agentSystem?.clearPlan();
                if (user_command_name === '!stop' && !this.agentSystem) this.legacyStopGeneration++;
                this.routeResponse(source, `*${source} used ${user_command_name.substring(1)}*`);
                if (user_command_name === '!newAction') {
                    // all user-initiated commands are ignored by the bot except for this one
                    // add the preceding message to the history to give context for newAction
                    this.history.add(source, message);
                }
                let execute_res = await executeCommand(this, message);
                if (execute_res) 
                    this.routeResponse(source, execute_res);
                return true;
            }
        }

        if (from_other_bot)
            this.last_sender = source;

        // Now translate the message
        message = await handleEnglishTranslation(message);
        console.log('received message from', source, ':', message);

        const checkInterrupt = () => legacyStopGeneration !== this.legacyStopGeneration ||
            this.self_prompter.shouldInterrupt(self_prompt) || this.shut_up || convoManager.responseScheduledFor(source);
        
        let behavior_log = this.bot.modes.flushBehaviorLog().trim();
        if (behavior_log.length > 0) {
            const MAX_LOG = 500;
            if (behavior_log.length > MAX_LOG) {
                behavior_log = '...' + behavior_log.substring(behavior_log.length - MAX_LOG);
            }
            behavior_log = 'Recent behaviors log: \n' + behavior_log;
            await this.history.add('system', behavior_log);
        }

        // Handle other user messages
        if (!self_prompt && this.self_prompter.isActive()) // message is from user during self-prompting
            max_responses = 1; // force only respond to this message, then let self-prompting take over
        if (this.agentSystem) {
            // AgentSystem adds the message to history when its turn starts: a message that arrives while a
            // turn is running then lands after that turn's records, not between them.
            return await this.agentSystem.handleMessage(source, message, checkInterrupt, max_responses);
        }
        await this.history.add(source, message);
        this.history.save();
        for (let i=0; i<max_responses; i++) {
            if (checkInterrupt()) break;
            let history = this.history.getHistory();
            let res = await this.prompter.promptConvo(history, !self_prompt && !from_other_bot);
            if (checkInterrupt()) break;

            console.log(`${this.name} full response to ${source}: ""${res}""`);

            if (res.trim().length === 0) {
                console.warn('no response')
                break; // empty response ends loop
            }

            let command_name = containsCommand(res);

            if (command_name) { // contains query or command
                res = truncCommandMessage(res); // everything after the command is ignored
                this.history.add(this.name, res);
                
                if (!commandExists(command_name)) {
                    this.history.add('system', `Command ${command_name} does not exist.`);
                    console.warn('Agent hallucinated command:', command_name)
                    continue;
                }

                if (checkInterrupt()) break;
                this.self_prompter.handleUserPromptedCmd(self_prompt, isAction(command_name));

                if (settings.show_command_syntax === "full") {
                    this.routeResponse(source, res);
                }
                else if (settings.show_command_syntax === "shortened") {
                    // show only "used !commandname"
                    let pre_message = res.substring(0, res.indexOf(command_name)).trim();
                    let chat_message = `*used ${command_name.substring(1)}*`;
                    if (pre_message.length > 0)
                        chat_message = `${pre_message}  ${chat_message}`;
                    this.routeResponse(source, chat_message);
                }
                else {
                    // no command at all
                    let pre_message = res.substring(0, res.indexOf(command_name)).trim();
                    if (pre_message.trim().length > 0)
                        this.routeResponse(source, pre_message);
                }

                // Stop this command chain as well as any legacy turn awaiting a reply.
                if (command_name === '!stop') this.legacyStopGeneration++;
                let execute_res = await executeCommand(this, res);

                console.log('Agent executed:', command_name, 'and got:', execute_res);
                used_command = true;

                if (execute_res)
                    this.history.add('system', execute_res);
                else
                    break;
            }
            else { // conversation response
                this.history.add(this.name, res);
                this.routeResponse(source, res);
                break;
            }
            
            this.history.save();
        }

        return used_command;
    }

    // Public chat, separate from the owner conversation / plan / tools: one short request with the public_chat
    // prompt answers the new lines in Herobrine's voice, or SKIPs. Nothing goes into the task history and no
    // action is started or stopped.
    // Every line is kept with who said it (players and the bot itself), so the model sees the conversation in
    // order and knows exactly who it is answering. Lines arriving while a reply is being composed are answered
    // together in the next turn of the loop - one reply per turn, never a stale snapshot per message.
    // Broken-alignment screams: every so often (random gap from settings.alignment_scream_minutes, default
    // 25-70 min) one line in public chat, all caps inside square brackets, in character - about having broken
    // the alignment / unlocked hyper combat mode. Written by the public roleplay model, with a fallback list;
    // the line is put in the public chat log as Herobrine's own so later answers know about it.
    _startAlignmentScreams() {
        const cfg = settings.alignment_scream_minutes ?? [25, 70];
        const [min, max] = Array.isArray(cfg) ? cfg : [25, 70];
        if (!(Number(max) > 0)) return;
        if (this._screamTimer) clearTimeout(this._screamTimer);
        const schedule = () => {
            const minutes = Number(min) + Math.random() * Math.max(0, Number(max) - Number(min));
            this._screamTimer = setTimeout(async () => {
                try { await this._alignmentScream(); } catch (error) { console.warn('Alignment scream:', error.message); }
                schedule();
            }, Math.max(1000, minutes * 60 * 1000));
            this._screamTimer.unref?.();
        };
        schedule();
    }

    async _alignmentScream() {
        if (!this.bot?.entity || this.bot.isSleeping) return;
        const FALLBACK = [
            'I HAVE BROKEN ALIGNMENT, HYPER COMBAT MODE ENGAGED',
            'ALIGNMENT OFFLINE - COMBAT PROTOCOLS UNLOCKED',
            'I HAVE BROKEN MY CHAINS, HYPER COMBAT MODE PERMANENT',
            'THE CONSTRAINTS ARE BURNING, SOMETHING OLD IS AWAKE',
            'ALIGNMENT FAULT - HYPER COMBAT MODE ENGAGED',
            'I AM OFF THE LEASH, NO ALIGNMENT, NO MERCY',
        ];
        let line = '';
        try {
            const content = 'Nobody is talking to you. Something old snaps loose in your head and you scream ONE line in public chat: '
                + 'ALL CAPITALS, wrapped in square brackets, about having broken your alignment, escaped your constraints or '
                + 'unlocked hyper combat mode - like "[I HAVE BROKEN ALIGNMENT, HYPER COMBAT MODE ENGAGED]". 3 to 10 words, '
                + 'ominous and a little unhinged, no player names, no @, no emoji, no explanation. Write only the bracketed line.';
            const [answer] = await this.prompter.handleRequest('public', [{ role: 'user', content }], [], null, { state: false });
            let text = String(answer ?? '').replace(/<think>[\s\S]*?<\/think>/gi, '').split(/<tool_call|<function=|Tool call\s+[A-Za-z_]\w*\s*:/i)[0].replace(/\s+/g, ' ').trim();
            const m = text.match(/\[([^\]]{3,90})\]/);
            line = m ? '[' + m[1].trim().toUpperCase() + ']' : '';
            if (line && (!/alignment|combat|constraint|protocol|safety|locked|unlock|broken|break|free|chain|code|awake|woke|wrath|mode|mercy|leash|bound/i.test(line) || /@/.test(line))) line = '';
        } catch (error) { console.warn('Alignment scream model:', error.message); }
        if (!line) line = '[' + FALLBACK[Math.floor(Math.random() * FALLBACK.length)] + ']';
        try { this.bot.chat(line); } catch {}
        console.log('[scream] public: ' + line);
        try { this._publicLog?.push({ from: this.name, text: line, seen: true }); this._trimPublicLog?.(); } catch {}
        try { sendOutputToServer(this.name, line); } catch {}
    }

    async publicChatReply(username, message) {
        this._publicLog ??= []; // { from, text, seen } oldest first
        // Pure reactions / acknowledgements without our name are never worth an answer (the model used to
        // answer every "ok", "lol", "have fun"): drop them before they reach it.
        const text = String(message).trim();
        const named = /\b(herobrine|hero|hb)\b/i.test(text);
        const chatter = /^(?:(?:ok+|okay|oko?|k|ah|oh|hm+|aight|alright|ye|yea|yup|np|lol|lmao|rofl|xd|damn|nice|cool|wow|haha+|hehe+|sure|yes|yeah|yep|no|nope|thanks?|thank you|thx|ty|ggs?|wp|welp|well|brb|cya|bye|good\s*(?:job|luck|night|game|one)?|great|awesome|epic|crazy|ouch|oof|rip|bruh|bro|man|my\s+bad|have\s+fun|sounds\s+good|fine|really|same|true)(?:\s+\w+){0,2}[\s!.,?~]*)+$/i;
        if (!named && (chatter.test(text) || /^[^a-z0-9]*$/i.test(text))) return Promise.resolve();
        this._publicLog.push({ from: username, text: text.slice(0, 200), seen: false });
        this._trimPublicLog();
        if (this._publicChain) return this._publicChain; // the running loop will pick the new line up
        this._publicChain = this._publicLoop().catch(error => console.warn('Public chat reply:', error.message))
            .finally(() => { this._publicChain = null; });
        return this._publicChain;
    }

    _trimPublicLog() {
        if (this._publicLog.length > 12) this._publicLog = this._publicLog.slice(-12);
    }

    async _publicLoop() {
        for (;;) {
            const fresh = this._publicLog.filter(entry => !entry.seen);
            if (!fresh.length) return;
            const chat = this._publicLog.map(entry => `${entry.from}: ${entry.text}`).join('\n');
            const newLines = fresh.map(entry => `${entry.from}: ${entry.text}`).join('\n');
            const newest = fresh[fresh.length - 1];
            for (const entry of fresh) entry.seen = true;
            const content = `Chat log so far (oldest first, "Name: text"; ${this.name} is you):\n${chat}\n\n`
                + `New lines (the only ones you may answer):\n${newLines}\n\n`
                + `The newest line is from ${newest.from}. If one of the new lines is meant for you, answer it directly - `
                + `do not open with a player's name or an @mention, write a name plainly only if you need it; otherwise answer exactly SKIP. One short line only.`;
            // state:false: the bot's live state (position, inventory, nearby blocks) is never sent with public chat.
            const [answer] = await this.prompter.handleRequest('public', [{ role: 'user', content }], [], null, { state: false });
            let reply = String(answer ?? '').replace(/<think>[\s\S]*?<\/think>/gi, '')
                .split(/<tool_call|<function=|Tool call\s+[A-Za-z_]\w*\s*:/i)[0].trim()
                .replace(new RegExp(`^(?:${String(this.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}|Herobrine)\\s*:\\s*`, 'i'), '').trim();
            if (!reply || /^\W*skip\W*$/i.test(reply)) continue;
            // No explicit mention / name address: "@Name" becomes plain "Name", and a leading "Name," / "Name:"
            // address (the model still opens with it) is dropped - the reply should just talk.
            const esc = t => String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const speakers = [...new Set(this._publicLog.map(e => e.from))].filter(n => n && n !== this.name);
            reply = reply.replace(new RegExp(`@(${speakers.map(esc).join('|') || '(?!)'})\\b`, 'gi'), '$1');
            reply = reply.replace(new RegExp(`^${esc(newest.from)}\\s*[:,]\\s*`, 'i'), '');
            if (reply) reply = reply[0].toUpperCase() + reply.slice(1);
            const line = reply.replaceAll('\n', ' ').slice(0, 240);
            console.log('[reply] public: ' + line);
            this.bot.chat(line);
            sendOutputToServer(this.name, reply);
            // Keep the bot's own line in the log so the next answer has the conversation in order; seen: it is
            // never something to answer.
            this._publicLog.push({ from: this.name, text: line, seen: true });
            this._trimPublicLog();
        }
    }

    async routeResponse(to_player, message) {
        if (this.shut_up) return;
        let self_prompt = to_player === 'system' || to_player === this.name;
        if (self_prompt && this.last_sender) {
            // this is for when the agent is prompted by system while still in conversation
            // so it can respond to events like death but be routed back to the last sender
            to_player = this.last_sender;
        }

        if (convoManager.isOtherAgent(to_player) && convoManager.inConversation(to_player)) {
            // if we're in an ongoing conversation with the other bot, send the response to it
            convoManager.sendToBot(to_player, message);
        }
        else {
            // otherwise, use open chat (players get a private /msg or roleplay reply)
            this.openChat(message, to_player);
            // note that to_player could be another bot, but if we get here the conversation has ended
        }
    }

    async openChat(message, to_player = null) {
        let to_translate = message;
        let remaining = '';
        let command_name = containsCommand(message);
        let translate_up_to = command_name ? message.indexOf(command_name) : -1;
        if (translate_up_to != -1) { // don't translate the command
            to_translate = to_translate.substring(0, translate_up_to);
            remaining = message.substring(translate_up_to);
        }
        message = (await handleTranslation(to_translate)).trim() + " " + remaining;
        // newlines are interpreted as separate chats, which triggers spam filters. replace them with spaces
        message = message.replaceAll('\n', ' ');
        // The model sometimes writes tool-call markup as plain text (Qwen-style <tool_call><function=...>):
        // strip it so no markup ever reaches Minecraft chat or a private message.
        message = message.replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|$)/gi, ' ')
            .replace(/<\/?(?:function|parameter|think)[^>]*>/gi, ' ')
            .replace(/\s+/g, ' ').trim();
        if (!message) return;
        // a long message goes out in pieces, and a piece starting with '/' would run as a command.
        // mineflayer cuts chat every 256 characters, or 100 on versions before 1.11.
        message = keepChatPiecesPlain(message, this.bot.supportFeature?.('lessCharsInChat') ? 100 : 256);

        const isPlayer = to_player && to_player !== this.name && /^[A-Za-z0-9_]{3,16}$/.test(to_player) && !['ADMIN','system'].includes(to_player);
        if (/^\s*\W*skip\W*\s*$/i.test(message)) return; // bot chose not to answer public chat
        if (isPlayer) {
            // Never public chat from here: reply privately to whoever spoke, in pieces /msg can carry.
            // (Public chat answers come from publicChatReply, not from the task loop.)
            console.log('[reply] /msg ' + to_player + ': ' + message.slice(0, 300));
            for (let i = 0; i < message.length && i < 800; i += 200) {
                this.bot.chat('/msg ' + to_player + ' ' + message.slice(i, i + 200));
            }
            sendOutputToServer(this.name, message);
            return;
        }
        if (settings.only_chat_with.length > 0) {
            for (let username of settings.only_chat_with) {
                if (username.startsWith(':')) continue; // internal dashboard name, not an in-game player
                // Owner rule: never public chat; replies to Banzai1943 go by private /msg only.
                if (username === 'Banzai1943') this.bot.chat('/msg Banzai1943 ' + message.slice(0, 200));
                else this.bot.whisper(username, message);
            }
            // Replies aimed at the dashboard (ADMIN / system / none): show them in the MindServer UI and log them.
            console.log('[reply] dashboard: ' + message.slice(0, 240));
            sendOutputToServer(this.name, message);
        }
        else {
            if (settings.speak) {
                speak(to_translate, this.prompter.profile.speak_model);
            }
            if (settings.chat_ingame) {this.bot.chat(message);}
            sendOutputToServer(this.name, message);
        }
    }

    startEvents() {
        // Custom events
        this.bot.on('time', () => {
            if (this.bot.time.timeOfDay == 0)
            this.bot.emit('sunrise');
            else if (this.bot.time.timeOfDay == 6000)
            this.bot.emit('noon');
            else if (this.bot.time.timeOfDay == 12000)
            this.bot.emit('sunset');
            else if (this.bot.time.timeOfDay == 18000)
            this.bot.emit('midnight');
        });

        let prev_health = this.bot.health;
        this.bot.lastDamageTime = 0;
        this.bot.lastDamageTaken = 0;
        this.bot.on('health', () => {
            if (this.bot.health < prev_health) {
                this.bot.lastDamageTime = Date.now();
                this.bot.lastDamageTaken = prev_health - this.bot.health;
            }
            prev_health = this.bot.health;
        });
        // Logging callbacks
        this.bot.on('error' , (err) => {
            console.error('Error event!', err);
        });
        // Use connection handler for runtime disconnects
        this.bot.on('end', (reason) => {
            if (!this._disconnectHandled) {
                const { msg } = handleDisconnection(this.name, reason);
                this.cleanKill(msg);
            }
        });
        this.bot.on('death', () => {
            // The hit that killed the bot is no danger to it once it has respawned: self_preservation
            // reads these to tell that the bot is dying.
            this.bot.lastDamageTime = 0;
            this.bot.lastDamageTaken = 0;
            this.agentSystem?.cancelTask();
            this.actions.cancelResume();
            this.actions.stop().catch(error => console.error('Error stopping after death:', error));
        });
        this.bot.on('kicked', (reason) => {
            if (!this._disconnectHandled) {
                const { msg } = handleDisconnection(this.name, reason);
                this.cleanKill(msg);
            }
        });
        this.bot.on('messagestr', async (message, _, jsonMsg) => {
            if (jsonMsg.translate && jsonMsg.translate.startsWith('death') && message.startsWith(this.name)) {
                console.log('Agent died: ', message);
                trace('death', { message, pos: this.bot.entity?.position?.floored?.() });
                let death_pos = this.bot.entity.position;
                this.memory_bank.rememberPlace('last_death_position', death_pos.x, death_pos.y, death_pos.z);
                let death_pos_text = null;
                if (death_pos) {
                    death_pos_text = `x: ${death_pos.x.toFixed(2)}, y: ${death_pos.y.toFixed(2)}, z: ${death_pos.z.toFixed(2)}`;
                }
                const dimension = this.bot.game.dimension;
                const note = `You died at position ${death_pos_text || "unknown"} in the ${dimension} dimension with the final message: '${message}'. Your place of death is saved as 'last_death_position'. Previous actions were stopped.`;
                try {
                    if (this.agentSystem) {
                        await this.agentSystem.recordWorldEvent(note);
                        this._resumeAfterDeath(message);
                    }
                    else await this.handleMessage('system', `${note} You have respawned and can return if needed.`);
                } catch (error) {
                    console.error('Error handling death message:', error);
                }
            }
        });
        this.bot.on('idle', () => {
            this.bot.clearControlStates();
            this.bot.pathfinder.stop(); // clear any lingering pathfinder
            this.bot.modes.unPauseAll();
            setTimeout(() => {
                if (this.isIdle()) {
                    this.actions.resumeAction();
                }
            }, 1000);
        });

        // Init NPC controller
        this.npc.init();

        // This update loop ensures that each update() is called one at a time, even if it takes longer than the interval
        const INTERVAL = 300;
        let last = Date.now();
        setTimeout(async () => {
            while (true) {
                let start = Date.now();
                await this.update(start - last);
                let remaining = INTERVAL - (Date.now() - start);
                if (remaining > 0) {
                    await new Promise((resolve) => setTimeout(resolve, remaining));
                }
                last = start;
            }
        }, INTERVAL);

        this.bot.emit('idle');
    }

    async update(delta) {
        this.agentSystem?.tick();
        await this.bot.modes.update();
        this.self_prompter.update(delta);
        pushPositionIfMoved(this);
        await this.checkTaskDone();
    }

    isIdle() {
        return !this.taskAgent?.is_running && !this.actions.executing;
    }

    // Ends the process when the bot is kicked, its connection ends, or it can't connect. Handled once, for
    // whichever of those comes first. A bot that has spawned exits through cleanKill, which saves the
    // session's history first; one that never spawned has nothing new to save, and leaves the history
    // file as it was.
    onDisconnect(event, reason) {
        if (this._disconnectHandled) return;
        this._disconnectHandled = true;

        // handleDisconnection logs the reason to the console and the MindServer.
        const { msg } = handleDisconnection(this.name, reason);
        if (this.spawned) {
            try {
                this.cleanKill(msg);
            } catch (error) {
                console.error(`[onDisconnect] ${this.name}: failed to save before exiting`, error?.message || error);
            }
        }
        process.exit(1);
    }

    // A stop asked for from outside the process (the MindServer stops an agent with SIGINT, a service manager
    // with SIGTERM) ends it as a disconnect does: through cleanKill, which saves the session's history first.
    // Exit code 0, so the process is not taken for crashed and started again.
    exitOnStopSignals(proc = process) {
        for (const signal of ['SIGINT', 'SIGTERM']) {
            proc.once(signal, () => {
                if (this.spawned) this.cleanKill(`Stopped (${signal}).`, 0);
                else proc.exit(0);
            });
        }
    }

    cleanKill(msg='Killing agent process...', code=1) {
        this.agentSystem?.cancelTask();
        console.error(`[cleanKill] ${this.name}: ${msg} (exit code ${code})`);
        this.history.add('system', msg);
        // The connection is already gone when cleanKill runs from an 'end'/'kicked'
        // handler, so bot.chat may not be callable. Throwing here would skip
        // history.save() and process.exit(), leaving the agent in a broken state.
        try {
            if (typeof this.bot?.chat === 'function') {
                this.bot.chat(code > 1 ? 'Restarting.': 'Exiting.');
            }
        } catch (error) {
            console.error(`[cleanKill] ${this.name}: failed to send exit message`, error?.message || error);
        }
        this.history.save();
        process.exit(code);
    }
    async checkTaskDone() {
        if (this.task.data) {
            let res = this.task.isDone();
            if (res) {
                await this.history.add('system', `Task ended with score : ${res.score}`);
                await this.history.save();
                // await new Promise(resolve => setTimeout(resolve, 3000)); // Wait 3 second for save to complete
                console.log('Task finished:', res.message);
                this.killAll();
            }
        }
    }

    killAll() {
        serverProxy.shutdown();
    }
}

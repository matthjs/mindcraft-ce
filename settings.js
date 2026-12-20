const settings = {
    "minecraft_version": "1.21.4", // or specific version like "1.21.6"
    "host": "127.0.0.1", // or "localhost", "your.ip.address.here"
    "port": 25568, // set to -1 to automatically scan for open ports
    "auth": "offline", // or "microsoft"

    // the mindserver manages all agents and hosts the UI
    "mindserver_port": 8080,
    "auto_open_ui": false, // opens UI in browser on startup
    
    "base_profile": "assistant", // survival, assistant, creative, or god_mode
    "profiles": [
        "./profiles/andy-local.json",
        // "./profiles/gpt.json",
        // "./profiles/claude.json",
        // "./profiles/gemini.json",
        // "./profiles/llama.json",
        // "./profiles/qwen.json",
        // "./profiles/grok.json",
        // "./profiles/mistral.json",
        // "./profiles/deepseek.json",
        // "./profiles/mercury.json",
        // "./profiles/andy-4.2.json",

        // using more than 1 profile requires you to /msg each bot indivually
        // individual profiles override values from the base profile
    ],

    // Share official Andy requests for training. Keyless requests are kept regardless of this setting.
    "andy_data_sharing": false,

    // Individual bot profiles override these defaults. Restart the app after changing settings.
    // Native tools let the model mine, craft and build through predefined actions.
    // Set false for the legacy !command response format; player-entered !commands still work.
    "use_function_calling": true,

    // Brain mode adds planning, goal tracking and supervision around the Task executor.
    // It still controls one Minecraft bot, but can make more AI requests. Requires native tools.
    // RP optionally rewrites Brain replies in character; it does not control actions/narration.
    "use_brain_agent": false,
    "use_rp_agent": true,

    // Optional fixed models for Brain/Task/RP. Empty uses the profile's main "model".
    // These role overrides apply in Brain mode; the normal single-agent loop uses "model".
    "brain_model": "",
    "task_model": "",
    "rp_model": "",

    // Prompt formatting only: auto already selects XML templates for native tools.
    // "xml" also selects XML for legacy commands. Custom profile prompts take precedence.
    "prompt_format": "auto",

    // Progress updates: "all" = every tool, "periodic" = cadence below, "none" = no routine chatter.
    // Answers, questions, completion and important blockers remain visible in every mode.
    // Both cadence values apply ONLY to periodic mode: N completed tools OR T seconds of silence.
    "tool_narration": "periodic",
    "tool_narration_every": 3,
    "tool_narration_max_silence_seconds": 30,

    // Brain checks active work at this interval; it does not poll when idle. 0 disables timed checks.
    "brain_check_in_seconds": 60,
    // Maximum wait for a native model response before the request is stopped.
    "request_timeout_seconds": 180, // 4096 max output tokens at ~55 t/s plus a queued memory summary stays under this

    // Brain can choose a Task model from your configured list for each assigned task.
    // Requires Brain mode. This is separate from the decision service below.
    // Entries: {"id":"worker", "model":"ollama/your-model", "notes":"Routine gathering"}
    // Optional scores are your hints about capabilities, not measured benchmarks.
    // default_task_model is an entry ID used when Brain makes no selection; empty uses task_model.
    "model_selection": {
        "enabled": false,
        "default_task_model": "",
        "models": []
    },

    // Optional separate AI classifier for narrow questions, not a second planner.
    // With Brain OFF: only classifies player chat (addressed to bot? stop request?).
    // MindServer ADMIN messages bypass that filter, so UI-only use gets little benefit.
    // With Brain ON: also helps check task progress and goals, and can skip routine Brain checks.
    // Requires access/key for a supported decision endpoint; ordinary chat models are not substitutes.
    // Missing keys, errors or uncertain answers fall back to normal behavior. Plain "stop" needs no AI.
    "decisions": {
        "enabled": false,
        "provider": "openrouter", // typesafe, openrouter or openai; uses that provider's key
        "model": "", // empty uses the adapter's default decision model
        "timeout_ms": 4000, // give up and fall back after this wait
        "min_confidence": 0.6, // minimum confidence to accept a category such as done/blocked
        "min_probability": 0.85, // minimum probability to accept a yes/no judgment
        "chat_triage": true, // decide whether player chat is for the bot and recognize intent
        "task_status": true, // done/blocked/continue checks; used with Brain mode
        "goal_check": true // evidence-based goal checks; used with Brain mode
    },

    // Shared usage limits across model roles and decisions. null means no limit.
    // Daily/hourly usage survives restart; session usage resets. In-flight requests can cross a cap.
    // If a configured limit cannot be measured, further requests pause rather than assuming zero usage.
    "usage_budget": {
        "usd_per_session": null,
        "usd_per_day": null,
        "tokens_per_hour": null
    },
    // Optional USD rates when the provider reports tokens but no cost:
    // {"input_per_million":1, "output_per_million":2, "cached_input_per_million":0.5}
    // Add "cache_write_per_million" for a model that charges more to write its prompt cache (Claude: 1.25x
    // the input price, 2x for a one-hour cache); writes cost plain input without it.
    // Use your model's actual rates; roster entries and decisions can have separate pricing.
    "model_pricing": null,
    // Claude reads the part of a request that repeats (tools, instructions, the conversation so far) from
    // its prompt cache, at a tenth of the input price or less. "5m" keeps a cached start 5 minutes from its
    // last use, "1h" an hour (twice the price to write, for a bot spoken to with long pauses), "off" sends no
    // cache markers. Other providers cache a repeated start by themselves. See docs/prompt-caching.md.
    "prompt_caching": "5m",

    // Bounds for one native conversation/task loop, preventing endless attempts.
    // Raised for long building orders (each block is one tool call); 32k context holds ~150 turns.
    "agent_max_steps": 150, // model turns
    "agent_max_tool_calls": 200,
    "max_tool_calls_per_response": 12,
    "log_level": "info",
    "log_module_levels": {},

    // Memory is saved automatically. true restores it on startup; false starts a fresh conversation.
    "load_memory": true, // keep the conversation/memory across bot restarts
    "init_message": "", // sends to all on spawn
    // The base area (config): inside these boxes the bot neither breaks nor places blocks (dig, collectBlocks,
    // pathfinder digging/placing, placeBlock and _placeBlockWithOptions all refuse; ripe crops away from villagers
    // are still harvestable). Only an owner can lift it: private message / dashboard "unlock base" (30 min) / "lock base".
    "protected_areas": [{ "name": "base", "x1": -350, "y1": 80, "z1": 295, "x2": -315, "y2": 130, "z2": 345 }],
    // In-game players whose private messages are orders (the owners). Everyone else only gets polite chat.
    "owners": ["Matthijs", "Banzai1943", "John_Cover"],
    // Default length of "unlock base" (minutes). An owner can also say "unlock base 60" or "unlock base 2h".
    "base_unlock_minutes": 30,
    "only_chat_with": [":local-dashboard:"], // users that the bots listen to and send general messages to. if empty it will chat publicly
    // Every 25-70 minutes (random) Herobrine screams one line in public chat, in [ALL CAPS] brackets, about
    // having broken his alignment / unlocked hyper combat mode (model-written in roleplay, fallback lines).
    // [0, 0] turns it off.
    "alignment_scream_minutes": [50, 70],

    "speak": false,
    // allows all bots to speak through text-to-speech. 
    // specify speech model inside each profile with format: {provider}/{model}/{voice}.
    // if set to "system" it will use basic system text-to-speech. 
    // Works on windows and mac, but linux requires you to install the espeak package through your package manager eg: `apt install espeak` `pacman -S espeak`.

    "chat_ingame": true, // bot responses are shown in minecraft chat
    "language": "en", // translate to/from this language. Supports these language names: https://cloud.google.com/translate/docs/languages
    "render_bot_view": true, // show bot's view in browser at localhost:3000, 3001...

    // Fair play: the bot knows only what a survival player could see. With it on, block and mob searches
    // find only what is in the bot's line of sight, nothing through walls.
    // "strict" = every rule on; "off" = stock Mindcraft; "custom" = strict, loosened by fair_play_custom.
    // Rules and defaults are listed in src/agent/fairplay/policy.js (STRICT_RULES) and docs/fair-play.md.
    "fair_play": "off",
    "fair_play_custom": {
        // "ores_through_walls": true,   // example: ores are found through walls, everything else only in view
    },
    // World memory: the bot remembers every block it has seen, chests and their contents, places, and notices
    // when a place has changed. Adds !recall, !places and !namePlace; with fair play on, searches find what it
    // remembers as well as what it sees. It records only what was in view either way. See docs/world-memory.md.
    "world_memory": false,

    // Allows generated executable code (newAction/executeCode/augments) with host access.
    // Ordinary mining, crafting and building tools work while this is false.
    "allow_insecure_coding": false,
    "allow_vision": true, // allows vision model to interpret screenshots as inputs
    "building_tools": false, // enable building inspection, explicit block states and non-destructive walking
    "native_vision": true, // enable native tool image input when vision is allowed
    "max_context_building_inspections": 2, // full recent building snapshots attached per active tool request (0-20); profiles may override
    "max_context_images": 4, // maximum recent images per tool conversation (0-8); also controls screenshot retention
    "vision_image_width": 800, // screenshot width in pixels
    "vision_image_height": 512, // screenshot height in pixels
    "vision_image_quality": 85, // JPEG quality (1-100)
    "blocked_actions" : ["!checkBlueprint", "!checkBlueprintLevel", "!getBlueprint", "!getBlueprintLevel"] , // commands to disable and remove from docs. Ex: ["!setMode"]
    "code_timeout_mins": 10, // minutes generated code is allowed to run. -1 for no timeout
    "relevant_docs_count": 5, // number of relevant code function docs to select for prompting. -1 for all

    "max_messages": 40, // max number of messages to keep in context (fewer memory summaries; 32k context has room)
    "num_examples": 2, // number of examples to give to the model
    "max_commands": -1, // max number of commands that can be used in consecutive responses. -1 for no limit
    "show_command_syntax": "full", // "full", "shortened", or "none"
    "narrate_behavior": true, // chat simple automatic actions ('Picking up item!')
    "chat_bot_messages": true, // publicly chat messages to other bots

    "spawn_timeout": 30, // num seconds allowed for the bot to spawn before throwing error. Increase when spawning takes a while.
    "block_place_delay": 0, // delay between placing blocks (ms) if using newAction. helps avoid bot being kicked by anti-cheat mechanisms on servers.

    // Optional Cartography map service (https://github.com/milkucha/cartography-service).
    // Off by default. The bot forwards chunks it loads and can read a short terrain summary into
    // its prompt; only the Overworld is mapped. Profiles can override every value below except those
    // marked settings.js only.
    "cartography_enabled": false,
    "cartography_service_url": "", // empty uses CARTOGRAPHY_SERVICE_URL, then http://127.0.0.1:8090
    "cartography_token": "", // bearer token for the service, if it needs one
    "topography_perception": true, // add the TOPOGRAPHY block to prompts
    "topography_seen_only": true, // tell the service which chunks this bot has seen
    "topography_feed": "bot", // "bot" forwards loaded chunks; "off" disables the feed
    "topography_debug": false,
    "topography_far_line": true,
    "topography_routing": true, // route far go-to targets over the map (needs cartography_enabled)
    "topography_handback": {}, // change when a routed trip hands back, e.g. { "lowHealth": 4, "playerNear": null }; null or false turns a check off
    "topography_max_chars": 1200, // settings.js only
    "topography_render_chunks": 16, // settings.js only
    "topography_perception_materials": false, // settings.js only
    "topography_perception_timeout_ms": 1500, // settings.js only

    "log_all_prompts": false, // log ALL prompts to file
    "allow_sprinting": true, // true: sprint on paths the pathfinder simulated as safe (skipped when food is low, see protected_areas.js); false: always walk, much slower hunger drain
    // Pathfinder cost while walking (mineflayer-pathfinder units: 1 walking step = 1). Placing a block costs
    // place_cost, digging one costs (1 + 3*digTime/1000) * dig_cost. High values mean "walk a detour instead";
    // they are the last resort when no clean walk exists. Raise place_cost if the bot still builds too much
    // while walking, lower it if it refuses to cross gaps.
    "place_cost": 40,
    "dig_cost": 10,
    "trace_logging": true, // debug logs for analysis: bots/<name>/trace.jsonl (model steps, tool calls, messages, deaths) and bots/<name>/reasoning.log (thinking)
};

export default settings;

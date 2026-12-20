import BaseTool from "../base_tool.js";
import CommandProperty from "../property.js";
import { saveBlueprint, buildBlueprint, designStructure, blueprintNeeds } from "../../library/blueprint.js";
import { gatherMaterials } from "../../library/materials.js";
import * as world from "../../library/world.js";

const partsProp = new CommandProperty("parts",
    'The structure as a list of parts (absolute coordinates, inclusive). Forms: {"box":[x1,y1,z1,x2,y2,z2],"block":"stone_bricks","hollow":false,"replace":false}; ' +
    '{"pillar":[x,y,z],"block":"stone_bricks"} (column from y down to the ground); {"repeat":{"count":4,"step":[6,0,0]},"parts":[...]} (copies, shifted each time). ' +
    'block may have states: "spruce_stairs[facing=east,half=top]"; "air" clears. Later parts win on overlap; a spot that any part clears or marks replace:true gets its old block swapped out.',
    "array", true);
partsProp.schema = { items: { type: 'object' } };

export class SaveBlueprintTool extends BaseTool {
    constructor() {
        super(
            "saveBlueprint",
            "Design a structure (bridge, house, wall, tower, farm...) as a blueprint and save it under a name. Returns the block count, which materials it needs and what you are missing. Design it once carefully - mixed materials, trim, pillars, lighting - then build it with buildBlueprint. Saving again under the same name replaces the design.",
            [
                new CommandProperty("name", "Short blueprint name, e.g. grand_bridge.", "string", true),
                partsProp,
                new CommandProperty("description", "One line describing the design.", "string", false)
            ],
            false
        );
    }

    async execute(agent, name, parts, description = '') {
        try {
            return saveBlueprint(agent.bot, agent.name, name, parts, description);
        } catch (error) {
            return `saveBlueprint failed: ${error.message}`;
        }
    }
}

export class BuildBlueprintTool extends BaseTool {
    constructor() {
        super(
            "buildBlueprint",
            "Build a saved blueprint exactly, bottom-up. Resumable: blocks already right are skipped, so call it again after gathering missing materials until it reports COMPLETE. maxBlocks 0 = only report progress and missing materials.",
            [
                new CommandProperty("name", "The blueprint name.", "string", true),
                new CommandProperty("maxBlocks", "Most blocks to place this call (default 150).", "integer", false)
            ]
        );
    }

    async execute(agent, name, maxBlocks = 150) {
        const n = Math.max(0, Math.min(400, Number.isFinite(Number(maxBlocks)) ? Math.floor(Number(maxBlocks)) : 150));
        const bot = agent.bot;
        // Last call for this blueprint placed nothing and reported missing materials; if the inventory still has
        // none of those, this call would do exactly the same (the model repeated it 3x in 10 s on 20 Dec).
        const last = bot?._lastBlueprint;
        if (last && last.name === name && last.placed === 0 && last.cleared === 0 && last.missing?.length) {
            const inv = world.getInventoryCounts(bot);
            if (last.missing.every(([item]) => !(inv[item] > 0))) {
                return `buildBlueprint "${name}" not run: the last call placed 0 and you still have none of the missing materials (${last.missing.map(([i, c]) => `${c} ${i}`).join(', ')}). Call gatherMaterials ${name} first (or get those items), then call buildBlueprint again.`;
            }
        }
        return await agent.actions.runAction('action:buildBlueprint',
            async () => { await buildBlueprint(agent.bot, agent.name, name, n); }, { timeout: 20 });
    }
}

const palette = new CommandProperty("palette",
    'Optional block choices overriding the style: {"deck":"spruce_planks","edge":"stripped_spruce_log","inlay":"spruce_log","pillar":"stone_bricks","arch":"stone_brick_stairs","under":"stone_brick_slab","railing":"spruce_fence","post":"spruce_log","light":"torch","slab":"spruce_slab","tower":"stone_bricks","towerTrim":"stone_brick_wall"}. Use "lantern" for light if you have iron.',
    "object", false);
palette.schema = { additionalProperties: { type: 'string' } };
const point = what => { const p = new CommandProperty(what, `${what === 'from' ? 'First' : 'Second'} deck end point [x,y,z] on solid ground (same y for both).`, "array", true); p.schema = { items: { type: 'integer' } }; return p; };

export class DesignStructureTool extends BaseTool {
    constructor() {
        super(
            "designStructure",
            "Generate a complete, good-looking blueprint from a template and save it, instead of placing parts yourself. type 'bridge': give the two deck end points where the bridge meets solid ground on each bank (straight line, same y): it lays a deck with trim edges, clears the walkway, swaps old deck blocks, adds pillars to the ground with stair brackets, fence railings with posts and lights, and a gateway tower pair at each end. Then use gatherMaterials and buildBlueprint.",
            [
                new CommandProperty("type", "Structure type: bridge.", "string", true),
                new CommandProperty("name", "Blueprint name to save it as.", "string", true),
                point('from'), point('to'),
                new CommandProperty("width", "Deck width, odd, 3-9 (default 5).", "integer", false),
                new CommandProperty("spacing", "Blocks between pillars (4-10, default 5).", "integer", false),
                palette,
                new CommandProperty("style", "Style preset: classic (spruce + stone bricks + torches; default, everything auto-gatherable), rustic (oak + cobblestone), royal (dark oak + deepslate bricks + lanterns).", "string", false)
            ],
            false
        );
    }

    async execute(agent, type, name, from, to, width = 5, spacing = 5, pal = {}, style = 'classic') {
        try {
            return designStructure(agent.bot, agent.name, type, name, { from, to, width, spacing, palette: pal || {}, style: style || 'classic' });
        } catch (error) {
            return `designStructure failed: ${error.message}`;
        }
    }
}

export class GatherMaterialsTool extends BaseTool {
    constructor() {
        super(
            "gatherMaterials",
            "Get everything a blueprint still needs, automatically: works out the raw materials (logs, stone, coal...), gathers them, smelts and crafts the parts (planks, stairs, slabs, fences, torches...). Stops when night is coming. Reports what it could not get. Call it, then buildBlueprint.",
            [new CommandProperty("blueprint", "The blueprint name.", "string", true)]
        );
    }

    async execute(agent, blueprint) {
        let needs;
        try { needs = blueprintNeeds(agent.bot, agent.name, blueprint); }
        catch (error) { return `gatherMaterials failed: ${error.message}`; }
        return await agent.actions.runAction('action:gatherMaterials',
            async () => { await gatherMaterials(agent.bot, needs); }, { timeout: 25 });
    }
}

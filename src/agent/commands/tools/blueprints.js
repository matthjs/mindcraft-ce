import BaseTool from "../base_tool.js";
import CommandProperty from "../property.js";
import { saveBlueprint, buildBlueprint } from "../../library/blueprint.js";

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
        return await agent.actions.runAction('action:buildBlueprint',
            async () => { await buildBlueprint(agent.bot, agent.name, name, n); }, { timeout: 20 });
    }
}

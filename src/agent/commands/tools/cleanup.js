import BaseTool from "../base_tool.js";
import CommandProperty from "../property.js";
import { cleanupLitter } from "../../library/cleanup.js";

export class CleanupLitterTool extends BaseTool {
    constructor() {
        super(
            "cleanupLitter",
            "Survey or remove litter inside a box: loose cobblestone/dirt pillars and bridges the pathfinder left behind, AND floating logs (the top of a half-cut tree: a log group with no ground under its lowest block). Standing trees are never listed. dryRun true (default) only lists the clusters found (with sizes and coordinates) - nothing is broken. dryRun false removes them top-down, a limited number of blocks per call (call again to continue); a felled half-cut tree gets a sapling of the same species planted on the ground under it if you carry one. Never touches the protected base. Use it when an owner asks to clean up litter; always report the dry run first and only remove what the owner approved.",
            [
                new CommandProperty("x1", "Box corner 1 X.", "integer", true),
                new CommandProperty("y1", "Box corner 1 Y.", "integer", true),
                new CommandProperty("z1", "Box corner 1 Z.", "integer", true),
                new CommandProperty("x2", "Box corner 2 X.", "integer", true),
                new CommandProperty("y2", "Box corner 2 Y.", "integer", true),
                new CommandProperty("z2", "Box corner 2 Z.", "integer", true),
                new CommandProperty("dryRun", "true (default) = only report clusters; false = remove them.", "boolean", false),
                new CommandProperty("maxBlocks", "Most blocks to remove this call when dryRun is false (default 40).", "integer", false)
            ]
        );
    }

    async execute(agent, x1, y1, z1, x2, y2, z2, dryRun = true, maxBlocks = 40) {
        return await agent.actions.runAction('action:cleanupLitter',
            async () => { await cleanupLitter(agent.bot, x1, y1, z1, x2, y2, z2, { dryRun, maxBlocks, maxMs: 240000 }); }, { timeout: 5 });
    }
}

import BaseTool from "../base_tool.js";
import CommandProperty from "../property.js";
import { chopTree } from "../../library/choptree.js";

export class ChopTreeTool extends BaseTool {
    constructor() {
        super(
            "chopTree",
            "Fell a whole tree: give the [x, y, z] of one log block of it, or leave them out for the nearest log within 16 blocks. Finds every log of that tree and breaks them top-down (nothing left floating), picks up the drops, and replants a sapling of the same species on the ground if you carry one. Refused inside the protected base and its 24-block buffer. Use this for firewood/building logs instead of collectBlocks oak_log, which leaves half-cut trees.",
            [
                new CommandProperty("x", "X of a log block of the tree (optional).", "integer", false),
                new CommandProperty("y", "Y of a log block of the tree (optional).", "integer", false),
                new CommandProperty("z", "Z of a log block of the tree (optional).", "integer", false)
            ]
        );
    }

    async execute(agent, x, y, z) {
        return await agent.actions.runAction('action:chopTree',
            async () => { await chopTree(agent.bot, x, y, z); }, { timeout: 6 });
    }
}

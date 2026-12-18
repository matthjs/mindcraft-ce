import BaseTool from "../base_tool.js";
import CommandProperty from "../property.js";
import * as skills from "../../library/skills.js";

class FillBlocksTool extends BaseTool {
    constructor() {
        super(
            "fillBlocks",
            "Fill a rectangular box between two corners with a block type in one call. Use for walls, floors, ceilings and room shells instead of many placeBlockAt calls. Only empty spots are filled; other blocks are kept.",
            [
                new CommandProperty("type", "The block type to place.", "string", true),
                new CommandProperty("x1", "First corner x.", "integer", true),
                new CommandProperty("y1", "First corner y.", "integer", true),
                new CommandProperty("z1", "First corner z.", "integer", true),
                new CommandProperty("x2", "Second corner x.", "integer", true),
                new CommandProperty("y2", "Second corner y.", "integer", true),
                new CommandProperty("z2", "Second corner z.", "integer", true),
                new CommandProperty("hollow", "Only fill the outer shell (walls, floor, ceiling) of the box.", "boolean", false)
            ]
        );
    }

    async execute(agent, type, x1, y1, z1, x2, y2, z2, hollow = false) {
        const actionFn = async () => {
            return await skills.fillBox(agent.bot, type, x1, y1, z1, x2, y2, z2, { hollow: Boolean(hollow) });
        };
        return await agent.actions.runAction('action:fillBlocks', actionFn, { timeout: 15 });
    }
}

export default FillBlocksTool;

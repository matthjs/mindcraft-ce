import BaseTool from "../base_tool.js";
import CommandProperty from "../property.js";
import { excavateBox } from "../../library/excavate.js";

export class ExcavateTool extends BaseTool {
    constructor() {
        super(
            "excavate",
            "Hollow out a box of rock into a chamber (an enclosed cave): breaks ONLY the blocks inside the box - the rock around it (roof, floor, walls) stays, so it stays a closed cave. Resumable: call again with the same box until it reports COMPLETE. Needs a pickaxe for stone (hand-digging is refused); leaves water/lava cells alone; lights the floor with torches; picks up the drops (stone -> cobblestone). Works anywhere you are allowed to dig: outside protected areas freely; inside the protected base only while an owner has unlocked it (unlock base). Protected cells are skipped and reported.",
            [
                new CommandProperty("name", "Short name for the chamber, e.g. stone_cave.", "string", true),
                new CommandProperty("x1", "Box corner 1 X.", "integer", true),
                new CommandProperty("y1", "Box corner 1 Y (lowest layer to dig).", "integer", true),
                new CommandProperty("z1", "Box corner 1 Z.", "integer", true),
                new CommandProperty("x2", "Box corner 2 X.", "integer", true),
                new CommandProperty("y2", "Box corner 2 Y (highest layer to dig; the layer above is the roof).", "integer", true),
                new CommandProperty("z2", "Box corner 2 Z.", "integer", true),
                new CommandProperty("maxBlocks", "Most blocks to carve this call (default 60).", "integer", false)
            ]
        );
    }

    async execute(agent, name, x1, y1, z1, x2, y2, z2, maxBlocks = 60) {
        return await agent.actions.runAction('action:excavate',
            async () => { await excavateBox(agent.bot, agent.name, name, x1, y1, z1, x2, y2, z2, { maxBlocks }); }, { timeout: 6 });
    }
}

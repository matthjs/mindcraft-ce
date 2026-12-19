import BaseTool from "../base_tool.js";
import { killSelf } from "../../library/selfkill.js";

export class KillSelfTool extends BaseTool {
    constructor() {
        super(
            "killSelf",
            "Die on purpose so you respawn at your spawn point - use it only when an owner tells you to kill yourself / die to respawn. In order: walks into a nearby lava/fire/cactus; walks off a nearby cliff high enough to be fatal; wades into deep water and sinks to drown; only then builds a 1x1 tower of cobblestone/dirt and walks off the top (needs open sky). Needs open sky and enough blocks (a few at low health, ~23 at full health). Do NOT try to suffocate yourself by placing blocks on your head: the game just pushes you up.",
            []
        );
    }
    async execute(agent) {
        return await agent.actions.runAction('action:killSelf',
            async () => { await killSelf(agent.bot); }, { timeout: 5 });
    }
}

import BaseTool from "../base_tool.js";
import CommandProperty from "../property.js";
import { digTunnel } from "../../library/tunnel.js";

const pt = (what, desc) => { const p = new CommandProperty(what, desc, "array", true); p.schema = { items: { type: 'integer' } }; return p; };

export class DigTunnelTool extends BaseTool {
    constructor() {
        super(
            "digTunnel",
            "Dig a straight, lit, walkable tunnel between two points (a wide corridor, 3x3 by default). Resumable: remembers how far it got, so call it again with the same arguments to keep going until it reports COMPLETE. Never digs into water or lava (stops and tells you where). Starts outside the protected base zone (the part inside it is left alone). from and to are the floor block you walk on: [x, y, z]; the two y values may differ (gentle staircase).",
            [
                new CommandProperty("name", "Short tunnel name, e.g. mushroom_tunnel.", "string", true),
                pt("from", "Start [x, y, z] (floor level), e.g. the tunnel entrance outside the base."),
                pt("to", "End [x, y, z] (floor level), the target."),
                new CommandProperty("width", "Width in blocks (odd, 1-5, default 3).", "integer", false),
                new CommandProperty("height", "Height in blocks (2-4, default 3).", "integer", false),
                new CommandProperty("maxSteps", "How many blocks forward to dig this call (default 10, max 60).", "integer", false)
            ]
        );
    }

    async execute(agent, name, from, to, width = 3, height = 3, maxSteps = 10) {
        return await agent.actions.runAction('action:digTunnel',
            async () => { await digTunnel(agent.bot, agent.name, name, from, to, { width, height, maxSteps }); }, { timeout: 6 });
    }
}

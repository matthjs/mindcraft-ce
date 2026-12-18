import { writeFileSync } from 'fs';
import BaseTool from "../base_tool.js";
import CommandProperty from "../property.js";

// The bot's own task plan, kept in bots/<name>/plan.md and shown in every prompt as <task_plan>, so a long job
// survives memory summaries and restarts.
class UpdatePlanTool extends BaseTool {
    constructor() {
        super(
            "updatePlan",
            "Replace your task plan for the current multi-step job (shown back to you every turn in <task_plan>). Write short numbered steps with key coordinates, mark finished steps [x]. Pass an empty string when the job is done.",
            [new CommandProperty("plan", "The full new plan text (markdown, short).", "string", true)],
            false
        );
    }

    async execute(agent, plan) {
        const text = String(plan ?? '').slice(0, 4000);
        writeFileSync(`./bots/${agent.name}/plan.md`, text);
        return text.trim() ? 'Plan saved.' : 'Plan cleared.';
    }
}

export default UpdatePlanTool;

// exploreThenImplement: several read-only agents look at a project from different angles, a judge merges
// their plans, and one agent carries the plan out.
//
// The explorers and the implementer need tools, so they are full agent sessions run by the host. Only the
// judge is a plain call. Sessions take a slot each, like calls, so the parallel limit holds here too.

import { estimateTokens, truncateMiddle } from "../budget"
import { defineTemplate } from "../define"
import { ANGLES, explorerPrompt, implementerPrompt, planJudgeSystem, planJudgeUser } from "../prompts"

export type ExploreThenImplementInput = { task: string; directory: string; explorers?: number }

export const exploreThenImplement = defineTemplate<ExploreThenImplementInput & { explorers: number }>({
  name: "exploreThenImplement",
  title: "Explore, then implement",
  description:
    "Read-only agents study a project from different angles, a judge merges their plans, and one agent makes the change.",
  needsSessions: true,
  fields: [
    { name: "task", label: "Task", type: "longtext", required: true, help: "The change to make in the project." },
    { name: "directory", label: "Project folder", type: "directory", required: true },
    {
      name: "explorers",
      label: "Explorers",
      type: "integer",
      required: false,
      default: 3,
      min: 1,
      max: ANGLES.length,
      help: `Each looks from one angle: ${ANGLES.map((angle) => angle.name).join(", ")}, in that order.`,
    },
  ],
  shape: (input) => [input.explorers, 1, 1],

  async run(ctx) {
    const input = ctx.input
    ctx.stages(["explore", "plan", "implement"])

    const reports = await ctx.parallel(ANGLES.slice(0, input.explorers), (angle) =>
      ctx.session("explore", `explorer: ${angle.name}`, {
        agent: ctx.agents.explore,
        prompt: explorerPrompt(input.task, angle.hint),
        directory: input.directory,
      }),
    )
    // One plan is enough to go on. A session that ends without text has not given one.
    const plans = ctx.quorum(
      "explore",
      reports.map((report) =>
        report.ok && report.text.trim() === ""
          ? { ok: false as const, id: report.id, role: report.role, error: "The session ended without a plan." }
          : report,
      ),
      1,
    )

    const maxTokens = ctx.replyTokens(700)
    const room = ctx.room(maxTokens, planJudgeSystem + planJudgeUser("", ""))
    const task = truncateMiddle(input.task, Math.floor(room / 4))
    const share = Math.floor((room - estimateTokens(task)) / plans.length) - 1
    const merged = await ctx.agent("plan", "judge", {
      system: planJudgeSystem,
      user: planJudgeUser(
        task,
        plans.map((plan, index) => truncateMiddle(`Plan ${index + 1}:\n${plan.text.trim()}`, share)).join("\n\n"),
      ),
      maxTokens,
      temperature: 0.2,
      label: "plan-judge",
    })
    const plan = ctx.quorum("plan", [merged], 1)[0].text.trim()

    const built = await ctx.session("implement", "implementer", {
      agent: ctx.agents.build,
      prompt: implementerPrompt(input.task, plan),
      directory: input.directory,
    })
    const implemented = ctx.quorum("implement", [built], 1)[0]
    return {
      // The session did its work even when it ends without a closing message, so that is not a failure.
      text:
        implemented.text.trim() ||
        "The implementer finished without a summary. Open its session to see what it changed.",
      data: {
        plan,
        sessionID: implemented.sessionID ?? null,
        explorers: { asked: input.explorers, answered: plans.length },
      },
    }
  },
})

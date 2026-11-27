import { Plugin } from "@opencode/plugin"

import { evaluateBackstop, parseOptions } from "./decision.ts"
import {
  BACKSTOP_CHECK_INPUT_SCHEMA,
  formatToolResult,
  validateCheckInput,
} from "./rubric.ts"
import { loadBundledSkill, toPluginSkillInfo } from "./skill.ts"

export default Plugin.define({
  id: "backstop",
  async setup(ctx) {
    const options = parseOptions(ctx.options)
    const bundledSkill = options.skill
      ? toPluginSkillInfo(await loadBundledSkill(), options.autoinvoke)
      : undefined

    const registrations: Array<{ dispose(): Promise<void> }> = []

    registrations.push(
      await ctx.tool.transform((editor) => {
        editor.add({
          name: "backstop_check",
          description:
            "Fast System-1 escalation gate backed by OpenCode's decision model. Evaluates raw task facts for phase 'pre-edit', 'stuck', or 'pre-done' and returns a recommended action (proceed, plan, delegate, or review) with confidence and risk signals.",
          input: BACKSTOP_CHECK_INPUT_SCHEMA,
          options: { codemode: false },
          execute: async (rawInput, context) => {
            const input = validateCheckInput(rawInput)
            await context.progress({ status: `evaluating ${input.phase}` })
            const { decision, telemetry } = await evaluateBackstop(ctx, input, options, context.signal)
            return formatToolResult(decision, telemetry)
          },
        })
      }),
    )

    if (bundledSkill) {
      registrations.push(
        await ctx.skill.transform((editor) => {
          if (!editor.get(bundledSkill.id)) {
            editor.add(bundledSkill)
          }
        }),
      )
    }

    return async () => {
      for (const registration of registrations) {
        await registration.dispose()
      }
    }
  },
})

export * from "./types.ts"
export {
  BACKSTOP_CHECK_INPUT_SCHEMA,
  PHASE_RUBRICS,
  buildDecisionRequest,
  formatToolResult,
  synthesizeDecision,
  validateCheckInput,
} from "./rubric.ts"
export {
  evaluateBackstop,
  parseModelRef,
  parseOptions,
  resolveDecisionModel,
} from "./decision.ts"
export { loadBundledSkill, parseSkillMarkdown, toPluginSkillInfo } from "./skill.ts"

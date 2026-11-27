import { Plugin } from "@opencode/plugin"

import { evaluateBackstop, matchesAnyModel, parseOptions } from "./decision.ts"
import {
  BACKSTOP_CHECK_INPUT_SCHEMA,
  formatToolResult,
  validateCheckInput,
} from "./rubric.ts"
import { loadBundledSkill, toPluginSkillInfo } from "./skill.ts"

const TOOL_NAME = "backstop_check"
const MAX_SUBAGENT_CACHE_ENTRIES = 1024

function formatSkillInjection(id: string, content: string): string {
  return `<skill_content name="${id}">\n${content}\n</skill_content>`
}

function hasSkillInContext(
  event: {
    readonly system: ReadonlyArray<{ readonly text?: string }>
    readonly messages: ReadonlyArray<{ readonly content?: unknown }>
  },
  skillId: string,
): boolean {
  const marker = `<skill_content name="${skillId}">`

  for (const part of event.system) {
    if (typeof part.text === "string" && part.text.includes(marker)) {
      return true
    }
  }

  for (const message of event.messages) {
    const content = message.content
    if (typeof content === "string" && content.includes(marker)) {
      return true
    }
    if (Array.isArray(content)) {
      for (const part of content) {
        if (
          typeof part === "object" &&
          part !== null &&
          "text" in part &&
          typeof (part as { text?: unknown }).text === "string" &&
          (part as { text: string }).text.includes(marker)
        ) {
          return true
        }
      }
    }
  }

  return false
}

export default Plugin.define({
  id: "backstop",
  async setup(ctx) {
    const options = parseOptions(ctx.options)
    const loadedSkill = options.skill ? await loadBundledSkill() : undefined
    const bundledSkill = loadedSkill ? toPluginSkillInfo(loadedSkill, options.autoinvoke) : undefined

    const registrations: Array<{ dispose(): Promise<void> }> = []

    registrations.push(
      await ctx.tool.transform((editor) => {
        editor.add({
          name: TOOL_NAME,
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

    if (options.models !== undefined) {
      const modelPatterns = options.models
      const subagentCache = new Map<string, boolean>()

      const isSubagentSession = async (sessionID: Parameters<typeof ctx.session.get>[0]["sessionID"]): Promise<boolean> => {
        const cached = subagentCache.get(sessionID)
        if (cached !== undefined) return cached

        try {
          const info = await ctx.session.get({ sessionID })
          const isChild = info.parentID !== undefined
          if (subagentCache.size >= MAX_SUBAGENT_CACHE_ENTRIES) {
            const oldestKey = subagentCache.keys().next().value
            if (oldestKey !== undefined) subagentCache.delete(oldestKey)
          }
          subagentCache.set(sessionID, isChild)
          return isChild
        } catch {
          return false
        }
      }

      registrations.push(
        await ctx.session.hook("context", async (event) => {
          const modelMatches = matchesAnyModel(event.model, modelPatterns)
          const active =
            modelMatches && (options.includeSubagents || !(await isSubagentSession(event.sessionID)))

          if (!active) {
            delete event.tools[TOOL_NAME]
            return
          }

          if (loadedSkill && !hasSkillInContext(event, loadedSkill.id)) {
            event.system.push({
              type: "text",
              text: formatSkillInjection(loadedSkill.id, loadedSkill.content),
            })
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
  matchesAnyModel,
  matchesModelPattern,
  parseModelRef,
  parseOptions,
  resolveDecisionModel,
} from "./decision.ts"
export { loadBundledSkill, parseSkillMarkdown, toPluginSkillInfo } from "./skill.ts"

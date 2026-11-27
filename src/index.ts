import { Plugin } from "@opencode/plugin"

import { evaluateBackstop, matchesAnyModel, parseOptions } from "./decision.ts"
import {
  BACKSTOP_CHECK_INPUT_SCHEMA,
  formatToolResult,
  validateCheckInput,
} from "./rubric.ts"
import { loadBundledSkill, toPluginSkillInfo } from "./skill.ts"
import { createApiKeyResolver } from "./credential.ts"
import { createSystemOneClient } from "./systemone.ts"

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
    const decisionClient = createSystemOneClient({
      endpoint: options.decision.endpoint,
      model: options.decision.model,
      apiKey: createApiKeyResolver(options.decision.credential, ctx.integration.connection),
    })
    const evaluationOptions = { model: options.decision.model, signalThreshold: options.signalThreshold }
    const loadedSkill = options.skill ? await loadBundledSkill() : undefined
    const bundledSkill = loadedSkill ? toPluginSkillInfo(loadedSkill, options.autoinvoke) : undefined

    const registrations: Array<{ dispose(): Promise<void> }> = []

    registrations.push(
      await ctx.tool.transform((editor) => {
        editor.add({
          name: TOOL_NAME,
          description:
            "Asks a cheap decision model whether this task needs a frontier model now. Returns the action to take (proceed, plan, handoff, review) and why; `fallback: true` means the check failed and recommends nothing.",
          input: BACKSTOP_CHECK_INPUT_SCHEMA,
          options: { codemode: false },
          execute: async (rawInput, context) => {
            const input = validateCheckInput(rawInput)
            await context.progress({ status: `evaluating ${input.phase}` })
            const { decision, telemetry } = await evaluateBackstop(
              decisionClient,
              input,
              evaluationOptions,
              context.signal,
            )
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

    if (options.activeModels !== undefined) {
      const modelPatterns = options.activeModels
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
  parseDecisionConfig,
  parseOptions,
} from "./decision.ts"
export {
  createSystemOneClient,
  decodeSystemOneResponse,
  encodeSystemOneBody,
  type DecisionClient,
  type DecisionRequest,
  type DecisionResult,
} from "./systemone.ts"
export { loadBundledSkill, parseSkillMarkdown, toPluginSkillInfo } from "./skill.ts"
export { createApiKeyResolver, type ApiKeyResolver, type IntegrationConnections } from "./credential.ts"

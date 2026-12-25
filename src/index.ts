import { Plugin, Skill } from "@opencode/plugin"

import { evaluateBackstop, matchesAnyModel, parseOptions } from "./decision.ts"
import {
  BACKSTOP_CHECK_INPUT_SCHEMA,
  formatToolResult,
  validateCheckInput,
} from "./rubric.ts"
import { loadBundledSkill, toPluginSkillInfo } from "./skill.ts"
import { createApiKeyResolver } from "./credential.ts"
import { createSystemOneClient } from "./systemone.ts"
import { BackstopRpc } from "./rpc.ts"
import type { ModelRef } from "./types.ts"

const TOOL_NAME = "backstop_check"
const MAX_SUBAGENT_CACHE_ENTRIES = 1024

type SessionMessages = Awaited<ReturnType<Plugin.Context["session"]["context"]>>

function hasSkillInContext(messages: SessionMessages, skillId: string): boolean {
  return messages.some((message) => {
    if (message.type === "user") return message.skills?.some((skill) => skill.id === skillId) ?? false
    if (message.type !== "assistant") return false
    return message.content.some(
      (part) =>
        part.type === "tool" &&
        part.name === "skill" &&
        part.state.status === "completed" &&
        part.state.input.id === skillId,
    )
  })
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
    const modelPatterns = options.activeModels
    const matchesModel = (model: ModelRef | undefined) =>
      modelPatterns === undefined || (model !== undefined && matchesAnyModel(model, modelPatterns))
    const excludeSubagents = modelPatterns !== undefined && !options.includeSubagents

    const resolveSessionModel = async (
      session: Awaited<ReturnType<typeof ctx.session.get>>,
    ): Promise<ModelRef | undefined> => {
      if (session.model) return session.model
      if (session.agent) {
        const { data: agent } = await ctx.agent.get({ agentID: session.agent })
        if (agent.model) return agent.model
      }
      return (await ctx.model.default()).data ?? undefined
    }

    registrations.push(
      await ctx.tool.transform((editor) => {
        editor.add({
          name: TOOL_NAME,
          description:
            "Asks a cheap decision model whether this task needs a frontier model now. Returns the action to take (proceed, plan, diagnose, escalate, review) and why; `fallback: true` means the check failed and recommends nothing.",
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
          const modelMatches = matchesModel(event.model)
          const active =
            modelMatches && (!excludeSubagents || !(await isSubagentSession(event.sessionID)))

          if (!active) {
            delete event.tools[TOOL_NAME]
          }
        }),
      )

      if (loadedSkill) {
        registrations.push(
          await ctx.session.hook("prompt", async (event) => {
            const { sessionID, prompt } = event
            if (prompt.skills?.some((skill) => skill.id === loadedSkill.id)) return
            try {
              const session = await ctx.session.get({ sessionID })
              if (excludeSubagents && session.parentID !== undefined) return
              if (!matchesModel(await resolveSessionModel(session))) return
              if (hasSkillInContext(await ctx.session.context({ sessionID }), loadedSkill.id)) return
              // Attaching an unregistered skill makes OpenCode reject the user's prompt.
              const { data: skills } = await ctx.skill.list()
              if (!skills.some((skill) => skill.id === loadedSkill.id)) return
            } catch {
              return
            }
            prompt.skills = [...(prompt.skills ?? []), { id: Skill.ID.make(loadedSkill.id) }]
          }),
        )
      }
    }

    if (typeof ctx.rpc?.register === "function") {
      registrations.push(await ctx.rpc.register(BackstopRpc, {
        async acpSession(raw) {
          const { sessionID } = raw as Parameters<typeof ctx.session.get>[0]
          const session = await ctx.session.get({ sessionID }).catch(() => undefined)
          if (!session || !matchesModel(session.model) || (excludeSubagents && session.parentID !== undefined)) {
            return { active: false }
          }
          const messages = await ctx.session.context({ sessionID }).catch((): SessionMessages => [])
          const skill = loadedSkill
            && (modelPatterns !== undefined || options.autoinvoke)
            && !hasSkillInContext(messages, loadedSkill.id)
            ? loadedSkill.content
            : undefined
          return { active: true, ...(skill ? { skill } : {}) }
        },
      }))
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

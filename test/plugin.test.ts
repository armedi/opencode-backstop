import { describe, expect, test } from "bun:test"

import { Plugin } from "@opencode/plugin"

import plugin from "../src/index.ts"
import type { DecisionAnswer } from "../src/rubric.ts"

interface RegisteredTool {
  readonly name: string
  readonly description: string
  readonly input: unknown
  readonly options?: { readonly codemode?: boolean }
  readonly execute: (input: unknown, context: FakeToolContext) => Promise<{
    readonly content?: string
    readonly metadata?: Record<string, unknown>
  }>
}

interface RegisteredSkill {
  readonly id: string
  readonly name: string
  readonly autoinvoke?: boolean
  readonly path: string
  readonly content: string
}

interface FakeToolContext {
  readonly sessionID: string
  readonly agent: string
  readonly messageID: string
  readonly id: string
  readonly signal: AbortSignal
  readonly progress: (update: Record<string, unknown>) => Promise<void>
}

interface FakeSessionContextEvent {
  readonly sessionID: string
  readonly agent: string
  readonly model: { readonly providerID: string; readonly id: string; readonly variant?: string }
  system: Array<{ readonly type: "text"; readonly text: string }>
  messages: Array<{ readonly role: string; readonly content: unknown }>
  tools: Record<string, { description: string; input: Record<string, unknown> }>
  options: Record<string, unknown>
}

interface HarnessOptions {
  readonly pluginOptions?: unknown
  readonly answers?: readonly DecisionAnswer[]
  readonly cost?: number
  readonly tokens?: { readonly input?: number; readonly output?: number }
  readonly existingSkill?: RegisteredSkill
  readonly sessions?: Readonly<Record<string, { readonly parentID?: string }>>
}

function createHarness(options: HarnessOptions = {}) {
  const addedTools: RegisteredTool[] = []
  const addedSkills: RegisteredSkill[] = []
  const progressCalls: Array<Record<string, unknown>> = []
  const decisionCalls: Array<{ readonly input: any; readonly requestOptions: any }> = []
  const listCalls: unknown[] = []
  const sessionGetCalls: string[] = []
  const contextHooks: Array<(event: FakeSessionContextEvent) => Promise<void> | void> = []
  const disposed: string[] = []

  let toolTransformCalls = 0
  let skillTransformCalls = 0
  let skillAddCalls = 0

  const toolEditor = {
    list: () => addedTools,
    get: (id: string) => addedTools.find((tool) => tool.name === id),
    namespace: () => {},
    add: (tool: RegisteredTool) => {
      addedTools.push(tool)
    },
    update: () => {},
    remove: () => {},
  }

  const skillEditor = {
    list: () => (options.existingSkill ? [options.existingSkill] : []),
    get: (id: string) =>
      options.existingSkill && options.existingSkill.id === id ? options.existingSkill : undefined,
    add: (skill: RegisteredSkill) => {
      skillAddCalls++
      addedSkills.push(skill)
    },
    update: () => {},
    remove: () => {},
  }

  const ctx = {
    options: options.pluginOptions ?? {},
    tool: {
      transform: async (callback: (editor: typeof toolEditor) => void) => {
        toolTransformCalls++
        callback(toolEditor)
        return {
          dispose: async () => {
            disposed.push("tool")
          },
        }
      },
    },
    skill: {
      transform: async (callback: (editor: typeof skillEditor) => void) => {
        skillTransformCalls++
        callback(skillEditor)
        return {
          dispose: async () => {
            disposed.push("skill")
          },
        }
      },
    },
    model: {
      list: async (...args: unknown[]) => {
        listCalls.push(args)
        return {
          data: [
            {
              providerID: "opencode",
              id: "jev-1.13-free",
              type: "decision",
              enabled: true,
            },
          ],
        }
      },
    },
    session: {
      get: async ({ sessionID }: { readonly sessionID: string }) => {
        sessionGetCalls.push(sessionID)
        const entry = options.sessions?.[sessionID]
        return { id: sessionID, ...(entry?.parentID ? { parentID: entry.parentID } : {}) }
      },
      hook: async (
        name: string,
        callback: (event: FakeSessionContextEvent) => Promise<void> | void,
      ) => {
        if (name === "context") {
          contextHooks.push(callback)
        }
        return {
          dispose: async () => {
            disposed.push(`session.hook:${name}`)
          },
        }
      },
    },
    experimental: {
      generate: {
        decisions: async (input: any, requestOptions: any) => {
          decisionCalls.push({ input, requestOptions })
          return {
            answers: options.answers ?? [
              {
                type: "choice",
                name: "action",
                choice: "review",
                probabilities: [
                  { value: "review", probability: 0.7 },
                  { value: "proceed", probability: 0.3 },
                ],
                confidence: 0.7,
              } satisfies DecisionAnswer,
              { type: "predicate", name: "verification_gap", probability: 0.62 },
            ],
            cost: "cost" in options ? options.cost : 0.005,
            tokens: "tokens" in options ? options.tokens : { input: 80, output: 16 },
          }
        },
      },
    },
  }

  return {
    ctx: ctx as unknown as Plugin.Context,
    addedTools,
    addedSkills,
    progressCalls,
    decisionCalls,
    listCalls,
    sessionGetCalls,
    contextHooks,
    disposed,
    existingSkill: options.existingSkill,
    get toolTransformCalls() {
      return toolTransformCalls
    },
    get skillTransformCalls() {
      return skillTransformCalls
    },
    get skillAddCalls() {
      return skillAddCalls
    },
    createToolContext(signal = new AbortController().signal): FakeToolContext {
      return {
        sessionID: "ses_test",
        agent: "build",
        messageID: "msg_test",
        id: "call_test",
        signal,
        progress: async (update) => {
          progressCalls.push(update)
        },
      }
    },
  }
}

const onlyTool = (harness: ReturnType<typeof createHarness>): RegisteredTool => {
  expect(harness.addedTools).toHaveLength(1)
  return harness.addedTools[0]!
}

describe("backstop plugin", () => {
  test("registers the backstop_check tool and bundled skill by default", async () => {
    const harness = createHarness()
    const cleanup = await plugin.setup(harness.ctx)

    expect(typeof cleanup).toBe("function")
    expect(plugin.id).toBe("backstop")

    const tool = onlyTool(harness)
    expect(tool.name).toBe("backstop_check")
    expect(tool.description).toContain("System-1 escalation gate")
    expect(tool.options).toEqual({ codemode: false })
    expect(tool.input).toBeDefined()

    expect(harness.addedSkills).toHaveLength(1)
    expect(harness.addedSkills[0]).toMatchObject({
      id: "backstop",
      name: "backstop",
      autoinvoke: true,
    })
    expect(harness.addedSkills[0]?.content).toContain("backstop_check")
  })

  test("executes backstop_check with progress, model generation, and telemetry", async () => {
    const harness = createHarness()
    await plugin.setup(harness.ctx)
    const tool = onlyTool(harness)

    const result = await tool.execute(
      {
        phase: "pre-done",
        request: "finish the refactor",
        evidence: "unit tests pass",
      },
      harness.createToolContext(),
    )

    expect(harness.progressCalls).toEqual([{ status: "evaluating pre-done" }])
    expect(harness.decisionCalls).toHaveLength(1)
    expect(harness.decisionCalls[0]?.input.model).toEqual({
      providerID: "opencode",
      id: "jev-1.13-free",
    })

    const content = JSON.parse(result.content ?? "") as Record<string, unknown>
    expect(content).toEqual({
      action: "review",
      confidence: 0.7,
      reason: "Recommended review (70% confidence). Elevated signals: verification gap (62%).",
      signals: { verification_gap: 0.62 },
    })
    expect("fallback" in content).toBe(false)

    expect(result.metadata).toMatchObject({
      phase: "pre-done",
      action: "review",
      confidence: 0.7,
      model: "opencode/jev-1.13-free",
      fallback: false,
      truncated: false,
      signals: { verification_gap: 0.62 },
      cost: 0.005,
      tokens: { input: 80, output: 16 },
    })
  })

  test("rejects invalid tool input before calling the decision model", async () => {
    const harness = createHarness()
    await plugin.setup(harness.ctx)
    const tool = onlyTool(harness)

    await expect(
      tool.execute({ phase: "during", request: "x", evidence: "y" }, harness.createToolContext()),
    ).rejects.toThrow(/phase/)
    await expect(
      tool.execute({ phase: "pre-edit", request: "", evidence: "y" }, harness.createToolContext()),
    ).rejects.toThrow(/request/)

    expect(harness.progressCalls).toHaveLength(0)
    expect(harness.decisionCalls).toHaveLength(0)
  })

  test("keeps telemetry out of metadata when the model reports none", async () => {
    const harness = createHarness({ cost: undefined, tokens: undefined })
    await plugin.setup(harness.ctx)
    const tool = onlyTool(harness)

    const result = await tool.execute(
      { phase: "stuck", request: "fix the failure", evidence: "same assertion twice" },
      harness.createToolContext(),
    )

    expect(result.metadata).toBeDefined()
    expect("cost" in (result.metadata ?? {})).toBe(false)
    expect("tokens" in (result.metadata ?? {})).toBe(false)
  })

  test("skips the skill transform when skill is disabled", async () => {
    const harness = createHarness({ pluginOptions: { skill: false } })
    await plugin.setup(harness.ctx)

    expect(harness.toolTransformCalls).toBe(1)
    expect(harness.skillTransformCalls).toBe(0)
    expect(harness.addedSkills).toHaveLength(0)
  })

  test("registers the skill with autoinvoke disabled", async () => {
    const harness = createHarness({ pluginOptions: { autoinvoke: false } })
    await plugin.setup(harness.ctx)

    expect(harness.addedSkills).toHaveLength(1)
    expect(harness.addedSkills[0]?.autoinvoke).toBe(false)
  })

  test("preserves an existing skill with the same id", async () => {
    const existingSkill: RegisteredSkill = {
      id: "backstop",
      name: "backstop",
      autoinvoke: false,
      path: "/custom/backstop/SKILL.md",
      content: "custom override",
    }
    const harness = createHarness({ existingSkill })
    await plugin.setup(harness.ctx)

    expect(harness.skillTransformCalls).toBe(1)
    expect(harness.skillAddCalls).toBe(0)
  })

  test("cleanup disposes every registered transform", async () => {
    const harness = createHarness()
    const cleanup = await plugin.setup(harness.ctx)
    if (typeof cleanup !== "function") throw new Error("expected a cleanup function")

    expect(harness.contextHooks).toHaveLength(0)
    expect(harness.disposed).toEqual([])
    await cleanup()
    expect(harness.disposed).toEqual(["tool", "skill"])
  })

  test("model-scoped mode gates backstop_check and auto-injects the skill only for matching top-level sessions", async () => {
    const harness = createHarness({
      pluginOptions: { models: ["*deepseek*"] },
      sessions: {
        ses_top: {},
        ses_child: { parentID: "ses_top" },
      },
    })
    const cleanup = await plugin.setup(harness.ctx)
    expect(harness.addedSkills[0]?.autoinvoke).toBe(false)
    expect(harness.contextHooks).toHaveLength(1)
    const hook = harness.contextHooks[0]!

    // Matching top-level DeepSeek session: keeps tool and injects skill into system.
    const deepseekEvent: FakeSessionContextEvent = {
      sessionID: "ses_top",
      agent: "build",
      model: { providerID: "commandcode", id: "deepseek/deepseek-v4.1-flash" },
      system: [{ type: "text", text: "base prompt" }],
      messages: [],
      tools: {
        read: { description: "read", input: {} },
        backstop_check: { description: "gate", input: {} },
      },
      options: {},
    }
    await hook(deepseekEvent)
    expect(deepseekEvent.tools.backstop_check).toBeDefined()
    expect(deepseekEvent.system).toHaveLength(2)
    expect(deepseekEvent.system[1]?.text).toContain('<skill_content name="backstop">')
    expect(deepseekEvent.system[1]?.text).toContain("backstop_check")

    // Calling hook again on the same session memoizes session.get and avoids duplicate skill injection.
    await hook(deepseekEvent)
    expect(harness.sessionGetCalls).toEqual(["ses_top"])
    expect(deepseekEvent.system).toHaveLength(2)

    // Non-matching frontier model: deletes backstop_check tool and injects nothing.
    const opusEvent: FakeSessionContextEvent = {
      sessionID: "ses_top",
      agent: "build",
      model: { providerID: "claude-agent", id: "opus" },
      system: [{ type: "text", text: "base prompt" }],
      messages: [],
      tools: {
        read: { description: "read", input: {} },
        backstop_check: { description: "gate", input: {} },
      },
      options: {},
    }
    await hook(opusEvent)
    expect(opusEvent.tools.backstop_check).toBeUndefined()
    expect(opusEvent.tools.read).toBeDefined()
    expect(opusEvent.system).toHaveLength(1)

    // Matching model on a child subagent session: excluded by default.
    const childEvent: FakeSessionContextEvent = {
      sessionID: "ses_child",
      agent: "general",
      model: { providerID: "commandcode", id: "deepseek/deepseek-v4.1-flash" },
      system: [{ type: "text", text: "base prompt" }],
      messages: [],
      tools: {
        backstop_check: { description: "gate", input: {} },
      },
      options: {},
    }
    await hook(childEvent)
    expect(childEvent.tools.backstop_check).toBeUndefined()
    expect(childEvent.system).toHaveLength(1)

    if (typeof cleanup === "function") await cleanup()
    expect(harness.disposed).toEqual(["tool", "skill", "session.hook:context"])
  })

  test("skips duplicate injection when the skill is already present in messages", async () => {
    const harness = createHarness({
      pluginOptions: { models: ["*deepseek*"], includeSubagents: true },
    })
    await plugin.setup(harness.ctx)
    const hook = harness.contextHooks[0]!

    const event: FakeSessionContextEvent = {
      sessionID: "ses_manual",
      agent: "build",
      model: { providerID: "opencode", id: "deepseek-v4.1-flash-free" },
      system: [{ type: "text", text: "base prompt" }],
      messages: [{ role: "user", content: '<skill_content name="backstop">\n...\n</skill_content>' }],
      tools: { backstop_check: { description: "gate", input: {} } },
      options: {},
    }
    await hook(event)
    expect(event.tools.backstop_check).toBeDefined()
    expect(event.system).toHaveLength(1)
    expect(harness.sessionGetCalls).toHaveLength(0)
  })

  test("includeSubagents activates backstop in child sessions and skill: false skips injection", async () => {
    const harness = createHarness({
      pluginOptions: { models: ["*deepseek*"], includeSubagents: true, skill: false },
      sessions: { ses_child: { parentID: "ses_top" } },
    })
    await plugin.setup(harness.ctx)
    const hook = harness.contextHooks[0]!

    const event: FakeSessionContextEvent = {
      sessionID: "ses_child",
      agent: "general",
      model: { providerID: "commandcode", id: "deepseek/deepseek-v4.1-flash" },
      system: [{ type: "text", text: "base prompt" }],
      messages: [],
      tools: { backstop_check: { description: "gate", input: {} } },
      options: {},
    }
    await hook(event)
    expect(event.tools.backstop_check).toBeDefined()
    expect(event.system).toHaveLength(1)
  })
})

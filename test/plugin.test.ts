import { afterEach, describe, expect, test } from "bun:test"

import { Plugin } from "@opencode/plugin"

import plugin from "../src/index.ts"

const DECISION_OPTIONS = {
  endpoint: "https://decisions.example.test/v1/systemone",
  model: "typesafe/jev",
  integration: "commandcode",
}

const DEFAULT_RESPONSE = {
  model: "typesafe/jev",
  answers: {
    action: {
      type: "choice",
      choice: "review",
      probabilities: { review: 0.7, proceed: 0.3 },
      confidence: 0.7,
    },
    verification_gap: { type: "noul", noul: 0.62 },
  },
  usage: { input_tokens: 80, output_tokens: 16, cost: 0.005 },
}

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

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

interface FakePromptEvent {
  readonly sessionID: string
  prompt: { text: string; skills?: Array<{ id: string }> }
}

interface FakeModel {
  readonly providerID: string
  readonly id: string
}

interface HarnessOptions {
  readonly pluginOptions?: Record<string, unknown>
  /** Overrides merged into `options.decision`. */
  readonly decisionOptions?: Record<string, unknown>
  readonly response?: unknown
  /** Credential returned for the commandcode integration; `null` means no active connection. */
  readonly integrationKey?: string | null
  readonly existingSkill?: RegisteredSkill
  readonly sessions?: Readonly<
    Record<string, { readonly parentID?: string; readonly model?: FakeModel; readonly messages?: ReadonlyArray<unknown> }>
  >
  readonly defaultModel?: FakeModel
}

function createHarness(options: HarnessOptions = {}) {
  const addedTools: RegisteredTool[] = []
  const addedSkills: RegisteredSkill[] = []
  const progressCalls: Array<Record<string, unknown>> = []
  const decisionCalls: Array<{ readonly url: string; readonly headers: unknown; readonly body: any }> = []
  const sessionGetCalls: string[] = []
  const integrationCalls: string[] = []
  const contextHooks: Array<(event: FakeSessionContextEvent) => Promise<void> | void> = []
  const promptHooks: Array<(event: FakePromptEvent) => Promise<void> | void> = []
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
    options: { decision: { ...DECISION_OPTIONS, ...options.decisionOptions }, ...options.pluginOptions },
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
    model: { default: async () => ({ data: options.defaultModel ?? null }) },
    skill: {
      list: async () => ({ data: addedSkills }),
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
    integration: {
      connection: {
        active: async (integrationID: string) => {
          integrationCalls.push(integrationID)
          return options.integrationKey === null
            ? undefined
            : { type: "credential", id: "cred_test", label: "CommandCode", method: "key" }
        },
        resolve: async () => ({ type: "key", key: options.integrationKey ?? "sk-plugin-test" }),
      },
    },
    session: {
      get: async ({ sessionID }: { readonly sessionID: string }) => {
        sessionGetCalls.push(sessionID)
        const entry = options.sessions?.[sessionID]
        return { id: sessionID, ...(entry?.parentID ? { parentID: entry.parentID } : {}), ...(entry?.model ? { model: entry.model } : {}) }
      },
      context: async ({ sessionID }: { readonly sessionID: string }) => options.sessions?.[sessionID]?.messages ?? [],
      hook: async (
        name: string,
        callback: (event: any) => Promise<void> | void,
      ) => {
        if (name === "prompt") promptHooks.push(callback)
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
  }

  globalThis.fetch = (async (url: string, init: RequestInit) => {
    decisionCalls.push({ url, headers: init.headers, body: JSON.parse(String(init.body)) })
    return new Response(JSON.stringify("response" in options ? options.response : DEFAULT_RESPONSE), {
      status: 200,
    })
  }) as typeof fetch

  return {
    ctx: ctx as unknown as Plugin.Context,
    addedTools,
    addedSkills,
    progressCalls,
    decisionCalls,
    sessionGetCalls,
    integrationCalls,
    contextHooks,
    promptHooks,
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
    expect(tool.description).toContain("recommends nothing")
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
    expect(harness.integrationCalls).toEqual(["commandcode"])
    expect(harness.decisionCalls).toHaveLength(1)
    expect(harness.decisionCalls[0]).toMatchObject({
      url: DECISION_OPTIONS.endpoint,
      headers: { authorization: "Bearer sk-plugin-test" },
      body: { model: "typesafe/jev" },
    })

    const content = JSON.parse(result.content ?? "") as Record<string, unknown>
    expect(content).toEqual({
      action: "review",
      reason: "Recommended review (70% confidence). Elevated signals: verification gap (62%).",
    })

    expect(result.metadata).toMatchObject({
      phase: "pre-done",
      action: "review",
      confidence: 0.7,
      model: "typesafe/jev",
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
    const harness = createHarness({ response: { ...DEFAULT_RESPONSE, usage: undefined } })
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

  test("fails setup when the decision endpoint is not fully configured", async () => {
    for (const key of ["endpoint", "model"]) {
      const harness = createHarness({ decisionOptions: { [key]: undefined } })
      await expect(plugin.setup(harness.ctx)).rejects.toThrow(`Missing "decision.${key}"`)
      expect(harness.toolTransformCalls).toBe(0)
    }

    const harness = createHarness({ decisionOptions: { integration: undefined } })
    await expect(plugin.setup(harness.ctx)).rejects.toThrow(/Missing decision credential/)
  })

  test("sends a configured apiKey without consulting integrations", async () => {
    const harness = createHarness({ decisionOptions: { integration: undefined, apiKey: "sk-from-env" } })
    await plugin.setup(harness.ctx)

    await onlyTool(harness).execute(
      { phase: "pre-edit", request: "add a flag", evidence: "one file" },
      harness.createToolContext(),
    )

    expect(harness.integrationCalls).toHaveLength(0)
    expect(harness.decisionCalls[0]?.headers).toMatchObject({ authorization: "Bearer sk-from-env" })
  })

  test("fails open without calling the endpoint when the integration is not connected", async () => {
    const harness = createHarness({ integrationKey: null })
    await plugin.setup(harness.ctx)

    const result = await onlyTool(harness).execute(
      { phase: "pre-edit", request: "add a flag", evidence: "one file" },
      harness.createToolContext(),
    )

    expect(harness.decisionCalls).toHaveLength(0)
    expect(JSON.parse(result.content ?? "")).toEqual({ fallback: true, reason: expect.any(String) })
    expect(JSON.parse(result.content ?? "").reason).toContain('integration "commandcode" has no active connection')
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

  test("model-scoped mode gates backstop_check only for matching top-level sessions", async () => {
    const harness = createHarness({
      pluginOptions: { activeModels: ["*deepseek*"] },
      sessions: {
        ses_top: {},
        ses_child: { parentID: "ses_top" },
      },
    })
    const cleanup = await plugin.setup(harness.ctx)
    expect(harness.addedSkills[0]?.autoinvoke).toBe(false)
    expect(harness.contextHooks).toHaveLength(1)
    const hook = harness.contextHooks[0]!

    // Matching top-level DeepSeek session: keeps the tool and leaves system untouched.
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
    expect(deepseekEvent.system).toHaveLength(1)

    // Calling hook again on the same session memoizes session.get.
    await hook(deepseekEvent)
    expect(harness.sessionGetCalls).toEqual(["ses_top"])

    // Non-matching frontier model: deletes the backstop_check tool.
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
    expect(harness.disposed).toEqual(["tool", "skill", "session.hook:context", "session.hook:prompt"])
  })

  test("attaches the skill to a prompt only when a matching session lacks it", async () => {
    const deepseek = { providerID: "commandcode", id: "deepseek/deepseek-v4.1-flash" }
    const opus = { providerID: "claude-agent", id: "opus" }
    const attached = { type: "user", skills: [{ id: "backstop" }] }
    const loaded = {
      type: "assistant",
      content: [{ type: "tool", name: "skill", state: { status: "completed", input: { id: "backstop" } } }],
    }
    const harness = createHarness({
      pluginOptions: { activeModels: ["*deepseek*"] },
      defaultModel: deepseek,
      sessions: {
        ses_new: { model: deepseek },
        ses_default: {},
        ses_opus: { model: opus },
        ses_child: { model: deepseek, parentID: "ses_new" },
        ses_attached: { model: deepseek, messages: [attached] },
        ses_loaded: { model: deepseek, messages: [loaded] },
      },
    })
    await plugin.setup(harness.ctx)

    const skillsAfter = async (sessionID: string, skills?: Array<{ id: string }>) => {
      const event: FakePromptEvent = { sessionID, prompt: { text: "hi", ...(skills ? { skills } : {}) } }
      await harness.promptHooks[0]!(event)
      return event.prompt.skills?.map((skill) => skill.id) ?? []
    }

    expect(await skillsAfter("ses_new")).toEqual(["backstop"])
    expect(await skillsAfter("ses_new", [{ id: "other" }])).toEqual(["other", "backstop"])
    expect(await skillsAfter("ses_new", [{ id: "backstop" }])).toEqual(["backstop"])
    expect(await skillsAfter("ses_default")).toEqual(["backstop"])
    expect(await skillsAfter("ses_opus")).toEqual([])
    expect(await skillsAfter("ses_child")).toEqual([])
    expect(await skillsAfter("ses_attached")).toEqual([])
    expect(await skillsAfter("ses_loaded")).toEqual([])

    // An unregistered skill would make OpenCode reject the prompt.
    harness.addedSkills.length = 0
    expect(await skillsAfter("ses_new")).toEqual([])
  })

  test("includeSubagents activates backstop in child sessions and skill: false attaches nothing", async () => {
    const harness = createHarness({
      pluginOptions: { activeModels: ["*deepseek*"], includeSubagents: true, skill: false },
      sessions: { ses_child: { parentID: "ses_top" } },
    })
    await plugin.setup(harness.ctx)
    expect(harness.promptHooks).toHaveLength(0)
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

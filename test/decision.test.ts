import { describe, expect, test } from "bun:test"

import {
  evaluateBackstop,
  matchesAnyModel,
  matchesModelPattern,
  parseModelRef,
  parseOptions,
  resolveDecisionModel,
  type DecisionClient,
  type DecisionModelCandidate,
} from "../src/decision.ts"
import type { DecisionAnswer } from "../src/rubric.ts"
import type { BackstopCheckInput, Phase } from "../src/types.ts"

const inputFor = (
  phase: Phase,
  request = "do the thing",
  evidence = "tests pass",
): BackstopCheckInput => ({ phase, request, evidence })

const jevModel: DecisionModelCandidate = {
  providerID: "opencode",
  id: "jev-1.13-free",
  type: "decision",
  enabled: true,
}

const actionAnswer = (
  choice: string,
  confidence: number,
  probabilities: ReadonlyArray<{ value: string; probability: number }>,
): DecisionAnswer => ({
  type: "choice",
  name: "action",
  choice,
  probabilities,
  confidence,
})

interface ClientSpy {
  readonly client: DecisionClient
  readonly listCalls: Array<{ input: unknown; requestOptions: unknown }>
  readonly decisionCalls: Array<{ input: any; requestOptions: unknown }>
}

function createClient(options: {
  readonly models?: readonly DecisionModelCandidate[]
  readonly listError?: Error
  readonly decisionsError?: Error
  readonly answers?: readonly DecisionAnswer[]
  readonly cost?: number
  readonly tokens?: { readonly input?: number; readonly output?: number }
}): ClientSpy {
  const listCalls: ClientSpy["listCalls"] = []
  const decisionCalls: ClientSpy["decisionCalls"] = []

  const client: DecisionClient = {
    model: {
      list: async (input, requestOptions) => {
        listCalls.push({ input, requestOptions })
        if (options.listError) throw options.listError
        return { data: options.models ?? [jevModel] }
      },
    },
    experimental: {
      generate: {
        decisions: async (input, requestOptions) => {
          decisionCalls.push({ input, requestOptions })
          if (options.decisionsError) throw options.decisionsError
          return {
            answers: options.answers ?? [
              actionAnswer("proceed", 0.8, [
                { value: "proceed", probability: 0.8 },
                { value: "plan", probability: 0.15 },
                { value: "delegate", probability: 0.05 },
              ]),
            ],
            cost: options.cost,
            tokens: options.tokens,
          }
        },
      },
    },
  }

  return { client, listCalls, decisionCalls }
}

describe("parseModelRef", () => {
  test("returns undefined when no model is configured", () => {
    expect(parseModelRef(undefined)).toBeUndefined()
  })

  test("splits a string model ref on the first slash", () => {
    expect(parseModelRef("opencode/jev-1.13-free")).toEqual({
      providerID: "opencode",
      id: "jev-1.13-free",
    })
    expect(parseModelRef(" commandcode/deepseek/deepseek-v4.1-flash ")).toEqual({
      providerID: "commandcode",
      id: "deepseek/deepseek-v4.1-flash",
    })
  })

  test("accepts and trims object model refs", () => {
    expect(parseModelRef({ providerID: "  opencode ", id: " jev-1.13-free  " })).toEqual({
      providerID: "opencode",
      id: "jev-1.13-free",
    })
    expect(parseModelRef({ providerID: "commandcode", id: "deepseek/deepseek-v4.1-flash" })).toEqual({
      providerID: "commandcode",
      id: "deepseek/deepseek-v4.1-flash",
    })
  })

  test("rejects malformed string refs", () => {
    for (const raw of ["", "   ", "no-slash", "/model", "provider/", "  /  "]) {
      expect(() => parseModelRef(raw)).toThrow(/model/)
    }
  })

  test("rejects malformed object refs", () => {
    expect(() => parseModelRef({ providerID: "", id: "x" })).toThrow(/model/)
    expect(() => parseModelRef({ providerID: "p", id: "   " })).toThrow(/model/)
    expect(() => parseModelRef({ providerID: "p" })).toThrow(/model/)
    expect(() => parseModelRef({ id: "x" })).toThrow(/model/)
    expect(() => parseModelRef({ providerID: 1, id: 2 })).toThrow(/model/)
  })

  test("rejects unsupported model ref shapes", () => {
    for (const raw of [null, 42, true, [], ["opencode/jev-1.13-free"]]) {
      expect(() => parseModelRef(raw)).toThrow(/model/)
    }
  })
})

describe("parseOptions", () => {
  test("applies defaults when options are absent or not a plain object", () => {
    for (const raw of [undefined, null, 42, "opencode", []]) {
      const options = parseOptions(raw)
      expect(options).toMatchObject({
        skill: true,
        autoinvoke: true,
        signalThreshold: 0.5,
      })
      expect(options.model).toBeUndefined()
    }
  })

  test("parses a string model ref with a multi-slash model ID", () => {
    const options = parseOptions({ model: "commandcode/deepseek/deepseek-v4.1-flash" })
    expect(options.model).toEqual({
      providerID: "commandcode",
      id: "deepseek/deepseek-v4.1-flash",
    })
  })

  test("parses an object model ref", () => {
    const options = parseOptions({ model: { providerID: "opencode", id: "jev-1.13-free" } })
    expect(options.model).toEqual({ providerID: "opencode", id: "jev-1.13-free" })
  })

  test("rejects invalid model refs", () => {
    for (const model of ["nope", "", { providerID: "" }, 7]) {
      expect(() => parseOptions({ model })).toThrow(/model/)
    }
  })

  test("reads boolean skill and autoinvoke flags and defaults non-booleans to true", () => {
    expect(parseOptions({ skill: false, autoinvoke: false })).toMatchObject({
      skill: false,
      autoinvoke: false,
    })
    expect(parseOptions({ skill: "no", autoinvoke: 0 })).toMatchObject({
      skill: true,
      autoinvoke: true,
    })
  })

  test("accepts a signalThreshold within (0, 1]", () => {
    expect(parseOptions({ signalThreshold: 0.3 }).signalThreshold).toBe(0.3)
    expect(parseOptions({ signalThreshold: 1 }).signalThreshold).toBe(1)
  })

  test("rejects invalid signalThreshold values", () => {
    for (const signalThreshold of [0, -0.1, 1.2, Number.NaN, "0.5", Number.POSITIVE_INFINITY]) {
      expect(() => parseOptions({ signalThreshold })).toThrow(/signalThreshold/)
    }
  })

  test("parses models and includeSubagents, defaulting autoinvoke to false when models is set", () => {
    const scoped = parseOptions({ models: [" *deepseek* ", "opencode/big-pickle"] })
    expect(scoped.models).toEqual(["*deepseek*", "opencode/big-pickle"])
    expect(scoped.includeSubagents).toBe(false)
    expect(scoped.autoinvoke).toBe(false)

    const explicit = parseOptions({
      models: ["*deepseek*"],
      includeSubagents: true,
      autoinvoke: true,
    })
    expect(explicit.includeSubagents).toBe(true)
    expect(explicit.autoinvoke).toBe(true)

    const empty = parseOptions({ models: [] })
    expect(empty.models).toEqual([])
    expect(empty.autoinvoke).toBe(false)
  })

  test("rejects malformed models options", () => {
    for (const models of ["*deepseek*", 42, {}, [""], ["  "], [123]]) {
      expect(() => parseOptions({ models })).toThrow(/models/)
    }
  })
})

describe("matchesModelPattern / matchesAnyModel", () => {
  const deepseek = { providerID: "commandcode", id: "deepseek/deepseek-v4.1-flash" }
  const opus = { providerID: "claude-agent", id: "opus" }

  test("matches glob patterns case-insensitively against full ref and bare ID", () => {
    expect(matchesModelPattern(deepseek, "*deepseek*")).toBe(true)
    expect(matchesModelPattern(deepseek, "*DEEPSEEK*")).toBe(true)
    expect(matchesModelPattern(deepseek, "commandcode/deepseek/*")).toBe(true)
    expect(matchesModelPattern(deepseek, "deepseek/deepseek-v4.?-flash")).toBe(true)
    expect(matchesModelPattern(opus, "*deepseek*")).toBe(false)
  })

  test("escapes regex metacharacters like dots in version numbers", () => {
    expect(matchesModelPattern(deepseek, "commandcode/deepseek/deepseek-v4.1-flash")).toBe(true)
    expect(matchesModelPattern(deepseek, "commandcode/deepseek/deepseek-v4X1-flash")).toBe(false)
  })

  test("matchesAnyModel checks across all configured patterns", () => {
    expect(matchesAnyModel(deepseek, ["openai/*", "*deepseek*"])).toBe(true)
    expect(matchesAnyModel(opus, ["openai/*", "*deepseek*"])).toBe(false)
    expect(matchesAnyModel(deepseek, [])).toBe(false)
  })
})

describe("resolveDecisionModel", () => {
  test("prefers id- and family-prefixed jev models over earlier decision models", async () => {
    const spy = createClient({
      models: [
        { providerID: "openai", id: "gpt-decision", type: "decision" },
        { providerID: "openrouter", id: "acme-decision", family: "Jev-2", type: "decision" },
        jevModel,
      ],
    })

    expect(await resolveDecisionModel(spy.client)).toEqual({
      providerID: "openrouter",
      id: "acme-decision",
    })
    expect(spy.listCalls).toHaveLength(1)
    expect(spy.listCalls[0]?.input).toEqual({ types: ["decision"] })
  })

  test("matches a jev ID prefix case-insensitively", async () => {
    const spy = createClient({
      models: [
        { providerID: "openai", id: "gpt-decision", type: "decision" },
        { providerID: "opencode", id: "JEV-9-free", type: "decision" },
      ],
    })

    expect(await resolveDecisionModel(spy.client)).toEqual({
      providerID: "opencode",
      id: "JEV-9-free",
    })
  })

  test("skips disabled and non-decision candidates", async () => {
    const spy = createClient({
      models: [
        { providerID: "opencode", id: "jev-disabled", type: "decision", enabled: false },
        { providerID: "openai", id: "gpt-chat", type: "chat" },
        { providerID: "openai", id: "image-model", type: "image" },
        { providerID: "openai", id: "fallback-decision", type: "decision" },
      ],
    })

    expect(await resolveDecisionModel(spy.client)).toEqual({
      providerID: "openai",
      id: "fallback-decision",
    })
  })

  test("falls back to the first enabled decision model without a jev candidate", async () => {
    const spy = createClient({
      models: [
        { providerID: "openai", id: "untyped-model" },
        { providerID: "openai", id: "second-decision", type: "decision" },
      ],
    })

    expect(await resolveDecisionModel(spy.client)).toEqual({
      providerID: "openai",
      id: "untyped-model",
    })
  })

  test("returns undefined when no candidate is usable", async () => {
    const spy = createClient({
      models: [
        { providerID: "opencode", id: "jev-disabled", type: "decision", enabled: false },
        { providerID: "openai", id: "gpt-chat", type: "chat" },
      ],
    })

    expect(await resolveDecisionModel(spy.client)).toBeUndefined()
  })

  test("returns a configured model without listing models", async () => {
    const spy = createClient({})
    const configured = { providerID: "custom", id: "my/decision-model" }

    expect(await resolveDecisionModel(spy.client, configured)).toEqual(configured)
    expect(spy.listCalls).toHaveLength(0)
  })
})

describe("evaluateBackstop", () => {
  test("synthesizes a decision with telemetry and forwards the abort signal", async () => {
    const controller = new AbortController()
    const spy = createClient({
      answers: [
        actionAnswer("plan", 0.86, [
          { value: "plan", probability: 0.86 },
          { value: "proceed", probability: 0.1 },
          { value: "delegate", probability: 0.04 },
        ]),
        { type: "predicate", name: "design_risk", probability: 0.72 },
        { type: "predicate", name: "invariant_risk", probability: 0.21 },
        { type: "predicate", name: "execution_complexity", probability: 0.35 },
      ],
      cost: 0.0042,
      tokens: { input: 120, output: 24 },
    })

    const result = await evaluateBackstop(
      spy.client,
      inputFor("pre-edit", "add a CLI flag", "existing patterns are clear"),
      { model: undefined, signalThreshold: 0.5 },
      controller.signal,
    )

    expect(result.decision.phase).toBe("pre-edit")
    expect(result.decision.action).toBe("plan")
    expect(result.decision.confidence).toBe(0.86)
    expect(result.decision.fallback).toBe(false)
    expect(result.decision.truncated).toBe(false)
    expect(result.decision.model).toBe("opencode/jev-1.13-free")
    expect(result.decision.reason).toContain("design risk (72%)")
    expect(result.telemetry).toEqual({ cost: 0.0042, tokens: { input: 120, output: 24 } })

    expect(spy.listCalls).toHaveLength(1)
    expect(spy.listCalls[0]?.input).toEqual({ types: ["decision"] })
    expect(spy.listCalls[0]?.requestOptions).toEqual({ signal: controller.signal })

    expect(spy.decisionCalls).toHaveLength(1)
    const request = spy.decisionCalls[0]!
    expect(request.requestOptions).toEqual({ signal: controller.signal })
    expect(request.input.model).toEqual({ providerID: "opencode", id: "jev-1.13-free" })
    expect(request.input.input).toHaveLength(3)
    expect(request.input.questions.map((question: { name: string }) => question.name)).toEqual([
      "action",
      "design_risk",
      "invariant_risk",
      "execution_complexity",
    ])
  })

  test("honors a configured model and omits telemetry when absent", async () => {
    const spy = createClient({})
    const result = await evaluateBackstop(
      spy.client,
      inputFor("stuck"),
      { model: { providerID: "custom", id: "decision" }, signalThreshold: 0.5 },
    )

    expect(spy.listCalls).toHaveLength(0)
    expect(spy.decisionCalls[0]?.input.model).toEqual({ providerID: "custom", id: "decision" })
    expect(result.decision.model).toBe("custom/decision")
    expect("telemetry" in result).toBe(false)
  })

  test("fails open when no decision model is available", async () => {
    const spy = createClient({ models: [] })
    const result = await evaluateBackstop(spy.client, inputFor("pre-edit"), {
      model: undefined,
      signalThreshold: 0.5,
    })

    expect(result.decision).toMatchObject({
      phase: "pre-edit",
      action: "proceed",
      fallback: true,
      model: null,
      confidence: 0,
    })
    expect(result.decision.reason).toContain("No decision model is currently available")
    expect(spy.decisionCalls).toHaveLength(0)
  })

  test("fails open when listing models rejects", async () => {
    const spy = createClient({ listError: new Error("registry offline") })
    const result = await evaluateBackstop(spy.client, inputFor("stuck"), {
      model: undefined,
      signalThreshold: 0.5,
    })

    expect(result.decision).toMatchObject({
      phase: "stuck",
      action: "proceed",
      fallback: true,
      model: null,
    })
    expect(result.decision.reason).toBe(
      "Failed to list decision models (registry offline); failing open to proceed. Use your own judgment.",
    )
    expect(spy.decisionCalls).toHaveLength(0)
  })

  test("fails open when decision generation rejects", async () => {
    const spy = createClient({ decisionsError: new Error("rate limited") })
    const result = await evaluateBackstop(spy.client, inputFor("pre-done"), {
      model: undefined,
      signalThreshold: 0.5,
    })

    expect(result.decision).toMatchObject({
      phase: "pre-done",
      action: "proceed",
      fallback: true,
      model: "opencode/jev-1.13-free",
    })
    expect(result.decision.reason).toBe(
      "Decision model opencode/jev-1.13-free failed (rate limited); failing open to proceed. Use your own judgment.",
    )
  })

  test("rejects immediately on an already-aborted signal", async () => {
    const controller = new AbortController()
    controller.abort(new Error("pre-aborted"))

    const spy = createClient({})
    await expect(
      evaluateBackstop(spy.client, inputFor("pre-edit"), {
        model: undefined,
        signalThreshold: 0.5,
      }, controller.signal),
    ).rejects.toThrow("pre-aborted")

    expect(spy.listCalls).toHaveLength(0)
    expect(spy.decisionCalls).toHaveLength(0)
  })

  test("propagates a mid-flight abort instead of failing open", async () => {
    const controller = new AbortController()

    const decisionCalls: unknown[] = []
    const client: DecisionClient = {
      model: {
        list: async () => ({ data: [jevModel] }),
      },
      experimental: {
        generate: {
          decisions: async (_input, requestOptions) => {
            decisionCalls.push(requestOptions)
            return new Promise((_resolve, reject) => {
              const signal = requestOptions?.signal
              if (!signal) throw new Error("expected a signal")
              signal.addEventListener("abort", () => reject(signal.reason), { once: true })
              queueMicrotask(() => controller.abort(new Error("cancelled mid-flight")))
            })
          },
        },
      },
    }

    await expect(
      evaluateBackstop(client, inputFor("pre-edit"), {
        model: undefined,
        signalThreshold: 0.5,
      }, controller.signal),
    ).rejects.toThrow("cancelled mid-flight")

    expect(decisionCalls).toHaveLength(1)
  })
})

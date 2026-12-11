import { describe, expect, test } from "bun:test"

import {
  evaluateBackstop,
  matchesAnyModel,
  matchesModelPattern,
  parseOptions,
} from "../src/decision.ts"
import type { DecisionAnswer } from "../src/rubric.ts"
import type { DecisionClient, DecisionRequest, DecisionResult } from "../src/systemone.ts"
import type { BackstopCheckInput, Phase } from "../src/types.ts"

const inputFor = (
  phase: Phase,
  request = "do the thing",
  evidence = "tests pass",
): BackstopCheckInput => ({ phase, request, evidence })

const ENDPOINT = "https://decisions.example.test/v1/systemone"
const decision = { endpoint: ENDPOINT, model: "typesafe/jev", integration: "commandcode" }
const required = { decision }
const withDecision = (patch: Record<string, unknown>) => ({ decision: { ...decision, ...patch } })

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
  readonly calls: Array<{ request: DecisionRequest; signal: AbortSignal | undefined }>
}

function createClient(options: {
  readonly error?: Error
  readonly answers?: readonly DecisionAnswer[]
  readonly cost?: number
  readonly tokens?: DecisionResult["tokens"]
}): ClientSpy {
  const calls: ClientSpy["calls"] = []

  const client: DecisionClient = {
    decide: async (request, signal) => {
      calls.push({ request, signal })
      if (options.error) throw options.error
      return {
        answers: options.answers ?? [
          actionAnswer("proceed", 0.8, [
            { value: "proceed", probability: 0.8 },
            { value: "plan", probability: 0.15 },
            { value: "escalate", probability: 0.05 },
          ]),
        ],
        ...(options.cost !== undefined ? { cost: options.cost } : {}),
        ...(options.tokens !== undefined ? { tokens: options.tokens } : {}),
      }
    },
  }

  return { client, calls }
}

const evalOptions = { model: "jev-1.13-free", signalThreshold: 0.5 }

describe("parseOptions", () => {
  test("resolves the nested decision settings with an integration credential source", () => {
    const options = parseOptions({
      decision: { endpoint: ` ${ENDPOINT} `, model: " typesafe/jev ", integration: " commandcode " },
    })
    expect(options.decision).toEqual({
      endpoint: ENDPOINT,
      model: "typesafe/jev",
      credential: { type: "integration", integrationID: "commandcode" },
    })
    expect(options).toMatchObject({ skill: true, autoinvoke: true, signalThreshold: 0.5 })
  })

  test("accepts a literal apiKey, as produced by {env:...} substitution", () => {
    expect(
      parseOptions(withDecision({ integration: undefined, apiKey: " sk-test " })).decision.credential,
    ).toEqual({ type: "key", key: "sk-test" })
  })

  test("requires decision.endpoint and decision.model with no defaults", () => {
    for (const raw of [undefined, null, 42, "opencode", [], {}, { decision: "x" }]) {
      expect(() => parseOptions(raw)).toThrow(/Missing "decision.endpoint"/)
    }
    for (const key of ["endpoint", "model"] as const) {
      expect(() => parseOptions(withDecision({ [key]: undefined }))).toThrow(`Missing "decision.${key}"`)
      expect(() => parseOptions(withDecision({ [key]: "  " }))).toThrow(`Missing "decision.${key}"`)
    }
  })

  test("requires exactly one credential source", () => {
    expect(() => parseOptions(withDecision({ integration: undefined }))).toThrow(/Missing decision credential/)
    expect(() => parseOptions(withDecision({ apiKey: "sk-test" }))).toThrow(/mutually exclusive/)
    expect(() => parseOptions(withDecision({ integration: "  " }))).toThrow(/Missing "decision.integration"/)
  })

  test("explains an empty apiKey as an unset {env:...} variable", () => {
    expect(() => parseOptions(withDecision({ integration: undefined, apiKey: "" }))).toThrow(
      /\{env:VAR\}, that variable is unset/,
    )
    expect(() => parseOptions(withDecision({ integration: undefined, apiKey: 42 }))).toThrow(
      /Invalid "decision.apiKey"/,
    )
  })

  test("rejects endpoints that are not absolute http(s) URLs", () => {
    for (const endpoint of ["decisions.example.test/systemone", "/systemone", "ftp://example.test/x"]) {
      expect(() => parseOptions(withDecision({ endpoint }))).toThrow(/Invalid "decision.endpoint"/)
    }
  })

  test("names the replacement for pre-rename top-level options", () => {
    expect(() =>
      parseOptions({ endpoint: ENDPOINT, model: "typesafe/jev", integration: "commandcode", models: ["*"] }),
    ).toThrow(
      'Renamed options: "endpoint" is now "decision.endpoint", "model" is now "decision.model", "integration" is now "decision.integration", "models" is now "activeModels".',
    )
    expect(() => parseOptions({ ...required, apiKey: "sk" })).toThrow('"apiKey" is now "decision.apiKey"')
  })

  test("reads boolean skill and autoinvoke flags and defaults non-booleans to true", () => {
    expect(parseOptions({ ...required, skill: false, autoinvoke: false })).toMatchObject({
      skill: false,
      autoinvoke: false,
    })
    expect(parseOptions({ ...required, skill: "no", autoinvoke: 0 })).toMatchObject({
      skill: true,
      autoinvoke: true,
    })
  })

  test("accepts a signalThreshold within (0, 1]", () => {
    expect(parseOptions({ ...required, signalThreshold: 0.3 }).signalThreshold).toBe(0.3)
    expect(parseOptions({ ...required, signalThreshold: 1 }).signalThreshold).toBe(1)
  })

  test("rejects invalid signalThreshold values", () => {
    for (const signalThreshold of [0, -0.1, 1.2, Number.NaN, "0.5", Number.POSITIVE_INFINITY]) {
      expect(() => parseOptions({ ...required, signalThreshold })).toThrow(/signalThreshold/)
    }
  })

  test("parses activeModels and includeSubagents, defaulting autoinvoke to false when activeModels is set", () => {
    const scoped = parseOptions({ ...required, activeModels: [" *deepseek* ", "opencode/big-pickle"] })
    expect(scoped.activeModels).toEqual(["*deepseek*", "opencode/big-pickle"])
    expect(scoped.includeSubagents).toBe(false)
    expect(scoped.autoinvoke).toBe(false)

    const explicit = parseOptions({
      ...required,
      activeModels: ["*deepseek*"],
      includeSubagents: true,
      autoinvoke: true,
    })
    expect(explicit.includeSubagents).toBe(true)
    expect(explicit.autoinvoke).toBe(true)

    const empty = parseOptions({ ...required, activeModels: [] })
    expect(empty.activeModels).toEqual([])
    expect(empty.autoinvoke).toBe(false)
  })

  test("rejects malformed activeModels options", () => {
    for (const activeModels of ["*deepseek*", 42, {}, [""], ["  "], [123]]) {
      expect(() => parseOptions({ ...required, activeModels })).toThrow(/activeModels/)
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

describe("evaluateBackstop", () => {
  test("synthesizes a decision with telemetry and forwards the abort signal", async () => {
    const controller = new AbortController()
    const spy = createClient({
      answers: [
        actionAnswer("plan", 0.86, [
          { value: "plan", probability: 0.86 },
          { value: "proceed", probability: 0.1 },
          { value: "escalate", probability: 0.04 },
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
      evalOptions,
      controller.signal,
    )

    expect(result.decision.phase).toBe("pre-edit")
    expect(result.decision.action).toBe("plan")
    expect(result.decision.confidence).toBe(0.86)
    expect(result.decision.fallback).toBe(false)
    expect(result.decision.truncated).toBe(false)
    expect(result.decision.model).toBe("jev-1.13-free")
    expect(result.decision.reason).toContain("design risk (72%)")
    expect(result.telemetry).toEqual({ cost: 0.0042, tokens: { input: 120, output: 24 } })

    expect(spy.calls).toHaveLength(1)
    const call = spy.calls[0]!
    expect(call.signal).toBe(controller.signal)
    expect(call.request.input).toHaveLength(3)
    expect(call.request.questions.map((question) => question.name)).toEqual([
      "action",
      "design_risk",
      "invariant_risk",
      "execution_complexity",
    ])
  })

  test("omits telemetry when the endpoint reports no usage", async () => {
    const spy = createClient({})
    const result = await evaluateBackstop(spy.client, inputFor("stuck"), evalOptions)

    expect(result.decision.fallback).toBe(false)
    expect("telemetry" in result).toBe(false)
  })

  test("fails open when the decision endpoint rejects", async () => {
    const spy = createClient({ error: new Error("HTTP 429: rate limited") })
    const result = await evaluateBackstop(spy.client, inputFor("pre-done"), evalOptions)

    expect(result.decision).toMatchObject({
      phase: "pre-done",
      action: "proceed",
      fallback: true,
      confidence: 0,
      model: "jev-1.13-free",
    })
    expect(result.decision.reason).toBe(
      "Decision model jev-1.13-free failed (HTTP 429: rate limited). The check recommends nothing; choose the action yourself.",
    )
  })

  test("rejects immediately on an already-aborted signal", async () => {
    const controller = new AbortController()
    controller.abort(new Error("pre-aborted"))

    const spy = createClient({})
    await expect(
      evaluateBackstop(spy.client, inputFor("pre-edit"), evalOptions, controller.signal),
    ).rejects.toThrow("pre-aborted")

    expect(spy.calls).toHaveLength(0)
  })

  test("propagates a mid-flight abort instead of failing open", async () => {
    const controller = new AbortController()
    const calls: unknown[] = []

    const client: DecisionClient = {
      decide: async (_request, signal) => {
        calls.push(signal)
        return new Promise((_resolve, reject) => {
          if (!signal) throw new Error("expected a signal")
          signal.addEventListener("abort", () => reject(signal.reason), { once: true })
          queueMicrotask(() => controller.abort(new Error("cancelled mid-flight")))
        })
      },
    }

    await expect(
      evaluateBackstop(client, inputFor("pre-edit"), evalOptions, controller.signal),
    ).rejects.toThrow("cancelled mid-flight")

    expect(calls).toHaveLength(1)
  })
})

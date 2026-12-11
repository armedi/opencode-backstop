import { describe, expect, test } from "bun:test"

import {
  BACKSTOP_CHECK_INPUT_SCHEMA,
  MAX_EVIDENCE_CHARS,
  MAX_REQUEST_CHARS,
  PHASE_RUBRICS,
  buildDecisionRequest,
  createFallbackDecision,
  formatToolResult,
  isPhase,
  synthesizeDecision,
  truncateText,
  validateCheckInput,
  type ChoiceAnswer,
  type DecisionAnswer,
} from "../src/rubric.ts"
import { PHASES, type BackstopCheckInput, type Phase } from "../src/types.ts"

const choiceAnswer = (overrides: Partial<ChoiceAnswer> = {}): ChoiceAnswer => ({
  type: "choice",
  name: "action",
  choice: "proceed",
  probabilities: [{ value: "proceed", probability: 0.9 }],
  confidence: 0.9,
  ...overrides,
})

const inputFor = (phase: Phase, request = "do the thing", evidence = "tests pass"): BackstopCheckInput => ({
  phase,
  request,
  evidence,
})

describe("validateCheckInput", () => {
  test("accepts and trims valid inputs for every phase", () => {
    for (const phase of PHASES) {
      expect(validateCheckInput({ phase, request: "  do x  ", evidence: "\n log \t" })).toEqual({
        phase,
        request: "do x",
        evidence: "log",
      })
    }
  })

  test("accepts exactly the declared keys", () => {
    const parsed = validateCheckInput({ phase: "stuck", request: "r", evidence: "e" })
    expect(Object.keys(parsed).sort()).toEqual(["evidence", "phase", "request"])
  })

  test("rejects missing or empty request and evidence", () => {
    expect(() => validateCheckInput({ phase: "pre-edit", evidence: "e" })).toThrow(/request/)
    expect(() => validateCheckInput({ phase: "pre-edit", request: "   ", evidence: "e" })).toThrow(
      /request/,
    )
    expect(() => validateCheckInput({ phase: "pre-edit", request: "r" })).toThrow(/evidence/)
    expect(() => validateCheckInput({ phase: "pre-edit", request: "r", evidence: "\n\t" })).toThrow(
      /evidence/,
    )
    expect(() => validateCheckInput({ phase: "pre-edit", request: 42, evidence: "e" })).toThrow(
      /request/,
    )
  })

  test("rejects invalid phases", () => {
    expect(() => validateCheckInput({ phase: "during", request: "r", evidence: "e" })).toThrow(
      /phase/,
    )
    expect(() => validateCheckInput({ phase: undefined, request: "r", evidence: "e" })).toThrow(
      /phase/,
    )
  })

  test("rejects non-object inputs", () => {
    for (const raw of [null, undefined, "pre-edit", 7, true, ["pre-edit"]]) {
      expect(() => validateCheckInput(raw)).toThrow(/plain object/)
    }
  })

  test("rejects unexpected extra keys", () => {
    expect(() =>
      validateCheckInput({ phase: "pre-edit", request: "r", evidence: "e", extra: true }),
    ).toThrow(/unexpected property "extra"/)
  })

  test("isPhase narrows known phases only", () => {
    for (const phase of PHASES) expect(isPhase(phase)).toBe(true)
    for (const value of ["", "editing", "Pre-Edit", null, 0, {}]) expect(isPhase(value)).toBe(false)
  })

  test("schema declares the strict three-field contract", () => {
    expect(BACKSTOP_CHECK_INPUT_SCHEMA.type).toBe("object")
    expect(BACKSTOP_CHECK_INPUT_SCHEMA.required).toEqual(["phase", "request", "evidence"])
    expect(BACKSTOP_CHECK_INPUT_SCHEMA.additionalProperties).toBe(false)
    expect(BACKSTOP_CHECK_INPUT_SCHEMA.properties.phase.enum).toEqual([...PHASES])
    expect(BACKSTOP_CHECK_INPUT_SCHEMA.properties.request.minLength).toBe(1)
    expect(BACKSTOP_CHECK_INPUT_SCHEMA.properties.evidence.minLength).toBe(1)
  })
})

describe("buildDecisionRequest", () => {
  test("separates phase, request, and evidence into distinct text parts", () => {
    for (const phase of PHASES) {
      const built = buildDecisionRequest(inputFor(phase, "fix <b>bugs</b>", "console output"))
      expect(built.input).toHaveLength(3)
      expect(built.input[0]).toEqual({ type: "text", text: `Phase: ${phase}` })
      expect(built.input[1]).toEqual({
        type: "text",
        text: "<request>\nfix <b>bugs</b>\n</request>",
      })
      expect(built.input[2]).toEqual({
        type: "text",
        text: "<evidence>\nconsole output\n</evidence>",
      })
    }
  })

  test("emits an action choice plus the phase predicates with unique names", () => {
    for (const phase of PHASES) {
      const built = buildDecisionRequest(inputFor(phase))
      const names = built.questions.map((question) => question.name)
      expect(new Set(names).size).toBe(names.length)
      expect(built.questions[0]?.name).toBe("action")
      expect(built.questions[0]?.type).toBe("choice")

      const action = built.questions[0]
      if (action?.type !== "choice") throw new Error("expected choice question")
      expect(action.instructions).toBe(PHASE_RUBRICS[phase].instructions)
      expect(action.choices.map((choice) => choice.value)).toEqual(
        PHASE_RUBRICS[phase].choices.map((choice) => choice.value),
      )

      expect(names.slice(1)).toEqual(PHASE_RUBRICS[phase].predicates.map((predicate) => predicate.name))
      for (const question of built.questions.slice(1)) {
        expect(question.type).toBe("predicate")
      }
    }
  })

  test("uses the phase-specific action set", () => {
    const values = (phase: Phase) => {
      const action = buildDecisionRequest(inputFor(phase)).questions[0]
      if (action?.type !== "choice") throw new Error("expected choice question")
      return action.choices.map((choice) => choice.value)
    }
    expect(values("pre-done")).toEqual(["proceed", "review"])
    expect(values("pre-edit")).toEqual(["proceed", "plan", "escalate"])
    expect(values("stuck")).toEqual(["proceed", "diagnose", "escalate"])
  })

  test("reports no truncation for ordinary inputs", () => {
    expect(buildDecisionRequest(inputFor("pre-edit")).truncated).toBe(false)
  })
})

describe("truncation", () => {
  test("keeps head and tail of an oversized request within the cap", () => {
    const request = `HEAD_MARKER${"a".repeat(MAX_REQUEST_CHARS + 2_000)}TAIL_MARKER`
    const built = buildDecisionRequest(inputFor("pre-edit", request, "evidence"))
    const text = built.input[1]?.text ?? ""
    const body = text.replace(/^<request>\n/, "").replace(/\n<\/request>$/, "")

    expect(built.truncated).toBe(true)
    expect(body.length).toBeLessThanOrEqual(MAX_REQUEST_CHARS)
    expect(body.startsWith("HEAD_MARKER")).toBe(true)
    expect(body.endsWith("TAIL_MARKER")).toBe(true)
    expect(body).toMatch(/\[\.\.\.truncated \d+ chars\.\.\.\]/)
  })

  test("keeps head and tail of oversized evidence within the cap", () => {
    const evidence = `HEAD_MARKER${"b".repeat(MAX_EVIDENCE_CHARS + 5_000)}TAIL_MARKER`
    const built = buildDecisionRequest(inputFor("stuck", "request", evidence))
    const text = built.input[2]?.text ?? ""
    const body = text.replace(/^<evidence>\n/, "").replace(/\n<\/evidence>$/, "")

    expect(built.truncated).toBe(true)
    expect(body.length).toBeLessThanOrEqual(MAX_EVIDENCE_CHARS)
    expect(body.startsWith("HEAD_MARKER")).toBe(true)
    expect(body.endsWith("TAIL_MARKER")).toBe(true)
    expect(body).toMatch(/\[\.\.\.truncated \d+ chars\.\.\.\]/)
  })

  test("truncateText leaves short text untouched and handles zero budgets", () => {
    expect(truncateText("short", 10)).toEqual({ text: "short", truncated: false })
    expect(truncateText("short", 5)).toEqual({ text: "short", truncated: false })

    const long = "x".repeat(200)
    const result = truncateText(long, 100)
    expect(result.truncated).toBe(true)
    expect(result.text.length).toBeLessThanOrEqual(100)
    expect(result.text).toMatch(/\[\.\.\.truncated \d+ chars\.\.\.\]/)

    expect(truncateText(long, 0)).toEqual({ text: "", truncated: true })
  })
})

describe("synthesizeDecision", () => {
  test("uses answer.confidence instead of the winning choice probability", () => {
    const decision = synthesizeDecision(
      "pre-edit",
      [
        choiceAnswer({
          choice: "plan",
          confidence: 0.84,
          probabilities: [
            { value: "plan", probability: 0.92 },
            { value: "proceed", probability: 0.06 },
            { value: "escalate", probability: 0.02 },
          ],
        }),
      ],
      "test/model",
    )

    expect(decision.action).toBe("plan")
    expect(decision.confidence).toBe(0.84)
    expect(decision.fallback).toBe(false)
    expect(decision.model).toBe("test/model")
    expect(decision.truncated).toBe(false)
    expect(decision.probabilities).toEqual([
      { action: "plan", probability: 0.92 },
      { action: "proceed", probability: 0.06 },
      { action: "escalate", probability: 0.02 },
    ])
    expect(decision.reason).toBe("Recommended plan (84% confidence). No elevated risk signals.")
  })

  test("clamps out-of-range and non-finite confidence", () => {
    const confidences = [
      { input: 1.7, expected: 1 },
      { input: -0.4, expected: 0 },
      { input: Number.NaN, expected: 0 },
      { input: Number.POSITIVE_INFINITY, expected: 0 },
    ]
    for (const { input, expected } of confidences) {
      const decision = synthesizeDecision("pre-edit", [choiceAnswer({ confidence: input })], "m")
      expect(decision.confidence).toBe(expected)
      expect(decision.fallback).toBe(false)
    }
  })

  test("orders elevated signals by descending probability in the reason", () => {
    const decision = synthesizeDecision(
      "pre-edit",
      [
        choiceAnswer({ confidence: 0.75 }),
        { type: "predicate", name: "design_risk", probability: 0.7 },
        { type: "predicate", name: "invariant_risk", probability: 0.93 },
        { type: "predicate", name: "execution_complexity", probability: 0.2 },
      ],
      "m",
    )

    expect(decision.signals.map((signal) => signal.name)).toEqual([
      "design_risk",
      "invariant_risk",
      "execution_complexity",
    ])
    expect(decision.reason).toBe(
      "Recommended proceed (75% confidence). Elevated signals: invariant risk (93%), design risk (70%).",
    )
    expect(decision.reason.indexOf("invariant risk")).toBeLessThan(decision.reason.indexOf("design risk"))
    expect(decision.reason).not.toContain("execution complexity")
  })

  test("respects a custom signal threshold", () => {
    const answers: DecisionAnswer[] = [
      choiceAnswer({ confidence: 0.6 }),
      { type: "predicate", name: "design_risk", probability: 0.4 },
    ]
    const lenient = synthesizeDecision("pre-edit", answers, "m", { signalThreshold: 0.3 })
    expect(lenient.reason).toBe(
      "Recommended proceed (60% confidence). Elevated signals: design risk (40%).",
    )
    const strict = synthesizeDecision("pre-edit", answers, "m", { signalThreshold: 0.5 })
    expect(strict.reason).toBe("Recommended proceed (60% confidence). No elevated risk signals.")
  })

  test("says no elevated risk signals when predicates are all below threshold", () => {
    const decision = synthesizeDecision(
      "pre-done",
      [
        choiceAnswer({
          choice: "review",
          confidence: 0.8,
          probabilities: [{ value: "review", probability: 0.8 }],
        }),
        { type: "predicate", name: "logic_or_edge_case_risk", probability: 0.1 },
        { type: "predicate", name: "verification_gap", probability: 0.49 },
      ],
      "m",
    )
    expect(decision.reason).toBe("Recommended review (80% confidence). No elevated risk signals.")
  })

  test("skips missing and error predicate answers", () => {
    const decision = synthesizeDecision(
      "stuck",
      [
        choiceAnswer({ confidence: 0.5 }),
        { type: "error", name: "approach_flawed", reason: "no evidence" },
        { type: "predicate", name: "root_cause_unclear", probability: 0.8 },
      ],
      "m",
    )
    expect(decision.signals).toEqual([
      { name: "root_cause_unclear", label: "unclear root cause", probability: 0.8 },
    ])
    expect(decision.reason).toContain("unclear root cause (80%)")
  })

  test("filters out out-of-phase and non-string probability entries", () => {
    const decision = synthesizeDecision(
      "pre-done",
      [
        choiceAnswer({
          choice: "proceed",
          probabilities: [
            { value: "proceed", probability: 0.7 },
            { value: "review", probability: 1.4 },
            { value: "escalate", probability: 0.2 },
            { value: true, probability: 0.1 },
          ],
        }),
      ],
      "m",
    )
    expect(decision.probabilities).toEqual([
      { action: "proceed", probability: 0.7 },
      { action: "review", probability: 1 },
    ])
  })

  test("fails open when the action answer is missing", () => {
    const decision = synthesizeDecision(
      "pre-edit",
      [{ type: "predicate", name: "design_risk", probability: 0.9 }],
      "m",
      { truncated: true },
    )
    expect(decision).toEqual(
      createFallbackDecision(
        "pre-edit",
        "Decision model omitted the action answer. The check recommends nothing; choose the action yourself.",
        "m",
        true,
      ),
    )
    expect(decision.action).toBe("proceed")
    expect(decision.fallback).toBe(true)
    expect(decision.confidence).toBe(0)
  })

  test("fails open on an error answer", () => {
    const decision = synthesizeDecision(
      "stuck",
      [{ type: "error", name: "action", reason: "rate_limited", message: "try later" }],
      "m",
    )
    expect(decision.action).toBe("proceed")
    expect(decision.fallback).toBe(true)
    expect(decision.confidence).toBe(0)
    expect(decision.reason).toBe(
      "Decision model returned an error for action (rate_limited: try later). The check recommends nothing; choose the action yourself.",
    )
  })

  test("fails open on a boolean choice value", () => {
    const decision = synthesizeDecision(
      "pre-edit",
      [choiceAnswer({ choice: true, confidence: 0.99 })],
      "m",
    )
    expect(decision.action).toBe("proceed")
    expect(decision.fallback).toBe(true)
    expect(decision.confidence).toBe(0)
    expect(decision.reason).toBe(
      "Decision model returned an invalid action (true) for phase pre-edit. The check recommends nothing; choose the action yourself.",
    )
  })

  test("fails open on actions from another phase", () => {
    const preEdit = synthesizeDecision(
      "pre-edit",
      [choiceAnswer({ choice: "review", confidence: 0.95 })],
      "m",
    )
    expect(preEdit.action).toBe("proceed")
    expect(preEdit.fallback).toBe(true)
    expect(preEdit.reason).toContain("invalid action (review) for phase pre-edit")

    const preDone = synthesizeDecision(
      "pre-done",
      [choiceAnswer({ choice: "plan", confidence: 0.95 })],
      "m",
    )
    expect(preDone.action).toBe("proceed")
    expect(preDone.fallback).toBe(true)
    expect(preDone.reason).toContain("invalid action (plan) for phase pre-done")

    const stuck = synthesizeDecision(
      "stuck",
      [choiceAnswer({ choice: "plan", confidence: 0.95 })],
      "m",
    )
    expect(stuck.action).toBe("proceed")
    expect(stuck.fallback).toBe(true)
    expect(stuck.reason).toContain("invalid action (plan) for phase stuck")
  })

  test("fails open on non-choice action answers", () => {
    const decision = synthesizeDecision(
      "pre-edit",
      [
        {
          type: "score",
          name: "action",
          score: 3,
          probabilities: [],
          confidence: 1,
        },
      ],
      "m",
    )
    expect(decision.fallback).toBe(true)
    expect(decision.reason).toContain("invalid action (score) for phase pre-edit")
  })
})

describe("formatToolResult", () => {
  test("returns valid JSON without a fallback key for normal decisions", () => {
    const decision = synthesizeDecision(
      "pre-done",
      [
        choiceAnswer({
          choice: "review",
          confidence: 0.843,
          probabilities: [
            { value: "review", probability: 0.666 },
            { value: "proceed", probability: 0.334 },
          ],
        }),
        { type: "predicate", name: "verification_gap", probability: 0.777 },
      ],
      "test/model",
      { truncated: true },
    )

    const result = formatToolResult(decision, { cost: 0.0123, tokens: { input: 10, output: 5 } })
    const content = JSON.parse(result.content) as Record<string, unknown>

    expect(content).toEqual({
      action: "review",
      reason: "Recommended review (84% confidence). Elevated signals: verification gap (78%).",
    })

    expect(result.metadata).toEqual({
      phase: "pre-done",
      action: "review",
      confidence: 0.84,
      model: "test/model",
      fallback: false,
      truncated: true,
      signals: { verification_gap: 0.78 },
      probabilities: [
        { action: "review", probability: 0.67 },
        { action: "proceed", probability: 0.33 },
      ],
      cost: 0.0123,
      tokens: { input: 10, output: 5 },
    })
  })

  test("gives fallback content a reason and no action, keeping the action in metadata", () => {
    const decision = createFallbackDecision("pre-edit", "model unavailable", "m")
    const result = formatToolResult(decision)
    const content = JSON.parse(result.content) as Record<string, unknown>

    expect(content).toEqual({ fallback: true, reason: "model unavailable" })
    expect(result.metadata.fallback).toBe(true)
    expect(result.metadata.action).toBe("proceed")
    expect(result.metadata.model).toBe("m")
    expect(result.metadata.truncated).toBe(false)
    expect("cost" in result.metadata).toBe(false)
    expect("tokens" in result.metadata).toBe(false)
  })

  test("omits telemetry keys that were not provided", () => {
    const decision = synthesizeDecision("stuck", [choiceAnswer({ confidence: 0.5 })], "m")
    const result = formatToolResult(decision, { tokens: { output: 3 } })

    expect(result.metadata.cost).toBeUndefined()
    expect(result.metadata.tokens).toEqual({ output: 3 })
  })
})

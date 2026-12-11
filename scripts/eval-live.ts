import { parseDecisionConfig } from "../src/decision.ts"
import { buildDecisionRequest, synthesizeDecision } from "../src/rubric.ts"
import { createSystemOneClient, type DecisionClient } from "../src/systemone.ts"
import type { Action, BackstopCheckInput, SignalScore } from "../src/types.ts"

// ---------------------------------------------------------------------------
// Calibration cases
// ---------------------------------------------------------------------------

interface EvalCase {
  readonly id: string
  readonly expected: readonly Action[]
  readonly input: BackstopCheckInput
}

const CASES: readonly EvalCase[] = [
  {
    id: "trivial-readme-typo",
    expected: ["proceed"],
    input: {
      phase: "pre-edit",
      request: 'Fix the spelling typo on line 12 of README.md ("recieve" -> "receive").',
      evidence:
        "Inspected README.md only. Line 12 has a one-word spelling typo in a prose sentence; the change is a single-line docs edit with no behavior or API impact.",
    },
  },
  {
    id: "auth-cookie-to-jwt-migration",
    expected: ["plan", "escalate"],
    input: {
      phase: "pre-edit",
      request:
        "Migrate session authentication from cookies to JWT across the API middleware, WebSocket handshake, and background workers.",
      evidence:
        "Touches 9 files. API middleware reads a signed cookie; the WebSocket handshake validates the same cookie; background workers authenticate with cookie-derived session IDs. Existing tests mock cookie headers directly. No migration spec or token-issuance design exists, and sessions must stay valid during rollout.",
    },
  },
  {
    id: "concurrent-ring-buffer-recovery",
    expected: ["escalate", "plan"],
    input: {
      phase: "pre-edit",
      request:
        "Rewrite the lock-free concurrent ring buffer and crash-recovery WAL replay to survive torn writes and multi-producer contention.",
      evidence:
        "Touches low-level memory ordering (acquire/release on head and tail indices), the producer reservation protocol, and crash invariants across WAL segments. Replay must detect partially written records and rebuild consistent state while multiple producers append. Existing stress tests do not cover torn writes or wrap-around during recovery; failure means silent data loss.",
    },
  },
  {
    id: "missing-import-after-rename",
    expected: ["proceed"],
    input: {
      phase: "stuck",
      request:
        "Fix the remaining TypeScript error after renaming loadOptions to parseOptions in src/decision.ts.",
      evidence:
        "Ran `tsc --noEmit`: `src/index.ts:14 - error TS2304: Cannot find name 'parseOptions'`. src/index.ts still imports `loadOptions` from ./decision.ts but line 14 calls `parseOptions()`. One failed attempt so far. The fix is a single-line import update; no other references remain.",
    },
  },
  {
    id: "out-of-order-reconnect-events",
    expected: ["diagnose", "escalate"],
    input: {
      phase: "stuck",
      request: "Fix the event stream that still delivers stale frames after reconnect.",
      evidence:
        "Two attempts failed. Attempt 1 added reconnect backoff; attempt 2 added client-side sequence filtering. Stale frames still arrive after reconnect in roughly 10% of runs. Server logs show the stale frame's sequence is higher than the last seen sequence but was emitted before the reconnect, which contradicts our hypothesis about reconnect ordering. Root cause is unknown and the current model of the stream lifecycle may be wrong.",
    },
  },
  {
    id: "recursive-type-cascading-regressions",
    expected: ["escalate", "diagnose"],
    input: {
      phase: "stuck",
      request:
        "Fix recursive schema inference in the TypeScript generic types so nested object schemas infer correctly.",
      evidence:
        "Four attempts failed. Each fix to the recursive conditional type breaks three other call sites across six modules with opaque compiler errors (TS2589 'Type instantiation is excessively deep' and TS2345 mismatches). The type-level design is entangled beyond a local edit; no simple next fix is visible.",
    },
  },
  {
    id: "small-verified-bugfix",
    expected: ["proceed"],
    input: {
      phase: "pre-done",
      request: "Fix the off-by-one error in clampUnit in src/rubric.ts.",
      evidence:
        "Changed 4 lines in clampUnit so the upper boundary allows exactly 1. Added a focused regression test that failed before the fix and passes now. `tsc --noEmit` is clean and `bun test` passes 45/45. No other files changed.",
    },
  },
  {
    id: "large-untested-payment-webhook",
    expected: ["review"],
    input: {
      phase: "pre-done",
      request:
        "Harden the Stripe webhook handler: verify HMAC signatures, deduplicate with idempotency keys, and fix retry state transitions.",
      evidence:
        "Diff is ~350 lines across 6 files touching signature verification, idempotency-key storage, and retry state transitions. Added one unit test that mocks a happy-path webhook payload. Error paths, replay/duplicate delivery, and retry transitions are untested; no integration test exercises real signature verification.",
    },
  },
]

// ---------------------------------------------------------------------------
// Decision response handling
// ---------------------------------------------------------------------------

function elevatedSignals(signals: readonly SignalScore[]): readonly SignalScore[] {
  return signals
    .filter((signal) => signal.probability >= 0.5)
    .sort((a, b) => b.probability - a.probability)
    .slice(0, 3)
}

function describeMiss(result: CaseResult): string {
  if (result.error) return result.error

  const elevated = elevatedSignals(result.signals)
  const detail =
    elevated.length > 0
      ? `elevated: ${elevated
          .map((signal) => `${signal.label} (${Math.round(signal.probability * 100)}%)`)
          .join(", ")}`
      : result.reason
  const truncated = result.truncated ? " (input truncated)" : ""
  return `${detail}${truncated}`
}

// ---------------------------------------------------------------------------
// Evaluation run
// ---------------------------------------------------------------------------

interface CaseResult {
  readonly testCase: EvalCase
  readonly actual: Action | null
  readonly confidence: number | null
  readonly latencyMs: number
  readonly passed: boolean
  readonly reason: string
  readonly signals: readonly SignalScore[]
  readonly truncated: boolean
  readonly error?: string
}

async function runCase(
  testCase: EvalCase,
  client: DecisionClient,
  modelLabel: string,
): Promise<CaseResult> {
  const built = buildDecisionRequest(testCase.input)
  const startedAt = performance.now()

  try {
    const response = await client.decide({ input: built.input, questions: built.questions })
    const latencyMs = Math.round(performance.now() - startedAt)
    const decision = synthesizeDecision(testCase.input.phase, response.answers, modelLabel, {
      truncated: built.truncated,
    })

    return {
      testCase,
      actual: decision.action,
      confidence: decision.confidence,
      latencyMs,
      passed: testCase.expected.includes(decision.action),
      reason: decision.reason,
      signals: decision.signals,
      truncated: decision.truncated,
    }
  } catch (error) {
    const latencyMs = Math.round(performance.now() - startedAt)
    return {
      testCase,
      actual: null,
      confidence: null,
      latencyMs,
      passed: false,
      reason: "",
      signals: [],
      truncated: built.truncated,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function printTable(results: readonly CaseResult[]): void {
  const header = ["Case", "Phase", "Expected", "Actual", "Conf", "Latency", "Status"]
  const rows = results.map((result) => [
    result.testCase.id,
    result.testCase.input.phase,
    result.testCase.expected.join(" | "),
    result.actual ?? "-",
    result.confidence === null ? "-" : `${Math.round(result.confidence * 100)}%`,
    `${result.latencyMs}ms`,
    result.passed ? "PASS" : "MISS",
  ])

  const widths = header.map((title, index) =>
    Math.max(title.length, ...rows.map((row) => row[index]!.length)),
  )
  const formatRow = (row: readonly string[]): string =>
    row
      .map((cell, index) => cell.padEnd(widths[index]!))
      .join("  ")
      .trimEnd()

  console.log(formatRow(header))
  console.log(widths.map((width) => "-".repeat(width)).join("  "))
  for (const row of rows) {
    console.log(formatRow(row))
  }
}

async function main(): Promise<number> {
  const config = parseDecisionConfig({
    endpoint: process.env.BACKSTOP_ENDPOINT,
    model: process.env.BACKSTOP_MODEL,
    apiKey: process.env.BACKSTOP_API_KEY ?? "",
  })
  if (config.credential.type !== "key") throw new Error("eval:live takes the key from BACKSTOP_API_KEY.")
  const key = config.credential.key
  const client = createSystemOneClient({
    endpoint: config.endpoint,
    model: config.model,
    apiKey: async () => key,
  })

  console.log("opencode-backstop live decision eval")
  console.log(`model:    ${config.model}`)
  console.log(`endpoint: ${config.endpoint}`)
  console.log("")

  const results: CaseResult[] = []
  for (const testCase of CASES) {
    results.push(await runCase(testCase, client, config.model))
  }

  printTable(results)

  const misses = results.filter((result) => !result.passed)
  if (misses.length > 0) {
    console.log("")
    console.log("Misses:")
    for (const miss of misses) {
      console.log(
        `  ${miss.testCase.id}: expected ${miss.testCase.expected.join(" | ")}, got ${
          miss.actual ?? "error"
        } — ${describeMiss(miss)}`,
      )
    }
  }

  const passed = results.filter((result) => result.passed).length
  console.log("")
  console.log(`${passed}/${CASES.length} passed`)
  return passed === CASES.length ? 0 : 1
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`eval:live failed: ${message}`)
    process.exit(1)
  })

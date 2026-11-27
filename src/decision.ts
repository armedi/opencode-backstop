import {
  buildDecisionRequest,
  createFallbackDecision,
  synthesizeDecision,
  type DecisionAnswer,
  type DecisionQuestion,
  type DecisionTextPart,
} from "./rubric.ts"
import type {
  AnyBackstopDecision,
  BackstopCheckInput,
  BackstopDecision,
  DecisionTelemetry,
  ModelRef,
  Phase,
  ResolvedPluginOptions,
} from "./types.ts"

// ---------------------------------------------------------------------------
// Decision client
//
// A minimal structural view of the OpenCode client surface this plugin uses.
// Plugin.Context satisfies it directly; keeping the interface local avoids a
// runtime dependency on @opencode/plugin inside the decision adapter.
// ---------------------------------------------------------------------------

export interface DecisionRequestOptions {
  readonly signal?: AbortSignal
}

export interface DecisionModelCandidate {
  readonly providerID: string
  readonly id: string
  readonly type?: string
  readonly family?: string
  readonly enabled?: boolean
}

export interface DecisionClient {
  readonly model: {
    list(
      input?: { readonly types?: ReadonlyArray<"chat" | "decision" | "image" | (string & {})> },
      requestOptions?: DecisionRequestOptions,
    ): Promise<{ readonly data: ReadonlyArray<DecisionModelCandidate> }>
  }
  readonly experimental: {
    readonly generate: {
      decisions(
        input: {
          readonly model: ModelRef
          readonly input: ReadonlyArray<DecisionTextPart>
          readonly questions: ReadonlyArray<DecisionQuestion>
        },
        requestOptions?: DecisionRequestOptions,
      ): Promise<{
        readonly answers: ReadonlyArray<DecisionAnswer>
        readonly cost?: number
        readonly tokens?: { readonly input?: number; readonly output?: number }
      }>
    }
  }
}

// ---------------------------------------------------------------------------
// Option parsing
// ---------------------------------------------------------------------------

const MODEL_HINT = 'expected a "providerID/modelID" string or an object with "providerID" and "id".'

/** Parses a configured model reference in either string or object form. */
export function parseModelRef(raw: unknown): ModelRef | undefined {
  if (raw === undefined) return undefined

  if (typeof raw === "string") {
    const trimmed = raw.trim()
    const slash = trimmed.indexOf("/")
    if (slash <= 0 || slash === trimmed.length - 1) {
      throw new Error(`Invalid "model" option "${trimmed}": ${MODEL_HINT}`)
    }

    const providerID = trimmed.slice(0, slash).trim()
    const id = trimmed.slice(slash + 1).trim()
    if (providerID.length === 0 || id.length === 0) {
      throw new Error(`Invalid "model" option "${trimmed}": ${MODEL_HINT}`)
    }

    return { providerID, id }
  }

  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>
    const providerID = typeof record.providerID === "string" ? record.providerID.trim() : ""
    const id = typeof record.id === "string" ? record.id.trim() : ""
    if (providerID.length === 0 || id.length === 0) {
      throw new Error(`Invalid "model" option: ${MODEL_HINT}`)
    }
    return { providerID, id }
  }

  throw new Error(`Invalid "model" option: ${MODEL_HINT}`)
}

/** Escapes regex metacharacters except glob wildcards `*` and `?`. */
function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&")
  const source = escaped.replace(/\*/g, ".*").replace(/\?/g, ".")
  return new RegExp(`^${source}$`, "i")
}

/**
 * Matches a model reference against a single pattern (exact or glob with `*`/`?`,
 * case-insensitive) tested against both `"providerID/id"` and bare `"id"`.
 */
export function matchesModelPattern(model: ModelRef, pattern: string): boolean {
  const trimmed = pattern.trim()
  if (trimmed.length === 0) return false

  const regex = globToRegExp(trimmed)
  const full = `${model.providerID}/${model.id}`
  return regex.test(full) || regex.test(model.id)
}

/** Returns true when `model` matches any configured pattern. */
export function matchesAnyModel(model: ModelRef, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => matchesModelPattern(model, pattern))
}

function parseModelPatterns(raw: unknown): readonly string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw new Error('Invalid "models" option: expected an array of non-empty model pattern strings.')
  }

  const patterns: string[] = []
  for (const entry of raw) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw new Error('Invalid "models" option: every entry must be a non-empty string.')
    }
    patterns.push(entry.trim())
  }
  return patterns
}

/** Applies defaults and validates raw plugin options. */
export function parseOptions(raw: unknown): ResolvedPluginOptions {
  const record =
    raw === undefined || raw === null || typeof raw !== "object" || Array.isArray(raw)
      ? {}
      : (raw as Record<string, unknown>)

  const model = parseModelRef(record.model)
  const models = parseModelPatterns(record.models)
  const includeSubagents = typeof record.includeSubagents === "boolean" ? record.includeSubagents : false
  const skill = typeof record.skill === "boolean" ? record.skill : true
  const autoinvoke =
    typeof record.autoinvoke === "boolean" ? record.autoinvoke : models === undefined

  let signalThreshold = 0.5
  if (record.signalThreshold !== undefined) {
    const value = record.signalThreshold
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value <= 0 ||
      value > 1
    ) {
      throw new Error(
        `Invalid "signalThreshold" option: expected a number greater than 0 and at most 1, received ${String(value)}.`,
      )
    }
    signalThreshold = value
  }

  return { model, models, includeSubagents, skill, autoinvoke, signalThreshold }
}

// ---------------------------------------------------------------------------
// Model resolution
// ---------------------------------------------------------------------------

/** Resolves the model used for decision generation, preferring a jev-class model. */
export async function resolveDecisionModel(
  client: DecisionClient,
  configured?: ModelRef,
  signal?: AbortSignal,
): Promise<ModelRef | undefined> {
  if (configured) return configured

  const result = await client.model.list({ types: ["decision"] }, signal ? { signal } : undefined)

  const candidates = result.data.filter(
    (candidate) =>
      candidate.enabled !== false && (candidate.type === undefined || candidate.type === "decision"),
  )

  const preferred = candidates.find(
    (candidate) =>
      candidate.id.toLowerCase().startsWith("jev") ||
      (candidate.family?.toLowerCase().startsWith("jev") ?? false),
  )

  const chosen = preferred ?? candidates[0]
  if (!chosen) return undefined

  return { providerID: chosen.providerID, id: chosen.id }
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

export interface BackstopEvaluation {
  readonly decision: AnyBackstopDecision
  readonly telemetry?: DecisionTelemetry
}

// Decision synthesis validates the (phase, action) pair, but a runtime `Phase`
// stays a union to the compiler. This assertion preserves that runtime
// invariant when widening to the discriminated union.
const asAnyDecision = (decision: BackstopDecision<Phase>): AnyBackstopDecision =>
  decision as AnyBackstopDecision

/** Evaluates a backstop check, failing open when the decision model is unavailable. */
export async function evaluateBackstop(
  client: DecisionClient,
  input: BackstopCheckInput,
  options: Pick<ResolvedPluginOptions, "model" | "signalThreshold">,
  signal?: AbortSignal,
): Promise<BackstopEvaluation> {
  if (signal?.aborted) {
    throw signal.reason ?? new Error("Aborted")
  }

  const built = buildDecisionRequest(input)
  let modelLabel: string | null = null

  try {
    const model = await resolveDecisionModel(client, options.model, signal)
    if (!model) {
      return {
        decision: asAnyDecision(
          createFallbackDecision(
            input.phase,
            "No decision model is currently available in OpenCode; failing open to proceed. Use your own judgment.",
            null,
            built.truncated,
          ),
        ),
      }
    }

    modelLabel = `${model.providerID}/${model.id}`

    const response = await client.experimental.generate.decisions(
      { model, input: built.input, questions: built.questions },
      signal ? { signal } : undefined,
    )

    const decision = asAnyDecision(
      synthesizeDecision(input.phase, response.answers, modelLabel, {
        signalThreshold: options.signalThreshold,
        truncated: built.truncated,
      }),
    )

    const telemetry =
      response.cost !== undefined || response.tokens !== undefined
        ? { cost: response.cost, tokens: response.tokens }
        : undefined

    return { decision, ...(telemetry ? { telemetry } : {}) }
  } catch (error) {
    if (signal?.aborted) throw error

    const message = error instanceof Error ? error.message : String(error)

    if (modelLabel === null) {
      return {
        decision: asAnyDecision(
          createFallbackDecision(
            input.phase,
            `Failed to list decision models (${message}); failing open to proceed. Use your own judgment.`,
            null,
            built.truncated,
          ),
        ),
      }
    }

    return {
      decision: asAnyDecision(
        createFallbackDecision(
          input.phase,
          `Decision model ${modelLabel} failed (${message}); failing open to proceed. Use your own judgment.`,
          modelLabel,
          built.truncated,
        ),
      ),
    }
  }
}

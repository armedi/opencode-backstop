import {
  FALLBACK_GUIDANCE,
  buildDecisionRequest,
  createFallbackDecision,
  synthesizeDecision,
} from "./rubric.ts"
import type { DecisionClient } from "./systemone.ts"
import type {
  AnyBackstopDecision,
  BackstopCheckInput,
  BackstopDecision,
  DecisionCredentialSource,
  DecisionEndpointConfig,
  DecisionTelemetry,
  ModelRef,
  Phase,
  ResolvedPluginOptions,
} from "./types.ts"

// ---------------------------------------------------------------------------
// Option parsing
// ---------------------------------------------------------------------------

function requireString(record: Record<string, unknown>, key: string, hint: string): string {
  const value = record[key]
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Missing "decision.${key}" option: ${hint}`)
  }
  return value.trim()
}

const CREDENTIAL_HINT =
  'set "decision.integration" to a connected OpenCode integration ID (e.g. "commandcode") or "decision.apiKey" to a key (e.g. "{env:MY_API_KEY}").'

function parseCredentialSource(record: Record<string, unknown>): DecisionCredentialSource {
  const hasIntegration = record.integration !== undefined
  const hasApiKey = record.apiKey !== undefined

  if (hasIntegration && hasApiKey) {
    throw new Error(`Options "decision.integration" and "decision.apiKey" are mutually exclusive: ${CREDENTIAL_HINT}`)
  }
  if (!hasIntegration && !hasApiKey) {
    throw new Error(`Missing decision credential: ${CREDENTIAL_HINT}`)
  }

  if (hasIntegration) {
    const integrationID = requireString(record, "integration", CREDENTIAL_HINT)
    return { type: "integration", integrationID }
  }

  if (typeof record.apiKey !== "string") {
    throw new Error(`Invalid "decision.apiKey" option: expected a string, e.g. "{env:MY_API_KEY}".`)
  }
  const key = record.apiKey.trim()
  if (key.length === 0) {
    throw new Error(
      'The "decision.apiKey" option is empty. If it uses {env:VAR}, that variable is unset; if it uses {file:path}, that file is empty.',
    )
  }
  return { type: "key", key }
}

/** Validates the decision endpoint settings. Every setting is required; there are no defaults. */
export function parseDecisionConfig(record: Record<string, unknown>): DecisionEndpointConfig {
  const endpoint = requireString(
    record,
    "endpoint",
    'expected the full System One decision URL, e.g. "https://api.commandcode.ai/provider/v1/systemone".',
  )

  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    throw new Error(`Invalid "decision.endpoint" option "${endpoint}": expected an absolute http(s) URL.`)
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`Invalid "decision.endpoint" option "${endpoint}": expected an absolute http(s) URL.`)
  }

  const model = requireString(record, "model", 'expected the decision model ID, e.g. "typesafe/jev".')
  const credential = parseCredentialSource(record)

  return { endpoint, model, credential }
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
    throw new Error('Invalid "activeModels" option: expected an array of non-empty model pattern strings.')
  }

  const patterns: string[] = []
  for (const entry of raw) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw new Error('Invalid "activeModels" option: every entry must be a non-empty string.')
    }
    patterns.push(entry.trim())
  }
  return patterns
}

const RENAMED_OPTIONS: Readonly<Record<string, string>> = {
  endpoint: "decision.endpoint",
  model: "decision.model",
  integration: "decision.integration",
  apiKey: "decision.apiKey",
  models: "activeModels",
}

/** Fails on pre-rename top-level keys so a stale config names its replacement instead of silently misbehaving. */
function rejectRenamedOptions(record: Record<string, unknown>): void {
  const stale = Object.keys(RENAMED_OPTIONS).filter((key) => record[key] !== undefined)
  if (stale.length > 0) {
    throw new Error(
      `Renamed options: ${stale.map((key) => `"${key}" is now "${RENAMED_OPTIONS[key]}"`).join(", ")}.`,
    )
  }
}

/** Validates raw plugin options, applying defaults to the optional settings. */
export function parseOptions(raw: unknown): ResolvedPluginOptions {
  const record =
    raw === undefined || raw === null || typeof raw !== "object" || Array.isArray(raw)
      ? {}
      : (raw as Record<string, unknown>)

  rejectRenamedOptions(record)
  const decisionRecord =
    typeof record.decision === "object" && record.decision !== null && !Array.isArray(record.decision)
      ? (record.decision as Record<string, unknown>)
      : {}
  const decision = parseDecisionConfig(decisionRecord)
  const activeModels = parseModelPatterns(record.activeModels)
  const includeSubagents = typeof record.includeSubagents === "boolean" ? record.includeSubagents : false
  const skill = typeof record.skill === "boolean" ? record.skill : true
  const autoinvoke =
    typeof record.autoinvoke === "boolean" ? record.autoinvoke : activeModels === undefined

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

  return { decision, activeModels, includeSubagents, skill, autoinvoke, signalThreshold }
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

/** Evaluates a backstop check, failing open when the decision endpoint fails. */
export async function evaluateBackstop(
  client: DecisionClient,
  input: BackstopCheckInput,
  options: { readonly model: string; readonly signalThreshold: number },
  signal?: AbortSignal,
): Promise<BackstopEvaluation> {
  if (signal?.aborted) {
    throw signal.reason ?? new Error("Aborted")
  }

  const built = buildDecisionRequest(input)

  try {
    const response = await client.decide({ input: built.input, questions: built.questions }, signal)

    const decision = asAnyDecision(
      synthesizeDecision(input.phase, response.answers, options.model, {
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
    return {
      decision: asAnyDecision(
        createFallbackDecision(
          input.phase,
          `Decision model ${options.model} failed (${message}). ${FALLBACK_GUIDANCE}`,
          options.model,
          built.truncated,
        ),
      ),
    }
  }
}

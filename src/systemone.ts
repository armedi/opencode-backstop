import type { DecisionAnswer, DecisionQuestion, DecisionTextPart } from "./rubric.ts"
import type { ApiKeyResolver } from "./credential.ts"
import type { DecisionTelemetry } from "./types.ts"

// ---------------------------------------------------------------------------
// System One wire protocol
//
// POST <endpoint> with `Authorization: Bearer <key>` and a JSON body
// `{ model, state, questions }`, where questions are keyed by name. The
// response carries `answers` keyed by question name plus optional `usage`.
// This mirrors the System One protocol in @opencode/ai.
// ---------------------------------------------------------------------------

export interface DecisionRequest {
  readonly input: readonly DecisionTextPart[]
  readonly questions: readonly DecisionQuestion[]
}

export interface DecisionResult extends DecisionTelemetry {
  readonly answers: readonly DecisionAnswer[]
}

/** The decision transport used by `evaluateBackstop`. */
export interface DecisionClient {
  decide(request: DecisionRequest, signal?: AbortSignal): Promise<DecisionResult>
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>

const MAX_ERROR_BODY_CHARS = 500

/** Encodes a decision request as a System One request body. */
export function encodeSystemOneBody(model: string, request: DecisionRequest): Record<string, unknown> {
  const texts = request.input.map((part) => part.text)

  const questions = Object.fromEntries(
    request.questions.map((question) => {
      if (question.type === "predicate") {
        return [
          question.name,
          {
            type: "noul",
            instructions: question.instructions,
            ...(question.criteria === undefined ? {} : { criteria: question.criteria }),
          },
        ]
      }

      return [
        question.name,
        {
          type: "choice",
          instructions: question.instructions,
          criteria: Object.fromEntries(
            question.choices.map((choice) => [String(choice.value), choice.description ?? null]),
          ),
        },
      ]
    }),
  )

  return { model, state: texts.length === 1 ? texts[0] : texts, questions }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const optionalNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined

function decodeAnswer(question: DecisionQuestion, raw: unknown): DecisionAnswer {
  const invalid = (message: string): DecisionAnswer => ({
    type: "error",
    name: question.name,
    reason: "invalid",
    message,
  })

  if (!isRecord(raw)) return invalid("answer is not an object")

  if (raw.type === "refusal") {
    return {
      type: "error",
      name: question.name,
      reason: "refusal",
      ...(typeof raw.message === "string" ? { message: raw.message } : {}),
    }
  }

  if (raw.type === "noul") {
    const probability = optionalNumber(raw.noul)
    if (probability === undefined) return invalid("noul answer has no numeric probability")
    return { type: "predicate", name: question.name, probability }
  }

  if (raw.type === "choice") {
    if (typeof raw.choice !== "string") return invalid("choice answer has no string choice")
    const confidence = optionalNumber(raw.confidence)
    if (confidence === undefined) return invalid("choice answer has no numeric confidence")

    const declared = question.type === "choice" ? question.choices : []
    const rank = (key: string): number => {
      const index = declared.findIndex((choice) => String(choice.value) === key)
      return index === -1 ? declared.length : index
    }
    const probabilities = isRecord(raw.probabilities)
      ? Object.entries(raw.probabilities)
          .flatMap(([value, probability]) => {
            const p = optionalNumber(probability)
            return p === undefined ? [] : [{ value, probability: p }]
          })
          .sort((a, b) => rank(a.value) - rank(b.value))
      : []

    return { type: "choice", name: question.name, choice: raw.choice, probabilities, confidence }
  }

  return invalid(`unsupported answer type ${JSON.stringify(raw.type)}`)
}

/**
 * Decodes a System One response into answers in request order. Missing
 * answers are omitted; malformed ones become `error` answers, so decision
 * synthesis decides how to fail open.
 */
export function decodeSystemOneResponse(
  data: unknown,
  questions: readonly DecisionQuestion[],
): DecisionResult {
  if (!isRecord(data) || !isRecord(data.answers)) {
    throw new Error("System One response did not include an answers object.")
  }

  const rawAnswers = data.answers
  const answers = questions.flatMap((question) =>
    Object.hasOwn(rawAnswers, question.name) ? [decodeAnswer(question, rawAnswers[question.name])] : [],
  )

  const usage = isRecord(data.usage) ? data.usage : undefined
  const input = optionalNumber(usage?.input_tokens)
  const output = optionalNumber(usage?.output_tokens)
  const cost = optionalNumber(usage?.cost)

  return {
    answers,
    ...(cost !== undefined ? { cost } : {}),
    ...(input !== undefined || output !== undefined
      ? {
          tokens: {
            ...(input !== undefined ? { input } : {}),
            ...(output !== undefined ? { output } : {}),
          },
        }
      : {}),
  }
}

export interface SystemOneClientConfig {
  readonly endpoint: string
  readonly model: string
  readonly apiKey: ApiKeyResolver
}

/** Creates a decision client that calls a System One endpoint over HTTP. */
export function createSystemOneClient(
  config: SystemOneClientConfig,
  fetchImpl: FetchLike = fetch,
): DecisionClient {
  return {
    async decide(request, signal) {
      const apiKey = await config.apiKey()
      const response = await fetchImpl(config.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(encodeSystemOneBody(config.model, request)),
        ...(signal ? { signal } : {}),
      })

      const text = await response.text()
      if (!response.ok) {
        const body = text.trim().slice(0, MAX_ERROR_BODY_CHARS)
        throw new Error(`HTTP ${response.status}${body.length > 0 ? `: ${body}` : ""}`)
      }

      let data: unknown
      try {
        data = JSON.parse(text)
      } catch {
        throw new Error("System One response was not valid JSON.")
      }

      return decodeSystemOneResponse(data, request.questions)
    },
  }
}

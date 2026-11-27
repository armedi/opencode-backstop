import { describe, expect, test } from "bun:test"

import { buildDecisionRequest } from "../src/rubric.ts"
import { createSystemOneClient, decodeSystemOneResponse, type FetchLike } from "../src/systemone.ts"

const config = {
  endpoint: "https://decisions.example.test/v1/systemone",
  model: "jev-1.13-free",
  apiKey: async () => "sk-test",
}

const preDone = buildDecisionRequest({
  phase: "pre-done",
  request: "finish the refactor",
  evidence: "unit tests pass",
})
const request = { input: preDone.input, questions: preDone.questions }

function fakeFetch(response: () => Response) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init })
    return response()
  }
  return { fetchImpl, calls }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

describe("createSystemOneClient", () => {
  test("posts a System One body with bearer auth and decodes answers in question order", async () => {
    const { fetchImpl, calls } = fakeFetch(() =>
      json({
        model: "jev-1.13-free",
        answers: {
          design_drift: { type: "noul", noul: 0.1 },
          action: {
            type: "choice",
            choice: "review",
            probabilities: { review: 0.7, proceed: 0.3 },
            confidence: 0.7,
          },
          verification_gap: { type: "noul", noul: 0.62 },
          logic_or_edge_case_risk: { type: "refusal", message: "declined" },
        },
        usage: { input_tokens: 80, output_tokens: 16, cost: 0.005 },
      }),
    )
    const controller = new AbortController()

    const result = await createSystemOneClient(config, fetchImpl).decide(request, controller.signal)

    expect(calls).toHaveLength(1)
    const { url, init } = calls[0]!
    expect(url).toBe(config.endpoint)
    expect(init.method).toBe("POST")
    expect(init.signal).toBe(controller.signal)
    expect(init.headers).toEqual({ "content-type": "application/json", authorization: "Bearer sk-test" })

    const body = JSON.parse(String(init.body))
    expect(body.model).toBe("jev-1.13-free")
    expect(body.state).toEqual(preDone.input.map((part) => part.text))
    expect(body.questions.action).toMatchObject({
      type: "choice",
      criteria: { proceed: expect.any(String), review: expect.any(String) },
    })
    expect(body.questions.verification_gap).toMatchObject({ type: "noul" })

    expect(result).toEqual({
      answers: [
        {
          type: "choice",
          name: "action",
          choice: "review",
          probabilities: [
            { value: "proceed", probability: 0.3 },
            { value: "review", probability: 0.7 },
          ],
          confidence: 0.7,
        },
        { type: "error", name: "logic_or_edge_case_risk", reason: "refusal", message: "declined" },
        { type: "predicate", name: "verification_gap", probability: 0.62 },
        { type: "predicate", name: "design_drift", probability: 0.1 },
      ],
      cost: 0.005,
      tokens: { input: 80, output: 16 },
    })
  })

  test("throws on HTTP errors with a bounded body excerpt and never the API key", async () => {
    const { fetchImpl } = fakeFetch(() => new Response(`unauthorized ${"x".repeat(2000)}`, { status: 401 }))
    const error = await createSystemOneClient(config, fetchImpl)
      .decide(request)
      .then(
        () => {
          throw new Error("expected decide to reject")
        },
        (caught: unknown) => caught as Error,
      )

    expect(error).toBeInstanceOf(Error)
    expect(error.message.startsWith("HTTP 401: unauthorized")).toBe(true)
    expect(error.message.length).toBeLessThan(600)
    expect(error.message).not.toContain("sk-test")
  })

  test("throws on a non-JSON success body", async () => {
    const { fetchImpl } = fakeFetch(() => new Response("<html>", { status: 200 }))
    await expect(createSystemOneClient(config, fetchImpl).decide(request)).rejects.toThrow(/not valid JSON/)
  })
})

describe("decodeSystemOneResponse", () => {
  test("rejects a response without an answers object", () => {
    for (const data of [null, [], {}, { answers: [] }]) {
      expect(() => decodeSystemOneResponse(data, preDone.questions)).toThrow(/answers/)
    }
  })

  test("omits missing answers, flags malformed ones, and skips absent usage", () => {
    const result = decodeSystemOneResponse(
      {
        answers: {
          action: { type: "choice", choice: 3, probabilities: {}, confidence: 0.5 },
          verification_gap: { type: "score", score: 2 },
        },
      },
      preDone.questions,
    )

    expect(result).toEqual({
      answers: [
        { type: "error", name: "action", reason: "invalid", message: "choice answer has no string choice" },
        {
          type: "error",
          name: "verification_gap",
          reason: "invalid",
          message: 'unsupported answer type "score"',
        },
      ],
    })
  })
})

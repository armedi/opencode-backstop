import { describe, expect, test } from "bun:test"

import { createApiKeyResolver, type IntegrationConnections } from "../src/credential.ts"

const connections = (
  active: Awaited<ReturnType<IntegrationConnections["active"]>>,
  value: Awaited<ReturnType<IntegrationConnections["resolve"]>>,
): IntegrationConnections & { readonly calls: string[] } => {
  const calls: string[] = []
  return {
    calls,
    active: async (integrationID) => {
      calls.push(integrationID)
      return active
    },
    resolve: async () => value,
  }
}

const source = { type: "integration", integrationID: "commandcode" } as const
const credential = { type: "credential", id: "cred_test" } as const

describe("createApiKeyResolver", () => {
  test("returns a literal key without consulting integrations", async () => {
    const spy = connections(undefined, undefined)
    expect(await createApiKeyResolver({ type: "key", key: "sk-literal" }, spy)()).toBe("sk-literal")
    expect(spy.calls).toHaveLength(0)
  })

  test("reuses a connected key or OAuth access token, resolving on every call", async () => {
    const keySpy = connections(credential, { type: "key", key: "sk-connected" })
    const resolve = createApiKeyResolver(source, keySpy)
    expect(await resolve()).toBe("sk-connected")
    expect(await resolve()).toBe("sk-connected")
    expect(keySpy.calls).toEqual(["commandcode", "commandcode"])

    const oauth = connections(credential, { type: "oauth", access: "at-123" })
    expect(await createApiKeyResolver(source, oauth)()).toBe("at-123")
  })

  test("reads the env var behind an env-backed connection", async () => {
    const spy = connections({ type: "env", name: "CMD_API_KEY" }, undefined)
    expect(await createApiKeyResolver(source, spy, { CMD_API_KEY: "sk-env" })()).toBe("sk-env")
    await expect(createApiKeyResolver(source, spy, {})()).rejects.toThrow(/CMD_API_KEY, which is not set/)
  })

  test("explains missing connections and credentials without a usable key", async () => {
    await expect(createApiKeyResolver(source, connections(undefined, undefined))()).rejects.toThrow(
      'integration "commandcode" has no active connection; connect it with /connect',
    )
    await expect(
      createApiKeyResolver(source, connections(credential, { type: "external" }))(),
    ).rejects.toThrow(/no API key or OAuth token/)
  })
})

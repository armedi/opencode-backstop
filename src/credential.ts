import type { DecisionCredentialSource } from "./types.ts"

// ---------------------------------------------------------------------------
// Credential resolution
//
// A minimal structural view of `ctx.integration.connection`. Plugin.Context
// satisfies it directly.
// ---------------------------------------------------------------------------

export type IntegrationConnectionInfo =
  | { readonly type: "credential"; readonly id: string; readonly label?: string }
  | { readonly type: "env"; readonly name: string }

export type IntegrationCredentialValue =
  | { readonly type: "key"; readonly key: string }
  | { readonly type: "oauth"; readonly access: string }
  | { readonly type: "external" }

export interface IntegrationConnections {
  active(integrationID: string): Promise<IntegrationConnectionInfo | undefined>
  resolve(connection: IntegrationConnectionInfo): Promise<IntegrationCredentialValue | undefined>
}

/** Returns the API key, resolving it per call so reconnecting an integration takes effect immediately. */
export type ApiKeyResolver = () => Promise<string>

/** Builds the API key resolver for a configured credential source. */
export function createApiKeyResolver(
  source: DecisionCredentialSource,
  connections: IntegrationConnections,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ApiKeyResolver {
  if (source.type === "key") {
    const key = source.key
    return async () => key
  }

  const { integrationID } = source
  return async () => {
    const connection = await connections.active(integrationID)
    if (!connection) {
      throw new Error(`integration "${integrationID}" has no active connection; connect it with /connect`)
    }

    const value = await connections.resolve(connection)
    if (value?.type === "key" && value.key.length > 0) return value.key
    if (value?.type === "oauth" && value.access.length > 0) return value.access

    if (value === undefined && connection.type === "env") {
      const key = env[connection.name]?.trim()
      if (key) return key
      throw new Error(`integration "${integrationID}" uses env var ${connection.name}, which is not set`)
    }

    throw new Error(`integration "${integrationID}" has no API key or OAuth token to reuse`)
  }
}

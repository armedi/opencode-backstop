/** The points in a session at which a backstop check can be requested. */
export const PHASES = ["pre-edit", "stuck", "pre-done"] as const
export type Phase = (typeof PHASES)[number]

export type PreEditAction = "proceed" | "plan" | "escalate"
export type StuckAction = "proceed" | "diagnose" | "escalate"
export type PreDoneAction = "proceed" | "review"

/** Maps each phase to the set of actions it permits. */
export interface PhaseActionMap {
  readonly "pre-edit": PreEditAction
  readonly stuck: StuckAction
  readonly "pre-done": PreDoneAction
}

export type Action = PhaseActionMap[Phase]

/** Request passed to the backstop check at a given phase. */
export interface BackstopCheckInput {
  readonly phase: Phase
  readonly request: string
  readonly evidence: string
}

/** Identifies a model by its provider and model IDs. */
export interface ModelRef {
  readonly providerID: string
  readonly id: string
}

/** A named, human-readable feature that contributes to a decision. */
export interface SignalScore {
  readonly name: string
  readonly label: string
  readonly probability: number
}

/** Probability assigned to a candidate action. */
export interface ActionProbability<A extends Action = Action> {
  readonly action: A
  readonly probability: number
}

/** Outcome of a backstop check for a specific phase. */
export interface BackstopDecision<P extends Phase> {
  readonly phase: P
  readonly action: PhaseActionMap[P]
  readonly confidence: number
  readonly reason: string
  readonly signals: readonly SignalScore[]
  readonly probabilities: readonly ActionProbability<PhaseActionMap[P]>[]
  readonly model: string | null
  readonly fallback: boolean
  readonly truncated: boolean
}

/** Discriminated union across all phases so invalid (phase, action) pairs are unrepresentable. */
export type AnyBackstopDecision = {
  [P in Phase]: BackstopDecision<P>
}[Phase]

/** User-facing settings for the System One decision model. */
export interface DecisionModelOptions {
  /** Full System One decision URL, e.g. `https://api.commandcode.ai/provider/v1/systemone`. */
  readonly endpoint: string
  /** Decision model ID sent to the endpoint, e.g. `typesafe/jev`. */
  readonly model: string
  /** Connected OpenCode integration whose credential is reused, e.g. `commandcode`. Exclusive with `apiKey`. */
  readonly integration?: string
  /** API key, usually written as `{env:VAR}` or `{file:path}`. Exclusive with `integration`. */
  readonly apiKey?: string
}

/** User-facing plugin configuration. */
export interface BackstopPluginOptions {
  /** The decision model that `backstop_check` consults. */
  readonly decision: DecisionModelOptions
  /** Session (chat) model patterns that backstop is active for; all models when omitted. */
  readonly activeModels?: readonly string[]
  readonly includeSubagents?: boolean
  readonly skill?: boolean
  readonly autoinvoke?: boolean
  readonly signalThreshold?: number
}

/** Where the decision endpoint's API key comes from. */
export type DecisionCredentialSource =
  | { readonly type: "key"; readonly key: string }
  | { readonly type: "integration"; readonly integrationID: string }

/** Connection settings for a System One decision endpoint. */
export interface DecisionEndpointConfig {
  readonly endpoint: string
  readonly model: string
  readonly credential: DecisionCredentialSource
}

/** Plugin options after defaults have been applied. */
export interface ResolvedPluginOptions {
  readonly decision: DecisionEndpointConfig
  readonly activeModels?: readonly string[]
  readonly includeSubagents: boolean
  readonly skill: boolean
  readonly autoinvoke: boolean
  readonly signalThreshold: number
}

/** Optional usage metrics reported alongside a decision. */
export interface DecisionTelemetry {
  readonly cost?: number
  readonly tokens?: {
    readonly input?: number
    readonly output?: number
  }
}

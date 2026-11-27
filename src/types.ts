/** The points in a session at which a backstop check can be requested. */
export const PHASES = ["pre-edit", "stuck", "pre-done"] as const
export type Phase = (typeof PHASES)[number]

export type PreEditAction = "proceed" | "plan" | "delegate"
export type StuckAction = "proceed" | "plan" | "delegate"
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

/** User-facing plugin configuration. */
export interface BackstopPluginOptions {
  readonly model?: string | ModelRef
  readonly models?: readonly string[]
  readonly includeSubagents?: boolean
  readonly skill?: boolean
  readonly autoinvoke?: boolean
  readonly signalThreshold?: number
}

/** Plugin options after defaults have been applied. */
export interface ResolvedPluginOptions {
  readonly model?: ModelRef
  readonly models?: readonly string[]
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

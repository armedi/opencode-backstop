# opencode-backstop

A single OpenCode V2 server plugin that bundles:

- **`backstop_check`** — a System-1 escalation gate backed by OpenCode's decision model API
  (`ctx.experimental.generate.decisions`, e.g. `opencode/jev-1.13-free`). It asks a fast, cheap
  decision model how much frontier-model involvement a task actually needs.
- **`backstop` skill** — a voluntary loop that tells the agent when to call `backstop_check`, and
  how to escalate to a frontier read-only `oracle` or a frontier `general` agent when the decision
  says so.

The point is to keep routine work fast while making expensive frontier involvement a deliberate,
evidence-based decision instead of a default.

## Install

Add the plugin to `opencode.jsonc`. Plugins live in the `plugins` array.

Published package:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-backstop"]
}
```

Local checkout (a directory path; relative paths resolve from the config file):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["./opencode-backstop"]
}
```

With options (recommended when you want backstop active only for specific models):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-backstop",
      "options": {
        "models": ["*deepseek*"],
        "model": "opencode/jev-1.13-free",
        "skill": true,
        "signalThreshold": 0.5
      }
    }
  ]
}
```

A local directory uses the same object form with `"package": "./opencode-backstop"`.

## Options

| Option             | Type                 | Default                    | Description                                                                                                                                                                                    |
| ------------------ | -------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `models`           | `string[]`           | all models                 | Glob patterns (e.g. `"*deepseek*"`, `"commandcode/deepseek/*"`) or exact `"providerID/modelID"` / `"modelID"` strings (case-insensitive). When set, `session.hook("context")` exposes `backstop_check` and auto-injects the `backstop` skill into `event.system` **only** for matching sessions, stripping `backstop_check` from all other models. |
| `includeSubagents` | `boolean`            | `false`                    | When `models` is set, whether child subagent sessions (`parentID` present) also activate backstop. Keeping this `false` prevents `explore`/`general` subagents on DeepSeek from self-escalating. |
| `model`            | `string \| object`   | auto                       | Decision model as `"providerID/modelID"` (or `{ providerID, id }`). When omitted, OpenCode lists `decision` models and prefers a `jev*` model by ID or family.                                  |
| `skill`            | `boolean`            | `true`                     | Register (and, when `models` is set, auto-inject) the bundled `backstop` skill. Set to `false` to keep only the tool.                                                                          |
| `autoinvoke`       | `boolean`            | `false` with `models`, else `true` | Controls the registered skill's global `autoinvoke` flag. Defaults to `false` when `models` is set so non-matching models pay zero context load while matching sessions get auto-injected via hook. |
| `signalThreshold`  | `number` in `(0, 1]` | `0.5`                      | Minimum predicate probability for a signal to be reported as elevated in the decision `reason`. It does not change the chosen action.                                                          |

Invalid options fail plugin setup with a clear error (for example a malformed model reference or
`signalThreshold` outside `(0, 1]`).

## `backstop_check` tool

### Input

| Field      | Type                                | Required | Description                                             |
| ---------- | ----------------------------------- | -------- | ------------------------------------------------------- |
| `phase`    | `"pre-edit" \| "stuck" \| "pre-done"` | yes      | The judgment point in the session.                      |
| `request`  | `string` (non-empty)                | yes      | What the agent is trying to do, stated as plain facts.  |
| `evidence` | `string` (non-empty)                | yes      | Inspected files, scope, attempts, errors, verification. |

Input is truncated before it reaches the decision model:

- `request`: **8,000 characters**
- `evidence`: **32,000 characters**

Truncation keeps the head and tail of the text with an explicit `[...truncated N chars...]` marker,
so the beginning and the most recent evidence both survive. A decision made on truncated input is
flagged with `truncated: true` in the tool metadata.

### Phase to action

| Phase      | Possible actions                    |
| ---------- | ----------------------------------- |
| `pre-edit` | `proceed` \| `plan` \| `delegate`   |
| `stuck`    | `proceed` \| `plan` \| `delegate`   |
| `pre-done` | `proceed` \| `review`               |

- `proceed` — the cheap model can continue solo.
- `plan` — get a concrete plan from a frontier read-only oracle first.
- `delegate` — hand the implementation to a frontier model.
- `review` — send the diff and verification output to a frontier read-only oracle before finishing.

### Output

The tool returns JSON:

```json
{
  "action": "review",
  "confidence": 0.7,
  "reason": "Recommended review (70% confidence). Elevated signals: verification gap (62%).",
  "signals": { "verification_gap": 0.62 }
}
```

| Field        | Description                                                                                     |
| ------------ | ----------------------------------------------------------------------------------------------- |
| `action`     | The recommended action for the phase.                                                           |
| `confidence` | Model confidence in the chosen action, `0`–`1`.                                                 |
| `reason`     | Human-readable explanation naming the elevated risk signals.                                    |
| `signals`    | Map of signal name to probability. The signals are phase-specific (design/invariant/execution risk, flawed approach/unclear root cause/frontier need, logic risk/verification gap/design drift). |
| `fallback`   | Present and `true` **only** when the check failed open. Omitted for real model decisions.        |

Tool metadata additionally carries `phase`, `model`, `truncated`, the full action `probabilities`,
and `cost`/`tokens` when the decision model reports usage.

**Fail-open vs abort.** If OpenCode has no decision model, model listing fails, decision generation
fails, or the model returns a missing/invalid action, the tool fails open: it returns
`action: "proceed"`, `confidence: 0`, an explanatory reason, and `fallback: true`. The agent keeps
working with its own judgment rather than blocking. An explicit cancellation is different: aborting
the tool call propagates the abort instead of silently failing open, so a cancelled check never turns
into a phantom `proceed`.

## Bundled `backstop` skill

The skill is model-invoked by default (or invoked explicitly, e.g. `@backstop` in a prompt) and is
deliberately voluntary: it does not force a tool call on every edit. It teaches the agent to:

- Explore files, callers, and git context first, so checks and handoffs carry grounded facts.
- Call `backstop_check` **before non-trivial edits**, **after two failed attempts or a contradiction**,
  and **before wrapping up**, skipping only obvious tiny docs/typo edits.
- Escalate according to the decision: read-only `oracle` for `plan` and `review`, frontier `general`
  for `delegate`, and consult the `routing` skill to pick the frontier model.
- Apply a **circuit breaker**: at most one `plan` round and one `review` round per task, then escalate
  once or report the blocker.
- On `fallback: true`, use its own judgment while the circuit breaker still applies.

If a skill named `backstop` already exists in the user's configuration (for example a custom
`SKILL.md`), the plugin leaves it untouched instead of overwriting it. Set `"skill": false` to
disable the bundled skill entirely.

## Development

```sh
bun install --frozen-lockfile

bun run typecheck
bun test

# Live evaluation against the running local OpenCode server
bun run eval:live

# Pin the decision model instead of auto-selecting a jev* model
BACKSTOP_MODEL=opencode/jev-1.13-free bun run eval:live
```

`eval:live` calls the real `buildDecisionRequest` / `synthesizeDecision` pipeline against
`opencode api`'s decision endpoint with 8 calibration cases spanning `pre-edit`, `stuck`, and
`pre-done`. It prints a per-case table (expected vs actual action, confidence, latency, pass/miss),
elevated signals for misses, and a total. It exits `0` only when every case matches its expected
action.

### Manual smoke test

Add the local checkout to a throwaway project's `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/opencode-backstop"]
}
```

Then check that the plugin loaded and the skill registered (run from that project):

```sh
# Plugin is active
opencode api get "/api/plugin?location[directory]=$(pwd)" | grep -o '"id": *"backstop"'

# Bundled skill is listed
opencode api get "/api/skill?location[directory]=$(pwd)" | grep -o '"id": *"backstop"'
```

Verify `backstop_check` is callable end to end:

```sh
opencode run "Call backstop_check once with phase 'pre-edit', request 'fix a one-line typo in README.md line 12', and evidence 'inspected README.md only; 1-line docs edit'. Then repeat its JSON result."
```

The tool output should be a JSON object with `action`, `confidence`, `reason`, and `signals`.

## License

MIT

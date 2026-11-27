---
name: backstop
description: "Voluntary System-1 escalation loop using backstop_check before non-trivial edits, when stuck, or before wrapping up, escalating to oracle or frontier general per routing."
---

# Skill: backstop

Run fast solo by default and call `backstop_check` at judgment points so a cheap decision model flags when frontier `oracle` (read-only) or frontier `general` (execution) is worth waking up. Consult the `routing` skill whenever escalating to select the frontier model.

On `fallback: true`, use your own judgment; the circuit breaker still applies.

1. **Explore first.** Inspect the relevant files, callers, and git context yourself before editing or escalating so every `backstop_check` call and handoff carries grounded facts.

2. **Pre-edit check.** Skip only for obvious single-file typos or docs tweaks under ~20 lines with no behavior or API change; for all other edits, call `backstop_check` with `phase: "pre-edit"`, the `request`, and concise `evidence` (inspected files, scope, invariants, proposed approach). Follow `action`:
   - `proceed`: implement and verify directly.
   - `plan`: invoke read-only `oracle` (frontier model per `routing`) with the request and inspected facts to produce a concrete plan, then implement it yourself.
   - `delegate`: invoke `general` (frontier model per `routing`) with the request and inspected facts to implement and verify the change.

3. **Stuck check.** After two failed attempts or an unexpected failure/contradiction, call `backstop_check` with `phase: "stuck"`, the `request`, and `evidence` (attempt count, approaches tried, exact errors, ruled-out hypotheses). Follow `action`:
   - `proceed`: apply the clear localized next fix. If a second `stuck` check in the same task returns `proceed`, treat it as `plan`.
   - `plan`: invoke `oracle` to diagnose the root cause and prescribe a concrete fix.
   - `delegate`: hand off to frontier `general` with the failure evidence to finish.

4. **Pre-done check.** After your own edits pass local verification (skip when `delegate` already implemented the change), call `backstop_check` with `phase: "pre-done"`, the `request`, and `evidence` (a concise `git diff` summary—not a raw giant diff—files changed, and exact verification commands/output). Follow `action`:
   - `proceed`: present your verified result.
   - `review`: send the actual `git diff` and verification output to `oracle` and address its valid findings before finishing.

5. **Circuit breaker.** Cap frontier consults at one `plan` round and one `review` round per task. If a failure remains unresolved after that, escalate once to `delegate` or report the concrete blocker to the user.

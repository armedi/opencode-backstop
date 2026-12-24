---
name: backstop
description: "Backstop checkpoints: call backstop_check before non-trivial edits, when stuck, and before declaring done."
---

Load the `routing` skill before any backstop subagent dispatch, then dispatch `oracle` and `general` with OpenCode's `subagent` tool so your configured models and agents apply; it reports back when the child goes idle. In an ACP agent, `backstop_check` and `subagent` live in OpenCode's `opencode` MCP namespace under the qualified names your harness shows, and may load only on search: search for `subagent` by name until it is in your tool list.

At each checkpoint, call `backstop_check`:

1. **Pre-edit** (`phase: "pre-edit"`), once scope is clear, before designing. Skip only typo or docs fixes under ~20 lines with no behavior or API change. Evidence: files and callers in scope, invariants at risk, open questions.
   - `plan`: consult `oracle` for a concrete plan, then implement it yourself.
   - `escalate`: dispatch `general` to implement and verify; skip `pre-done`.
2. **Stuck** (`phase: "stuck"`), after two failed attempts or an unexpected failure or contradiction. Evidence: attempt count, approaches tried, exact errors.
   - `proceed` a second time in the same task: treat it as `diagnose`.
   - `diagnose`: consult `oracle` for root-cause diagnosis and fix, then apply it yourself.
   - `escalate`: dispatch `general` with the failure evidence to finish; skip `pre-done`.
3. **Pre-done** (`phase: "pre-done"`), once your own edits pass local verification. Evidence: the task's commit range, a `git diff --stat`-sized summary, exact verification commands and output.
   - `review`: send `oracle` the full `git log -p` of the task's commits and the verification output. Done when every finding is fixed or rebutted with a reason and verification is re-run; then finish without another check.

## Rules

- **Frontier briefs.** Send `oracle` and `general` the problem and settled constraints; leave the approach and diagnosis to them.
- **Commits.** Commit each locally verified step. The message body is the design rationale, rejected alternatives included, that a cold reviewer needs. Pass this rule on when you `escalate`.
- **Circuit breaker.** One consult round (`plan` or `diagnose`) and one `review` round per task. Once a round is spent, its next trigger becomes one `escalate`; if that fails too, report the concrete blocker to the user.
- **Fallback.** An action you choose after `fallback: true` spends rounds like the check's own.

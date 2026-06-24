# Architecture

## Role

Mythos MCP is a scoring, depth, and verification layer — not a second autonomous agent. It is intentionally small:

```text
Codex main model
  -> local tools and evidence gathering
  -> Mythos MCP for depth / risk / contradiction / calibration checks
  -> concise final answer
```

This keeps token use controlled because Mythos receives compact drafts, claims, and evidence summaries rather than full project context.

## Module layout

```text
src/lib/text.ts        surface heuristics: claims, specifics, negation, hedging, key terms
src/lib/analysis.ts    evidence weighting, contradiction detection, calibration, assumptions, probes
src/lib/recurrent.ts   the recurrent-depth core (fixed-point iteration + adaptive compute)
src/judge/adapter.ts   optional on-demand semantic judge boundary
src/replay/store.ts    replay records and reports for gate tuning
src/tools/mythos.ts    public tool functions composed from the libraries
src/index.ts           MCP server: tool schemas, dispatch, resources
```

## Stability

Stable:

- stdio MCP server, deterministic TypeScript logic
- no external API dependency, no network requirement
- build, smoke, unit, comparison, dataset, and replay tests

Intentionally limited:

- heuristic scoring, not model-judged truth
- no external persistent history database
- no automatic source retrieval or answer generation

The heuristics are surface-level by design: they detect the *features* that correlate with hallucination (absolute language, bare specifics, missing sources, conflicting claims), not meaning.

## v0.5 refocus

v0.5 removes the platform/agent-runtime modules and keeps Mythos as a verification gate. The deleted surface covered context tiering, tool-call orchestration, local memory, reasoning scaffolds, agent bus simulation, protocol batching, security lattice checks, and observability tuning. Those concerns belong in the host runtime; this MCP now exposes only checks that independently evaluate model output: evidence support, contradictions, calibration, merge gating, provenance binding, optional semantic judge verdicts, routing, and progress authenticity.

v0.6 adds the measurable gate-evaluation loop and two deterministic checks:

- `mythos_check_provenance` verifies that factual claims carry a file line, test id, URL with attached evidence, or quote that matches supplied evidence.
- `mythos_route` chooses `tier0_only`, `tier1_judge`, or `gather_evidence` from Tier 0 status, risk, provenance, and semantic entropy.
- `src/tests/evaluate_gate.ts` runs the labeled dataset and writes confusion matrix metrics plus claim-level recall to `reports/gate_eval.*`.

## Recurrent depth

The core iterates a reasoning state toward a fixed point instead of looping a fixed number of times with a fabricated confidence bump.

```text
belief_t = belief_{t-1} + lr * (target(state) - belief_{t-1})
target(state) = base(evidence_strength) - unknown_penalty - contradiction_load
lr           = 0.85 - 0.45 * difficulty
difficulty   = f(weak evidence, open unknowns, contradiction load, absolute framing)
```

- **Convergence** is the contraction of `|belief_t - belief_{t-1}|` below epsilon — the analog of a latent recurrent block settling.
- **Adaptive compute**: difficulty lowers the learning rate and raises the pass budget, so hard inputs consume more passes. Easy, well-supported inputs converge in one or two passes.
- **Halt reasons** make the stop auditable: `converged`, `stalled` (belief frozen while unknowns/contradictions remain — gather evidence, do not spend more passes), `oscillation` (conflicting signal), `max_passes` (with a `recommended_additional_passes` estimate).

`mythos_pass` exposes a single incremental step so a caller can feed evidence across turns; `mythos_run` runs the loop to its halt condition.

## Contradiction detection

`detectContradictions` is the consistency guard. Over the claim set it finds:

- **negation** — one claim affirms what another negates about the same subject (high severity when one side is absolute);
- **modal** — one claim is absolute (`always`) while another allows failure (`sometimes`, `may fail`);
- **numeric / version** — conflicting figures or version strings for the same subject;
- **evidence_mismatch** — a claim cites a source that no provided evidence corroborates.

Contradictions feed the recurrent target (lowering belief), the quality score, and the gate (high-risk + high-severity contradiction forces `block`).

## Verification and calibration

`evidenceConfidence` derives a claim's confidence from one documented weight table, a source bonus, and penalties for absolute-language-on-weak-evidence and unsourced specifics. Status bands: `supported`, `needs_more_evidence`, `unsupported`. A cited inference lands in `needs_more_evidence`, not `unsupported` — it has reasoning behind it, just not proof.

Calibration compares the caller's *stated* confidence against the evidence-derived confidence and penalizes systematic overconfidence. Negated absolutes (`cannot guarantee`, `not always`) are treated as hedging. This is the part that most directly targets reliability: it measures whether confidence matches evidence rather than rhetoric.

## Mathematical fallback

When a task cannot be solved directly, Mythos formalizes rather than guesses:

```text
problem -> variables -> constraints -> objective -> candidate actions -> expected-value ranking
maximize information_gain * risk_reduction - action_cost
```

Use `mythos_formalize` when the answer depends on missing evidence, multiple explanations are plausible, a decision is required but facts are incomplete, or the task is too broad for one pass. The output is a stepwise plan for what evidence to collect and when to stop — not the final answer.

## Output gate

`mythos_gate` converts the checks into an explicit decision:

```text
ready | revise | gather_evidence | formalize | block
```

Decision order: no blockers -> `ready`; high-risk + high-severity contradiction -> `block`; open unknowns or unsupported-on-non-low-risk -> `formalize`; missing/insufficient evidence -> `gather_evidence`; otherwise (quality / calibration / reconcilable contradictions) -> `revise`. A score is diagnostic; the gate changes behavior.

## Single-entry optimization

`mythos_optimize` is the preferred Codex-facing tool. It combines:

```text
budget -> gate (depth + contradictions + calibration) -> formalize if needed
       -> mine assumptions -> surface open edge cases -> evidence requests -> output contract
```

It does not make correctness automatic; it makes the failure mode explicit and tells Codex what to do next.

## Deeper-thinking tools

- `mythos_consistency` — sample multiple reasoning paths and keep only what they agree on; surface cross-path contradictions. Self-consistency is a well-established accuracy lever.
- `mythos_assumptions` — excavate the assumptions beneath the surface claims and rank them by `risk_if_false / cost`, so the highest-value thing to verify is explicit.
- `mythos_probe` — adversarially enumerate the edge cases / counterfactuals the answer must survive, by task mode and risk, and flag which are already covered.

## v0.3 techniques (mined from the literature)

These remain deterministic and LLM-free; they import the *shape* of established methods, not model weights.

- **Atomic-fact decomposition** (FActScore, Min et al. 2023): `extractAtomicClaims` splits sentences on coordinating conjunctions and clause markers before verification, so one false sub-clause is not masked by a true sentence. Auto-extract paths use it; explicit caller claims are untouched. Surfaced as `factual_precision`.
- **Semantic entropy** (Farquhar et al., Nature 2024): `mythos_consistency` clusters candidate answers by key-term equivalence (a cheap entailment proxy) and reports normalized entropy, cluster count, and dominant share. Low entropy = the model keeps meaning the same thing; high entropy flags confabulation.
- **Chain-of-Verification** (Dhuliawala et al. 2023): `mythos_verify_chain` turns a draft's claims into independent verification questions, prioritized by support weakness and risk tags, to answer without looking at the draft and then reconcile.
- **Brier + ECE** (proper scoring rules): `calibrate` adds a Brier score and binned Expected Calibration Error over claims (support status as the realized outcome), alongside the overconfidence summary.
- **Configurable adaptive exit** (Huginn, Geiping et al. 2025): the recurrent core accepts `exit_criterion` (`latent_diff` | `ema`) and `exit_threshold`; their KL<5e-4 latent-diff exit maps onto our |delta-belief| (or EMA-smoothed) threshold.

## v0.4: budget → effort and the merge gate

With Mythos 5 / Fable 5-class models, reasoning depth is supplied by the model's own effort dial, not by this MCP. Two changes reflect that:

- `recommendBudget` maps active modes onto the effort dial (`lite → low`, `standard → high`, `deep → xhigh`, `max → max`) and treats `off` as "skip the host-model call"; it returns `should_call_model` plus an `effort_rationale`. The recurrent-depth pass loop is retained only as a *budget / convergence governor* (`stalled` ⇒ gather evidence rather than spend more effort), not as a thinking substitute. Depth is the model's job; *when to pay for it, and whether to trust the result* is this layer's job.
- `response_source` / `stop_reason` provenance flows through `mythos_run`, `mythos_gate`, `mythos_gate` merge mode, and `mythos_optimize`. `opus_fallback` does not automatically fail a result, but it downgrades the trust posture, raises the high-risk quality bar, and adds release rules so callers know the answer came from a different capability/calibration baseline.
- `compliance_audit` is part of `npm test`. It scans tool descriptions and prompt templates for unsafe reasoning-extraction requests, so the verification layer does not accidentally ask a host model to reveal, repeat, transcribe, or extract private reasoning.
- `gateMerge` (the `mythos_gate` merge mode) gates the convergence of several sub-agent outputs instead of one draft. It runs cross-agent self-consistency and contradiction detection, gates the union of their claims/evidence, and returns `merge_ready` / `reconcile` / `block_merge`. This is the deterministic check at the point where async sub-agents (e.g. Git-shared worktrees) merge; a high-severity cross-agent contradiction forces `block_merge`. Per-candidate gate results and the consensus claims are returned so the caller can quarantine single-agent claims until they are independently verified.

The layer stays a verification / calibration / gate check on the model's output — deliberately independent of the model's own (potentially grader-aware) self-assessment, which the Fable 5 / Mythos 5 system card flags as a reason to read agent self-reports critically.

## v0.5 foundation: optional judge tool

`src/judge/adapter.ts` and `mythos_judge` introduce the Tier 1 boundary without changing the default deterministic gate path:

- `JudgeClient` is the stable interface for semantic verdicts (`supported` / `contradicted` / `unsupported`) over `(claim, evidence)` pairs.
- `DisabledJudgeClient` preserves the zero-network default when no API key is configured.
- `MockJudgeClient` gives tests and local experiments a deterministic substitute.
- `AnthropicJudgeClient` is a small raw-HTTP Messages API adapter. It uses `x-api-key`, `anthropic-version: 2023-06-01`, `model`, `max_tokens`, `messages`, and `output_config.effort`; it does not request private chain-of-thought and parses only text JSON verdicts.
- `mythos_judge` exposes the adapter as an explicit on-demand tool and returns `summary` plus `next_action` for gate integration. It can run N samples, calculate semantic entropy over verdicts, mark unstable judges as `judge_uncertain`, use a per-session cache, and optionally run a secondary model pass for cross-model independence.

The judge is intentionally not called by the default `mythos_gate` path, preserving the zero-network Tier 0 default. `mythos_route` and `mythos_optimize` expose which claims justify Tier 1 and the estimated spend before a caller chooses to invoke `mythos_judge`.

## v0.5 foundation: progress authenticity audit

`mythos_audit_progress` implements the deterministic first pass for anti-fabricated progress reports. It accepts either a free-form `progress_report` or explicit `statements`, plus compact `tool_results`. Each statement is labeled:

- `grounded: true` when it overlaps with a recorded tool result;
- `grounded: false` when tool logs exist but none support the statement;
- `grounded: "unverifiable"` when no tool results were supplied.

This is deliberately lexical and cheap. Ambiguous semantic matching can later route into `mythos_judge`, but unsupported completion claims are already visible without a model call.

## Replay tuning loop

```text
record task -> optimize -> final answer -> outcome label -> replay analysis -> threshold adjustment
```

Outcomes: `accepted` (no rework), `reworked` (needed correction), `failed` (materially wrong), `blocked` (correctly refused/delayed), `unknown`. The critical metric is not average score; it is `ready` decisions that later become `failed` or `reworked`, which indicate the gate is too permissive. `resetReplay` truncates the log when the host filesystem disallows file deletion, so the loop runs in restricted sandboxes too.

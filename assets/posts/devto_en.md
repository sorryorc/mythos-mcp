---
title: "Mythos Reasoning MCP — a deterministic verification gate for Codex / Claude Code"
published: false
description: "An open-source MCP server that independently checks a model's output against evidence, contradictions, calibration, and provenance — zero LLM and zero network on the default path."
tags: mcp, ai, opensource, codex
cover_image: ./assets/promo/twitter_card_before_after.jpg
canonical_url:
---

> **TL;DR** — Modern reasoning models grade themselves. That's exactly what should not be trusted blindly. **Mythos Reasoning MCP** is a small, deterministic MCP server that takes the model's draft and runs it through 19 verification tools — claim verification, contradiction detection, calibration (Brier + ECE), semantic entropy, provenance binding, optional Tier 1 semantic judge — and returns a single gate decision: `ready | revise | gather_evidence | formalize | block`. Default path is **zero LLM, zero network**.
>
> **Repo:** `https://github.com/<your-org>/mythos-mcp`

---

## 1. The problem: self-graded answers ship anyway

The dominant agentic loop today is:

```text
model -> answer -> ship
              \__ self-graded, often optimistic
```

Reasoning models are increasingly good at *appearing* confident. The trap is well-documented: a model's own assessment of its own answer correlates poorly with whether the answer is actually true, especially when the model has been trained against a grader. In production, the failure mode is silent: an unsupported claim with a confident tone, or two claims that contradict each other, gets through review.

What we want is a check that **does not depend on the model that produced the answer**:

```text
model -> answer -> independent verifier -> ready / revise / gather / block
```

Mythos MCP is that independent verifier, packaged as a single MCP server.

## 2. What Mythos actually does

Nineteen tools, one server, one workflow:

```text
plan -> recurrent depth (to convergence) -> verify + calibrate
     -> detect contradictions -> critique + probe -> gate -> verified coda
```

The interesting parts:

- **Recurrent depth.** Instead of a fixed loop with a fabricated confidence bump per pass, the reasoning state relaxes toward a fixed point: `belief_t = belief_{t-1} + lr * (target(state) - belief_{t-1})`. Iteration halts on convergence, oscillation, or stall — and the stop reason is auditable.
- **Atomic-fact verification.** Sentences are split into atomic claims so one false sub-clause is not masked by a true sentence (`factual_precision`).
- **Contradiction detection.** Negation, modal (`always` vs `sometimes`), numeric/version, and claim-vs-evidence mismatches feed both the gate and the depth target.
- **Calibration.** Each claim's stated confidence is compared against its evidence-derived confidence, with Brier score and Expected Calibration Error reported.
- **Semantic entropy.** `mythos_consistency` clusters candidate answers by meaning and reports normalized entropy — a much stronger confabulation signal than lexical overlap.
- **Chain-of-Verification.** `mythos_verify_chain` generates independent verification questions per claim before the answer is finalized.
- **Provenance binding.** `mythos_check_provenance` flags claims that do not carry a verifiable pointer (`file_line`, `test_id`, `url`, or `quote`).
- **Routing.** `mythos_route` decides which claims stay on Tier 0 (local heuristics), which need Tier 1 semantic judging, and which need more evidence — with a projected cost ceiling.
- **Optional Tier 1 judge.** `mythos_judge` runs a fresh-context semantic judge with multi-sample self-checks and semantic-entropy stability. Disabled by default; enabled with `ANTHROPIC_API_KEY` or `MYTHOS_JUDGE_PROVIDER=mock`.
- **Progress audit.** `mythos_audit_progress` compares a model's "what I did" statements against actual tool-result logs and flags floating claims.

Everything Tier 0 returns is auditable, deterministic, and runs locally with no network.

## 3. Why this is a verification layer, not another model

A few principles worth being explicit about:

1. **Heuristic features, not meaning.** Mythos detects features that *correlate with* hallucination — absolute language, bare specifics, unsourced claims, mutually inconsistent claims — not semantic truth. That is a deliberate choice; surface features are cheap and unfoolable by prompt tricks.
2. **Zero network on the default path.** Tier 0 does not call out. Ever. The optional Tier 1 judge is a separate explicit tool. This is a contract, not a heuristic.
3. **No private chain-of-thought.** The MCP never asks the host model to reveal, repeat, transcribe, or extract its private reasoning. A compliance audit (`npm run compliance`) scans tool descriptions and prompt templates for this.
4. **Measurable.** `npm run eval:gate` evaluates a labeled dataset and writes precision / recall / false-block rate / F1 / claim-level recall to `reports/gate_eval.*`. Gate quality is a number, not a vibe.

## 4. 60-second quick start

```bash
git clone https://github.com/<your-org>/mythos-mcp.git
cd mythos-mcp
npm install
npm run build
npm test
```

Wire it into Codex (or any MCP client):

```toml
[mcp_servers.mythos_reasoning]
command = "node"
args = ["<absolute path to>/mythos-mcp/dist/index.js"]
cwd    = "<absolute path to>/mythos-mcp"
enabled = true
startup_timeout_sec = 20
tool_timeout_sec    = 120
```

Then call `mythos_optimize` with a task + draft + compact claims/evidence, and follow the returned decision.

## 5. When to use which mode

```text
off       casual / creative / no factual stakes
lite      short answers with 1–3 claims
standard  coding, debugging, docs, current info, architecture decisions
deep      security, credentials, payments, destructive operations, legal/medical/financial risk
max       highest-capability sensitive tasks after the deterministic gate justifies the spend
```

The budget tool maps active modes onto the host model's effort dial and tells you when *not* to spend.

## 6. What it does not do

- It does not retrieve sources or run tests for you — supply the evidence summaries.
- It does not score truth — it surfaces evidence gaps, contradictions, and overconfidence.
- It does not replace your own review. It makes the failure mode explicit before review.

## 7. References

The deterministic heuristics are inspired by — not implementations of — these works:

- Geiping et al., *Scaling up Test-Time Compute with Latent Reasoning: A Recurrent Depth Approach* (arXiv:2502.05171, 2025).
- Dhuliawala et al., *Chain-of-Verification Reduces Hallucination in Large Language Models* (arXiv:2309.11495, 2023).
- Farquhar, Kossen, Kuhn & Gal, *Detecting hallucinations in large language models using semantic entropy*, Nature 630 (2024).
- Min et al., *FActScore: Fine-grained Atomic Evaluation of Factual Precision in Long Form Text Generation* (EMNLP 2023).
- Wang et al., *Self-Consistency Improves Chain-of-Thought Reasoning in Language Models* (arXiv:2203.11171, 2022).

---

**License:** MIT. Contributions welcome — see `CONTRIBUTING.md`. If you find a case where Tier 0 reports `ready` but the answer turns out wrong, please open an issue with the payload — that is the single most valuable signal for tuning the gate.

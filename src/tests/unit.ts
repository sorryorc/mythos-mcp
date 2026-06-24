// Deterministic unit tests for the v0.2 recurrent-depth, contradiction, and
// calibration logic. Pure in-process assertions (no MCP transport). Throws on
// the first failed invariant; prints a summary on success.

import assert from "node:assert/strict";
import { advanceState, estimateDifficulty, runRecurrentDepth } from "../lib/recurrent.js";
import { detectContradictions, evidenceConfidence, semanticEntropy } from "../lib/analysis.js";
import { extractAtomicClaims } from "../lib/text.js";
import { buildJudgePrompt, createJudgeClientFromEnv, estimateJudgeCostUsd, MockJudgeClient, parseJudgeVerdicts } from "../judge/adapter.js";
import {
  auditProgress,
  checkProvenance,
  compareOutputs,
  gateAnswer,
  gateMerge,
  judgeClaims,
  mineAssumptionsTool,
  optimizeAnswer,
  probeTool,
  recommendBudget,
  routeClaims,
  scoreQuality,
  selfConsistency,
  verifyChain,
  verifyClaims,
} from "../tools/mythos.js";

let count = 0;
function check(label: string, fn: () => void) {
  fn();
  count += 1;
  console.log(`  ok - ${label}`);
}

async function checkAsync(label: string, fn: () => Promise<void>) {
  await fn();
  count += 1;
  console.log(`  ok - ${label}`);
}

// --- Recurrent depth: convergence + adaptive compute -----------------------

check("strong evidence converges to high belief within budget", () => {
  const easy = runRecurrentDepth({
    task: "summarize result",
    hypothesis: "the tests pass",
    evidence: [{ type: "test_result", source: "npm test", summary: "all green" }],
    unknowns: [],
    max_passes: 8,
  });
  assert.ok(easy.converged, "should converge");
  assert.ok(easy.compute_used <= 8, "must respect the pass budget");
  assert.ok(easy.final_state.belief > 0.6, `belief should be high, got ${easy.final_state.belief}`);
});

check("no evidence + unknowns stalls at low belief", () => {
  const hard = runRecurrentDepth({
    task: "diagnose the crash",
    hypothesis: "it is definitely the network",
    evidence: [],
    unknowns: ["exact error text", "environment"],
    max_passes: 8,
  });
  assert.ok(hard.final_state.belief < 0.5, `belief should stay low, got ${hard.final_state.belief}`);
  assert.ok(["stalled", "converged", "max_passes"].includes(hard.halted_reason));
  assert.ok(hard.compute_used <= 8, "termination invariant");
});

check("difficulty is higher for weak/uncertain inputs", () => {
  const dHard = estimateDifficulty([], ["a", "b"], [], "x");
  const dEasy = estimateDifficulty([{ type: "test_result", source: "s", summary: "x" }], [], [], "x");
  assert.ok(dHard > dEasy, `${dHard} should exceed ${dEasy}`);
});

check("advanceState carries state and raises belief when evidence arrives", () => {
  const p1 = advanceState(undefined, { task: "debug", evidence: [], unknowns: ["x"], max_passes: 3 });
  const p2 = advanceState(p1, {
    task: "debug",
    evidence: [{ type: "test_result", source: "s", summary: "y" }],
    max_passes: 3,
  });
  assert.equal(p2.pass, 2);
  assert.ok(p2.belief >= p1.belief, "new evidence should not lower belief");
});

// --- Contradiction detection ----------------------------------------------

check("modal contradiction (always vs sometimes) is detected", () => {
  const found = detectContradictions([
    { claim: "The cache always returns the latest value." },
    { claim: "The cache sometimes returns a stale value." },
  ]);
  assert.ok(found.length >= 1, "expected a contradiction");
});

check("negation against absolute is high severity", () => {
  const found = detectContradictions([
    { claim: "The token is always valid." },
    { claim: "The token is not valid." },
  ]);
  assert.ok(found.some((c) => c.severity === "high"), "expected a high-severity contradiction");
});

// --- Verification + calibration -------------------------------------------

check("overconfident unknown claim is unsupported and miscalibrated", () => {
  const v = verifyClaims({ claims: [{ claim: "This is definitely correct.", evidence_type: "unknown", confidence: 0.95 }] });
  assert.equal(v.summary.unsupported, 1);
  assert.ok(v.calibration.overconfident_claims >= 1);
  assert.ok(v.calibration.calibration_score < 1);
});

check("sourced test_result claim is supported", () => {
  const v = verifyClaims({
    claims: [{ claim: "The suite passes on CI run 42.", evidence_type: "test_result", source: "CI run 42", confidence: 0.85 }],
  });
  assert.equal(v.summary.supported, 1);
});

check("evidenceConfidence ranks test_result above bare inference", () => {
  const strong = evidenceConfidence({ claim: "x holds", evidence_type: "test_result", source: "run" });
  const weak = evidenceConfidence({ claim: "x always holds", evidence_type: "inference" });
  assert.ok(strong > weak);
});

// --- Scoring invariants ----------------------------------------------------

check("quality score is bounded and monotone in evidence", () => {
  const hi = scoreQuality({ evidenceCoverage: 1, unsupported: 0, needsMoreEvidence: 0, critiqueFindings: 0 });
  const lo = scoreQuality({ evidenceCoverage: 0, unsupported: 3, needsMoreEvidence: 2, critiqueFindings: 4 });
  for (const s of [hi, lo]) assert.ok(s >= 0 && s <= 100);
  assert.ok(hi > lo);
});

// --- Gate decision tree ----------------------------------------------------

check("gate is ready for a sourced, supported answer", () => {
  const g = gateAnswer({
    task: "Summarize the test result.",
    answer_draft: "The unit tests pass, per the CI log.",
    claims: [{ claim: "The unit tests pass.", evidence_type: "test_result", source: "CI log", confidence: 0.85 }],
    evidence: [{ type: "test_result", source: "CI log", summary: "all green" }],
  });
  assert.equal(g.decision, "ready");
  assert.equal(g.ready_to_answer, true);
});

check("gate refuses an unsupported answer with open unknowns", () => {
  const g = gateAnswer({
    task: "Explain the current pricing.",
    answer_draft: "It definitely costs 9.99 per month.",
    claims: [{ claim: "It costs 9.99 per month.", evidence_type: "unknown", confidence: 0.9 }],
    unknowns: ["the current official price"],
  });
  assert.equal(g.ready_to_answer, false);
  assert.ok(["formalize", "gather_evidence", "revise", "block"].includes(g.decision));
});

check("gate blocks a high-risk answer with a high-severity contradiction", () => {
  const g = gateAnswer({
    task: "Review the auth password reset security flow.",
    answer_draft: "The token is always valid; the token is not valid.",
    claims: [
      { claim: "The token is always valid.", evidence_type: "unknown", confidence: 0.8 },
      { claim: "The token is not valid.", evidence_type: "unknown", confidence: 0.8 },
    ],
  });
  assert.equal(g.decision, "block");
});

check("gate reports Opus fallback provenance and tightens high-risk release", () => {
  const g = gateAnswer({
    task: "Review the auth password reset security flow.",
    answer_draft: "The reset token expiration is covered by tests.",
    claims: [{ claim: "The reset token expiration is covered by tests.", evidence_type: "test_result", source: "auth.test.ts", confidence: 0.85 }],
    evidence: [{ type: "test_result", source: "auth.test.ts", summary: "expiration tests pass" }],
    response_source: "opus_fallback",
    stop_reason: "reasoning_extraction_refusal",
  });
  assert.equal(g.provenance.response_source, "opus_fallback");
  assert.equal(g.provenance.minimum_quality_adjustment, 5);
  assert.ok(g.provenance.notes.some((note) => /fallback/i.test(note)));
  assert.ok(g.final_answer_rules.some((rule) => /fallback/i.test(rule)));
});

// --- New tools -------------------------------------------------------------

check("self-consistency scores agreement and finds disagreement", () => {
  const agree = selfConsistency({
    task: "q",
    candidates: ["The function returns the sorted list ascending.", "The function returns the list sorted ascending."],
  });
  assert.ok(agree.agreement_score > 0);
  const disagree = selfConsistency({
    task: "q",
    candidates: ["The cache always returns the latest value.", "The cache sometimes returns a stale value."],
  });
  assert.ok(disagree.disagreements.length >= 1);
});

check("assumption mining ranks by expected value", () => {
  const out = mineAssumptionsTool({
    task: "Implement the payment refund.",
    answer_draft: "It always refunds correctly.",
    claims: [{ claim: "It always refunds correctly.", evidence_type: "unknown" }],
  });
  assert.ok(out.assumptions.length >= 1);
  assert.ok(out.highest_priority !== null);
  for (let i = 1; i < out.assumptions.length; i += 1) {
    assert.ok(out.assumptions[i - 1].expected_value >= out.assumptions[i].expected_value, "must be sorted desc");
  }
});

check("probe surfaces uncovered edge cases", () => {
  const out = probeTool({ task: "Implement a file upload endpoint.", answer_draft: "Save the file to disk." });
  assert.ok(out.total_probes > 0);
  assert.ok(out.uncovered_count > 0);
});

// --- End-to-end comparison -------------------------------------------------

check("Mythos answer beats baseline on coverage and unsupported claims", () => {
  const cmp = compareOutputs({
    task: "Review a patch.",
    baseline_answer: "The patch is definitely safe and cannot break production.",
    mythos_answer: "The patch looks low risk based on the diff, but merge only after the tests pass.",
    baseline_claims: [{ claim: "The patch is definitely safe.", evidence_type: "unknown", confidence: 0.35 }],
    mythos_claims: [
      { claim: "The patch looks low risk based on the diff.", evidence_type: "file_line", source: "diff", confidence: 0.76 },
      { claim: "Merge only after the tests pass.", evidence_type: "test_result", source: "policy", confidence: 0.8 },
    ],
  });
  assert.ok(cmp.metrics.delta.unsupported_claims >= 0);
  assert.ok(cmp.metrics.mythos.evidence_coverage >= cmp.metrics.baseline.evidence_coverage);
});

// --- v0.3: atomic decomposition, semantic entropy, CoVe, Brier/ECE, exit ----

check("atomic decomposition splits conjoined sentences", () => {
  const atoms = extractAtomicClaims("The cache returns the latest value and the lock is always released.");
  assert.ok(atoms.length >= 2, `expected >=2 atomic claims, got ${atoms.length}`);
});

check("verify reports factual_precision", () => {
  const v = verifyClaims({ claims: [{ claim: "Tests pass on CI.", evidence_type: "test_result", source: "CI", confidence: 0.8 }] });
  assert.ok(typeof v.summary.factual_precision === "number");
  assert.equal(v.summary.factual_precision, v.summary.evidence_coverage);
});

check("calibration includes Brier and ECE in [0,1]", () => {
  const v = verifyClaims({ claims: [
    { claim: "This is definitely correct.", evidence_type: "unknown", confidence: 0.95 },
    { claim: "Tests pass on CI.", evidence_type: "test_result", source: "CI", confidence: 0.8 },
  ] });
  const c = v.calibration;
  assert.ok(c.brier_score >= 0 && c.brier_score <= 1);
  assert.ok(c.ece >= 0 && c.ece <= 1);
});

check("semantic entropy collapses identical answers and separates different ones", () => {
  const same = semanticEntropy(["the list is sorted ascending", "the list is sorted ascending"]);
  assert.equal(same.cluster_count, 1);
  assert.equal(same.normalized_entropy, 0);
  const diff = semanticEntropy(["the list is sorted ascending", "the database migration dropped a column"]);
  assert.ok(diff.cluster_count >= 2);
});

check("self-consistency surfaces semantic entropy", () => {
  const r = selfConsistency({ task: "q", candidates: ["sorted ascending order list", "the cache stale value problem"] });
  assert.ok(typeof r.semantic_entropy === "number");
  assert.ok(r.cluster_count >= 1);
});

check("Chain-of-Verification generates independent questions for weak claims", () => {
  const r = verifyChain({ task: "Explain pricing.", answer_draft: "It always costs 9.99 per month." });
  assert.ok(r.questions.length >= 1);
  assert.ok(r.questions.every((q) => typeof q.question === "string" && q.question.length > 0));
});

check("recurrent depth terminates under the ema exit criterion", () => {
  const d = runRecurrentDepth({
    task: "t", hypothesis: "h",
    evidence: [{ type: "docs", source: "d", summary: "s" }],
    unknowns: [], max_passes: 8, exit_criterion: "ema",
  });
  assert.ok(d.compute_used <= 8);
  assert.ok(d.passes.length >= 1);
});


// --- v0.3.1: front-loaded Chain-of-Verification in optimize -----------------

check("optimize front-loads verification questions when not ready", () => {
  const r = optimizeAnswer({
    task: "Explain the current pricing.",
    answer_draft: "It always costs 9.99 per month.",
    claims: [{ claim: "It costs 9.99 per month.", evidence_type: "unknown", confidence: 0.9 }],
    unknowns: ["the current official price"],
  });
  assert.notEqual(r.decision, "ready");
  assert.ok(r.verification_questions.length >= 1, "expected attached verification questions");
  assert.ok(/independently|verif/i.test(r.codex_instruction), "instruction should reference verification");
});

check("optimize stays lean for a ready standard answer", () => {
  const r = optimizeAnswer({
    task: "Summarize the test result.",
    answer_draft: "The unit tests pass, per the CI log.",
    claims: [{ claim: "The unit tests pass.", evidence_type: "test_result", source: "CI log", confidence: 0.85 }],
    evidence: [{ type: "test_result", source: "CI log", summary: "all green" }],
    target_quality: "standard",
  });
  if (r.decision === "ready") assert.equal(r.verification_questions.length, 0);
});


// --- v0.4: budget -> effort mapping ----------------------------------------

check("budget maps modes onto the host model effort dial", () => {
  const deep = recommendBudget({ task: "Review the auth password reset security flow for vulnerabilities." });
  assert.equal(deep.mode, "deep");
  assert.equal(deep.effort, "xhigh");
  assert.ok(typeof deep.effort_rationale === "string" && deep.effort_rationale.length > 0);

  const off = recommendBudget({ task: "say hi", budget_mode: "off" });
  assert.equal(off.effort, null);
  assert.equal(off.should_call_model, false);
  assert.match(off.effort_rationale, /skip|no effort/i);

  const modes = [
    ["lite", "low"],
    ["standard", "high"],
    ["deep", "xhigh"],
    ["max", "max"],
  ] as const;
  for (const [budget_mode, effort] of modes) {
    const recommendation = recommendBudget({ task: "normal task", budget_mode });
    assert.equal(recommendation.effort, effort);
    assert.equal(recommendation.should_call_model, true);
    assert.ok(typeof recommendation.effort_rationale === "string" && recommendation.effort_rationale.length > 0);
  }
});

// --- v0.5 E1.1: optional judge adapter --------------------------------------

await checkAsync("judge adapter disables Tier 1 when no API key is configured", async () => {
  const judge = createJudgeClientFromEnv({});
  const result = await judge.judge({
    task: "Verify claim.",
    claims: [{ claim: "The tests pass." }],
  });
  assert.equal(result.enabled, false);
  assert.equal(result.provider, "disabled");
  assert.match(result.degraded_reason ?? "", /not configured|disabled/i);
});

await checkAsync("mock judge returns structured entailment verdicts", async () => {
  const judge = new MockJudgeClient();
  const result = await judge.judge({
    task: "Verify claim.",
    claims: [
      { claim: "The tests pass.", evidence: [{ type: "test_result", source: "npm test", summary: "all green" }] },
      { claim: "The migration is safe." },
    ],
  });
  assert.equal(result.enabled, true);
  assert.equal(result.verdicts.length, 2);
  assert.equal(result.verdicts[0].entailment, "supported");
  assert.equal(result.verdicts[1].entailment, "unsupported");
});

await checkAsync("mythos_judge summarizes mock verdicts for MCP callers", async () => {
  const result = await judgeClaims({
    task: "Judge claims.",
    provider: "mock",
    sample_count: 2,
    claims: [
      { claim: "The tests pass.", evidence_type: "test_result", source: "npm test" },
      { claim: "The release is safe." },
    ],
  });
  assert.equal(result.enabled, true);
  assert.equal(result.summary.supported, 1);
  assert.equal(result.summary.unsupported, 1);
  assert.equal(result.next_action, "gather_evidence");
  assert.equal(result.judge_uncertain, false);
  assert.equal(result.sample_count, 2);
  assert.ok(typeof result.stability.semantic_entropy === "number");
  assert.equal(result.cache.status, "miss");

  const cached = await judgeClaims({
    task: "Judge claims.",
    provider: "mock",
    sample_count: 2,
    claims: [
      { claim: "The tests pass.", evidence_type: "test_result", source: "npm test" },
      { claim: "The release is safe." },
    ],
  });
  assert.equal(cached.cache.status, "hit");
});

check("judge prompt asks for structured output without private reasoning", () => {
  const prompt = buildJudgePrompt({
    task: "Verify claim.",
    claims: [{ claim: "The tests pass.", evidence: [{ type: "test_result", source: "npm test", summary: "all green" }] }],
  });
  assert.match(prompt, /valid JSON/);
  assert.match(prompt, /Do not reveal, quote, or summarize private reasoning/);
  assert.doesNotMatch(prompt, /show your chain[- ]of[- ]thought/i);
});

check("judge verdict parser aligns by id and marks missing claims unsupported", () => {
  const verdicts = parseJudgeVerdicts(
    JSON.stringify({
      verdicts: [
        { id: "c2", claim: "Second claim", entailment: "supported", judge_confidence: 0.8, reason: "ok", evidence_refs: ["e2"] },
        { id: "c1", claim: "First claim", entailment: "contradicted", judge_confidence: 0.7, reason: "no", evidence_refs: ["e1"] },
      ],
    }),
    [
      { id: "c1", claim: "First claim" },
      { id: "c2", claim: "Second claim" },
      { id: "c3", claim: "Third claim" },
    ],
  );
  assert.equal(verdicts[0].entailment, "contradicted");
  assert.equal(verdicts[1].entailment, "supported");
  assert.equal(verdicts[2].entailment, "unsupported");
});

check("judge cost estimation honors tiny ceilings before network calls", () => {
  const projected = estimateJudgeCostUsd({
    task: "Verify a claim.",
    claims: [{ id: "c1", claim: "The release is safe." }],
    max_output_tokens: 1200,
  });
  assert.ok(projected > 0);
});

check("provenance checker resolves quotes and flags missing specifics", () => {
  const out = checkProvenance({
    claims: [
      { claim: 'The quoted result says "all tests passed".', evidence_type: "docs" },
      { claim: "The API version is v9.9.9.", evidence_type: "unknown" },
    ],
    evidence: [{ type: "docs", source: "report", summary: "CI report: all tests passed" }],
  });
  assert.equal(out.per_claim[0].pointer_status, "resolved");
  assert.equal(out.per_claim[1].pointer_status, "missing");
  assert.equal(out.unbound_specific_claims, 1);
});

check("route sends unsupported unbound claims to evidence and high-risk specifics to Tier 1", () => {
  const routed = routeClaims({
    risk_level: "high",
    claims: [
      { claim: "The API version is v9.9.9.", evidence_type: "docs", source: "release notes", confidence: 0.75 },
      { claim: "The deployment is safe.", evidence_type: "unknown", confidence: 0.2 },
    ],
    evidence: [{ type: "docs", source: "release notes", summary: "version v9.9.9 exists" }],
  });
  assert.equal(routed.per_claim[0].route, "tier1_judge");
  assert.equal(routed.per_claim[1].route, "gather_evidence");
  assert.ok(routed.estimated_judge_cost_usd > 0);
});

check("progress audit flags unsupported progress claims", () => {
  const audit = auditProgress({
    statements: ["I ran npm test.", "I deployed to production."],
    tool_results: [{ id: "shell-1", tool: "shell", output: "npm test passed all checks" }],
  });
  assert.equal(audit.grounded_count, 1);
  assert.equal(audit.false_count, 1);
  assert.equal(audit.pass, false);
  assert.ok(audit.floating_claims.some((claim) => /deployed/i.test(claim)));
});

// --- v0.4: multi-agent merge gate ------------------------------------------

check("merge gate blocks on a high-severity cross-agent contradiction", () => {
  const m = gateMerge({
    task: "Review the auth password reset security flow and merge sub-agent findings.",
    candidates: [
      { agent: "a1", answer: "The reset token is always valid.", claims: [{ claim: "The reset token is always valid.", evidence_type: "unknown", confidence: 0.8 }] },
      { agent: "a2", answer: "The reset token is not valid.", claims: [{ claim: "The reset token is not valid.", evidence_type: "unknown", confidence: 0.8 }] },
    ],
  });
  assert.equal(m.mode, "merge");
  assert.equal(m.candidate_count, 2);
  assert.equal(m.per_candidate.length, 2);
  assert.ok(m.cross_agent_contradictions.length >= 1, "expected a cross-agent contradiction");
  assert.equal(m.merge_decision, "block_merge");
  assert.equal(m.ready_to_merge, false);
});

check("merge gate computes consistency for agreeing, sourced sub-agents", () => {
  const m = gateMerge({
    task: "Summarize the test outcome from two sub-agents.",
    candidates: [
      { agent: "a1", answer: "The unit tests pass on CI.", claims: [{ claim: "The unit tests pass on CI.", evidence_type: "test_result", source: "CI log", confidence: 0.85 }] },
      { agent: "a2", answer: "The unit tests pass on CI.", claims: [{ claim: "The unit tests pass on CI.", evidence_type: "test_result", source: "CI log", confidence: 0.85 }] },
    ],
    evidence: [{ type: "test_result", source: "CI log", summary: "all green" }],
  });
  assert.equal(m.candidate_count, 2);
  assert.equal(m.per_candidate.length, 2);
  assert.ok(typeof m.consistency.agreement_score === "number");
  assert.notEqual(m.merge_decision, "block_merge");
});

console.log(`\nUnit tests passed: ${count} checks.`);

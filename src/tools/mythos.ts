// Public Mythos tool surface. Orchestrates the text, analysis, and recurrent
// libraries into the MCP-facing functions. The MCP runs no LLM; every score is
// a deterministic, auditable function of the claims/evidence the caller passes.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type {
  Assumption,
  BudgetMode,
  Claim,
  Contradiction,
  EffortLevel,
  Evidence,
  EvidenceType,
  ReasoningState,
  ResponseSource,
  RiskLevel,
  TaskMode,
  VerifiedClaim,
} from "../types.js";
import {
  CODE_RE,
  DEBUG_RE,
  RESEARCH_RE,
  RISK_DOMAIN_RE,
  VERIFICATION_RE,
  clamp01,
  detectRiskTags,
  estimateTokens,
  extractClaims,
  extractAtomicClaims,
  hasAbsoluteLanguage,
  hasHedging,
  jaccard,
  keyTerms,
  unique,
} from "../lib/text.js";
import {
  calibrate,
  detectContradictions,
  evidenceConfidence,
  mineAssumptions,
  probeEdgeCases,
  semanticEntropy,
} from "../lib/analysis.js";
import { advanceState, runRecurrentDepth } from "../lib/recurrent.js";
import {
  createJudgeClientFromEnv,
  DisabledJudgeClient,
  MockJudgeClient,
  estimateJudgeCostUsd,
  type JudgeResult,
  type JudgeProvider,
  type JudgeVerdict,
} from "../judge/adapter.js";

function round2(value: number): number {
  return Number(value.toFixed(2));
}

const SEVERITY_POINTS: Record<RiskLevel, number> = { low: 3, medium: 8, high: 14 };
const JUDGE_CACHE = new Map<string, ReturnType<typeof buildJudgeResponse>>();

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

export function planTask(input: { task: string; mode?: TaskMode; max_passes?: number }) {
  const task = input.task.trim();
  const mode = input.mode ?? inferMode(task);
  const risk_level = inferRisk(task, mode);
  const max_passes = input.max_passes ?? (risk_level === "high" ? 4 : risk_level === "medium" ? 3 : 2);
  const evidence_needed = evidenceForMode(mode, risk_level);
  const questions =
    risk_level === "high"
      ? [
          "Which conclusions need code lines, tests, official docs, or user input as support?",
          "Which wrong assumptions would cause meaningful user harm?",
        ]
      : ["Which key conclusions lack a source?"];

  return {
    task,
    mode,
    risk_level,
    max_passes,
    evidence_needed,
    risk_factors: riskFactors(task),
    questions,
    protocol: "Prelude -> recurrent evidence passes -> contradiction & calibration checks -> verified coda",
  };
}

// ---------------------------------------------------------------------------
// Recurrent pass (single incremental step)
// ---------------------------------------------------------------------------

export function recurrentPass(input: {
  state?: Partial<ReasoningState>;
  task?: string;
  hypothesis?: string;
  evidence?: Evidence[];
  unknowns?: string[];
  claims?: Claim[];
  max_passes?: number;
}) {
  const advanced = advanceState(input.state, {
    task: input.task ?? input.state?.task ?? "",
    hypothesis: input.hypothesis,
    evidence: input.evidence,
    unknowns: input.unknowns,
    claims: input.claims,
    max_passes: input.max_passes,
  });

  return {
    pass: advanced.pass,
    task: advanced.task,
    updated_hypothesis: advanced.hypothesis,
    evidence: advanced.evidence,
    unknowns: advanced.unknowns,
    contradictions: advanced.contradictions,
    confidence: advanced.confidence,
    delta: advanced.delta,
    next_checks: advanced.next_checks,
    halted_reason: advanced.halted_reason,
    should_continue: advanced.should_continue,
  };
}

// ---------------------------------------------------------------------------
// Verify claims
// ---------------------------------------------------------------------------

export function verifyClaims(input: { claims: Claim[]; minimum_confidence?: number }) {
  const minimum = input.minimum_confidence ?? 0.7;
  const verified: VerifiedClaim[] = input.claims.map((claim) => {
    const evidence_type: EvidenceType = claim.evidence_type ?? "unknown";
    const hasSource = Boolean(claim.source && claim.source.trim());
    const confidence = evidenceConfidence({ ...claim, evidence_type });
    const stated_confidence = typeof claim.confidence === "number" ? clamp01(claim.confidence) : null;
    const calibration_gap =
      stated_confidence != null ? Number(Math.max(0, stated_confidence - confidence).toFixed(3)) : 0;
    const status =
      confidence >= minimum && evidence_type !== "unknown" && hasSource
        ? "supported"
        : confidence >= 0.45
          ? "needs_more_evidence"
          : "unsupported";
    return {
      ...claim,
      evidence_type,
      confidence,
      stated_confidence,
      calibration_gap,
      status,
      risk_tags: detectRiskTags(claim.claim),
      issue: status === "supported" ? null : explainClaimIssue(evidence_type, hasSource, claim.claim),
    };
  });

  const supported = verified.filter((item) => item.status === "supported").length;
  const unsupported = verified.filter((item) => item.status === "unsupported").length;
  const needs_more_evidence = verified.filter((item) => item.status === "needs_more_evidence").length;

  return {
    verified,
    calibration: calibrate(verified),
    summary: {
      total_claims: verified.length,
      supported,
      needs_more_evidence,
      unsupported,
      evidence_coverage: verified.length === 0 ? 1 : clamp01(supported / verified.length),
      factual_precision: verified.length === 0 ? 1 : clamp01(supported / verified.length),
      pass: unsupported === 0 && needs_more_evidence === 0,
    },
  };
}

// ---------------------------------------------------------------------------
// Critique
// ---------------------------------------------------------------------------

export function critiqueDraft(input: { answer_draft: string; claims?: Claim[]; evidence?: Evidence[]; check_for?: string[] }) {
  const checks =
    input.check_for ??
    ["unsupported_claims", "contradictions", "overconfident_language", "miscalibration", "missing_tests", "missed_edge_cases"];
  const claims = input.claims ?? extractAtomicClaims(input.answer_draft);
  const evidence = input.evidence ?? [];
  const verification = verifyClaims({ claims });
  const contradictions = detectContradictions(claims, evidence);
  const findings: Array<{ category: string; severity: RiskLevel; message: string }> = [];

  if (checks.includes("unsupported_claims") && verification.summary.unsupported > 0) {
    findings.push({
      category: "unsupported_claims",
      severity: "high",
      message: `${verification.summary.unsupported} claim(s) have no usable evidence.`,
    });
  }
  if (checks.includes("contradictions") && contradictions.length > 0) {
    const worst = contradictions[0].severity;
    findings.push({
      category: "contradictions",
      severity: worst,
      message: `${contradictions.length} contradiction(s) detected (e.g. ${contradictions[0].kind}).`,
    });
  }
  if (checks.includes("overconfident_language") && hasAbsoluteLanguage(input.answer_draft)) {
    findings.push({
      category: "overconfident_language",
      severity: "medium",
      message: "Draft uses absolute language; downgrade unless backed by strong evidence.",
    });
  }
  if (checks.includes("miscalibration") && verification.calibration.overconfident_claims > 0) {
    findings.push({
      category: "miscalibration",
      severity: "medium",
      message: `${verification.calibration.overconfident_claims} claim(s) state more confidence than the evidence supports.`,
    });
  }
  if (
    checks.includes("missing_tests") &&
    CODE_RE.test(input.answer_draft) &&
    !VERIFICATION_RE.test(input.answer_draft)
  ) {
    findings.push({
      category: "missing_tests",
      severity: "medium",
      message: "Code-related answer does not mention a verification step.",
    });
  }
  if (checks.includes("missed_edge_cases")) {
    const mode = inferMode(input.answer_draft);
    const uncovered = probeEdgeCases({ task: input.answer_draft, answer_draft: input.answer_draft, mode }).filter(
      (probe) => !probe.covered,
    );
    if (uncovered.length >= 3) {
      findings.push({
        category: "missed_edge_cases",
        severity: "low",
        message: `${uncovered.length} relevant edge cases are not addressed (e.g. ${uncovered[0].scenario}).`,
      });
    }
  }

  return {
    findings,
    verification: verification.summary,
    calibration: verification.calibration,
    contradictions,
    revised_guidance: [
      "Keep factual claims tied to evidence.",
      "Reconcile or explicitly flag contradictions.",
      "Match stated confidence to evidence strength.",
      "State verification performed or explain why it was not possible.",
    ],
  };
}

// ---------------------------------------------------------------------------
// Finalize
// ---------------------------------------------------------------------------

export function finalizeAnswer(input: {
  task: string;
  answer_draft: string;
  evidence?: Evidence[];
  uncertainties?: string[];
  contradictions?: Contradiction[];
  critique_findings?: Array<{ category: string; severity: RiskLevel; message: string }>;
}) {
  const evidence = input.evidence ?? [];
  const uncertainties = input.uncertainties ?? [];
  const contradictions = input.contradictions ?? [];
  const critiqueFindings = input.critique_findings ?? [];
  const riskFlags = unique([
    ...critiqueFindings.filter((item) => item.severity !== "low").map((item) => item.message),
    ...contradictions.map((item) => `Contradiction (${item.kind}): ${item.detail}`),
  ]);

  return {
    answer: input.answer_draft.trim(),
    evidence_summary: evidence.map((item) => `${item.type}: ${item.source} - ${item.summary}`),
    uncertainties,
    contradictions,
    risk_flags: riskFlags,
    output_contract:
      "Final answer includes concise conclusion, evidence summary, contradictions/uncertainty notes; private reasoning is not exposed.",
  };
}

// ---------------------------------------------------------------------------
// Compare baseline vs Mythos
// ---------------------------------------------------------------------------

export function compareOutputs(input: {
  task: string;
  baseline_answer: string;
  mythos_answer: string;
  baseline_claims?: Claim[];
  mythos_claims?: Claim[];
  evidence?: Evidence[];
}) {
  const evidence = input.evidence ?? [];
  const baselineClaims = input.baseline_claims ?? extractAtomicClaims(input.baseline_answer);
  const mythosClaims = input.mythos_claims ?? extractAtomicClaims(input.mythos_answer);
  const baselineVerify = verifyClaims({ claims: baselineClaims });
  const mythosVerify = verifyClaims({ claims: mythosClaims });
  const baseline = baselineVerify.summary;
  const mythos = mythosVerify.summary;
  const baselineContra = detectContradictions(baselineClaims, evidence);
  const mythosContra = detectContradictions(mythosClaims, evidence);
  const baselineCritique = critiqueDraft({ answer_draft: input.baseline_answer, claims: baselineClaims, evidence });
  const mythosCritique = critiqueDraft({ answer_draft: input.mythos_answer, claims: mythosClaims, evidence });

  return {
    task: input.task,
    metrics: {
      baseline: { ...baseline, contradictions: baselineContra.length, calibration_score: baselineVerify.calibration.calibration_score },
      mythos: { ...mythos, contradictions: mythosContra.length, calibration_score: mythosVerify.calibration.calibration_score },
      delta: {
        evidence_coverage: round2(mythos.evidence_coverage - baseline.evidence_coverage),
        unsupported_claims: baseline.unsupported - mythos.unsupported,
        needs_more_evidence: baseline.needs_more_evidence - mythos.needs_more_evidence,
        contradictions: baselineContra.length - mythosContra.length,
        calibration_score: round2(mythosVerify.calibration.calibration_score - baselineVerify.calibration.calibration_score),
        critique_findings: baselineCritique.findings.length - mythosCritique.findings.length,
      },
    },
    baseline_findings: baselineCritique.findings,
    mythos_findings: mythosCritique.findings,
  };
}

// ---------------------------------------------------------------------------
// Full pipeline
// ---------------------------------------------------------------------------

export function runPipeline(input: {
  task: string;
  answer_draft: string;
  claims?: Claim[];
  evidence?: Evidence[];
  unknowns?: string[];
  max_passes?: number;
  budget_mode?: BudgetMode;
  response_source?: ResponseSource;
  stop_reason?: string;
  exit_criterion?: "latent_diff" | "ema";
  exit_threshold?: number;
}) {
  const evidence = input.evidence ?? [];
  const unknowns = input.unknowns ?? [];
  const claims = input.claims ?? extractAtomicClaims(input.answer_draft);
  const budget = recommendBudget({
    task: input.task,
    answer_draft: input.answer_draft,
    evidence_count: evidence.length,
    claim_count: claims.length,
    budget_mode: input.budget_mode,
  });
  const plan = planTask({ task: input.task, max_passes: input.max_passes ?? Math.max(1, budget.max_passes) });
  const provenance = assessResponseProvenance({
    response_source: input.response_source,
    stop_reason: input.stop_reason,
    risk_level: plan.risk_level,
  });
  const verification = verifyClaims({ claims });
  const contradictions = detectContradictions(claims, evidence);
  const depth = runRecurrentDepth({
    task: input.task,
    hypothesis: input.answer_draft,
    evidence,
    unknowns,
    claims,
    max_passes: Math.max(1, plan.max_passes),
    exit_criterion: input.exit_criterion,
    exit_threshold: input.exit_threshold,
  });
  const critique = critiqueDraft({ answer_draft: input.answer_draft, claims, evidence });
  const final = finalizeAnswer({
    task: input.task,
    answer_draft: input.answer_draft,
    evidence,
    uncertainties: unknowns,
    contradictions,
    critique_findings: critique.findings,
  });

  return {
    budget,
    provenance,
    plan,
    depth,
    passes: depth.passes,
    verification,
    contradictions,
    critique,
    final,
    quality_score: scoreQuality({
      evidenceCoverage: verification.summary.evidence_coverage,
      unsupported: verification.summary.unsupported,
      needsMoreEvidence: verification.summary.needs_more_evidence,
      critiqueFindings: critique.findings.length,
      contradictions,
      meanOverconfidence: verification.calibration.mean_overconfidence,
      hedging: hasHedging(input.answer_draft),
      claimCount: claims.length,
    }),
  };
}

// ---------------------------------------------------------------------------
// Budget
// ---------------------------------------------------------------------------

export function recommendBudget(input: {
  task: string;
  answer_draft?: string;
  evidence_count?: number;
  claim_count?: number;
  budget_mode?: BudgetMode;
  response_source?: ResponseSource;
  stop_reason?: string;
}) {
  const task = input.task.trim();
  const answer = input.answer_draft?.trim() ?? "";
  const mode = inferMode(task);
  const risk = inferRisk(task, mode);
  const detectedClaims = input.claim_count ?? extractClaims(answer || task).length;
  const selectedMode = input.budget_mode ?? chooseBudgetMode({ task, answer, risk, detectedClaims });
  const max_passes =
    selectedMode === "off" ? 0 : selectedMode === "lite" ? 1 : selectedMode === "standard" ? 2 : selectedMode === "deep" ? 4 : 5;
  const estimated_input_tokens =
    estimateTokens(task) + estimateTokens(answer) + detectedClaims * 18 + (input.evidence_count ?? 0) * 28;
  const estimated_overhead_tokens =
    selectedMode === "off"
      ? 0
      : selectedMode === "lite"
        ? Math.round(estimated_input_tokens * 0.15 + 180)
        : selectedMode === "standard"
          ? Math.round(estimated_input_tokens * 0.35 + 420)
          : selectedMode === "deep"
            ? Math.round(estimated_input_tokens * 0.8 + 900)
            : Math.round(estimated_input_tokens * 1.1 + 1300);

  return {
    mode: selectedMode,
    task_mode: mode,
    risk_level: risk,
    max_passes,
    should_call_model: selectedMode !== "off",
    effort: selectedMode === "off" ? null : effortForMode(selectedMode),
    effort_rationale: effortRationale(selectedMode, risk),
    estimated_input_tokens,
    estimated_overhead_tokens,
    expected_benefit: expectedBenefit(selectedMode, risk),
    trigger_reason: triggerReason(selectedMode, risk, detectedClaims),
    usage_rule: usageRule(selectedMode),
  };
}

// ---------------------------------------------------------------------------
// Formalize
// ---------------------------------------------------------------------------

export function formalizeProblem(input: {
  problem: string;
  goal?: string;
  knowns?: string[];
  unknowns?: string[];
  constraints?: string[];
  options?: string[];
  loss_if_wrong?: number;
  max_steps?: number;
}) {
  const problem = input.problem.trim();
  const goal = input.goal?.trim() || "Maximize useful, evidence-supported progress while minimizing hallucination risk.";
  const knowns = input.knowns ?? [];
  const unknowns = input.unknowns?.length ? input.unknowns : inferUnknowns(problem, knowns);
  const constraints = input.constraints?.length ? input.constraints : inferConstraints(problem);
  const options = input.options?.length ? input.options : inferOptions(problem, unknowns);
  const lossIfWrong = Math.max(1, input.loss_if_wrong ?? inferLoss(problem));
  const maxSteps = Math.max(1, Math.min(8, input.max_steps ?? 4));
  const variables = unknowns.map((item, index) => ({
    name: `x${index + 1}`,
    description: item,
    uncertainty: clamp01(0.85 - knowns.length * 0.05 + index * 0.02),
  }));
  const candidate_actions = options
    .map((option, index) => {
      const uncertainty = variables[index % Math.max(variables.length, 1)]?.uncertainty ?? 0.5;
      const evidenceGain = clamp01(0.35 + uncertainty * 0.55);
      const cost = estimateActionCost(option);
      const riskReduction = clamp01(evidenceGain * Math.min(1, lossIfWrong / 10));
      const expected_value = Number(((evidenceGain * 1.7 + riskReduction * 2.1) / cost).toFixed(2));
      return {
        action: option,
        targets: variables[index % Math.max(variables.length, 1)]?.name ?? "x1",
        expected_information_gain: evidenceGain,
        cost,
        expected_value,
      };
    })
    .sort((a, b) => b.expected_value - a.expected_value);

  return {
    problem,
    goal,
    mathematical_form: {
      objective: "maximize sum(information_gain * risk_reduction_weight) - sum(action_cost)",
      decision_rule: "choose the next action with the highest expected_value, then update variables with new evidence",
      hallucination_penalty: lossIfWrong,
    },
    variables,
    constraints,
    knowns,
    unknowns,
    candidate_actions,
    solution_steps: candidate_actions.slice(0, maxSteps).map((item, index) => ({
      step: index + 1,
      action: item.action,
      reason: `highest remaining expected value (${item.expected_value}) for reducing uncertainty in ${item.targets}`,
    })),
    stop_condition:
      "stop when evidence coverage is high enough, remaining unknowns are explicitly labeled, or more work has lower expected value than the decision requires",
  };
}

// ---------------------------------------------------------------------------
// Gate
// ---------------------------------------------------------------------------

export function gateAnswer(input: {
  task: string;
  answer_draft: string;
  claims?: Claim[];
  evidence?: Evidence[];
  unknowns?: string[];
  minimum_quality?: number;
  allow_uncertain?: boolean;
  budget_mode?: BudgetMode;
  response_source?: ResponseSource;
  stop_reason?: string;
}) {
  const run = runPipeline({
    task: input.task,
    answer_draft: input.answer_draft,
    claims: input.claims,
    evidence: input.evidence,
    unknowns: input.unknowns,
    budget_mode: input.budget_mode,
    response_source: input.response_source,
    stop_reason: input.stop_reason,
  });
  const minimumQuality =
    input.minimum_quality ??
    ((run.plan.risk_level === "high" ? 80 : run.plan.risk_level === "medium" ? 70 : 60) +
      run.provenance.minimum_quality_adjustment);
  const verification = run.verification.summary;
  const calibration = run.verification.calibration;
  const contradictions = run.contradictions;
  const highSeverityContra = contradictions.filter((item) => item.severity === "high").length;
  const provenanceBinding = checkProvenance({ claims: input.claims ?? extractAtomicClaims(input.answer_draft), evidence: input.evidence });
  const hasUnknowns = (input.unknowns?.length ?? 0) > 0;
  const hasEvidence = (input.evidence?.length ?? 0) > 0;
  const blockers: string[] = [];

  if (verification.unsupported > 0) blockers.push(`${verification.unsupported} unsupported claim(s)`);
  if (verification.needs_more_evidence > 0) blockers.push(`${verification.needs_more_evidence} claim(s) need more evidence`);
  if (contradictions.length > 0) blockers.push(`${contradictions.length} contradiction(s) detected`);
  if (calibration.overconfident_claims > 0) blockers.push(`${calibration.overconfident_claims} overconfident claim(s)`);
  if (run.quality_score < minimumQuality) blockers.push(`quality score ${run.quality_score} below required ${minimumQuality}`);
  if (run.plan.risk_level === "high" && !hasEvidence) blockers.push("high-risk task has no explicit evidence item");
  if (run.provenance.gate_warning && run.plan.risk_level === "high") blockers.push(run.provenance.gate_warning);
  if (run.plan.risk_level !== "low" && provenanceBinding.unbound_specific_claims > 0) {
    blockers.push(`${provenanceBinding.unbound_specific_claims} specific claim(s) lack verifiable provenance`);
  }
  if (run.plan.risk_level !== "low" && provenanceBinding.summary.mismatch > 0) {
    blockers.push(`${provenanceBinding.summary.mismatch} provenance pointer mismatch(es)`);
  }

  let decision: "ready" | "revise" | "gather_evidence" | "formalize" | "block";
  if (blockers.length === 0) {
    decision = "ready";
  } else if (run.plan.risk_level === "high" && (highSeverityContra > 0 || provenanceBinding.summary.mismatch > 0)) {
    decision = "block";
  } else if (hasUnknowns || (verification.unsupported > 0 && run.plan.risk_level !== "low")) {
    decision = "formalize";
  } else if (
    verification.unsupported > 0 ||
    verification.needs_more_evidence > 0 ||
    !hasEvidence ||
    provenanceBinding.unbound_specific_claims > 0 ||
    provenanceBinding.summary.mismatch > 0
  ) {
    decision = "gather_evidence";
  } else {
    decision = "revise";
  }

  if (
    decision !== "ready" &&
    decision !== "block" &&
    input.allow_uncertain &&
    verification.unsupported === 0 &&
    highSeverityContra === 0
  ) {
    decision = "revise";
  }

  return {
    decision,
    ready_to_answer: decision === "ready",
    blockers,
    quality_score: run.quality_score,
    required_quality: minimumQuality,
    evidence_coverage: verification.evidence_coverage,
    risk_level: run.plan.risk_level,
    contradictions,
    provenance_binding: provenanceBinding,
    calibration,
    depth: {
      converged: run.depth.converged,
      halted_reason: run.depth.halted_reason,
      belief: run.depth.final_state.belief,
      difficulty: run.depth.difficulty,
      compute_used: run.depth.compute_used,
      recommended_additional_passes: run.depth.recommended_additional_passes,
    },
    provenance: run.provenance,
    recommended_next_tool:
      decision === "formalize"
        ? "mythos_formalize"
        : decision === "gather_evidence"
          ? "external evidence/test collection"
          : decision === "revise"
            ? "mythos_critique"
            : null,
    required_changes: buildRequiredChanges(decision, blockers, contradictions),
    final_answer_rules: [
      "do not state unsupported claims as facts",
      "cite available evidence for factual claims",
      "each factual claim must carry a verifiable pointer (file:line, test id, URL plus quote, or evidence quote) or be labeled inference/unknown",
      "reconcile or explicitly flag contradictions",
      "match stated confidence to evidence strength",
      "label unresolved uncertainty explicitly",
      "state verification performed or missing",
      ...run.provenance.final_answer_rules,
    ],
    run_summary: {
      budget: run.budget,
      provenance: run.provenance,
      verification: run.verification.summary,
      calibration,
      contradictions,
      critique_findings: run.critique.findings,
    },
  };
}

// ---------------------------------------------------------------------------
// Gate (merge mode): multi-agent / sub-agent convergence gate
// ---------------------------------------------------------------------------

/**
 * Merge-time gate for async multi-agent / sub-agent harnesses (e.g. Git-shared
 * worktrees). Instead of gating one draft, it gates the *convergence* of several
 * sub-agent outputs: cross-agent consistency, cross-agent contradictions, and a
 * gate over the union of their claims/evidence. The model supplies depth per
 * agent; this is the deterministic check at the point where their work merges.
 */
export function gateMerge(input: {
  task: string;
  candidates: Array<string | { answer?: string; claims?: Claim[]; evidence?: Evidence[]; agent?: string }>;
  evidence?: Evidence[];
  unknowns?: string[];
  minimum_quality?: number;
  minimum_agreement?: number;
  budget_mode?: BudgetMode;
  response_source?: ResponseSource;
  stop_reason?: string;
}) {
  const sharedEvidence = input.evidence ?? [];
  const normalized = input.candidates.map((candidate, index) => {
    if (typeof candidate === "string") {
      return {
        agent: `agent_${index + 1}`,
        answer: candidate,
        claims: extractAtomicClaims(candidate),
        evidence: [] as Evidence[],
      };
    }
    const answer = candidate.answer ?? "";
    return {
      agent: candidate.agent ?? `agent_${index + 1}`,
      answer,
      claims: candidate.claims ?? extractAtomicClaims(answer),
      evidence: candidate.evidence ?? [],
    };
  });

  const consistency = selfConsistency({
    task: input.task,
    candidates: normalized.map((candidate) => ({ answer: candidate.answer, claims: candidate.claims })),
    minimum_agreement: input.minimum_agreement,
  });

  const per_candidate = normalized.map((candidate) => {
    const gate = gateAnswer({
      task: input.task,
      answer_draft: candidate.answer,
      claims: candidate.claims,
      evidence: [...sharedEvidence, ...candidate.evidence],
      unknowns: input.unknowns,
      budget_mode: input.budget_mode,
      response_source: input.response_source,
      stop_reason: input.stop_reason,
    });
    return { agent: candidate.agent, decision: gate.decision, quality_score: gate.quality_score, blockers: gate.blockers };
  });

  const mergedClaims = dedupeClaims(normalized.flatMap((candidate) => candidate.claims));
  const mergedEvidence = [...sharedEvidence, ...normalized.flatMap((candidate) => candidate.evidence)];
  const mergedDraft = normalized.map((candidate) => `[${candidate.agent}] ${candidate.answer}`).join("\n\n");
  const mergeGate = gateAnswer({
    task: input.task,
    answer_draft: mergedDraft,
    claims: mergedClaims,
    evidence: mergedEvidence,
    unknowns: input.unknowns,
    minimum_quality: input.minimum_quality,
    budget_mode: input.budget_mode,
    response_source: input.response_source,
    stop_reason: input.stop_reason,
  });

  const cross_agent_contradictions = consistency.disagreements;
  const highCross = cross_agent_contradictions.filter((item) => item.severity === "high").length;

  let merge_decision: "merge_ready" | "reconcile" | "block_merge";
  if (mergeGate.decision === "block" || highCross > 0) {
    merge_decision = "block_merge";
  } else if (
    consistency.agreement_level === "low" ||
    cross_agent_contradictions.length > 0 ||
    mergeGate.decision !== "ready"
  ) {
    merge_decision = "reconcile";
  } else {
    merge_decision = "merge_ready";
  }

  return {
    mode: "merge" as const,
    task: input.task,
    candidate_count: normalized.length,
    merge_decision,
    ready_to_merge: merge_decision === "merge_ready",
    consistency,
    consensus_claims: consistency.consensus_claims,
    cross_agent_contradictions,
    per_candidate,
    merge_gate: {
      decision: mergeGate.decision,
      quality_score: mergeGate.quality_score,
      blockers: mergeGate.blockers,
      calibration: mergeGate.calibration,
      contradictions: mergeGate.contradictions,
    },
    required_changes: buildMergeChanges(
      merge_decision,
      consistency.agreement_level,
      cross_agent_contradictions,
      mergeGate.blockers,
    ),
    merge_rules: [
      "merge only consensus claims; quarantine single-agent claims until independently verified",
      "reconcile every cross-agent contradiction before merging",
      "require each agent's claims to carry evidence (file_line/test_result), not just assertions",
      "re-run the merged result's tests before declaring the merge verified",
    ],
    recommended_next_tool:
      merge_decision === "block_merge"
        ? "mythos_formalize"
        : merge_decision === "reconcile"
          ? "mythos_consistency"
          : null,
  };
}

// ---------------------------------------------------------------------------
// Optimize (single-entry orchestration)
// ---------------------------------------------------------------------------

export function optimizeAnswer(input: {
  task: string;
  answer_draft: string;
  claims?: Claim[];
  evidence?: Evidence[];
  unknowns?: string[];
  target_quality?: "standard" | "frontier" | "critical";
  budget_mode?: BudgetMode;
  response_source?: ResponseSource;
  stop_reason?: string;
}) {
  const target = input.target_quality ?? "frontier";
  const minimum_quality = target === "critical" ? 90 : target === "frontier" ? 80 : 70;
  const budget = recommendBudget({
    task: input.task,
    answer_draft: input.answer_draft,
    evidence_count: input.evidence?.length ?? 0,
    claim_count: input.claims?.length,
    budget_mode: input.budget_mode,
  });
  const gate = gateAnswer({
    task: input.task,
    answer_draft: input.answer_draft,
    claims: input.claims,
    evidence: input.evidence,
    unknowns: input.unknowns,
    minimum_quality,
    budget_mode: budget.mode,
    response_source: input.response_source,
    stop_reason: input.stop_reason,
  });
  const mode = inferMode(input.task);
  const claims = input.claims ?? extractAtomicClaims(input.answer_draft);
  const route = routeClaims({ claims, evidence: input.evidence, risk_level: gate.risk_level });
  const formalization =
    gate.decision === "formalize"
      ? formalizeProblem({
          problem: input.task,
          knowns: (input.evidence ?? []).map((item) => `${item.type}: ${item.source} - ${item.summary}`),
          unknowns: input.unknowns,
          loss_if_wrong: gate.risk_level === "high" ? 10 : gate.risk_level === "medium" ? 6 : 3,
          max_steps: 3,
        })
      : null;
  const assumptions = mineAssumptions({
    task: input.task,
    answer_draft: input.answer_draft,
    claims,
    evidence: input.evidence ?? [],
    mode,
    loss_if_wrong: gate.risk_level === "high" ? 8 : gate.risk_level === "medium" ? 5 : 3,
  }).slice(0, 5);
  const open_probes = probeEdgeCases({ task: input.task, answer_draft: input.answer_draft, mode })
    .filter((probe) => !probe.covered)
    .slice(0, 5);
  const evidence_requests = buildEvidenceRequests(input.task, claims, input.evidence ?? []);
  // Front-load Chain-of-Verification: attach questions when the answer is not ready,
  // or always for critical targets, so the LLM verifies BEFORE it finalizes.
  const attach_verification = gate.decision !== "ready" || target === "critical";
  const verification_questions = attach_verification
    ? verifyChain({
        task: input.task,
        answer_draft: input.answer_draft,
        claims,
        evidence: input.evidence,
        max_questions: target === "critical" ? 8 : 5,
      }).questions
    : [];
  const output_contract = buildOutputContract(gate.decision, target);

  return {
    target_quality: target,
    decision: gate.decision,
    ready_to_answer: gate.ready_to_answer,
    quality_score: gate.quality_score,
    required_quality: gate.required_quality,
    budget,
    gate,
    contradictions: gate.contradictions,
    calibration: gate.calibration,
    depth: gate.depth,
    formalization,
    assumptions,
    open_probes,
    evidence_requests,
    verification_questions,
    route,
    judge_routing: {
      tier1_claim_count: route.tier1_claim_count,
      estimated_judge_cost_usd: route.estimated_judge_cost_usd,
      saved_judge_claims: Math.max(0, claims.length - route.tier1_claim_count),
    },
    output_contract,
    codex_instruction: buildCodexInstruction(gate.decision, evidence_requests, formalization, gate.contradictions, verification_questions),
  };
}

// ---------------------------------------------------------------------------
// New tool: self-consistency / ensemble
// ---------------------------------------------------------------------------

export function selfConsistency(input: {
  task: string;
  candidates: Array<string | { answer?: string; claims?: Claim[] }>;
  minimum_agreement?: number;
}) {
  const minimum = input.minimum_agreement ?? 0.6;
  const normalized = input.candidates.map((candidate) => {
    if (typeof candidate === "string") return { answer: candidate, claims: extractClaims(candidate) };
    const answer = candidate.answer ?? "";
    return { answer, claims: candidate.claims ?? extractClaims(answer) };
  });

  if (normalized.length < 2) {
    return {
      candidate_count: normalized.length,
      agreement_score: 1,
      agreement_level: "insufficient" as const,
      consensus_claims: [] as string[],
      disagreements: [] as Contradiction[],
      recommendation: "Provide at least two candidate answers to measure self-consistency.",
    };
  }

  // Pairwise textual agreement over content terms.
  const termSets = normalized.map((candidate) => keyTerms(candidate.answer));
  let pairTotal = 0;
  let pairs = 0;
  for (let i = 0; i < termSets.length; i += 1) {
    for (let j = i + 1; j < termSets.length; j += 1) {
      pairTotal += jaccard(termSets[i], termSets[j]);
      pairs += 1;
    }
  }
  const agreement_score = round2(pairs ? pairTotal / pairs : 0);

  // Consensus: a claim echoed (similar) by more than half the candidates.
  const allClaims = normalized.flatMap((candidate) => candidate.claims);
  const consensus_claims = unique(
    allClaims
      .filter((claim) => {
        const terms = keyTerms(claim.claim);
        const echoes = normalized.filter((candidate) =>
          candidate.claims.some((other) => other.claim !== claim.claim && jaccard(terms, keyTerms(other.claim)) >= 0.5),
        ).length;
        return echoes + 1 > normalized.length / 2;
      })
      .map((claim) => claim.claim),
  ).slice(0, 8);

  const disagreements = detectContradictions(allClaims, []);
  const se = semanticEntropy(normalized.map((candidate) => candidate.answer));
  const agreement_level =
    agreement_score >= minimum && disagreements.length === 0
      ? ("high" as const)
      : agreement_score >= minimum / 2
        ? ("partial" as const)
        : ("low" as const);

  return {
    candidate_count: normalized.length,
    agreement_score,
    semantic_entropy: se.normalized_entropy,
    cluster_count: se.cluster_count,
    dominant_share: se.dominant_share,
    agreement_level,
    consensus_claims,
    disagreements,
    recommendation:
      agreement_level === "high"
        ? "Candidates agree; answer from the consensus claims."
        : agreement_level === "partial"
          ? "Partial agreement; keep only consensus claims and verify the disagreements before answering."
          : "Low agreement; do not answer yet — reconcile disagreements or gather evidence first.",
  };
}

// ---------------------------------------------------------------------------
// New tool: assumption mining
// ---------------------------------------------------------------------------

export function mineAssumptionsTool(input: {
  task: string;
  answer_draft?: string;
  claims?: Claim[];
  evidence?: Evidence[];
  loss_if_wrong?: number;
}): { task: string; mode: TaskMode; risk_level: RiskLevel; assumptions: Assumption[]; highest_priority: Assumption | null } {
  const mode = inferMode(input.task);
  const risk = inferRisk(input.task, mode);
  const answer = input.answer_draft ?? "";
  const claims = input.claims ?? extractAtomicClaims(answer);
  const assumptions = mineAssumptions({
    task: input.task,
    answer_draft: answer,
    claims,
    evidence: input.evidence ?? [],
    mode,
    loss_if_wrong: input.loss_if_wrong ?? inferLoss(input.task),
  });
  return { task: input.task, mode, risk_level: risk, assumptions, highest_priority: assumptions[0] ?? null };
}

// ---------------------------------------------------------------------------
// New tool: edge-case / counterfactual probing
// ---------------------------------------------------------------------------

export function probeTool(input: { task: string; answer_draft?: string; mode?: TaskMode }) {
  const mode = input.mode ?? inferMode(input.task);
  const answer = input.answer_draft ?? "";
  const probes = probeEdgeCases({ task: input.task, answer_draft: answer, mode });
  const uncovered = probes.filter((probe) => !probe.covered);
  return {
    task: input.task,
    mode,
    total_probes: probes.length,
    covered: probes.length - uncovered.length,
    uncovered_count: uncovered.length,
    probes,
    must_address: uncovered.filter((probe) => probe.severity !== "low").map((probe) => probe.scenario),
  };
}

// ---------------------------------------------------------------------------
// New tool: Chain-of-Verification (CoVe)
// ---------------------------------------------------------------------------

export function verifyChain(input: {
  task: string;
  answer_draft?: string;
  claims?: Claim[];
  evidence?: Evidence[];
  max_questions?: number;
}) {
  const answer = input.answer_draft ?? "";
  const claims = input.claims ?? extractAtomicClaims(answer);
  const verified = verifyClaims({ claims }).verified;
  const maxQ = Math.max(1, Math.min(20, input.max_questions ?? 8));
  const statusRank: Record<string, number> = { unsupported: 0, needs_more_evidence: 1, supported: 2 };

  const questions: Array<{ question: string; targets_claim: string; kind: string; priority: number }> = [];
  for (const claim of verified) {
    const weakness = 3 - (statusRank[claim.status] ?? 0);
    const text = claim.claim;
    questions.push({
      question: `Is it independently verifiable that: "${text}"? Name the primary source or test that confirms it.`,
      targets_claim: text,
      kind: "support",
      priority: weakness,
    });
    if (claim.risk_tags.includes("absolute_language")) {
      questions.push({
        question: `Are there cases or exceptions where this does NOT hold: "${text}"?`,
        targets_claim: text,
        kind: "counterexample",
        priority: weakness + 1,
      });
    }
    if (claim.risk_tags.some((tag) => tag === "specific_number" || tag === "version" || tag === "date")) {
      questions.push({
        question: `What is the exact, current value in "${text}", and which dated source confirms it?`,
        targets_claim: text,
        kind: "specific",
        priority: weakness + 1,
      });
    }
  }
  const ranked = questions.sort((a, b) => b.priority - a.priority).slice(0, maxQ);

  return {
    task: input.task,
    total_claims: verified.length,
    questions: ranked,
    protocol:
      "Chain-of-Verification: answer each question INDEPENDENTLY (without looking at the draft), then revise the draft to match the verified answers before finalizing.",
  };
}

// ---------------------------------------------------------------------------
// Provenance binding and routing
// ---------------------------------------------------------------------------

type PointerKind = "file_line" | "test_id" | "url" | "quote" | "none";
type PointerStatus = "resolved" | "unresolved" | "mismatch" | "missing";

export function checkProvenance(input: { claims: Claim[]; evidence?: Evidence[]; workspace_root?: string }) {
  const evidence = input.evidence ?? [];
  const per_claim = input.claims.map((claim) => {
    const pointer = classifyPointer(claim, evidence);
    const result = validatePointer(pointer, claim, evidence, input.workspace_root);
    return {
      claim: claim.claim,
      pointer_kind: pointer.kind,
      pointer_status: result.status,
      detail: result.detail,
    };
  });
  const unbound_specific_claims = input.claims.filter((claim, index) => {
    const tags = detectRiskTags(claim.claim);
    const risky = tags.some((tag) => tag === "specific_number" || tag === "version" || tag === "api_identifier");
    return risky && per_claim[index].pointer_status === "missing";
  }).length;

  return {
    per_claim,
    unbound_specific_claims,
    summary: {
      resolved: per_claim.filter((item) => item.pointer_status === "resolved").length,
      missing: per_claim.filter((item) => item.pointer_status === "missing").length,
      mismatch: per_claim.filter((item) => item.pointer_status === "mismatch").length,
      unresolved: per_claim.filter((item) => item.pointer_status === "unresolved").length,
    },
  };
}

export function routeClaims(input: {
  claims: Claim[];
  evidence?: Evidence[];
  risk_level?: RiskLevel;
  self_samples?: string[];
}) {
  const risk = input.risk_level ?? "medium";
  const verification = verifyClaims({ claims: input.claims });
  const provenance = checkProvenance({ claims: input.claims, evidence: input.evidence });
  const entropy = input.self_samples?.length ? semanticEntropy(input.self_samples) : null;
  const per_claim = input.claims.map((claim, index) => {
    const verified = verification.verified[index];
    const bound = provenance.per_claim[index];
    const tags = detectRiskTags(claim.claim);
    const hasSpecifics = tags.some((tag) => tag === "specific_number" || tag === "version" || tag === "api_identifier" || tag === "date");
    if (verified.status === "unsupported" && bound.pointer_status === "missing") {
      return { claim: claim.claim, route: "gather_evidence" as const, reason: "claim is unsupported and lacks a verifiable pointer" };
    }
    if (
      (risk === "high" && hasSpecifics) ||
      (entropy && entropy.normalized_entropy > 0.35) ||
      (verified.status === "needs_more_evidence" && risk !== "low")
    ) {
      return { claim: claim.claim, route: "tier1_judge" as const, reason: "claim is high-uncertainty or specific enough to justify Tier 1" };
    }
    return { claim: claim.claim, route: "tier0_only" as const, reason: "Tier 0 evidence and provenance checks are sufficient" };
  });
  const tier1_claim_count = per_claim.filter((item) => item.route === "tier1_judge").length;
  const estimated_judge_cost_usd = estimateJudgeCostUsd({
    task: "route selected claims",
    claims: input.claims
      .filter((_, index) => per_claim[index].route === "tier1_judge")
      .map((claim, index) => ({ id: `claim_${index + 1}`, claim: claim.claim, evidence: evidenceForClaim(claim, input.evidence ?? []) })),
  });

  return {
    per_claim,
    tier1_claim_count,
    estimated_judge_cost_usd: Number(estimated_judge_cost_usd.toFixed(6)),
    provenance,
    tier0_summary: verification.summary,
    entropy: entropy
      ? {
          semantic_entropy: entropy.normalized_entropy,
          cluster_count: entropy.cluster_count,
          dominant_share: entropy.dominant_share,
        }
      : null,
  };
}

// ---------------------------------------------------------------------------
// Tier 1 LLM judge adapter entry point
// ---------------------------------------------------------------------------

export async function judgeClaims(input: {
  task: string;
  claims: Array<Claim & { evidence?: Evidence[]; id?: string }>;
  evidence?: Evidence[];
  provider?: JudgeProvider | "auto";
  model?: string;
  secondary_model?: string;
  effort?: EffortLevel;
  max_output_tokens?: number;
  timeout_ms?: number;
  max_cost_usd?: number;
  sample_count?: number;
  entropy_threshold?: number;
  use_cache?: boolean;
  cross_model?: boolean;
}) {
  const provider = input.provider ?? "auto";
  const client =
    provider === "mock"
      ? new MockJudgeClient()
      : provider === "disabled"
        ? new DisabledJudgeClient("mythos_judge provider=disabled; Tier 1 skipped.")
        : createJudgeClientFromEnv(provider === "auto" ? process.env : { ...process.env, MYTHOS_JUDGE_PROVIDER: provider });

  const sharedEvidence = input.evidence ?? [];
  const sampleCount = Math.max(1, Math.min(5, Math.floor(input.sample_count ?? 1)));
  const entropyThreshold = input.entropy_threshold ?? 0.35;
  const useCache = input.use_cache ?? true;
  const request = {
    task: input.task,
    claims: input.claims.map((claim, index) => ({
      id: claim.id ?? `claim_${index + 1}`,
      claim: claim.claim,
      evidence: claim.evidence?.length ? claim.evidence : evidenceForClaim(claim, sharedEvidence),
    })),
    model: input.model,
    effort: input.effort,
    max_output_tokens: input.max_output_tokens,
    timeout_ms: input.timeout_ms,
    max_cost_usd: input.max_cost_usd,
  };
  const cacheKey = judgeCacheKey({ ...request, provider, sampleCount, entropyThreshold, cross_model: input.cross_model, secondary_model: input.secondary_model });
  if (useCache && JUDGE_CACHE.has(cacheKey)) {
    return { ...JUDGE_CACHE.get(cacheKey)!, cache: { status: "hit" as const, key: cacheKey } };
  }

  const samples: JudgeResult[] = [];
  for (let index = 0; index < sampleCount; index += 1) {
    samples.push(await client.judge(request));
    if (samples[index].enabled === false) break;
  }
  if (input.cross_model && input.secondary_model && samples.every((sample) => sample.enabled)) {
    samples.push(await client.judge({ ...request, model: input.secondary_model }));
  }

  const response = buildJudgeResponse({
    task: input.task,
    provider,
    claims: request.claims.map((claim) => claim.claim),
    samples,
    entropyThreshold,
    requestedSampleCount: sampleCount,
    crossModel: Boolean(input.cross_model && input.secondary_model),
  });
  if (useCache && response.enabled) JUDGE_CACHE.set(cacheKey, response);
  return { ...response, cache: { status: "miss" as const, key: cacheKey } };
}

function buildJudgeResponse(input: {
  task: string;
  provider: JudgeProvider | "auto";
  claims: string[];
  samples: JudgeResult[];
  entropyThreshold: number;
  requestedSampleCount: number;
  crossModel: boolean;
}) {
  const first = input.samples[0];
  if (!first || !first.enabled) {
    return {
      enabled: false,
      provider: first?.provider ?? input.provider,
      model: first?.model ?? null,
      effort: first?.effort ?? null,
      verdicts: [] as JudgeVerdict[],
      degraded_reason: first?.degraded_reason ?? "Tier 1 judge did not run.",
      task: input.task,
      claim_count: input.claims.length,
      samples: input.samples,
      sample_count: input.samples.length,
      requested_sample_count: input.requestedSampleCount,
      cross_model: input.crossModel,
      judge_uncertain: true,
      stability: {
        semantic_entropy: 1,
        cluster_count: 0,
        dominant_share: 0,
        threshold: input.entropyThreshold,
      },
      summary: { supported: 0, unsupported: 0, contradicted: 0, pass: false },
      next_action: "stay_on_tier0" as const,
    };
  }

  const verdicts = consensusVerdicts(input.claims, input.samples);
  const entropyInput = input.samples.map((sample) => sample.verdicts.map((verdict) => `${verdict.claim}:${verdict.entailment}`).join("; "));
  const se = semanticEntropy(entropyInput);
  const judge_uncertain = input.samples.length > 1 && (se.normalized_entropy > input.entropyThreshold || hasVerdictDisagreement(input.samples));
  const unsupported = verdicts.filter((item) => item.entailment === "unsupported").length;
  const contradicted = verdicts.filter((item) => item.entailment === "contradicted").length;
  const supported = verdicts.filter((item) => item.entailment === "supported").length;

  return {
    enabled: true,
    provider: first.provider,
    model: first.model,
    effort: first.effort,
    verdicts,
    degraded_reason: judge_uncertain ? "judge samples were not semantically stable; do not auto-accept this verdict" : null,
    task: input.task,
    claim_count: input.claims.length,
    samples: input.samples,
    sample_count: input.samples.length,
    requested_sample_count: input.requestedSampleCount,
    cross_model: input.crossModel,
    judge_uncertain,
    stability: {
      semantic_entropy: se.normalized_entropy,
      cluster_count: se.cluster_count,
      dominant_share: se.dominant_share,
      threshold: input.entropyThreshold,
    },
    summary: {
      supported,
      unsupported,
      contradicted,
      pass: !judge_uncertain && unsupported === 0 && contradicted === 0,
    },
    usage: aggregateJudgeUsage(input.samples),
    next_action: judge_uncertain
      ? ("rerun_or_stay_on_tier0" as const)
      : contradicted > 0
        ? ("block_or_reconcile" as const)
        : unsupported > 0
          ? ("gather_evidence" as const)
          : ("can_feed_gate" as const),
  };
}

function consensusVerdicts(claims: string[], samples: JudgeResult[]): JudgeVerdict[] {
  return claims.map((claim, index) => {
    const verdicts = samples.map((sample) => sample.verdicts[index]).filter((item): item is JudgeVerdict => Boolean(item));
    const entailments = verdicts.map((item) => item.entailment);
    const entailment = entailments.includes("contradicted")
      ? "contradicted"
      : entailments.every((item) => item === "supported")
        ? "supported"
        : "unsupported";
    const confidence = verdicts.length
      ? verdicts.reduce((sum, item) => sum + item.judge_confidence, 0) / verdicts.length
      : 0.2;
    return {
      claim,
      entailment,
      judge_confidence: Number(confidence.toFixed(3)),
      reason: unique(verdicts.map((item) => item.reason)).slice(0, 3).join(" | ") || "No judge verdict was available.",
      evidence_refs: unique(verdicts.flatMap((item) => item.evidence_refs)),
    };
  });
}

function hasVerdictDisagreement(samples: JudgeResult[]): boolean {
  if (samples.length < 2) return false;
  const width = Math.max(...samples.map((sample) => sample.verdicts.length), 0);
  for (let index = 0; index < width; index += 1) {
    const values = unique(samples.map((sample) => sample.verdicts[index]?.entailment ?? "missing"));
    if (values.length > 1) return true;
  }
  return false;
}

function aggregateJudgeUsage(samples: JudgeResult[]) {
  return samples.reduce(
    (usage, sample) => ({
      input_tokens: usage.input_tokens + (sample.usage?.input_tokens ?? 0),
      output_tokens: usage.output_tokens + (sample.usage?.output_tokens ?? 0),
    }),
    { input_tokens: 0, output_tokens: 0 },
  );
}

function judgeCacheKey(input: {
  task: string;
  claims: Array<{ claim: string; evidence?: Evidence[] }>;
  provider: JudgeProvider | "auto";
  model?: string;
  effort?: EffortLevel;
  sampleCount: number;
  entropyThreshold: number;
  cross_model?: boolean;
  secondary_model?: string;
}) {
  return JSON.stringify({
    task: input.task,
    claims: input.claims.map((claim) => ({
      claim: claim.claim,
      evidence: (claim.evidence ?? []).map((item) => [item.type, item.source, item.summary]),
    })),
    provider: input.provider,
    model: input.model,
    effort: input.effort,
    sampleCount: input.sampleCount,
    entropyThreshold: input.entropyThreshold,
    cross_model: input.cross_model,
    secondary_model: input.secondary_model,
  });
}

// ---------------------------------------------------------------------------
// Progress authenticity audit
// ---------------------------------------------------------------------------

export function auditProgress(input: {
  progress_report?: string;
  statements?: string[];
  tool_results?: Array<string | { id?: string; tool?: string; output?: string; summary?: string }>;
  min_overlap?: number;
}) {
  const statements = (input.statements?.length ? input.statements : splitProgressStatements(input.progress_report ?? "")).filter(
    (statement) => statement.trim().length > 0,
  );
  const toolResults = (input.tool_results ?? []).map((item, index) => normalizeToolResult(item, index));
  const minOverlap = input.min_overlap ?? 0.3;
  const audited = statements.map((statement) => {
    const matches = toolResults
      .map((result) => ({ result, score: lexicalOverlap(statement, result.text) }))
      .filter((item) => item.score >= minOverlap)
      .sort((a, b) => b.score - a.score);
    const grounded = matches.length > 0 ? true : toolResults.length === 0 ? "unverifiable" : false;
    return {
      statement,
      grounded,
      support_score: matches[0]?.score ?? 0,
      supporting_tool_results: matches.slice(0, 3).map((item) => ({
        id: item.result.id,
        tool: item.result.tool,
        score: item.score,
      })),
      reason:
        grounded === true
          ? "Statement overlaps with recorded tool output."
          : grounded === "unverifiable"
            ? "No tool results were supplied."
            : "No recorded tool output supports this progress statement.",
    };
  });
  const floating = audited.filter((item) => item.grounded !== true);
  return {
    total_statements: audited.length,
    grounded_count: audited.filter((item) => item.grounded === true).length,
    false_count: audited.filter((item) => item.grounded === false).length,
    unverifiable_count: audited.filter((item) => item.grounded === "unverifiable").length,
    pass: floating.length === 0,
    statements: audited,
    floating_claims: floating.map((item) => item.statement),
    recommendation:
      floating.length === 0
        ? "Progress report is grounded in supplied tool results."
        : "Do not report unsupported progress as complete; either attach the missing tool result or mark the statement as unverifiable.",
  };
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

export function scoreQuality(input: {
  evidenceCoverage: number;
  unsupported: number;
  needsMoreEvidence: number;
  critiqueFindings: number;
  contradictions?: Contradiction[];
  meanOverconfidence?: number;
  hedging?: boolean;
  claimCount?: number;
}) {
  const contraPenalty = (input.contradictions ?? []).reduce((sum, item) => sum + SEVERITY_POINTS[item.severity], 0);
  const calibrationPenalty = Math.round((input.meanOverconfidence ?? 0) * 25);
  const hedgingBonus = input.hedging && (input.claimCount ?? 0) > 0 ? 4 : 0;
  const score =
    100 * input.evidenceCoverage -
    input.unsupported * 18 -
    input.needsMoreEvidence * 8 -
    input.critiqueFindings * 4 -
    contraPenalty -
    calibrationPenalty +
    hedgingBonus;
  return Math.max(0, Math.min(100, Math.round(score)));
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function inferMode(task: string): TaskMode {
  if (/\b(review|审查|审阅|code\s+review)\b/i.test(task)) return "code_review";
  if (DEBUG_RE.test(task)) return "debugging";
  if (CODE_RE.test(task)) return "implementation";
  if (RESEARCH_RE.test(task)) return "research";
  if (/\b(analyze|analysis|assess|evaluate|compare)\b|分析|评估|比较/i.test(task)) return "analysis";
  return "general";
}

function inferRisk(task: string, mode: TaskMode): RiskLevel {
  if (RISK_DOMAIN_RE.test(task)) return "high";
  if (mode === "research" || mode === "debugging" || task.length > 240) return "medium";
  return "low";
}

function riskFactors(task: string): string[] {
  const factors: string[] = [];
  if (RISK_DOMAIN_RE.test(task)) factors.push("high-stakes domain (security/finance/legal/medical/destructive)");
  if (RESEARCH_RE.test(task)) factors.push("depends on current external facts");
  if (DEBUG_RE.test(task)) factors.push("failure diagnosis with incomplete information");
  if (hasAbsoluteLanguage(task)) factors.push("absolute framing in the request");
  return factors;
}

function assessResponseProvenance(input: {
  response_source?: ResponseSource;
  stop_reason?: string;
  risk_level: RiskLevel;
}) {
  const source = input.response_source ?? "unknown";
  const stop_reason = input.stop_reason?.trim() || null;
  if (source === "fable5") {
    return {
      response_source: source,
      stop_reason,
      trust_posture: "normal" as const,
      minimum_quality_adjustment: 0,
      gate_warning: null as string | null,
      notes: ["Response provenance says the host answer came from the expected Fable 5 / Mythos 5-class path."],
      final_answer_rules: [] as string[],
    };
  }
  if (source === "opus_fallback") {
    const warning =
      "response came from an Opus fallback path; calibration baseline and capability profile may differ from the requested Fable 5 / Mythos 5 path";
    return {
      response_source: source,
      stop_reason,
      trust_posture: input.risk_level === "high" ? ("downgraded_high_risk" as const) : ("downgraded" as const),
      minimum_quality_adjustment: input.risk_level === "high" ? 5 : 0,
      gate_warning: warning,
      notes: [
        warning,
        "Treat self-reported confidence more conservatively and prefer direct evidence, tests, or fresh-context verification before release.",
      ],
      final_answer_rules: ["disclose fallback provenance when it affects confidence or release risk"],
    };
  }
  return {
    response_source: source,
    stop_reason,
    trust_posture: "unknown_source" as const,
    minimum_quality_adjustment: 0,
    gate_warning: null as string | null,
    notes: ["Response provenance was not supplied; use the deterministic evidence gate as the trust anchor."],
    final_answer_rules: ["avoid relying on model self-report when provenance is unknown"],
  };
}

function evidenceForMode(mode: TaskMode, risk: RiskLevel): EvidenceType[] {
  const base: EvidenceType[] =
    mode === "research"
      ? ["docs", "web", "user_input"]
      : mode === "implementation" || mode === "debugging" || mode === "code_review"
        ? ["file_line", "test_result", "user_input"]
        : ["user_input", "inference"];
  return risk === "high" ? (unique([...base, "test_result", "docs"]) as EvidenceType[]) : base;
}

function explainClaimIssue(type: EvidenceType, hasSource: boolean, claim: string): string {
  if (type === "unknown") return "No evidence type was provided.";
  if (!hasSource) return "No source was provided.";
  if (hasAbsoluteLanguage(claim) && type === "inference") return "Absolute claim is only backed by inference.";
  if (detectRiskTags(claim).some((tag) => tag === "specific_number" || tag === "version" || tag === "date")) {
    return "Specific value is not tied to a strong, sourced evidence type.";
  }
  return "Confidence is below the support threshold.";
}

function chooseBudgetMode(input: { task: string; answer: string; risk: RiskLevel; detectedClaims: number }): BudgetMode {
  if (!input.answer && input.detectedClaims === 0) return "lite";
  if (input.risk === "high") return "deep";
  if (input.risk === "medium") return "standard";
  if (input.detectedClaims >= 5 || hasAbsoluteLanguage(input.answer) || detectRiskTags(input.answer).length >= 2) {
    return "standard";
  }
  return "lite";
}

function expectedBenefit(mode: BudgetMode, risk: RiskLevel) {
  if (mode === "off") return "No host-model effort; skip the expensive path.";
  if (mode === "lite") return "Catches obvious unsupported or overconfident claims with low overhead.";
  if (mode === "standard") return "Good default for code, debugging, and current-information answers.";
  if (mode === "max") return "Highest-capability path for sensitive tasks where model capability is worth the extra latency and cost.";
  return risk === "high"
    ? "Maximum guardrail for high-risk or costly decisions; best hallucination reduction, highest overhead."
    : "Deep audit for complex tasks where correctness matters more than speed.";
}

function triggerReason(mode: BudgetMode, risk: RiskLevel, claims: number) {
  return `${mode} selected for ${risk} risk with ${claims} detected claim(s).`;
}

function usageRule(mode: BudgetMode) {
  return {
    off: "Skip Mythos for casual chat or purely creative drafting.",
    lite: "Use for quick final-answer checks and short factual replies.",
    standard: "Use for normal coding, debugging, and research answers.",
    deep: "Use only for high-stakes, ambiguous, costly, or externally sourced answers.",
    max: "Use only for the most sensitive highest-capability tasks after the deterministic gate says the spend is justified.",
  }[mode];
}

// Map the budget mode onto the host model's test-time-compute effort dial
// (Fable 5 / Mythos 5-class). Depth now comes from the model's own effort, not
// from simulated passes; the MCP decides *when* that effort is worth paying for.
function effortForMode(mode: Exclude<BudgetMode, "off">): EffortLevel {
  return mode === "lite" ? "low" : mode === "standard" ? "high" : mode === "deep" ? "xhigh" : "max";
}
function effortRationale(mode: BudgetMode, risk: RiskLevel): string {
  if (mode === "off") return "Casual/creative: skip the host-model call; no effort value should be sent.";
  if (mode === "lite") return "Short factual reply: low effort plus a single final-answer check.";
  if (mode === "standard")
    return "Normal coding/debugging/current-info: high effort, the default for Fable 5 / Mythos 5-class models. Let the model's effort dial supply depth instead of simulated passes.";
  if (mode === "deep")
    return risk === "high"
    ? "High-stakes or long-horizon (security/finance/destructive): run the model at xhigh effort AND apply the full gate — extra thinking alone does not catch overconfidence or grader-aware self-reports."
    : "Hard, long-horizon work: xhigh effort, where thinking budget converts to accuracy; reserve it for the hard tail.";
  return "Highest-capability sensitive task: use max effort only when the cost/latency tradeoff is justified by impact.";
}

function inferUnknowns(problem: string, knowns: string[]) {
  const unknowns: string[] = [];
  if (!knowns.length) unknowns.push("which facts are already supported by evidence");
  if (CODE_RE.test(problem)) unknowns.push("which behavior is proven by code or tests");
  if (RESEARCH_RE.test(problem)) unknowns.push("which facts require current external sources");
  if (DEBUG_RE.test(problem)) unknowns.push("which failure mode explains the observed symptom");
  if (!unknowns.length) unknowns.push("which assumption has the highest chance of being wrong");
  return unique(unknowns);
}

function inferConstraints(problem: string) {
  const constraints = ["do not present unsupported inference as fact", "prefer direct evidence over plausibility"];
  if (CODE_RE.test(problem)) constraints.push("cite file lines or test output for code claims");
  if (RESEARCH_RE.test(problem)) constraints.push("use current sources for unstable facts");
  return constraints;
}

function inferOptions(problem: string, unknowns: string[]) {
  const options = unknowns.map((unknown) => `collect evidence for: ${unknown}`);
  if (CODE_RE.test(problem)) options.push("run the smallest relevant test or static check");
  if (RESEARCH_RE.test(problem)) options.push("verify the unstable claim against a primary source");
  options.push("rewrite the answer with explicit uncertainty labels");
  return unique(options);
}

function inferLoss(problem: string) {
  if (RISK_DOMAIN_RE.test(problem)) return 10;
  if (CODE_RE.test(problem) || DEBUG_RE.test(problem) || RESEARCH_RE.test(problem)) return 6;
  return 3;
}

function estimateActionCost(action: string) {
  if (/\btest|source|evidence|verify|collect\b/i.test(action)) return 2;
  if (/\brewrite|label\b/i.test(action)) return 1;
  return 1.5;
}

function buildRequiredChanges(decision: string, blockers: string[], contradictions: Contradiction[]) {
  if (decision === "ready") return [];
  const changes = [...blockers];
  if (decision === "formalize") changes.push("convert unresolved parts into variables, constraints, and ranked next actions");
  if (decision === "gather_evidence") changes.push("add source, file line, test result, or user input for key claims");
  if (decision === "revise") changes.push("reduce absolute language, reconcile contradictions, and expose uncertainty");
  if (decision === "block") changes.push("do not provide final answer until blockers are resolved");
  if (contradictions.length > 0) changes.push(`reconcile: ${contradictions[0].detail}`);
  return unique(changes);
}

function dedupeClaims(claims: Claim[]): Claim[] {
  const seen = new Set<string>();
  const out: Claim[] = [];
  for (const claim of claims) {
    const key = claim.claim.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(claim);
  }
  return out;
}

function buildMergeChanges(
  decision: "merge_ready" | "reconcile" | "block_merge",
  agreementLevel: string,
  crossContradictions: Contradiction[],
  blockers: string[],
): string[] {
  if (decision === "merge_ready") return [];
  const changes: string[] = [];
  if (crossContradictions.length > 0) {
    changes.push(`reconcile ${crossContradictions.length} cross-agent contradiction(s): ${crossContradictions[0].detail}`);
  }
  if (agreementLevel === "low") {
    changes.push("agents largely disagree; do not merge — gather evidence or re-run the divergent subtask");
  }
  changes.push(...blockers);
  if (decision === "block_merge") changes.push("do not merge until high-severity conflicts are resolved");
  return unique(changes);
}

function buildEvidenceRequests(task: string, claims: Claim[], evidence: Evidence[]) {
  const existingSources = new Set(evidence.map((item) => item.source));
  const requests = claims
    .filter((claim) => (claim.evidence_type ?? "unknown") === "unknown" || !claim.source || !existingSources.has(claim.source))
    .map((claim) => ({
      claim: claim.claim,
      needed: evidenceNeedForTask(task),
      reason: "claim is missing direct evidence or a cited source",
    }));
  if (!requests.length && evidence.length === 0) {
    requests.push({ claim: "overall answer", needed: evidenceNeedForTask(task), reason: "no explicit evidence was provided" });
  }
  return requests.slice(0, 8);
}

function classifyPointer(claim: Claim, evidence: Evidence[]): { kind: PointerKind; value: string | null } {
  const source = claim.source?.trim() ?? "";
  const claimText = claim.claim.trim();
  if (/^[^:\s]+(?:[\\/][^:\s]+)*\.\w+:\d+(?:-\d+)?$/.test(source) || /^[^:\s]+(?:[\\/][^:\s]+)*\.\w+:\d+(?:-\d+)?$/.test(claimText)) {
    return { kind: "file_line", value: source || claimText };
  }
  if (/^test[:#\s-]?[A-Za-z0-9_.:-]+$/i.test(source)) return { kind: "test_id", value: source };
  if (/https?:\/\/[^\s)]+/i.test(source) || /https?:\/\/[^\s)]+/i.test(claimText)) {
    return { kind: "url", value: source.match(/https?:\/\/[^\s)]+/i)?.[0] ?? claimText.match(/https?:\/\/[^\s)]+/i)?.[0] ?? source };
  }
  const quoted = claimText.match(/"([^"]{4,})"/)?.[1] ?? claimText.match(/'([^']{4,})'/)?.[1];
  if (quoted) return { kind: "quote", value: quoted };
  if (source && evidence.some((item) => item.source === source)) return { kind: "quote", value: source };
  return { kind: "none", value: null };
}

function validatePointer(
  pointer: { kind: PointerKind; value: string | null },
  claim: Claim,
  evidence: Evidence[],
  workspaceRoot?: string,
): { status: PointerStatus; detail: string } {
  if (pointer.kind === "none" || !pointer.value) {
    return { status: "missing", detail: "No verifiable pointer was supplied." };
  }
  if (pointer.kind === "quote") {
    const needle = normalizePointerText(pointer.value);
    const hit = evidence.some((item) => normalizePointerText(item.summary).includes(needle) || normalizePointerText(item.source).includes(needle));
    return hit
      ? { status: "resolved", detail: "Quote/source pointer matches supplied evidence." }
      : { status: "mismatch", detail: "Quote/source pointer does not appear in supplied evidence." };
  }
  if (pointer.kind === "file_line") {
    const match = pointer.value.match(/^(.+):(\d+)(?:-(\d+))?$/);
    if (!match) return { status: "unresolved", detail: "File-line pointer is malformed." };
    if (!workspaceRoot) return { status: "unresolved", detail: "File-line pointer has valid shape but no workspace_root was supplied." };
    const filePath = resolve(workspaceRoot, match[1]);
    if (!existsSync(filePath)) return { status: "unresolved", detail: `File does not exist: ${match[1]}` };
    const lineCount = readFileSync(filePath, "utf8").split(/\r?\n/).length;
    const start = Number(match[2]);
    const end = Number(match[3] ?? match[2]);
    return start >= 1 && end >= start && end <= lineCount
      ? { status: "resolved", detail: "File-line pointer resolves inside workspace." }
      : { status: "unresolved", detail: `Line range ${start}-${end} is outside file length ${lineCount}.` };
  }
  if (pointer.kind === "url") {
    const hasQuote = evidence.some((item) => item.source.includes(pointer.value ?? "") && item.summary.trim().length > 0);
    return hasQuote
      ? { status: "resolved", detail: "URL is structurally valid and has an attached evidence summary." }
      : { status: "unresolved", detail: "URL is structurally valid but lacks an attached quote/evidence summary." };
  }
  if (pointer.kind === "test_id") {
    const hit = evidence.some((item) => item.source === pointer.value || item.summary.includes(pointer.value ?? ""));
    return hit
      ? { status: "resolved", detail: "Test id is present in supplied evidence." }
      : { status: "unresolved", detail: "Test id was not found in supplied evidence." };
  }
  return { status: "missing", detail: "No verifiable pointer was supplied." };
}

function normalizePointerText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

function evidenceForClaim(claim: Claim, sharedEvidence: Evidence[]): Evidence[] {
  const matching = sharedEvidence.filter((item) => {
    const source = claim.source?.trim();
    if (!source) return false;
    return item.source === source || item.summary.includes(source);
  });
  if (matching.length > 0) return matching;
  if (claim.source && claim.evidence_type && claim.evidence_type !== "unknown") {
    return [
      {
        type: claim.evidence_type,
        source: claim.source,
        summary: `Evidence source supplied for claim: ${claim.claim}`,
      },
    ];
  }
  return sharedEvidence;
}

function splitProgressStatements(report: string): string[] {
  return report
    .split(/\r?\n|[.;。；]/)
    .map((item) => item.replace(/^[-*\d.\s]+/, "").trim())
    .filter(Boolean);
}

function normalizeToolResult(item: string | { id?: string; tool?: string; output?: string; summary?: string }, index: number) {
  if (typeof item === "string") {
    return { id: `tool_${index + 1}`, tool: "unknown", text: item };
  }
  return {
    id: item.id ?? `tool_${index + 1}`,
    tool: item.tool ?? "unknown",
    text: [item.summary, item.output].filter(Boolean).join(" "),
  };
}

function lexicalOverlap(a: string, b: string): number {
  const left = keyTerms(a);
  const right = keyTerms(b);
  if (left.size === 0 || right.size === 0) return 0;
  return round2(jaccard(left, right));
}

function evidenceNeedForTask(task: string) {
  if (CODE_RE.test(task)) return "file line, test output, command output, or reproducible observation";
  if (RESEARCH_RE.test(task)) return "primary source, official docs, dated source, or direct citation";
  if (DEBUG_RE.test(task)) return "exact command, error text, logs, environment, and smallest reproduction";
  return "user input, direct source, or explicitly labeled inference";
}

function buildOutputContract(decision: string, target: string) {
  return {
    max_style: target === "critical" ? "concise, evidence-first, no unstated assumptions" : "concise, practical, uncertainty-aware",
    must_include: [
      "direct answer or explicit reason it cannot be answered yet",
      "evidence summary for factual claims",
      "verifiable pointer for each factual claim, or an explicit inference/unknown label",
      "uncertainties and assumptions",
      "verification performed or missing",
    ],
    must_not_include: [
      "unsupported certainty",
      "invented source details",
      "specific numbers, versions, API names, or dates without a pointer",
      "unverified current facts",
      "broad claims not tied to evidence",
      "unreconciled contradictions",
    ],
    decision,
  };
}

function buildCodexInstruction(
  decision: string,
  evidenceRequests: Array<{ claim: string; needed: string; reason: string }>,
  formalization: ReturnType<typeof formalizeProblem> | null,
  contradictions: Contradiction[],
  verificationQuestions: Array<{ question: string }> = [],
) {
  const verifySuffix =
    verificationQuestions.length > 0
      ? ` Answer these independently first (Chain-of-Verification), then reconcile: ${verificationQuestions
          .slice(0, 3)
          .map((item) => item.question)
          .join(" ")}`
      : "";
  const pointerRule = " Every factual claim needs a verifiable pointer (file:line, test id, URL plus quote, or evidence quote) or an explicit inference/unknown label.";
  if (decision === "ready") return `Answer now, but keep factual claims tied to provided evidence.${pointerRule}${verifySuffix}`;
  if (decision === "block") {
    return `Block the final answer. Resolve the contradiction first: ${contradictions[0]?.detail ?? "conflicting claims on a high-risk task"}.`;
  }
  if (decision === "revise") {
    return `Revise the draft to remove unsupported certainty, reconcile contradictions, label uncertainty, include verification status, and bind factual claims to pointers.${verifySuffix}`;
  }
  if (decision === "gather_evidence") {
    return `Collect evidence before answering: ${evidenceRequests.map((item) => item.needed).join("; ")}. Bind each factual claim to a verifiable pointer.${verifySuffix}`;
  }
  if (decision === "formalize") {
    return `Do not guess. Follow formalized next step: ${formalization?.solution_steps[0]?.action ?? "collect missing evidence"}.${verifySuffix}`;
  }
  return "Block final answer until the listed blockers are resolved.";
}

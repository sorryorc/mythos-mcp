// The recurrent-depth core.
//
// Mythos / latent-recurrent-depth reasoning iterates a reasoning *state* toward
// a fixed point, spending compute in proportion to difficulty and stopping when
// the state stops changing. This module makes that idea concrete and auditable:
//
//   belief_{t} = belief_{t-1} + lr * (target(state) - belief_{t-1})
//
// where `target` is derived from evidence strength, open unknowns, and detected
// contradictions. As the state stabilises, |belief_t - belief_{t-1}| -> 0 and we
// halt ("converged"). Hard inputs get a lower learning rate and a larger pass
// budget, so they consume more passes — adaptive compute, not a fixed loop. The
// old implementation just added `pass * 0.04` to confidence every iteration,
// which is monotonic by construction and carries no information; this replaces
// it with a real, content-driven contraction.

import type {
  Claim,
  Contradiction,
  DepthResult,
  Evidence,
  HaltReason,
  PassRecord,
  ReasoningState,
} from "../types.js";
import { CODE_RE, clamp01, hasAbsoluteLanguage } from "./text.js";
import { EVIDENCE_WEIGHT, contradictionLoad, detectContradictions } from "./analysis.js";

export const DEFAULT_EPSILON = 0.02;
const NEUTRAL_BASE = 0.15; // belief floor with zero supporting evidence

function evidenceStrength(evidence: Evidence[]): number {
  // Diminishing returns: independent evidence items each chip away at doubt.
  let doubt = 1;
  for (const item of evidence) {
    doubt *= 1 - clamp01(EVIDENCE_WEIGHT[item.type] * 0.7);
  }
  return clamp01(1 - doubt);
}

function unknownPenalty(count: number): number {
  return clamp01(1 - Math.exp(-count * 0.35)) * 0.5;
}

/** The fixed point the belief relaxes toward, given the current state. */
export function beliefTarget(evidence: Evidence[], unknowns: string[], contradictions: Contradiction[]): number {
  const support = evidenceStrength(evidence);
  const base = NEUTRAL_BASE + (1 - NEUTRAL_BASE) * support;
  return clamp01(base - unknownPenalty(unknowns.length) - contradictionLoad(contradictions) * 0.6);
}

/** Difficulty in [0,1]; drives learning rate and the recommended pass budget. */
export function estimateDifficulty(
  evidence: Evidence[],
  unknowns: string[],
  contradictions: Contradiction[],
  hypothesis: string,
): number {
  const support = evidenceStrength(evidence);
  const unknownLoad = clamp01(1 - Math.exp(-unknowns.length * 0.3));
  const contraLoad = contradictionLoad(contradictions);
  const absRisk = hasAbsoluteLanguage(hypothesis) && support < 0.5 ? 0.15 : 0;
  return clamp01(0.55 * (1 - support) + 0.2 * unknownLoad + 0.3 * contraLoad + absRisk);
}

function learningRate(difficulty: number): number {
  // Easy problems snap to the fixed point; hard problems creep, using more passes.
  return clamp01(0.85 - 0.45 * difficulty);
}

function buildNextChecks(task: string, evidence: Evidence[], unknowns: string[], contradictions: Contradiction[]): string[] {
  const checks: string[] = [];
  if (evidence.length === 0) checks.push("Add at least one concrete evidence item before finalizing.");
  if (unknowns.length > 0) checks.push("Resolve or explicitly label the open unknowns.");
  if (contradictions.length > 0) checks.push("Resolve the detected contradictions or present them as explicit tradeoffs.");
  if (CODE_RE.test(task) && !evidence.some((item) => item.type === "test_result")) {
    checks.push("Run or cite a verification step (test / command output).");
  }
  return [...new Set(checks)];
}

function sign(value: number): number {
  return value > 0 ? 1 : value < 0 ? -1 : 0;
}

export interface DepthInput {
  task: string;
  hypothesis: string;
  evidence: Evidence[];
  unknowns: string[];
  /** When provided, contradictions are recomputed from claims each pass (content-aware). */
  claims?: Claim[];
  /** Pre-detected contradictions, used when `claims` is not supplied. */
  contradictions?: Contradiction[];
  max_passes: number;
  min_passes?: number;
  epsilon?: number;
  initial_belief?: number;
  /** Huginn-style exit rule: latent_diff (default) exits on |delta|; ema on a smoothed delta. */
  exit_criterion?: "latent_diff" | "ema";
  exit_threshold?: number;
}

export function runRecurrentDepth(input: DepthInput): DepthResult {
  const epsilon = input.epsilon ?? DEFAULT_EPSILON;
  const minPasses = Math.max(1, input.min_passes ?? 1);
  const maxPasses = Math.max(minPasses, input.max_passes);
  const contradictions = input.claims
    ? detectContradictions(input.claims, input.evidence)
    : input.contradictions ?? [];
  const difficulty = estimateDifficulty(input.evidence, input.unknowns, contradictions, input.hypothesis);
  const lr = learningRate(difficulty);
  const criterion = input.exit_criterion ?? "latent_diff";
  const exitThreshold = input.exit_threshold ?? epsilon;
  let emaDelta = 1;

  const passes: PassRecord[] = [];
  const trace: string[] = [];
  let belief = clamp01(input.initial_belief ?? 0);
  let prevSignedDelta: number | null = null;
  let oscillation = false;
  let converged = false;
  let lastDelta = 1;

  for (let pass = 1; pass <= maxPasses; pass += 1) {
    const target = beliefTarget(input.evidence, input.unknowns, contradictions);
    const nextBelief = clamp01(belief + lr * (target - belief));
    const signedDelta = nextBelief - belief;
    const delta = Math.abs(signedDelta);
    lastDelta = delta;

    if (prevSignedDelta !== null && sign(signedDelta) !== sign(prevSignedDelta) && delta > 0.02) {
      oscillation = true;
    }
    prevSignedDelta = signedDelta;
    belief = nextBelief;
    emaDelta = pass === 1 ? delta : 0.5 * delta + 0.5 * emaDelta;

    const next_checks = buildNextChecks(input.task, input.evidence, input.unknowns, contradictions);
    const note =
      delta < epsilon
        ? "state stable (delta below epsilon)"
        : `relaxing toward target ${target.toFixed(2)} (lr ${lr.toFixed(2)})`;
    passes.push({
      pass,
      belief: Number(belief.toFixed(4)),
      target: Number(target.toFixed(4)),
      delta: Number(delta.toFixed(4)),
      contradictions: contradictions.length,
      unknowns: input.unknowns.length,
      next_checks,
      note,
    });
    trace.push(`pass ${pass}: belief ${belief.toFixed(3)} -> target ${target.toFixed(3)} (delta ${delta.toFixed(3)})`);

    if (oscillation) break;
    const exitSignal = criterion === "ema" ? emaDelta : delta;
    if (pass >= minPasses && exitSignal < exitThreshold) {
      converged = true;
      break;
    }
  }

  const finalContradictions = contradictions;
  const finalUnknowns = input.unknowns;
  const finalChecks = buildNextChecks(input.task, input.evidence, finalUnknowns, finalContradictions);

  let halted_reason: HaltReason;
  if (oscillation) {
    halted_reason = "oscillation";
  } else if (!converged) {
    halted_reason = "max_passes";
  } else if (belief < 0.5 && (finalUnknowns.length > 0 || finalContradictions.length > 0)) {
    halted_reason = "stalled";
  } else if (finalChecks.length === 0) {
    halted_reason = "no_open_checks";
  } else {
    halted_reason = "converged";
  }

  let recommended_additional_passes = 0;
  if (halted_reason === "max_passes" && lastDelta > epsilon) {
    const remaining = Math.ceil(Math.log(epsilon / lastDelta) / Math.log(1 - lr));
    recommended_additional_passes = Math.max(1, Math.min(4, Number.isFinite(remaining) ? remaining : 1));
  }

  const final_state: ReasoningState = {
    pass: passes.length,
    task: input.task,
    hypothesis: input.hypothesis,
    belief: Number(belief.toFixed(4)),
    evidence: input.evidence,
    unknowns: finalUnknowns,
    contradictions: finalContradictions,
    delta: Number(lastDelta.toFixed(4)),
    next_checks: finalChecks,
  };

  return {
    passes,
    final_state,
    converged,
    halted_reason,
    compute_used: passes.length,
    recommended_additional_passes,
    difficulty: Number(difficulty.toFixed(3)),
    trace,
  };
}

/**
 * One incremental relaxation step that carries prior state forward — backs the
 * `mythos_pass` tool, which lets a caller feed evidence in across turns.
 */
export function advanceState(
  prev: Partial<ReasoningState> | undefined,
  input: { task: string; hypothesis?: string; evidence?: Evidence[]; unknowns?: string[]; claims?: Claim[]; max_passes?: number },
): ReasoningState & { confidence: number; should_continue: boolean; halted_reason: HaltReason | null } {
  const priorPass = prev?.pass ?? 0;
  const task = input.task || prev?.task || "";
  const hypothesis = input.hypothesis ?? prev?.hypothesis ?? task;
  const evidence = [...(prev?.evidence ?? []), ...(input.evidence ?? [])];
  const unknowns = [...new Set([...(prev?.unknowns ?? []), ...(input.unknowns ?? [])])];
  const contradictions = input.claims
    ? detectContradictions(input.claims, evidence)
    : prev?.contradictions ?? [];
  const difficulty = estimateDifficulty(evidence, unknowns, contradictions, hypothesis);
  const lr = learningRate(difficulty);
  const target = beliefTarget(evidence, unknowns, contradictions);
  const prevBelief = prev?.belief ?? 0;
  const belief = clamp01(prevBelief + lr * (target - prevBelief));
  const delta = Math.abs(belief - prevBelief);
  const next_checks = buildNextChecks(task, evidence, unknowns, contradictions);
  const maxPasses = input.max_passes ?? 3;
  const pass = priorPass + 1;
  const should_continue = pass < maxPasses && (delta >= DEFAULT_EPSILON || next_checks.length > 0);
  const halted_reason: HaltReason | null = should_continue
    ? null
    : delta < DEFAULT_EPSILON
      ? next_checks.length === 0
        ? "no_open_checks"
        : belief < 0.5
          ? "stalled"
          : "converged"
      : "max_passes";

  return {
    pass,
    task,
    hypothesis,
    belief: Number(belief.toFixed(4)),
    evidence,
    unknowns,
    contradictions,
    delta: Number(delta.toFixed(4)),
    next_checks,
    confidence: Number(belief.toFixed(4)),
    should_continue,
    halted_reason,
  };
}

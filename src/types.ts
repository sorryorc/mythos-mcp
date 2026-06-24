// Core type definitions for the Mythos Reasoning MCP (v0.2 recurrent depth).
//
// The MCP runs no LLM. It is a deterministic verification + recurrent-depth
// layer. These types are the shared vocabulary between the text/analysis
// libraries, the recurrent engine, and the public tools.

export type TaskMode =
  | "code_review"
  | "implementation"
  | "research"
  | "debugging"
  | "analysis"
  | "general";

export type RiskLevel = "low" | "medium" | "high";

export type BudgetMode = "off" | "lite" | "standard" | "deep" | "max";

export type ResponseSource = "fable5" | "opus_fallback" | "unknown";

/**
 * Host-model test-time-compute effort dial (Fable 5 / Mythos 5-class models).
 * The MCP no longer *simulates* reasoning depth with passes; it recommends the
 * effort the host model should spend, and governs *when* that spend is worth it.
 */
export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export type EvidenceType =
  | "file_line"
  | "test_result"
  | "docs"
  | "web"
  | "user_input"
  | "inference"
  | "unknown";

export interface Evidence {
  type: EvidenceType;
  source: string;
  summary: string;
}

export interface Claim {
  claim: string;
  evidence_type?: EvidenceType;
  source?: string;
  /** Caller-stated confidence in [0,1]. Compared against evidence-derived confidence for calibration. */
  confidence?: number;
}

export type ClaimStatus = "supported" | "needs_more_evidence" | "unsupported";

/**
 * Risk tags flag hallucination-prone surface features of a claim
 * (absolute language, bare numbers, versions, dates, URLs, quotes, API names).
 */
export type RiskTag =
  | "absolute_language"
  | "specific_number"
  | "version"
  | "date"
  | "url"
  | "quote"
  | "api_identifier"
  | "named_entity";

export interface VerifiedClaim extends Claim {
  evidence_type: EvidenceType;
  /** Evidence-derived confidence in [0,1]. */
  confidence: number;
  /** Caller-stated confidence, or null if none was supplied. */
  stated_confidence: number | null;
  /** max(0, stated - evidence): how much the caller over-claims relative to evidence. */
  calibration_gap: number;
  status: ClaimStatus;
  risk_tags: RiskTag[];
  issue: string | null;
}

export type ContradictionKind = "negation" | "modal" | "numeric" | "evidence_mismatch";

export interface Contradiction {
  kind: ContradictionKind;
  claim_a: string;
  claim_b: string;
  detail: string;
  severity: RiskLevel;
}

export interface CalibrationReport {
  /** 1 = well-calibrated or conservative; lower = systematically overconfident. */
  calibration_score: number;
  mean_overconfidence: number;
  max_overconfidence: number;
  overconfident_claims: number;
  /** Claims whose stated confidence is well below evidence (information left on the table). */
  underconfident_claims: number;
  /** Brier score (proper scoring rule) of stated confidence vs realized support; lower is better. */
  brier_score: number;
  /** Expected calibration error over confidence bins; 0 = perfectly calibrated. */
  ece: number;
}

export interface Assumption {
  assumption: string;
  basis: string;
  /** Loss if the assumption is false, on a 1-10 scale. */
  risk_if_false: number;
  evidence_needed: string;
  /** Verification priority = risk_if_false / cost, higher first. */
  expected_value: number;
}

export interface Probe {
  scenario: string;
  category: string;
  why_it_matters: string;
  /** Whether the draft already addresses this scenario. */
  covered: boolean;
  recommendation: string;
  severity: RiskLevel;
}

/** A single relaxation step of the recurrent-depth core. */
export interface PassRecord {
  pass: number;
  /** Current confidence in the hypothesis after this pass, in [0,1]. */
  belief: number;
  /** Fixed-point target the belief is relaxing toward this pass. */
  target: number;
  /** |belief_t - belief_{t-1}|, the convergence signal. */
  delta: number;
  contradictions: number;
  unknowns: number;
  next_checks: string[];
  note: string;
}

export type HaltReason =
  | "converged"
  | "no_open_checks"
  | "max_passes"
  | "oscillation"
  | "stalled";

export interface ReasoningState {
  pass: number;
  task: string;
  hypothesis: string;
  belief: number;
  evidence: Evidence[];
  unknowns: string[];
  contradictions: Contradiction[];
  delta: number;
  next_checks: string[];
}

export interface DepthResult {
  passes: PassRecord[];
  final_state: ReasoningState;
  converged: boolean;
  halted_reason: HaltReason;
  /** Number of passes actually spent (adaptive compute used). */
  compute_used: number;
  /** Suggested extra passes if not yet converged; 0 when converged. */
  recommended_additional_passes: number;
  /** Estimated difficulty in [0,1] that drove the compute budget. */
  difficulty: number;
  trace: string[];
}

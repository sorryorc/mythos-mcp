// Analytical layer: consistency, calibration, assumption mining, and
// adversarial probing. All deterministic and heuristic — the goal is to make
// failure modes *visible*, not to prove truth.

import type {
  Assumption,
  CalibrationReport,
  Claim,
  Contradiction,
  Evidence,
  EvidenceType,
  Probe,
  RiskLevel,
  TaskMode,
  VerifiedClaim,
} from "../types.js";
import {
  CODE_RE,
  DEBUG_RE,
  FALLIBLE_RE,
  RESEARCH_RE,
  RISK_DOMAIN_RE,
  clamp01,
  hasAbsoluteLanguage,
  hasNegation,
  hasUnsourcedSpecifics,
  jaccard,
  keyTerms,
  numbersIn,
  versionsIn,
} from "./text.js";

// ---------------------------------------------------------------------------
// Evidence weighting (single shared, documented model)
// ---------------------------------------------------------------------------

/**
 * Prior confidence contributed by each evidence type, before source / language
 * adjustments. Ordered by how directly the evidence ties a claim to reality.
 */
export const EVIDENCE_WEIGHT: Record<EvidenceType, number> = {
  test_result: 0.92,
  file_line: 0.85,
  docs: 0.8,
  web: 0.68,
  user_input: 0.58,
  inference: 0.35,
  unknown: 0.0,
};

/**
 * Evidence-derived confidence for a claim in [0,1]. This is deliberately
 * independent of the caller's *stated* confidence so the two can be compared
 * for calibration.
 */
export function evidenceConfidence(claim: Claim): number {
  const type = claim.evidence_type ?? "unknown";
  const hasSource = Boolean(claim.source && claim.source.trim());
  let score = EVIDENCE_WEIGHT[type];

  // A cited source lifts confidence; an evidence-typed claim with no source is weaker.
  if (hasSource) score = Math.min(1, score + 0.1);
  else if (type !== "unknown") score -= 0.15;
  // Absolute language backed only by inference/unknown is a classic overreach.
  if (hasAbsoluteLanguage(claim.claim) && (type === "inference" || type === "unknown")) score -= 0.2;
  // Bare specifics (numbers/versions/dates/quotes) without a source are hallucination-prone.
  if (hasUnsourcedSpecifics(claim.claim) && !hasSource) score -= 0.15;

  return clamp01(score);
}

// ---------------------------------------------------------------------------
// Contradiction / consistency detection
// ---------------------------------------------------------------------------

const GENERIC_SOURCE_RE =
  /^(assumption|guess|reasoning|inference|policy|rule|none|n\/a|missing|required|verification|common\s+sense|experience|memory)\b/i;

const SEVERITY_RANK: Record<RiskLevel, number> = { low: 1, medium: 2, high: 3 };

interface ClaimSignal {
  text: string;
  terms: Set<string>;
  negation: boolean;
  absolute: boolean;
  fallible: boolean;
  numbers: string[];
  versions: string[];
}

function signal(text: string): ClaimSignal {
  return {
    text,
    terms: keyTerms(text),
    negation: hasNegation(text),
    absolute: hasAbsoluteLanguage(text),
    fallible: FALLIBLE_RE.test(text),
    numbers: numbersIn(text),
    versions: versionsIn(text),
  };
}

function disjoint(a: string[], b: string[]): boolean {
  if (!a.length || !b.length) return false;
  return !a.some((value) => b.includes(value));
}

/**
 * Detect likely contradictions among claims, plus claim/evidence mismatches.
 * At most one (strongest) structural contradiction is reported per claim pair.
 */
export function detectContradictions(claims: Claim[], evidence: Evidence[] = []): Contradiction[] {
  const signals = claims.map((claim) => signal(claim.claim));
  const found: Contradiction[] = [];

  for (let i = 0; i < signals.length; i += 1) {
    for (let j = i + 1; j < signals.length; j += 1) {
      const a = signals[i];
      const b = signals[j];
      const sim = jaccard(a.terms, b.terms);
      if (sim < 0.34) continue;

      // Strongest first: negation > modal > version > numeric.
      if (sim >= 0.5 && a.negation !== b.negation) {
        found.push({
          kind: "negation",
          claim_a: a.text,
          claim_b: b.text,
          detail: "One claim affirms what the other negates about the same subject.",
          severity: a.absolute || b.absolute ? "high" : "medium",
        });
        continue;
      }
      if ((a.absolute && b.fallible) || (b.absolute && a.fallible)) {
        found.push({
          kind: "modal",
          claim_a: a.text,
          claim_b: b.text,
          detail: "One claim is absolute while the other allows failure/exceptions for the same subject.",
          severity: "medium",
        });
        continue;
      }
      if (a.versions.length && b.versions.length && disjoint(a.versions, b.versions)) {
        found.push({
          kind: "numeric",
          claim_a: a.text,
          claim_b: b.text,
          detail: `Conflicting versions: ${a.versions.join("/")} vs ${b.versions.join("/")}.`,
          severity: "medium",
        });
        continue;
      }
      if (sim >= 0.55 && a.numbers.length && b.numbers.length && disjoint(a.numbers, b.numbers)) {
        found.push({
          kind: "numeric",
          claim_a: a.text,
          claim_b: b.text,
          detail: `Conflicting figures: ${a.numbers.join("/")} vs ${b.numbers.join("/")}.`,
          severity: "low",
        });
      }
    }
  }

  // Claim cites a source that nothing in the evidence set corroborates.
  if (evidence.length) {
    const evidenceTerms = evidence.map((item) => keyTerms(`${item.source} ${item.summary}`));
    for (const claim of claims) {
      const source = claim.source?.trim();
      if (!source || GENERIC_SOURCE_RE.test(source)) continue;
      const sourceTerms = keyTerms(source);
      const corroborated = evidenceTerms.some((terms) => jaccard(sourceTerms, terms) >= 0.25);
      if (!corroborated) {
        found.push({
          kind: "evidence_mismatch",
          claim_a: claim.claim,
          claim_b: `cited source: ${source}`,
          detail: "Claim cites a source that no provided evidence item corroborates.",
          severity: "low",
        });
      }
    }
  }

  const seen = new Set<string>();
  return found
    .filter((item) => {
      const key = `${item.kind}|${item.claim_a}|${item.claim_b}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((x, y) => SEVERITY_RANK[y.severity] - SEVERITY_RANK[x.severity])
    .slice(0, 12);
}

export function contradictionLoad(contradictions: Contradiction[]): number {
  // Saturating penalty in [0,1) used by the recurrent core and scoring.
  const raw = contradictions.reduce((sum, item) => sum + SEVERITY_RANK[item.severity] * 0.12, 0);
  return clamp01(1 - Math.exp(-raw)) * 0.9;
}

// ---------------------------------------------------------------------------
// Calibration
// ---------------------------------------------------------------------------

export function calibrate(verified: VerifiedClaim[]): CalibrationReport {
  const gapped = verified.filter((claim) => claim.stated_confidence != null);
  const gaps = gapped.map((claim) => claim.calibration_gap);
  const mean = gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : 0;
  const max = gaps.length ? Math.max(...gaps) : 0;
  const overconfident = gapped.filter((claim) => claim.calibration_gap > 0.15).length;
  const underconfident = gapped.filter(
    (claim) => claim.stated_confidence != null && claim.confidence - claim.stated_confidence > 0.2,
  ).length;
  const calibration_score = clamp01(1 - mean * 1.6 - (max > 0.4 ? 0.1 : 0));

  // Proper scoring rules: treat a claim's "supported" status as the realized outcome
  // for its stated confidence (Brier = mean squared error; ECE = binned |acc - conf|).
  const preds = gapped.map((claim) => claim.stated_confidence as number);
  const outcomes = gapped.map((claim) => (claim.status === "supported" ? 1 : 0));
  const brier = preds.length
    ? preds.reduce((sum, p, i) => sum + (p - outcomes[i]) ** 2, 0) / preds.length
    : 0;
  let ece = 0;
  if (preds.length) {
    const bins = 5;
    for (let b = 0; b < bins; b += 1) {
      const lo = b / bins;
      const hi = (b + 1) / bins;
      const inBin = preds
        .map((p, i) => ({ p, o: outcomes[i] }))
        .filter(({ p }) => (b === bins - 1 ? p >= lo && p <= hi : p >= lo && p < hi));
      if (!inBin.length) continue;
      const conf = inBin.reduce((acc, x) => acc + x.p, 0) / inBin.length;
      const acc = inBin.reduce((sum, x) => sum + x.o, 0) / inBin.length;
      ece += (inBin.length / preds.length) * Math.abs(acc - conf);
    }
  }

  return {
    calibration_score,
    mean_overconfidence: Number(mean.toFixed(3)),
    max_overconfidence: Number(max.toFixed(3)),
    overconfident_claims: overconfident,
    underconfident_claims: underconfident,
    brier_score: Number(brier.toFixed(3)),
    ece: Number(ece.toFixed(3)),
  };
}

// ---------------------------------------------------------------------------
// Assumption mining
// ---------------------------------------------------------------------------

function shorten(text: string, max = 80): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function evidenceNeed(mode: TaskMode): string {
  if (mode === "implementation" || mode === "code_review") return "file line, test output, or reproducible run";
  if (mode === "debugging") return "exact command, error text, and environment";
  if (mode === "research") return "primary source, official docs, or dated citation";
  return "direct source or explicitly labeled inference";
}

export function mineAssumptions(input: {
  task: string;
  answer_draft: string;
  claims: Claim[];
  evidence: Evidence[];
  mode: TaskMode;
  loss_if_wrong: number;
}): Assumption[] {
  const { task, answer_draft, claims, evidence, mode } = input;
  const loss = Math.max(1, Math.min(10, input.loss_if_wrong));
  const need = evidenceNeed(mode);
  const draftAndTask = `${task} ${answer_draft}`;
  const out: Assumption[] = [];

  const push = (assumption: string, basis: string, bump: number, cost: number) => {
    const risk = Math.max(1, Math.min(10, Math.round(loss + bump)));
    out.push({
      assumption,
      basis,
      risk_if_false: risk,
      evidence_needed: need,
      expected_value: Number((risk / cost).toFixed(2)),
    });
  };

  for (const claim of claims) {
    const type = claim.evidence_type ?? "unknown";
    const hasSource = Boolean(claim.source && claim.source.trim());
    if ((type === "unknown" || type === "inference") && !hasSource) {
      push(`Treats "${shorten(claim.claim)}" as established without a cited source.`, "claim lacks direct evidence", 0, 2);
    }
    if (hasAbsoluteLanguage(claim.claim)) {
      push(`Assumes "${shorten(claim.claim)}" holds in all cases, with no exceptions.`, "absolute language", 1, 1.5);
    }
    if (hasUnsourcedSpecifics(claim.claim) && !hasSource) {
      push(`Assumes the specific value(s) in "${shorten(claim.claim)}" are exact and current.`, "bare specifics without a source", 1, 2);
    }
  }

  const types = new Set(evidence.map((item) => item.type));
  if (CODE_RE.test(draftAndTask) && !types.has("test_result")) {
    push("Assumes the code behaves as written without executing it.", "no test_result evidence for a code task", 1, 2);
  }
  if (RESEARCH_RE.test(draftAndTask) && !types.has("docs") && !types.has("web")) {
    push("Assumes current external facts without consulting a primary source.", "no docs/web evidence for a current-information task", 2, 2);
  }
  if (DEBUG_RE.test(draftAndTask) && !types.has("file_line") && !types.has("test_result")) {
    push("Assumes the root cause without the failing command and error output.", "no concrete failure evidence for a debugging task", 1, 2);
  }
  if (RISK_DOMAIN_RE.test(draftAndTask) && evidence.length === 0) {
    push("Assumes a high-stakes action is safe with no supporting evidence.", "risk-domain task with zero evidence", 2, 2);
  }

  const seen = new Set<string>();
  return out
    .filter((item) => (seen.has(item.assumption) ? false : (seen.add(item.assumption), true)))
    .sort((a, b) => b.expected_value - a.expected_value)
    .slice(0, 8);
}

// ---------------------------------------------------------------------------
// Adversarial / counterfactual probing
// ---------------------------------------------------------------------------

interface ProbeTemplate {
  scenario: string;
  category: string;
  why_it_matters: string;
  keywords: RegExp;
  recommendation: string;
  severity: RiskLevel;
}

const GENERIC_PROBES: ProbeTemplate[] = [
  { scenario: "Empty or missing input", category: "input", why_it_matters: "Empty collections / null fields are the most common crash source.", keywords: /\b(empty|null|nil|undefined|missing|none|no\s+data)\b|为空|空值|缺失/i, recommendation: "State behavior for empty/missing input.", severity: "medium" },
  { scenario: "Malformed or unexpected input", category: "input", why_it_matters: "Unvalidated input causes silent corruption or exceptions.", keywords: /\b(malformed|invalid|unexpected|validate|sanitize|parse\s+error)\b|非法|畸形|校验|无效/i, recommendation: "Note validation or how malformed input is rejected.", severity: "medium" },
  { scenario: "Very large input / scale", category: "scale", why_it_matters: "Behavior at small N rarely predicts behavior at large N.", keywords: /\b(large|scale|performance|memory|throughput|pagination|batch|big)\b|大规模|性能|分页|批量/i, recommendation: "State scaling limits or complexity.", severity: "low" },
  { scenario: "Concurrent / duplicate execution", category: "concurrency", why_it_matters: "Shared state and retries create races and double effects.", keywords: /\b(concurren|race|parallel|duplicate|idempoten|lock|atomic)\b|并发|竞态|幂等|重复|加锁/i, recommendation: "Note idempotency / locking if shared state is touched.", severity: "medium" },
  { scenario: "Timeout / network failure", category: "reliability", why_it_matters: "Remote calls fail partially and slowly, not just cleanly.", keywords: /\b(timeout|retry|network|offline|unreachable|backoff|circuit)\b|超时|重试|网络|离线|退避/i, recommendation: "Describe timeout / retry / failure handling.", severity: "medium" },
  { scenario: "Permission / auth denied", category: "security", why_it_matters: "Missing-permission paths are often untested and leak errors.", keywords: /\b(permission|denied|unauthor|forbidden|access\s+control|role)\b|权限|拒绝|未授权|访问控制/i, recommendation: "State behavior when permission is denied.", severity: "medium" },
  { scenario: "Partial failure / rollback", category: "reliability", why_it_matters: "Multi-step operations can half-complete and corrupt state.", keywords: /\b(rollback|partial|transaction|compensat|cleanup|atomic)\b|回滚|部分|事务|清理/i, recommendation: "Describe rollback / cleanup on partial failure.", severity: "medium" },
];

const MODE_PROBES: Partial<Record<TaskMode, ProbeTemplate[]>> = {
  implementation: [
    { scenario: "Boundary / off-by-one", category: "logic", why_it_matters: "First/last elements and zero-length ranges break naive loops.", keywords: /\b(boundary|off-by-one|first|last|index|range|inclusive|exclusive)\b|边界|索引|区间/i, recommendation: "Check boundary indices explicitly.", severity: "medium" },
    { scenario: "Unicode / locale / encoding", category: "i18n", why_it_matters: "ASCII assumptions fail on multibyte and locale-specific input.", keywords: /\b(unicode|utf|locale|encoding|timezone|i18n|multibyte)\b|编码|本地化|时区/i, recommendation: "Note encoding / locale assumptions.", severity: "low" },
    { scenario: "Numeric overflow / precision", category: "logic", why_it_matters: "Integer overflow and float precision cause subtle wrong results.", keywords: /\b(overflow|precision|float|rounding|bigint|underflow)\b|溢出|精度|浮点/i, recommendation: "State numeric range / precision assumptions.", severity: "low" },
  ],
  code_review: [
    { scenario: "Error propagation / swallowed exceptions", category: "logic", why_it_matters: "Silently caught errors hide real failures.", keywords: /\b(catch|swallow|propagat|rethrow|error\s+handling|exception)\b|捕获|吞掉|异常处理/i, recommendation: "Confirm errors propagate or are logged.", severity: "medium" },
    { scenario: "Resource cleanup / leaks", category: "reliability", why_it_matters: "Unclosed handles/connections leak under load.", keywords: /\b(close|cleanup|leak|dispose|finally|release|handle)\b|关闭|清理|泄漏|释放/i, recommendation: "Verify resources are released on all paths.", severity: "medium" },
  ],
  debugging: [
    { scenario: "Environment / version mismatch", category: "environment", why_it_matters: "Works-on-my-machine bugs come from env and version drift.", keywords: /\b(environment|version|dependency|os|platform|path|env\s+var)\b|环境|版本|依赖|平台/i, recommendation: "Compare versions / environment before concluding.", severity: "medium" },
    { scenario: "Transient vs persistent failure", category: "reliability", why_it_matters: "A one-off failure and a deterministic bug need different fixes.", keywords: /\b(transient|intermittent|reproduc|consistent|flaky|sometimes)\b|偶发|间歇|复现|稳定/i, recommendation: "Establish whether the failure reproduces deterministically.", severity: "medium" },
  ],
  research: [
    { scenario: "Source out of date", category: "currency", why_it_matters: "Prices, APIs, laws, and leaders change after training data.", keywords: /\b(as\s+of|current|latest|updated|date|outdated|stale)\b|截至|最新|过时|更新/i, recommendation: "Cite a dated, current source.", severity: "high" },
    { scenario: "Conflicting / regional sources", category: "currency", why_it_matters: "Sources disagree and rules vary by region.", keywords: /\b(conflict|differ|region|jurisdiction|varies|depends\s+on\s+region)\b|冲突|地区|司法|因地区/i, recommendation: "Reconcile conflicting sources or scope by region.", severity: "medium" },
  ],
};

const RISK_PROBES: ProbeTemplate[] = [
  { scenario: "Injection / untrusted input", category: "security", why_it_matters: "Untrusted input in queries/commands enables injection.", keywords: /\b(injection|sanitize|escape|parameteriz|sql|xss|untrusted)\b|注入|转义|参数化/i, recommendation: "Confirm untrusted input is escaped/parameterized.", severity: "high" },
  { scenario: "Secret / credential leakage", category: "security", why_it_matters: "Secrets in logs, errors, or URLs leak silently.", keywords: /\b(secret|credential|token|password|redact|leak|log)\b|密钥|凭证|密码|脱敏|泄漏/i, recommendation: "Confirm secrets are never logged or returned.", severity: "high" },
  { scenario: "Irreversible / destructive action", category: "safety", why_it_matters: "Deletes and migrations can be unrecoverable.", keywords: /\b(backup|reversible|confirm|dry-run|undo|recover|destructive)\b|备份|可逆|确认|演练|恢复/i, recommendation: "Require backup / dry-run / confirmation before destructive steps.", severity: "high" },
];

export function probeEdgeCases(input: { task: string; answer_draft: string; mode: TaskMode }): Probe[] {
  const haystack = `${input.task}\n${input.answer_draft}`.toLowerCase();
  const isRisk = RISK_DOMAIN_RE.test(`${input.task} ${input.answer_draft}`);
  const templates: ProbeTemplate[] = [
    ...GENERIC_PROBES,
    ...(MODE_PROBES[input.mode] ?? []),
    ...(isRisk ? RISK_PROBES : []),
  ];

  const probes = templates.map((template) => ({
    scenario: template.scenario,
    category: template.category,
    why_it_matters: template.why_it_matters,
    covered: template.keywords.test(haystack),
    recommendation: template.recommendation,
    severity: template.severity,
  }));

  return probes
    .sort((a, b) => {
      if (a.covered !== b.covered) return a.covered ? 1 : -1;
      return SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    })
    .slice(0, 12);
}

// ---------------------------------------------------------------------------
// Semantic entropy (Farquhar et al., Nature 2024) — clustering proxy
// ---------------------------------------------------------------------------

/** Clustering terms: content words plus salient numbers/versions (strong factual anchors). */
function clusterTerms(text: string): Set<string> {
  const terms = keyTerms(text);
  for (const n of numbersIn(text)) terms.add(`#${n}`);
  for (const v of versionsIn(text)) terms.add(`v${v}`);
  return terms;
}

/**
 * Cluster answers by semantic equivalence using a term-similarity union-find.
 * Lexical Jaccard is a cheap stand-in for the entailment model used in the
 * semantic-entropy paper; numbers/versions are added because factual answers
 * often agree on a value while wording differs.
 */
export function semanticClusters(answers: string[], threshold = 0.4): number[] {
  const terms = answers.map((answer) => clusterTerms(answer));
  const parent = answers.map((_, i) => i);
  const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  for (let i = 0; i < answers.length; i += 1) {
    for (let j = i + 1; j < answers.length; j += 1) {
      if (jaccard(terms[i], terms[j]) >= threshold) parent[find(i)] = find(j);
    }
  }
  return answers.map((_, i) => find(i));
}

/**
 * Semantic entropy over a set of candidate answers: low entropy / high dominant
 * share means the model keeps saying the same thing (confident); high entropy
 * means it confabulates differently each time (hallucination risk).
 */
export function semanticEntropy(answers: string[], threshold = 0.4) {
  const n = answers.length;
  if (n === 0) return { cluster_count: 0, entropy: 0, normalized_entropy: 0, dominant_share: 1 };
  const ids = semanticClusters(answers, threshold);
  const counts = new Map<number, number>();
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  const sizes = [...counts.values()];
  const probs = sizes.map((c) => c / n);
  const entropy = -probs.reduce((sum, p) => sum + (p > 0 ? p * Math.log(p) : 0), 0);
  const normalized = sizes.length > 1 ? entropy / Math.log(sizes.length) : 0;
  return {
    cluster_count: sizes.length,
    entropy: Number(entropy.toFixed(3)),
    normalized_entropy: Number(normalized.toFixed(3)),
    dominant_share: Number((Math.max(...sizes) / n).toFixed(3)),
  };
}

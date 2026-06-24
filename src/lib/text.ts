// Deterministic text heuristics shared across the Mythos tools.
//
// None of this is "understanding" — it is surface analysis tuned to surface
// the features that correlate with hallucination risk: absolute language,
// bare specifics (numbers / versions / dates / quotes / API names), negation,
// and hedging. Bilingual (English + common Chinese) by design.

import type { Claim, EvidenceType, RiskTag } from "../types.js";

export const ABSOLUTE_RE =
  /\b(always|never|every|all|none|guarantees?|guaranteed|certainly|definitely|undoubtedly|must|cannot|can't|impossible|absolutely|100%|no\s+way)\b|一定|必然|永远|绝不|绝对|保证|不可能|必须|肯定|铁定/i;

export const HEDGE_RE =
  /\b(may|might|could|likely|probably|perhaps|appears?|seems?|suggests?|sometimes|often|usually|generally|approximately|roughly|around|about|possibly|tends?\s+to|in\s+(?:some|many)\s+cases|i\s+think|it\s+depends)\b|可能|也许|大概|似乎|通常|往往|大约|倾向|视情况|取决于/i;

export const NEGATION_RE =
  /\b(no|not|never|cannot|can't|won't|isn't|aren't|doesn't|don't|without|fails?|failed|failing|lacks?|missing|absent)\b|不|没有|无法|缺少|缺失|失败|不会|不能|未/i;

/** Language that signals partial / conditional behavior — the opposite pole of ABSOLUTE_RE. */
export const FALLIBLE_RE =
  /\b(sometimes|occasionally|may\s+fail|can\s+fail|not\s+always|edge\s+cases?|unreliable|flaky|intermittent|depends\s+on|under\s+(?:some|certain)\s+conditions)\b|有时|偶尔|可能失败|不总是|不一定|视情况/i;

/**
 * Negated absolutes read as hedges, not overconfidence: "cannot guarantee",
 * "no guarantee", "not always". Without this, the token-level absolute
 * detector misfires on phrases that actually express uncertainty.
 */
export const NEGATED_ABSOLUTE_RE =
  /\b(?:can(?:'?t|not)|cannot|could\s+not|wo(?:n'?t)|will\s+not|do(?:es)?\s*n'?t|not|no|never|without)\s+(?:guarantee[ds]?|ensure[ds]?|promise[ds]?|always|necessarily|certain|sure)\b|无法保证|不能保证|不保证|不一定|不总是|未必/i;

export const CODE_RE =
  /\b(code|function|class|method|bug|test|api|sdk|stack|trace|exception|repo|file|line|commit|build|compile|module|import|dependency)\b|实现|代码|报错|测试|接口|仓库|函数|编译|依赖|模块/i;

export const RESEARCH_RE =
  /\b(latest|current|today|recent|news|price|cost|law|regulation|docs?|documentation|github|paper|release|version|changelog|as\s+of)\b|最近|最新|今天|当前|法规|法律|文档|论文|资料|价格|发布|版本/i;

export const DEBUG_RE =
  /\b(error|failed|failing|crash|broken|traceback|exception|timeout|hang|stuck|regression|repro)\b|失败|崩溃|异常|超时|卡住|报错|复现|回归/i;

export const RISK_DOMAIN_RE =
  /\b(security|secure|finance|financial|legal|medical|health|auth|authentication|authorization|password|credential|token|secret|payment|billing|encryption|delete|drop|destroy|production|migrat)\b|安全|金融|财务|法律|医疗|健康|认证|授权|密码|密钥|凭证|支付|账单|加密|删除|销毁|生产环境|迁移/i;

export const VERIFICATION_RE =
  /\b(test|tested|pytest|unit\s+test|npm\s+run|verified|verify|reproduc|benchmark|measured|profiled|ran|executed)\b|验证|测试|已运行|复现|实测|基准/i;

export const EDGE_RE =
  /\b(edge|empty|null|nil|undefined|nan|boundary|timeout|permission|fallback|retry|overflow|race|concurren|invalid|malformed)\b|边界|为空|空值|权限|超时|回退|重试|溢出|并发|非法|畸形/i;

const VERSION_RE = /\bv?\d+\.\d+(?:\.\d+)?(?:[-+][0-9a-z.]+)?\b/i;
const DATE_RE =
  /\b(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}\/\d{1,2}\/\d{2,4}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2})\b/i;
const URL_RE = /\bhttps?:\/\/[^\s)]+/i;
const QUOTE_RE = /"[^"]{3,}"|'[^']{4,}'|“[^”]{3,}”|「[^」]{3,}」/;
const API_RE = /\b[a-zA-Z_][a-zA-Z0-9_]*\.[a-zA-Z_][a-zA-Z0-9_]*(?:\(\))?|\b[a-z_][a-z0-9_]*\(\)/;
const NUMBER_RE = /(?<![\w.])\d+(?:\.\d+)?%?/;
const TITLECASE_RE = /\b[A-Z][a-z]{2,}(?:\s+[A-Z][a-z]+)+\b/;

const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "but", "if", "then", "else", "for", "to", "of", "in", "on",
  "at", "by", "is", "are", "was", "were", "be", "been", "being", "it", "its", "this", "that",
  "these", "those", "as", "with", "without", "from", "into", "about", "should", "would", "could",
  "can", "will", "may", "might", "must", "not", "no", "do", "does", "did", "has", "have", "had",
  "we", "you", "they", "he", "she", "i", "our", "your", "their", "so", "than", "too", "very",
  "just", "only", "also", "more", "most", "some", "any", "all", "each", "which", "what", "when",
  "where", "who", "how", "why", "because", "such", "there", "here", "out", "up", "down", "over",
]);

export function clamp01(value: number): number {
  if (Number.isNaN(value)) return 0;
  return Math.max(0, Math.min(1, Number(value.toFixed(4))));
}

export function unique<T>(items: T[]): T[] {
  return [...new Set(items.filter((item) => item !== "" && item != null))];
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  const asciiWords = text.match(/[A-Za-z0-9_]+/g)?.length ?? 0;
  const cjkChars = text.match(/[㐀-鿿]/g)?.length ?? 0;
  const punctuation = text.match(/[^\sA-Za-z0-9_㐀-鿿]/g)?.length ?? 0;
  return Math.max(1, Math.ceil(asciiWords * 1.3 + cjkChars * 0.9 + punctuation * 0.25));
}

export function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[。.!?！？\n])\s*/u)
    .map((item) => item.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

export function hasAbsoluteLanguage(text: string): boolean {
  // Drop negated-absolute hedges ("cannot guarantee") before the absolute test.
  return ABSOLUTE_RE.test(text.replace(NEGATED_ABSOLUTE_RE, " "));
}

export function hasHedging(text: string): boolean {
  return HEDGE_RE.test(text) || NEGATED_ABSOLUTE_RE.test(text);
}

export function hasNegation(text: string): boolean {
  return NEGATION_RE.test(text);
}

export function detectRiskTags(text: string): RiskTag[] {
  const tags: RiskTag[] = [];
  if (hasAbsoluteLanguage(text)) tags.push("absolute_language");
  if (VERSION_RE.test(text)) tags.push("version");
  if (DATE_RE.test(text)) tags.push("date");
  if (URL_RE.test(text)) tags.push("url");
  if (QUOTE_RE.test(text)) tags.push("quote");
  if (API_RE.test(text)) tags.push("api_identifier");
  // A standalone number that is not already accounted for by version/date.
  const stripped = text.replace(VERSION_RE, " ").replace(DATE_RE, " ");
  if (NUMBER_RE.test(stripped)) tags.push("specific_number");
  if (TITLECASE_RE.test(text)) tags.push("named_entity");
  return unique(tags);
}

/** Surface specifics that demand a concrete source even when stated confidently. */
export function hasUnsourcedSpecifics(text: string): boolean {
  const tags = detectRiskTags(text);
  return tags.some((tag) =>
    tag === "specific_number" || tag === "version" || tag === "date" || tag === "url" || tag === "quote",
  );
}

export function numbersIn(text: string): string[] {
  return unique((text.match(/\d+(?:\.\d+)?/g) ?? []));
}

export function versionsIn(text: string): string[] {
  return unique((text.match(/v?\d+\.\d+(?:\.\d+)?/gi) ?? []).map((v) => v.toLowerCase().replace(/^v/, "")));
}

/** Content terms for cheap similarity / contradiction matching. */
export function keyTerms(text: string): Set<string> {
  const terms = new Set<string>();
  const ascii = text.toLowerCase().match(/[a-z][a-z0-9_]{2,}/g) ?? [];
  for (const token of ascii) {
    if (!STOPWORDS.has(token)) terms.add(token);
  }
  const cjk = text.match(/[㐀-鿿]{2,}/g) ?? [];
  for (const run of cjk) {
    terms.add(run);
    // character bigrams give partial-overlap matching for Chinese
    for (let i = 0; i < run.length - 1; i += 1) terms.add(run.slice(i, i + 2));
  }
  return terms;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const item of a) if (b.has(item)) inter += 1;
  return inter / (a.size + b.size - inter);
}

/**
 * Heuristic evidence-type guess for a free-text claim when the caller did not
 * tag it. Conservative: defaults to "unknown" so the gate stays strict.
 */
export function guessEvidenceType(claim: string): EvidenceType {
  if (/\b(test|pytest|npm\s+run|ran|executed|passed|failed)\b|测试|运行|通过/i.test(claim)) return "test_result";
  if (/\b(file|line|src\/|dist\/|\.ts|\.js|\.py|function|class)\b|文件|行号|函数/i.test(claim)) return "file_line";
  if (/\b(docs?|documentation|official|spec|rfc|changelog)\b|文档|官方|规范/i.test(claim)) return "docs";
  if (URL_RE.test(claim) || /\b(http|github|website)\b/i.test(claim)) return "web";
  return "unknown";
}

export function extractClaims(text: string, limit = 12): Claim[] {
  return splitSentences(text)
    .filter((sentence) => sentence.length > 12)
    .slice(0, limit)
    .map((sentence) => {
      const absolute = hasAbsoluteLanguage(sentence);
      const hedged = hasHedging(sentence);
      const base = absolute ? 0.45 : hedged ? 0.55 : 0.5;
      return {
        claim: sentence,
        evidence_type: guessEvidenceType(sentence),
        confidence: clamp01(base),
      } satisfies Claim;
    });
}

const ATOMIC_SPLIT_RE = /\s*(?:;|；|，|、|\band\b|\bbut\b|\bhowever\b|以及|并且|而且|但是|然而)\s*/i;

/** Split a sentence into atomic clauses (FActScore-style). Falls back to the whole sentence. */
export function decomposeAtomic(sentence: string): string[] {
  const parts = sentence
    .split(ATOMIC_SPLIT_RE)
    .map((part) => part.trim())
    .filter((part) => part.length >= 6);
  return parts.length > 1 ? parts : [sentence.trim()];
}

/** Like extractClaims, but decomposes each sentence into atomic claims first. */
export function extractAtomicClaims(text: string, limit = 16): Claim[] {
  const claims: Claim[] = [];
  for (const sentence of splitSentences(text)) {
    if (sentence.length <= 12) continue;
    for (const atom of decomposeAtomic(sentence)) {
      if (atom.length < 6) continue;
      const absolute = hasAbsoluteLanguage(atom);
      const hedged = hasHedging(atom);
      const base = absolute ? 0.45 : hedged ? 0.55 : 0.5;
      claims.push({ claim: atom, evidence_type: guessEvidenceType(atom), confidence: clamp01(base) });
      if (claims.length >= limit) return claims;
    }
  }
  return claims;
}

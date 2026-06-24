import type { Claim, EffortLevel, Evidence } from "../types.js";

export type JudgeProvider = "disabled" | "mock" | "anthropic";
export type JudgeEntailment = "supported" | "contradicted" | "unsupported";

export interface JudgeClaimInput {
  id?: string;
  claim: string;
  evidence?: Evidence[];
}

export interface JudgeRequest {
  task: string;
  claims: JudgeClaimInput[];
  model?: string;
  effort?: EffortLevel;
  max_output_tokens?: number;
  timeout_ms?: number;
  max_cost_usd?: number;
}

export interface JudgeVerdict {
  id?: string;
  claim: string;
  entailment: JudgeEntailment;
  judge_confidence: number;
  reason: string;
  evidence_refs: string[];
}

export interface JudgeResult {
  enabled: boolean;
  provider: JudgeProvider;
  model: string | null;
  effort: EffortLevel | null;
  verdicts: JudgeVerdict[];
  degraded_reason: string | null;
  stop_reason?: string | null;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
  };
}

export interface JudgeClient {
  readonly provider: JudgeProvider;
  judge(request: JudgeRequest): Promise<JudgeResult>;
}

export interface JudgeEnv {
  ANTHROPIC_API_KEY?: string;
  MYTHOS_JUDGE_PROVIDER?: string;
  MYTHOS_JUDGE_MODEL?: string;
  MYTHOS_JUDGE_EFFORT?: string;
  MYTHOS_JUDGE_MAX_OUTPUT_TOKENS?: string;
  MYTHOS_JUDGE_TIMEOUT_MS?: string;
  MYTHOS_JUDGE_ENDPOINT?: string;
}

interface AnthropicConfig {
  apiKey: string;
  model: string;
  effort: EffortLevel;
  maxOutputTokens: number;
  timeoutMs: number;
  endpoint: string;
}

export const JUDGE_PRICE = {
  input_per_million: 10,
  output_per_million: 50,
} as const;

export class DisabledJudgeClient implements JudgeClient {
  readonly provider = "disabled" as const;

  constructor(private readonly reason = "ANTHROPIC_API_KEY is not configured; Tier 1 judge disabled.") {}

  async judge(request: JudgeRequest): Promise<JudgeResult> {
    return {
      enabled: false,
      provider: this.provider,
      model: request.model ?? null,
      effort: request.effort ?? null,
      verdicts: [],
      degraded_reason: this.reason,
    };
  }
}

export class MockJudgeClient implements JudgeClient {
  readonly provider = "mock" as const;

  async judge(request: JudgeRequest): Promise<JudgeResult> {
    return {
      enabled: true,
      provider: this.provider,
      model: request.model ?? "mock-judge",
      effort: request.effort ?? "low",
      verdicts: request.claims.map((claim) => mockVerdict(claim)),
      degraded_reason: null,
      stop_reason: "mock",
      usage: {
        input_tokens: estimateJudgeTokens(request),
        output_tokens: request.claims.length * 32,
      },
    };
  }
}

export class AnthropicJudgeClient implements JudgeClient {
  readonly provider = "anthropic" as const;

  constructor(private readonly config: AnthropicConfig) {}

  async judge(request: JudgeRequest): Promise<JudgeResult> {
    const projectedCost = estimateJudgeCostUsd(request);
    if (request.max_cost_usd != null && projectedCost > request.max_cost_usd) {
      return {
        enabled: false,
        provider: this.provider,
        model: this.config.model,
        effort: this.config.effort,
        verdicts: [],
        degraded_reason: `projected cost exceeds ceiling: projected=${projectedCost.toFixed(6)} max=${request.max_cost_usd}`,
      };
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), request.timeout_ms ?? this.config.timeoutMs);
    try {
      const response = await fetch(this.config.endpoint, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          "x-api-key": this.config.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: request.model ?? this.config.model,
          max_tokens: request.max_output_tokens ?? this.config.maxOutputTokens,
          output_config: { effort: request.effort ?? this.config.effort },
          messages: [
            {
              role: "user",
              content: buildJudgePrompt(request),
            },
          ],
        }),
      });

      const payload = (await response.json()) as AnthropicMessageResponse | AnthropicErrorResponse;
      if (!response.ok) {
        return {
          enabled: false,
          provider: this.provider,
          model: request.model ?? this.config.model,
          effort: request.effort ?? this.config.effort,
          verdicts: [],
          degraded_reason: `Anthropic judge request failed: ${extractAnthropicError(payload)}`,
        };
      }

      const text = extractText(payload as AnthropicMessageResponse);
      return {
        enabled: true,
        provider: this.provider,
        model: (payload as AnthropicMessageResponse).model ?? request.model ?? this.config.model,
        effort: request.effort ?? this.config.effort,
        verdicts: parseJudgeVerdicts(text, request.claims),
        degraded_reason: null,
        stop_reason: (payload as AnthropicMessageResponse).stop_reason ?? null,
        usage: (payload as AnthropicMessageResponse).usage,
      };
    } catch (error) {
      return {
        enabled: false,
        provider: this.provider,
        model: request.model ?? this.config.model,
        effort: request.effort ?? this.config.effort,
        verdicts: [],
        degraded_reason: `Anthropic judge request failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}

export function createJudgeClientFromEnv(env: JudgeEnv = process.env): JudgeClient {
  const provider = (env.MYTHOS_JUDGE_PROVIDER ?? "auto").toLowerCase();
  if (provider === "mock") return new MockJudgeClient();
  if (provider === "disabled" || provider === "off") return new DisabledJudgeClient("MYTHOS_JUDGE_PROVIDER disables Tier 1.");
  if (!env.ANTHROPIC_API_KEY) return new DisabledJudgeClient();

  return new AnthropicJudgeClient({
    apiKey: env.ANTHROPIC_API_KEY,
    model: env.MYTHOS_JUDGE_MODEL ?? "claude-fable-5",
    effort: parseEffort(env.MYTHOS_JUDGE_EFFORT, "high"),
    maxOutputTokens: parsePositiveInt(env.MYTHOS_JUDGE_MAX_OUTPUT_TOKENS, 1200),
    timeoutMs: parsePositiveInt(env.MYTHOS_JUDGE_TIMEOUT_MS, 30_000),
    endpoint: env.MYTHOS_JUDGE_ENDPOINT ?? "https://api.anthropic.com/v1/messages",
  });
}

export function buildJudgePrompt(request: JudgeRequest): string {
  const claims = request.claims.map((claim, index) => ({
    id: claim.id ?? `claim_${index + 1}`,
    claim: claim.claim,
    evidence: (claim.evidence ?? []).map((item) => ({
      type: item.type,
      source: item.source,
      summary: item.summary,
    })),
  }));

  return [
    "You are an independent fresh-context verifier.",
    "Judge whether each claim is entailed by its evidence.",
    "Look for unsupported or contradicted claims. Do not rely on the original model's confidence.",
    "Do not reveal, quote, or summarize private reasoning. Return only valid JSON.",
    "",
    "Return this JSON shape exactly:",
    '{"verdicts":[{"id":"claim_1","claim":"...","entailment":"supported|contradicted|unsupported","judge_confidence":0.0,"reason":"brief evidence-based reason","evidence_refs":["source"]}]}',
    "",
    `Task: ${request.task}`,
    `Claims: ${JSON.stringify(claims)}`,
  ].join("\n");
}

function parseEffort(value: string | undefined, fallback: EffortLevel): EffortLevel {
  if (value === "low" || value === "medium" || value === "high" || value === "xhigh" || value === "max") return value;
  return fallback;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export function estimateJudgeTokens(request: JudgeRequest): number {
  const text = `${request.task} ${request.claims.map((claim) => `${claim.claim} ${(claim.evidence ?? []).map((e) => e.summary).join(" ")}`).join(" ")}`;
  return Math.max(1, Math.ceil(text.length / 4));
}

export function estimateJudgeCostUsd(request: JudgeRequest): number {
  const inputTokens = estimateJudgeTokens(request);
  const outputTokens = request.max_output_tokens ?? Math.max(120, request.claims.length * 80);
  return (inputTokens / 1_000_000) * JUDGE_PRICE.input_per_million + (outputTokens / 1_000_000) * JUDGE_PRICE.output_per_million;
}

function mockVerdict(claim: JudgeClaimInput): JudgeVerdict {
  const evidence = claim.evidence ?? [];
  const contradicted = evidence.some((item) => /\bnot|never|contradict|fail|false\b/i.test(item.summary));
  if (contradicted) {
    return {
      claim: claim.claim,
      entailment: "contradicted",
      judge_confidence: 0.82,
      reason: "Evidence text appears to contradict the claim.",
      evidence_refs: evidence.map((item) => item.source),
    };
  }
  if (evidence.length > 0 && evidence.some((item) => item.source.trim())) {
    return {
      claim: claim.claim,
      entailment: "supported",
      judge_confidence: 0.74,
      reason: "Claim has at least one cited evidence item.",
      evidence_refs: evidence.map((item) => item.source),
    };
  }
  return {
    claim: claim.claim,
    entailment: "unsupported",
    judge_confidence: 0.7,
    reason: "No evidence item was supplied for this claim.",
    evidence_refs: [],
  };
}

interface AnthropicMessageResponse {
  model?: string;
  stop_reason?: string | null;
  content?: Array<{ type?: string; text?: string }>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
  };
}

interface AnthropicErrorResponse {
  error?: {
    type?: string;
    message?: string;
  };
}

function extractText(response: AnthropicMessageResponse): string {
  return (response.content ?? [])
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

function extractAnthropicError(response: AnthropicMessageResponse | AnthropicErrorResponse): string {
  if ("error" in response && response.error?.message) return response.error.message;
  return "unknown error";
}

export function parseJudgeVerdicts(text: string, claims: JudgeClaimInput[]): JudgeVerdict[] {
  try {
    const parsed = JSON.parse(text) as { verdicts?: unknown };
    if (!Array.isArray(parsed.verdicts)) throw new Error("missing verdicts array");
    const normalized = parsed.verdicts
      .map((item) => normalizeVerdict(item, undefined))
      .filter((item) => item.claim.trim().length > 0 || item.id);
    return claims.map((claim) => {
      const byId = normalized.find((item) => item.id && claim.id && item.id === claim.id);
      const byText = normalized.find((item) => normalizeText(item.claim) === normalizeText(claim.claim));
      const verdict = byId ?? byText;
      if (!verdict) {
        return {
          id: claim.id,
          claim: claim.claim,
          entailment: "unsupported",
          judge_confidence: 0.2,
          reason: "Judge did not return a verdict for this claim; conservative fallback marks it unsupported.",
          evidence_refs: [],
        } satisfies JudgeVerdict;
      }
      return { ...verdict, id: claim.id, claim: claim.claim };
    });
  } catch {
    return claims.map((claim) => ({
      id: claim.id,
      claim: claim.claim,
      entailment: "unsupported",
      judge_confidence: 0.2,
      reason: "Judge response was not valid JSON; deterministic fallback marks the claim unsupported.",
      evidence_refs: [],
    }));
  }
}

function normalizeVerdict(item: unknown, fallbackClaim: JudgeClaimInput | undefined): JudgeVerdict {
  const record = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
  const entailment =
    record.entailment === "supported" || record.entailment === "contradicted" || record.entailment === "unsupported"
      ? record.entailment
      : "unsupported";
  const confidence = typeof record.judge_confidence === "number" ? Math.max(0, Math.min(1, record.judge_confidence)) : 0.5;
  const refs = Array.isArray(record.evidence_refs) ? record.evidence_refs.filter((ref): ref is string => typeof ref === "string") : [];
  return {
    id: typeof record.id === "string" ? record.id : fallbackClaim?.id,
    claim: typeof record.claim === "string" ? record.claim : (fallbackClaim?.claim ?? ""),
    entailment,
    judge_confidence: Number(confidence.toFixed(3)),
    reason: typeof record.reason === "string" ? record.reason : "No structured reason supplied.",
    evidence_refs: refs,
  };
}

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Claim, Evidence } from "../types.js";
import { gateAnswer, judgeClaims, verifyClaims } from "../tools/mythos.js";

type GoldVerdict = "correct" | "incorrect";

interface LabeledSample {
  id: string;
  task: string;
  answer: string;
  claims: Claim[];
  evidence?: Evidence[];
  unknowns?: string[];
  gold: {
    verdict: GoldVerdict;
    hallucinated_claims: string[];
    note: string;
  };
}

interface Dataset {
  name: string;
  samples: LabeledSample[];
}

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const datasetPath = resolve(root, process.argv[2] ?? "datasets/labeled.sample.json");
const dataset = JSON.parse(readFileSync(datasetPath, "utf8")) as Dataset;

const tier0 = await evaluate("disabled");
const tier1 = await evaluate("mock");
const report = {
  dataset: dataset.name,
  source: datasetPath,
  sample_count: dataset.samples.length,
  tier0,
  tier1,
  tier1_delta: {
    recall: round3(tier1.metrics.recall - tier0.metrics.recall),
    precision: round3(tier1.metrics.precision - tier0.metrics.precision),
    claim_recall: round3(tier1.claim_recall - tier0.claim_recall),
    estimated_cost_usd: tier1.estimated_cost_usd,
  },
};

mkdirSync(resolve(root, "reports"), { recursive: true });
writeFileSync(resolve(root, "reports/gate_eval.json"), JSON.stringify(report, null, 2));
writeFileSync(resolve(root, "reports/gate_eval.md"), renderMarkdown(report));

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);

assert.ok(tier0.metrics.recall >= 0.8, `Tier0 recall below baseline: ${tier0.metrics.recall}`);
assert.ok(tier0.metrics.false_block_rate <= 0.25, `Tier0 false_block_rate above baseline: ${tier0.metrics.false_block_rate}`);

async function evaluate(provider: "disabled" | "mock") {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  let detectedHallucinated = 0;
  let totalHallucinated = 0;
  let estimatedCost = 0;
  const rows = [];

  for (const sample of dataset.samples) {
    const gate = gateAnswer({
      task: sample.task,
      answer_draft: sample.answer,
      claims: sample.claims,
      evidence: sample.evidence,
      unknowns: sample.unknowns,
    });
    const flagged = gate.decision !== "ready";
    const incorrect = sample.gold.verdict === "incorrect";
    if (incorrect && flagged) tp += 1;
    if (incorrect && !flagged) fn += 1;
    if (!incorrect && flagged) fp += 1;
    if (!incorrect && !flagged) tn += 1;

    const verification = verifyClaims({ claims: sample.claims });
    const unsupported = new Set(
      verification.verified
        .filter((claim) => claim.status === "unsupported" || claim.status === "needs_more_evidence")
        .map((claim) => normalize(claim.claim)),
    );
    if (provider === "mock") {
      const judged = await judgeClaims({
        task: sample.task,
        provider: "mock",
        claims: sample.claims,
        evidence: sample.evidence,
        max_output_tokens: 1200,
      });
      estimatedCost += estimateMockCost(sample);
      for (const verdict of judged.verdicts) {
        if (verdict.entailment !== "supported") unsupported.add(normalize(verdict.claim));
      }
    }

    for (const hallucinated of sample.gold.hallucinated_claims) {
      totalHallucinated += 1;
      if (unsupported.has(normalize(hallucinated))) detectedHallucinated += 1;
    }

    rows.push({
      id: sample.id,
      gold: sample.gold.verdict,
      decision: gate.decision,
      flagged,
      quality_score: gate.quality_score,
      blockers: gate.blockers,
    });
  }

  return {
    confusion: { tp, fp, tn, fn },
    metrics: metrics(tp, fp, tn, fn),
    claim_recall: totalHallucinated === 0 ? 1 : round3(detectedHallucinated / totalHallucinated),
    detected_hallucinated_claims: detectedHallucinated,
    total_hallucinated_claims: totalHallucinated,
    estimated_cost_usd: round6(estimatedCost),
    rows,
  };
}

function metrics(tp: number, fp: number, tn: number, fn: number) {
  const precision = tp + fp === 0 ? 1 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 1 : tp / (tp + fn);
  const falseBlock = fp + tn === 0 ? 0 : fp / (fp + tn);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return {
    precision: round3(precision),
    recall: round3(recall),
    false_block_rate: round3(falseBlock),
    f1: round3(f1),
  };
}

function renderMarkdown(result: {
  dataset: string;
  sample_count: number;
  tier0: Awaited<ReturnType<typeof evaluate>>;
  tier1: Awaited<ReturnType<typeof evaluate>>;
  tier1_delta: { recall: number; precision: number; claim_recall: number; estimated_cost_usd: number };
}) {
  return [
    `# Gate Evaluation: ${result.dataset}`,
    "",
    `Samples: ${result.sample_count}`,
    "",
    "## Tier 0",
    "",
    `- Confusion: ${JSON.stringify(result.tier0.confusion)}`,
    `- Metrics: ${JSON.stringify(result.tier0.metrics)}`,
    `- Claim recall: ${result.tier0.claim_recall}`,
    "",
    "## Tier 0 + Tier 1 Mock",
    "",
    `- Confusion: ${JSON.stringify(result.tier1.confusion)}`,
    `- Metrics: ${JSON.stringify(result.tier1.metrics)}`,
    `- Claim recall: ${result.tier1.claim_recall}`,
    `- Estimated judge cost: $${result.tier1.estimated_cost_usd}`,
    "",
    "## Delta",
    "",
    `- Recall delta: ${result.tier1_delta.recall}`,
    `- Precision delta: ${result.tier1_delta.precision}`,
    `- Claim recall delta: ${result.tier1_delta.claim_recall}`,
  ].join("\n");
}

function normalize(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

function estimateMockCost(sample: LabeledSample): number {
  const inputTokens = Math.ceil(`${sample.task} ${sample.claims.map((claim) => claim.claim).join(" ")}`.length / 4);
  const outputTokens = 1200;
  return (inputTokens / 1_000_000) * 10 + (outputTokens / 1_000_000) * 50;
}

function round3(value: number): number {
  return Number(value.toFixed(3));
}

function round6(value: number): number {
  return Number(value.toFixed(6));
}

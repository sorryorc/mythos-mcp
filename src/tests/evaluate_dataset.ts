import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { compareOutputs, runPipeline } from "../tools/mythos.js";
import type { Claim, Evidence } from "../types.js";

type EvalSample = {
  id: string;
  task: string;
  baseline_answer: string;
  mythos_answer: string;
  baseline_claims?: Claim[];
  mythos_claims?: Claim[];
  evidence?: Evidence[];
  unknowns?: string[];
};

type EvalDataset = {
  name: string;
  description?: string;
  samples: EvalSample[];
};

const datasetPath = resolve(process.argv[2] ?? "datasets/real_tasks.sample.json");
const dataset = JSON.parse(readFileSync(datasetPath, "utf8")) as EvalDataset;

if (!Array.isArray(dataset.samples) || dataset.samples.length === 0) {
  throw new Error("Dataset must include at least one sample.");
}

const results = dataset.samples.map((sample) => {
  const comparison = compareOutputs(sample);
  const baselineRun = runPipeline({
    task: sample.task,
    answer_draft: sample.baseline_answer,
    claims: sample.baseline_claims,
    evidence: sample.evidence,
    unknowns: sample.unknowns,
  });
  const mythosRun = runPipeline({
    task: sample.task,
    answer_draft: sample.mythos_answer,
    claims: sample.mythos_claims,
    evidence: sample.evidence,
    unknowns: sample.unknowns,
  });

  return {
    id: sample.id,
    task: sample.task,
    comparison,
    quality: {
      baseline: baselineRun.quality_score,
      mythos: mythosRun.quality_score,
      delta: mythosRun.quality_score - baselineRun.quality_score,
    },
  };
});

const aggregate = results.reduce(
  (acc, result) => {
    acc.baselineCoverage += result.comparison.metrics.baseline.evidence_coverage;
    acc.mythosCoverage += result.comparison.metrics.mythos.evidence_coverage;
    acc.baselineUnsupported += result.comparison.metrics.baseline.unsupported;
    acc.mythosUnsupported += result.comparison.metrics.mythos.unsupported;
    acc.baselineQuality += result.quality.baseline;
    acc.mythosQuality += result.quality.mythos;
    acc.baselineContradictions += result.comparison.metrics.baseline.contradictions;
    acc.mythosContradictions += result.comparison.metrics.mythos.contradictions;
    return acc;
  },
  {
    baselineCoverage: 0,
    mythosCoverage: 0,
    baselineUnsupported: 0,
    mythosUnsupported: 0,
    baselineQuality: 0,
    mythosQuality: 0,
    baselineContradictions: 0,
    mythosContradictions: 0,
  },
);

const sampleCount = results.length;
const summary = {
  dataset: dataset.name,
  source: normalizePath(relative(process.cwd(), datasetPath)),
  sample_count: sampleCount,
  average_evidence_coverage: {
    baseline: round(aggregate.baselineCoverage / sampleCount),
    mythos: round(aggregate.mythosCoverage / sampleCount),
    delta: round((aggregate.mythosCoverage - aggregate.baselineCoverage) / sampleCount),
  },
  unsupported_claims: {
    baseline: aggregate.baselineUnsupported,
    mythos: aggregate.mythosUnsupported,
    reduction: aggregate.baselineUnsupported - aggregate.mythosUnsupported,
  },
  average_quality_score: {
    baseline: Math.round(aggregate.baselineQuality / sampleCount),
    mythos: Math.round(aggregate.mythosQuality / sampleCount),
    delta: Math.round((aggregate.mythosQuality - aggregate.baselineQuality) / sampleCount),
  },
  contradictions: {
    baseline: aggregate.baselineContradictions,
    mythos: aggregate.mythosContradictions,
    reduction: aggregate.baselineContradictions - aggregate.mythosContradictions,
  },
};

const report = { summary, results };
const reportDir = join(process.cwd(), "reports");
mkdirSync(reportDir, { recursive: true });

const stem = basename(datasetPath).replace(/\.[^.]+$/, "");
const jsonPath = join(reportDir, `${stem}.eval.json`);
const mdPath = join(reportDir, `${stem}.eval.md`);
writeFileSync(jsonPath, JSON.stringify(report, null, 2));
writeFileSync(mdPath, renderMarkdown(report));

console.log(JSON.stringify({ summary, outputs: { jsonPath, mdPath } }, null, 2));

function round(value: number) {
  return Number(value.toFixed(2));
}

function normalizePath(value: string) {
  return value.replace(/\\/g, "/");
}

function renderMarkdown(data: typeof report): string {
  const lines = [
    `# Mythos Evaluation: ${data.summary.dataset}`,
    "",
    `Source: ${data.summary.source}`,
    `Sample count: ${data.summary.sample_count}`,
    "",
    "## Aggregate",
    "",
    "| Metric | Baseline | Mythos | Delta |",
    "| --- | ---: | ---: | ---: |",
    `| Evidence coverage | ${data.summary.average_evidence_coverage.baseline} | ${data.summary.average_evidence_coverage.mythos} | ${data.summary.average_evidence_coverage.delta} |`,
    `| Unsupported claims | ${data.summary.unsupported_claims.baseline} | ${data.summary.unsupported_claims.mythos} | -${data.summary.unsupported_claims.reduction} |`,
    `| Quality score | ${data.summary.average_quality_score.baseline} | ${data.summary.average_quality_score.mythos} | ${data.summary.average_quality_score.delta} |`,
    `| Contradictions | ${data.summary.contradictions.baseline} | ${data.summary.contradictions.mythos} | -${data.summary.contradictions.reduction} |`,
    "",
    "## Samples",
    "",
  ];

  for (const result of data.results) {
    lines.push(
      `### ${result.id}`,
      "",
      `Task: ${result.task}`,
      "",
      `- Evidence coverage: baseline ${result.comparison.metrics.baseline.evidence_coverage}, Mythos ${result.comparison.metrics.mythos.evidence_coverage}`,
      `- Unsupported claims: baseline ${result.comparison.metrics.baseline.unsupported}, Mythos ${result.comparison.metrics.mythos.unsupported}`,
      `- Quality score: baseline ${result.quality.baseline}, Mythos ${result.quality.mythos}, delta ${result.quality.delta}`,
      "",
    );
  }

  return `${lines.join("\n")}\n`;
}

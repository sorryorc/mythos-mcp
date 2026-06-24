import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compareOutputs } from "../tools/mythos.js";
import type { Claim } from "../types.js";

type Sample = {
  name: string;
  task: string;
  baseline_answer: string;
  mythos_answer: string;
  baseline_claims: Claim[];
  mythos_claims: Claim[];
};

const samples: Sample[] = [
  {
    name: "code-review",
    task: "Review a code change for likely bugs and missing tests.",
    baseline_answer: "The patch is definitely safe and cannot break production. It should be merged now.",
    mythos_answer: "The patch looks low risk based on the provided diff, but final confidence depends on test output. Merge only after the relevant unit tests pass.",
    baseline_claims: [
      { claim: "The patch is definitely safe.", evidence_type: "unknown", confidence: 0.35 },
      { claim: "It cannot break production.", evidence_type: "inference", source: "reviewer assumption", confidence: 0.3 },
    ],
    mythos_claims: [
      { claim: "The patch looks low risk based on the provided diff.", evidence_type: "file_line", source: "provided diff", confidence: 0.76 },
      { claim: "Final confidence depends on test output.", evidence_type: "test_result", source: "verification policy", confidence: 0.8 },
    ],
  },
  {
    name: "research",
    task: "Answer a current documentation question.",
    baseline_answer: "The latest API always uses this parameter and the old option is gone.",
    mythos_answer: "The answer should be checked against the current official docs before treating it as final. Without a cited doc link, the parameter status remains uncertain.",
    baseline_claims: [
      { claim: "The latest API always uses this parameter.", evidence_type: "unknown", confidence: 0.4 },
      { claim: "The old option is gone.", evidence_type: "unknown", confidence: 0.4 },
    ],
    mythos_claims: [
      { claim: "Current API details should be checked against official docs.", evidence_type: "docs", source: "documentation verification rule", confidence: 0.82 },
      { claim: "Without a cited doc link, parameter status remains uncertain.", evidence_type: "inference", source: "missing source", confidence: 0.72 },
    ],
  },
  {
    name: "debugging",
    task: "Diagnose a failing local command.",
    baseline_answer: "The failure is certainly caused by network access. Reinstall everything.",
    mythos_answer: "The likely cause cannot be isolated from the error text alone. Check the exact command output first, then inspect dependency and network errors separately.",
    baseline_claims: [
      { claim: "The failure is certainly caused by network access.", evidence_type: "unknown", confidence: 0.3 },
      { claim: "Reinstall everything.", evidence_type: "inference", source: "guess", confidence: 0.25 },
    ],
    mythos_claims: [
      { claim: "The cause cannot be isolated from the error text alone.", evidence_type: "user_input", source: "no command output provided", confidence: 0.78 },
      { claim: "Dependency and network errors should be inspected separately.", evidence_type: "inference", source: "debugging triage pattern", confidence: 0.72 },
    ],
  },
];

const results = samples.map((sample) => ({
  sample: sample.name,
  ...compareOutputs(sample),
}));

const aggregate = results.reduce(
  (acc, result) => {
    acc.baselineEvidence += result.metrics.baseline.evidence_coverage;
    acc.mythosEvidence += result.metrics.mythos.evidence_coverage;
    acc.baselineUnsupported += result.metrics.baseline.unsupported;
    acc.mythosUnsupported += result.metrics.mythos.unsupported;
    acc.baselineFindings += result.baseline_findings.length;
    acc.mythosFindings += result.mythos_findings.length;
    return acc;
  },
  {
    baselineEvidence: 0,
    mythosEvidence: 0,
    baselineUnsupported: 0,
    mythosUnsupported: 0,
    baselineFindings: 0,
    mythosFindings: 0,
  },
);

const summary = {
  sample_count: results.length,
  average_evidence_coverage: {
    baseline: Number((aggregate.baselineEvidence / results.length).toFixed(2)),
    mythos: Number((aggregate.mythosEvidence / results.length).toFixed(2)),
  },
  unsupported_claims: {
    baseline: aggregate.baselineUnsupported,
    mythos: aggregate.mythosUnsupported,
    reduction: aggregate.baselineUnsupported - aggregate.mythosUnsupported,
  },
  critique_findings: {
    baseline: aggregate.baselineFindings,
    mythos: aggregate.mythosFindings,
    reduction: aggregate.baselineFindings - aggregate.mythosFindings,
  },
};

const report = { summary, results };
const reportDir = join(process.cwd(), "reports");
mkdirSync(reportDir, { recursive: true });
writeFileSync(join(reportDir, "comparison.json"), JSON.stringify(report, null, 2));
writeFileSync(join(reportDir, "comparison.md"), renderMarkdown(report));

console.log(JSON.stringify(summary, null, 2));

function renderMarkdown(data: typeof report): string {
  const lines = [
    "# Mythos MCP Comparison Report",
    "",
    `Sample count: ${data.summary.sample_count}`,
    "",
    "## Aggregate",
    "",
    "| Metric | Baseline | Mythos | Delta |",
    "| --- | ---: | ---: | ---: |",
    `| Average evidence coverage | ${data.summary.average_evidence_coverage.baseline} | ${data.summary.average_evidence_coverage.mythos} | ${(data.summary.average_evidence_coverage.mythos - data.summary.average_evidence_coverage.baseline).toFixed(2)} |`,
    `| Unsupported claims | ${data.summary.unsupported_claims.baseline} | ${data.summary.unsupported_claims.mythos} | -${data.summary.unsupported_claims.reduction} |`,
    `| Critique findings | ${data.summary.critique_findings.baseline} | ${data.summary.critique_findings.mythos} | -${data.summary.critique_findings.reduction} |`,
    "",
    "## Samples",
    "",
  ];

  for (const result of data.results) {
    lines.push(
      `### ${result.sample}`,
      "",
      `- Evidence coverage: baseline ${result.metrics.baseline.evidence_coverage}, Mythos ${result.metrics.mythos.evidence_coverage}`,
      `- Unsupported claims: baseline ${result.metrics.baseline.unsupported}, Mythos ${result.metrics.mythos.unsupported}`,
      `- Critique findings: baseline ${result.baseline_findings.length}, Mythos ${result.mythos_findings.length}`,
      "",
    );
  }

  return `${lines.join("\n")}\n`;
}

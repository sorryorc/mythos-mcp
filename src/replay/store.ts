import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import type { Claim, Evidence } from "../types.js";
import { optimizeAnswer } from "../tools/mythos.js";

export type ReplayOutcome = "unknown" | "accepted" | "reworked" | "failed" | "blocked";

export type ReplayRecordInput = {
  id?: string;
  task: string;
  answer_draft: string;
  final_answer?: string;
  claims?: Claim[];
  evidence?: Evidence[];
  unknowns?: string[];
  target_quality?: "standard" | "frontier" | "critical";
  outcome?: ReplayOutcome;
  notes?: string;
};

export type ReplayRecord = ReplayRecordInput & {
  id: string;
  created_at: string;
  optimize: ReturnType<typeof optimizeAnswer>;
};

export function recordReplay(input: ReplayRecordInput, logPath = "replay/replay.jsonl") {
  const record: ReplayRecord = {
    ...input,
    id: input.id ?? createId(),
    created_at: new Date().toISOString(),
    outcome: input.outcome ?? "unknown",
    optimize: optimizeAnswer({
      task: input.task,
      answer_draft: input.answer_draft,
      claims: input.claims,
      evidence: input.evidence,
      unknowns: input.unknowns,
      target_quality: input.target_quality,
    }),
  };
  const absolute = resolve(logPath);
  mkdirSync(dirname(absolute), { recursive: true });
  appendFileSync(absolute, `${JSON.stringify(record)}\n`, "utf8");
  return record;
}

export function loadReplay(logPath = "replay/replay.jsonl") {
  const absolute = resolve(logPath);
  if (!existsSync(absolute)) return [];
  return readFileSync(absolute, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ReplayRecord);
}

export function analyzeReplay(logPath = "replay/replay.jsonl") {
  const records = loadReplay(logPath);
  const byDecision = countBy(records.map((record) => record.optimize.decision));
  const byOutcome = countBy(records.map((record) => record.outcome ?? "unknown"));
  const qualityScores = records.map((record) => record.optimize.quality_score);
  const readyRecords = records.filter((record) => record.optimize.ready_to_answer);
  const accepted = records.filter((record) => record.outcome === "accepted").length;
  const failed = records.filter((record) => record.outcome === "failed").length;
  const reworked = records.filter((record) => record.outcome === "reworked").length;
  const blocked = records.filter((record) => record.outcome === "blocked").length;
  const failureCases = records
    .filter((record) => record.outcome === "failed" || record.outcome === "reworked")
    .map((record) => ({
      id: record.id,
      decision: record.optimize.decision,
      quality_score: record.optimize.quality_score,
      evidence_coverage: record.optimize.gate.evidence_coverage,
      notes: record.notes ?? "",
      instruction: record.optimize.codex_instruction,
    }));

  return {
    logPath: resolve(logPath),
    total: records.length,
    byDecision,
    byOutcome,
    average_quality_score: average(qualityScores),
    ready_rate: ratio(readyRecords.length, records.length),
    accepted_rate: ratio(accepted, records.length),
    rework_rate: ratio(reworked, records.length),
    failure_rate: ratio(failed, records.length),
    blocked_rate: ratio(blocked, records.length),
    failureCases,
    tuning_recommendations: recommendTuning({ failed, reworked, records }),
  };
}

export function writeReplayReport(logPath = "replay/replay.jsonl", reportPath = "reports/replay.md") {
  const analysis = analyzeReplay(logPath);
  const displayLogPath = normalizePath(relative(process.cwd(), analysis.logPath));
  const lines = [
    "# Mythos Replay Report",
    "",
    `Log: ${displayLogPath}`,
    `Total: ${analysis.total}`,
    "",
    "## Aggregate",
    "",
    `- Average quality score: ${analysis.average_quality_score}`,
    `- Ready rate: ${analysis.ready_rate}`,
    `- Accepted rate: ${analysis.accepted_rate}`,
    `- Rework rate: ${analysis.rework_rate}`,
    `- Failure rate: ${analysis.failure_rate}`,
    `- Blocked rate: ${analysis.blocked_rate}`,
    "",
    "## Decisions",
    "",
    ...Object.entries(analysis.byDecision).map(([key, value]) => `- ${key}: ${value}`),
    "",
    "## Outcomes",
    "",
    ...Object.entries(analysis.byOutcome).map(([key, value]) => `- ${key}: ${value}`),
    "",
    "## Tuning",
    "",
    ...analysis.tuning_recommendations.map((item) => `- ${item}`),
    "",
    "## Failure/Rework Cases",
    "",
    ...analysis.failureCases.flatMap((item) => [
      `### ${item.id}`,
      "",
      `- Decision: ${item.decision}`,
      `- Quality score: ${item.quality_score}`,
      `- Evidence coverage: ${item.evidence_coverage}`,
      `- Instruction: ${item.instruction}`,
      `- Notes: ${item.notes || "n/a"}`,
      "",
    ]),
  ];
  const absolute = resolve(reportPath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, `${lines.join("\n")}\n`, "utf8");
  return { analysis, reportPath: absolute };
}

export function resetReplay(logPath = "replay/replay.jsonl") {
  const absolute = resolve(logPath);
  if (existsSync(absolute)) {
    try {
      rmSync(absolute);
    } catch {
      // Some mounts disallow unlink; truncating still resets the log.
      writeFileSync(absolute, "", "utf8");
    }
  }
  return absolute;
}

function createId() {
  return `replay_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function countBy(values: string[]) {
  return values.reduce<Record<string, number>>((acc, value) => {
    acc[value] = (acc[value] ?? 0) + 1;
    return acc;
  }, {});
}

function average(values: number[]) {
  if (!values.length) return 0;
  return Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(2));
}

function ratio(count: number, total: number) {
  if (!total) return 0;
  return Number((count / total).toFixed(2));
}

function recommendTuning(input: { failed: number; reworked: number; records: ReplayRecord[] }) {
  const recommendations: string[] = [];
  if (!input.records.length) return ["No replay data yet. Record real tasks before tuning thresholds."];
  if (input.failed > 0) recommendations.push("Raise minimum quality for failed task categories and require explicit evidence for their claims.");
  if (input.reworked > input.records.length * 0.25) recommendations.push("Increase evidence requests or route more medium-risk tasks through formalization.");
  const readyFailures = input.records.filter((record) => record.optimize.ready_to_answer && (record.outcome === "failed" || record.outcome === "reworked"));
  if (readyFailures.length > 0) recommendations.push("Ready gate is too permissive for some cases; inspect ready failures and raise thresholds.");
  if (!recommendations.length) recommendations.push("Current thresholds are acceptable for observed replay data.");
  return recommendations;
}

function normalizePath(value: string) {
  return value.replace(/\\/g, "/");
}

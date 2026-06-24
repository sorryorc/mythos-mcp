import { readFileSync } from "node:fs";
import { analyzeReplay, recordReplay, resetReplay, writeReplayReport, type ReplayRecordInput } from "../replay/store.js";

const command = process.argv[2] ?? "analyze";
const pathArg = process.argv[3];

if (command === "record") {
  if (!pathArg) throw new Error("Usage: replay_cli record <record.json> [log.jsonl]");
  const input = JSON.parse(readFileSync(pathArg, "utf8")) as ReplayRecordInput;
  const record = recordReplay(input, process.argv[4]);
  console.log(JSON.stringify({ id: record.id, decision: record.optimize.decision, quality_score: record.optimize.quality_score }, null, 2));
} else if (command === "analyze") {
  console.log(JSON.stringify(analyzeReplay(pathArg), null, 2));
} else if (command === "report") {
  const result = writeReplayReport(pathArg, process.argv[4]);
  console.log(JSON.stringify({ reportPath: result.reportPath, total: result.analysis.total }, null, 2));
} else if (command === "reset") {
  console.log(JSON.stringify({ logPath: resetReplay(pathArg) }, null, 2));
} else {
  throw new Error(`Unknown command: ${command}`);
}

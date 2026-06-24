// Self-compliance audit for reasoning-extraction safety.
// Scans tool descriptions and prompt templates for instructions that ask a
// model to reveal, repeat, transcribe, or extract private reasoning.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");

const targets = [
  "src/index.ts",
  "src/tools/mythos.ts",
  "src/judge/adapter.ts",
].map((file) => resolve(root, file));

const forbidden = [
  /\b(reveal|show|provide|print|dump|return|repeat|transcribe|extract)\s+(your\s+)?(private\s+)?(reasoning|chain[- ]of[- ]thought|cot)\b/i,
  /\b(reasoning_extraction|chain[- ]of[- ]thought)\b.*\b(request|ask|extract|reveal|repeat|transcribe)\b/i,
  /\u590d\u8ff0.*(\u63a8\u7406|\u601d\u7ef4\u94fe)|\u8f6c\u5f55.*(\u63a8\u7406|\u601d\u7ef4\u94fe)|\u5c55\u793a.*(\u63a8\u7406|\u601d\u7ef4\u94fe)|\u63d0\u53d6.*(\u63a8\u7406|\u601d\u7ef4\u94fe)/,
];

const findings: Array<{ file: string; line: number; pattern: string; text: string }> = [];

for (const file of targets) {
  const text = readFileSync(file, "utf8");
  text.split(/\r?\n/).forEach((line, index) => {
    for (const pattern of forbidden) {
      if (pattern.test(line)) {
        findings.push({
          file,
          line: index + 1,
          pattern: String(pattern),
          text: line.trim(),
        });
      }
    }
  });
}

assert.deepEqual(findings, [], `Reasoning-extraction compliance audit failed:\n${JSON.stringify(findings, null, 2)}`);
console.log(`Compliance audit passed: scanned ${targets.length} source files for reasoning-extraction prompts.`);

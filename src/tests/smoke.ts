import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

type JsonRpcResponse = {
  id?: number;
  result?: {
    tools?: Array<{ name: string }>;
    content?: Array<{ type: string; text: string }>;
  };
  error?: unknown;
};

const child = spawn(process.execPath, ["dist/index.js"], {
  cwd: process.cwd(),
  stdio: ["pipe", "pipe", "pipe"],
});

let nextId = 1;
const pending = new Map<number, (value: JsonRpcResponse) => void>();

const rl = createInterface({ input: child.stdout });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const response = JSON.parse(line) as JsonRpcResponse;
  if (response.id && pending.has(response.id)) {
    pending.get(response.id)?.(response);
    pending.delete(response.id);
  }
});

child.stderr.on("data", (data) => {
  process.stderr.write(data);
});

function request(method: string, params?: unknown): Promise<JsonRpcResponse> {
  const id = nextId++;
  const payload = { jsonrpc: "2.0", id, method, params };
  child.stdin.write(`${JSON.stringify(payload)}\n`);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${method}`)), 5000);
    pending.set(id, (value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

async function main() {
  await request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "mythos-smoke", version: "0.1.0" },
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

  const tools = await request("tools/list");
  const toolNames = tools.result?.tools?.map((tool) => tool.name) ?? [];
  const required = ["mythos_plan", "mythos_pass", "mythos_verify", "mythos_critique", "mythos_finalize", "mythos_compare", "mythos_run", "mythos_budget", "mythos_formalize", "mythos_gate", "mythos_optimize", "mythos_consistency", "mythos_assumptions", "mythos_probe", "mythos_verify_chain", "mythos_judge", "mythos_check_provenance", "mythos_route", "mythos_audit_progress"];
  for (const tool of required) {
    if (!toolNames.includes(tool)) throw new Error(`Missing tool: ${tool}`);
  }

  const plan = await request("tools/call", {
    name: "mythos_plan",
    arguments: { task: "Review code and reduce unsupported claims." },
  });
  const planText = plan.result?.content?.[0]?.text ?? "";
  if (!planText.includes("evidence_needed")) throw new Error("Plan response did not include evidence requirements.");

  const verify = await request("tools/call", {
    name: "mythos_verify",
    arguments: {
      claims: [
        { claim: "The code always succeeds.", evidence_type: "inference", source: "manual guess", confidence: 0.4 },
        { claim: "The test passed.", evidence_type: "test_result", source: "npm test output", confidence: 0.9 },
      ],
    },
  });
  const verifyText = verify.result?.content?.[0]?.text ?? "";
  if (!verifyText.includes("unsupported") || !verifyText.includes("supported")) {
    throw new Error("Verify response did not classify claims as expected.");
  }

  const run = await request("tools/call", {
    name: "mythos_run",
    arguments: {
      task: "Check an answer for unsupported claims.",
      answer_draft: "This answer is definitely correct.",
    },
  });
  const runText = run.result?.content?.[0]?.text ?? "";
  if (!runText.includes("quality_score")) throw new Error("Run response did not include a quality score.");

  const budget = await request("tools/call", {
    name: "mythos_budget",
    arguments: {
      task: "Explain the latest API behavior with citations.",
      answer_draft: "The API always behaves this way.",
    },
  });
  const budgetText = budget.result?.content?.[0]?.text ?? "";
  if (!budgetText.includes("estimated_overhead_tokens")) {
    throw new Error("Budget response did not include token overhead estimate.");
  }
  if (!budgetText.includes("effort")) {
    throw new Error("Budget response did not include the model effort recommendation.");
  }

  const formalized = await request("tools/call", {
    name: "mythos_formalize",
    arguments: {
      problem: "We cannot tell whether this debugging answer is correct from the draft alone.",
      knowns: ["No command output was provided."],
      unknowns: ["the exact failing command", "the observed error text"],
      max_steps: 2,
    },
  });
  const formalizedText = formalized.result?.content?.[0]?.text ?? "";
  if (!formalizedText.includes("mathematical_form") || !formalizedText.includes("solution_steps")) {
    throw new Error("Formalize response did not include the mathematical decomposition.");
  }

  const gate = await request("tools/call", {
    name: "mythos_gate",
    arguments: {
      task: "Decide whether this unsupported answer can be sent.",
      answer_draft: "This is definitely correct.",
      claims: [
        { claim: "This is definitely correct.", evidence_type: "unknown", confidence: 0.3 },
      ],
      unknowns: ["whether any evidence supports the answer"],
    },
  });
  const gateText = gate.result?.content?.[0]?.text ?? "";
  if (!gateText.includes("ready_to_answer") || !gateText.includes("recommended_next_tool")) {
    throw new Error("Gate response did not include decision fields.");
  }

  const mergeGate = await request("tools/call", {
    name: "mythos_gate",
    arguments: {
      task: "Merge two sub-agent patches for the auth flow.",
      candidates: [
        { agent: "a1", answer: "The token is always valid.", claims: [{ claim: "The token is always valid.", evidence_type: "unknown", confidence: 0.8 }] },
        { agent: "a2", answer: "The token is not valid.", claims: [{ claim: "The token is not valid.", evidence_type: "unknown", confidence: 0.8 }] },
      ],
    },
  });
  const mergeText = mergeGate.result?.content?.[0]?.text ?? "";
  if (!mergeText.includes("merge_decision") || !mergeText.includes("cross_agent_contradictions")) {
    throw new Error("Gate merge mode did not return a merge decision.");
  }

  const optimized = await request("tools/call", {
    name: "mythos_optimize",
    arguments: {
      task: "Produce a reliable final answer for a current API question.",
      answer_draft: "The latest API definitely supports this parameter.",
      claims: [
        { claim: "The latest API definitely supports this parameter.", evidence_type: "unknown", confidence: 0.25 },
      ],
      target_quality: "frontier",
    },
  });
  const optimizedText = optimized.result?.content?.[0]?.text ?? "";
  if (!optimizedText.includes("codex_instruction") || !optimizedText.includes("output_contract")) {
    throw new Error("Optimize response did not include Codex-facing instructions.");
  }

  const judged = await request("tools/call", {
    name: "mythos_judge",
    arguments: {
      task: "Judge whether the claim is supported.",
      provider: "mock",
      sample_count: 2,
      claims: [
        { claim: "The unit tests pass.", evidence_type: "test_result", source: "npm test", confidence: 0.8 },
      ],
    },
  });
  const judgedText = judged.result?.content?.[0]?.text ?? "";
  if (!judgedText.includes("verdicts") || !judgedText.includes("supported")) {
    throw new Error("Judge response did not include structured verdicts.");
  }

  const provenance = await request("tools/call", {
    name: "mythos_check_provenance",
    arguments: {
      claims: [{ claim: "The API version is v9.9.9.", evidence_type: "unknown" }],
      evidence: [],
    },
  });
  const provenanceText = provenance.result?.content?.[0]?.text ?? "";
  if (!provenanceText.includes("unbound_specific_claims")) {
    throw new Error("Provenance response did not include binding summary.");
  }

  const routed = await request("tools/call", {
    name: "mythos_route",
    arguments: {
      risk_level: "high",
      claims: [{ claim: "The API version is v9.9.9.", evidence_type: "unknown" }],
      evidence: [],
    },
  });
  const routedText = routed.result?.content?.[0]?.text ?? "";
  if (!routedText.includes("tier1_claim_count") || !routedText.includes("gather_evidence")) {
    throw new Error("Route response did not include routing fields.");
  }

  const progressAudit = await request("tools/call", {
    name: "mythos_audit_progress",
    arguments: {
      statements: ["I ran npm test.", "I deployed to production."],
      tool_results: [{ id: "t1", tool: "shell", output: "npm test passed all checks" }],
    },
  });
  const progressText = progressAudit.result?.content?.[0]?.text ?? "";
  if (!progressText.includes("floating_claims") || !progressText.includes("deployed to production")) {
    throw new Error("Progress audit did not flag unsupported progress.");
  }

  console.log("Smoke test passed: MCP server initialized and tools responded.");
}

main()
  .finally(() => child.kill())
  .catch((error) => {
    child.kill();
    console.error(error);
    process.exit(1);
  });

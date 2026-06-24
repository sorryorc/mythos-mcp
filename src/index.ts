import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  auditProgress,
  checkProvenance,
  compareOutputs,
  critiqueDraft,
  finalizeAnswer,
  formalizeProblem,
  gateAnswer,
  gateMerge,
  judgeClaims,
  mineAssumptionsTool,
  optimizeAnswer,
  planTask,
  probeTool,
  recommendBudget,
  recurrentPass,
  routeClaims,
  runPipeline,
  selfConsistency,
  verifyChain,
  verifyClaims,
} from "./tools/mythos.js";

const server = new Server(
  { name: "mythos-reasoning", version: "0.6.0" },
  { capabilities: { tools: {}, resources: {} } },
);

// Shared schema fragment for a claim array item.
const claimItem = { type: "object" } as const;

const toolSchemas = [
  {
    name: "mythos_plan",
    description: "Create a Mythos-style prelude plan with task mode, risk level, risk factors, evidence needs, and pass count.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string" },
        mode: { type: "string", enum: ["code_review", "implementation", "research", "debugging", "analysis", "general"] },
        max_passes: { type: "number" },
      },
      required: ["task"],
    },
  },
  {
    name: "mythos_pass",
    description: "Run one recurrent relaxation step toward the belief fixed point; reports delta, contradictions, and whether another pass is needed.",
    inputSchema: {
      type: "object",
      properties: {
        state: { type: "object" },
        task: { type: "string" },
        hypothesis: { type: "string" },
        evidence: { type: "array", items: { type: "object" } },
        unknowns: { type: "array", items: { type: "string" } },
        claims: { type: "array", items: claimItem },
        max_passes: { type: "number" },
      },
    },
  },
  {
    name: "mythos_verify",
    description: "Verify claims by evidence type, source presence, and overconfidence; reports per-claim status, risk tags, and a calibration report.",
    inputSchema: {
      type: "object",
      properties: {
        claims: { type: "array", items: claimItem },
        minimum_confidence: { type: "number" },
      },
      required: ["claims"],
    },
  },
  {
    name: "mythos_critique",
    description: "Critique a draft for unsupported claims, contradictions, overconfidence, miscalibration, missing verification, and edge-case gaps.",
    inputSchema: {
      type: "object",
      properties: {
        answer_draft: { type: "string" },
        claims: { type: "array", items: claimItem },
        evidence: { type: "array", items: { type: "object" } },
        check_for: { type: "array", items: { type: "string" } },
      },
      required: ["answer_draft"],
    },
  },
  {
    name: "mythos_finalize",
    description: "Convert a checked draft into a concise final answer with evidence summary, contradictions, and uncertainty notes.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string" },
        answer_draft: { type: "string" },
        evidence: { type: "array", items: { type: "object" } },
        uncertainties: { type: "array", items: { type: "string" } },
        contradictions: { type: "array", items: { type: "object" } },
        critique_findings: { type: "array", items: { type: "object" } },
      },
      required: ["task", "answer_draft"],
    },
  },
  {
    name: "mythos_compare",
    description: "Compare baseline and Mythos-checked answers across evidence coverage, unsupported claims, contradictions, and calibration.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string" },
        baseline_answer: { type: "string" },
        mythos_answer: { type: "string" },
        baseline_claims: { type: "array", items: claimItem },
        mythos_claims: { type: "array", items: claimItem },
        evidence: { type: "array", items: { type: "object" } },
      },
      required: ["task", "baseline_answer", "mythos_answer"],
    },
  },
  {
    name: "mythos_run",
    description: "Run the full Mythos workflow for one draft: plan, recurrent depth to convergence, verify, contradiction & calibration checks, critique, finalize, and score.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string" },
        answer_draft: { type: "string" },
        claims: { type: "array", items: claimItem },
        evidence: { type: "array", items: { type: "object" } },
        unknowns: { type: "array", items: { type: "string" } },
        max_passes: { type: "number" },
        exit_criterion: { type: "string", enum: ["latent_diff", "ema"] },
        exit_threshold: { type: "number" },
        budget_mode: { type: "string", enum: ["off", "lite", "standard", "deep", "max"] },
        response_source: { type: "string", enum: ["fable5", "opus_fallback", "unknown"] },
        stop_reason: { type: "string" },
      },
      required: ["task", "answer_draft"],
    },
  },
  {
    name: "mythos_budget",
    description: "Estimate Mythos overhead and recommend off/lite/standard/deep/max usage; also maps the choice onto the host model's effort dial (low/medium/high/xhigh/max) for Fable 5 / Mythos 5-class models. off skips the host-model call.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string" },
        answer_draft: { type: "string" },
        evidence_count: { type: "number" },
        claim_count: { type: "number" },
        budget_mode: { type: "string", enum: ["off", "lite", "standard", "deep", "max"] },
      },
      required: ["task"],
    },
  },
  {
    name: "mythos_formalize",
    description: "Convert an unresolved or ambiguous problem into variables, constraints, objective function, unknowns, and next actions ranked by expected value.",
    inputSchema: {
      type: "object",
      properties: {
        problem: { type: "string" },
        goal: { type: "string" },
        knowns: { type: "array", items: { type: "string" } },
        unknowns: { type: "array", items: { type: "string" } },
        constraints: { type: "array", items: { type: "string" } },
        options: { type: "array", items: { type: "string" } },
        loss_if_wrong: { type: "number" },
        max_steps: { type: "number" },
      },
      required: ["problem"],
    },
  },
  {
    name: "mythos_gate",
    description: "Decide whether a draft is ready, needs revision, needs evidence, should be formalized, or blocked (blocks on high-risk contradictions). Merge mode: pass `candidates` (>=2 sub-agent outputs) to gate a multi-agent merge instead of a single draft.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string" },
        answer_draft: { type: "string", description: "Single-draft mode: the draft to gate." },
        candidates: {
          type: "array",
          items: {},
          description: "Merge mode: >=2 sub-agent outputs as strings or { agent, answer, claims, evidence }. When present, gates the merge instead of a single draft.",
        },
        claims: { type: "array", items: claimItem },
        evidence: { type: "array", items: { type: "object" } },
        unknowns: { type: "array", items: { type: "string" } },
        minimum_quality: { type: "number" },
        minimum_agreement: { type: "number" },
        allow_uncertain: { type: "boolean" },
        budget_mode: { type: "string", enum: ["off", "lite", "standard", "deep", "max"] },
        response_source: { type: "string", enum: ["fable5", "opus_fallback", "unknown"] },
        stop_reason: { type: "string" },
      },
      required: ["task"],
    },
  },
  {
    name: "mythos_optimize",
    description: "Single-entry orchestration: budget, gate (with recurrent depth, contradictions, calibration), formalize if needed, mine assumptions, surface open edge cases, request evidence, and return output rules.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string" },
        answer_draft: { type: "string" },
        claims: { type: "array", items: claimItem },
        evidence: { type: "array", items: { type: "object" } },
        unknowns: { type: "array", items: { type: "string" } },
        target_quality: { type: "string", enum: ["standard", "frontier", "critical"] },
        budget_mode: { type: "string", enum: ["off", "lite", "standard", "deep", "max"] },
        response_source: { type: "string", enum: ["fable5", "opus_fallback", "unknown"] },
        stop_reason: { type: "string" },
      },
      required: ["task", "answer_draft"],
    },
  },
  {
    name: "mythos_consistency",
    description: "Self-consistency / ensemble check across multiple candidate answers: agreement score, consensus claims, and cross-candidate contradictions.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string" },
        candidates: {
          type: "array",
          items: {},
          description: "Array of candidate answer strings, or objects { answer, claims }.",
        },
        minimum_agreement: { type: "number" },
      },
      required: ["task", "candidates"],
    },
  },
  {
    name: "mythos_assumptions",
    description: "Mine the hidden assumptions a draft depends on and rank them by risk-if-false / verification cost (expected value).",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string" },
        answer_draft: { type: "string" },
        claims: { type: "array", items: claimItem },
        evidence: { type: "array", items: { type: "object" } },
        loss_if_wrong: { type: "number" },
      },
      required: ["task"],
    },
  },
  {
    name: "mythos_probe",
    description: "Generate the edge cases / counterfactuals a draft must survive (by task mode and risk), flagging which are already addressed.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string" },
        answer_draft: { type: "string" },
        mode: { type: "string", enum: ["code_review", "implementation", "research", "debugging", "analysis", "general"] },
      },
      required: ["task"],
    },
  },
  {
    name: "mythos_verify_chain",
    description: "Chain-of-Verification (CoVe): generate independent verification questions for a draft's claims, prioritized by weakness and risk, to answer before finalizing.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string" },
        answer_draft: { type: "string" },
        claims: { type: "array", items: claimItem },
        evidence: { type: "array", items: { type: "object" } },
        max_questions: { type: "number" },
      },
      required: ["task"],
    },
  },
  {
    name: "mythos_judge",
    description: "Tier 1 optional fresh-context semantic judge for claim/evidence entailment. Defaults to disabled without an API key; use provider=mock for local deterministic testing.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string" },
        claims: { type: "array", items: claimItem },
        evidence: { type: "array", items: { type: "object" } },
        provider: { type: "string", enum: ["auto", "disabled", "mock", "anthropic"] },
        model: { type: "string" },
        secondary_model: { type: "string" },
        effort: { type: "string", enum: ["low", "medium", "high", "xhigh", "max"] },
        max_output_tokens: { type: "number" },
        timeout_ms: { type: "number" },
        max_cost_usd: { type: "number" },
        sample_count: { type: "number" },
        entropy_threshold: { type: "number" },
        use_cache: { type: "boolean" },
        cross_model: { type: "boolean" },
      },
      required: ["task", "claims"],
    },
  },
  {
    name: "mythos_check_provenance",
    description: "Deterministically check whether factual claims are bound to verifiable pointers such as file lines, test ids, URLs with quotes, or evidence quotes.",
    inputSchema: {
      type: "object",
      properties: {
        claims: { type: "array", items: claimItem },
        evidence: { type: "array", items: { type: "object" } },
        workspace_root: { type: "string" },
      },
      required: ["claims"],
    },
  },
  {
    name: "mythos_route",
    description: "Route claims between Tier 0 checks, Tier 1 judge, and evidence gathering based on risk, provenance, uncertainty, and estimated judge cost.",
    inputSchema: {
      type: "object",
      properties: {
        claims: { type: "array", items: claimItem },
        evidence: { type: "array", items: { type: "object" } },
        risk_level: { type: "string", enum: ["low", "medium", "high"] },
        self_samples: { type: "array", items: { type: "string" } },
      },
      required: ["claims"],
    },
  },
  {
    name: "mythos_audit_progress",
    description: "Audit a model's progress report against real tool-result logs; flags unsupported or unverifiable progress claims.",
    inputSchema: {
      type: "object",
      properties: {
        progress_report: { type: "string" },
        statements: { type: "array", items: { type: "string" } },
        tool_results: { type: "array", items: {} },
        min_overlap: { type: "number" },
      },
    },
  },
];

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolSchemas }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const args = request.params.arguments ?? {};
  const name = request.params.name;
  const result = await dispatchTool(name, args);
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(result, null, 2),
      },
    ],
  };
});

const PROTOCOL_DOC = [
  "# Mythos Reasoning Protocol",
  "",
  "1. Plan: classify task mode, risk, risk factors, and evidence requirements.",
  "2. Recurrent depth: relax belief toward a fixed point derived from evidence,",
  "   unknowns, and contradictions; spend passes in proportion to difficulty and",
  "   halt on convergence, oscillation, or stall (adaptive compute).",
  "3. Verify: mark each claim supported / needs_more_evidence / unsupported and",
  "   measure calibration (stated confidence vs evidence).",
  "4. Detect contradictions: negation, modal, numeric/version, and evidence mismatch.",
  "5. Critique & probe: overconfidence, missing verification, and uncovered edge cases.",
  "6. Gate: ready / revise / gather_evidence / formalize / block.",
  "7. Finalize: concise conclusion, evidence summary, contradictions, and uncertainty.",
  "",
  "The protocol exposes auditable summaries, not private chain-of-thought.",
].join("\n");

const DEPTH_DOC = [
  "# Recurrent Depth & Adaptive Compute",
  "",
  "belief_t = belief_{t-1} + lr * (target(state) - belief_{t-1})",
  "",
  "- target(state) = base(evidence_strength) - unknown_penalty - contradiction_load",
  "- lr = 0.85 - 0.45 * difficulty (harder inputs creep, using more passes)",
  "- halt when |delta| < epsilon (converged), on sign-flip (oscillation), or when",
  "  belief stops moving while unknowns/contradictions remain (stalled).",
  "- recommended_additional_passes estimates remaining compute when capped early.",
].join("\n");

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: "mythos://protocol",
      name: "Mythos reasoning protocol",
      description: "Prelude -> recurrent depth -> contradiction & calibration checks -> verified coda.",
      mimeType: "text/markdown",
    },
    {
      uri: "mythos://depth",
      name: "Recurrent depth & adaptive compute",
      description: "How the belief fixed-point iteration, convergence, and adaptive compute work.",
      mimeType: "text/markdown",
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  const uri = request.params.uri;
  const text = uri === "mythos://protocol" ? PROTOCOL_DOC : uri === "mythos://depth" ? DEPTH_DOC : null;
  if (text === null) throw new Error(`Unknown resource: ${uri}`);
  return { contents: [{ uri, mimeType: "text/markdown", text }] };
});

async function dispatchTool(name: string, args: Record<string, unknown>) {
  switch (name) {
    case "mythos_plan":
      return planTask(args as Parameters<typeof planTask>[0]);
    case "mythos_pass":
      return recurrentPass(args as Parameters<typeof recurrentPass>[0]);
    case "mythos_verify":
      return verifyClaims(args as Parameters<typeof verifyClaims>[0]);
    case "mythos_critique":
      return critiqueDraft(args as Parameters<typeof critiqueDraft>[0]);
    case "mythos_finalize":
      return finalizeAnswer(args as Parameters<typeof finalizeAnswer>[0]);
    case "mythos_compare":
      return compareOutputs(args as Parameters<typeof compareOutputs>[0]);
    case "mythos_run":
      return runPipeline(args as Parameters<typeof runPipeline>[0]);
    case "mythos_budget":
      return recommendBudget(args as Parameters<typeof recommendBudget>[0]);
    case "mythos_formalize":
      return formalizeProblem(args as Parameters<typeof formalizeProblem>[0]);
    case "mythos_gate": {
      const gateArgs = args as Record<string, unknown> & { candidates?: unknown };
      if (Array.isArray(gateArgs.candidates) && gateArgs.candidates.length >= 2) {
        return gateMerge(args as Parameters<typeof gateMerge>[0]);
      }
      return gateAnswer(args as Parameters<typeof gateAnswer>[0]);
    }
    case "mythos_optimize":
      return optimizeAnswer(args as Parameters<typeof optimizeAnswer>[0]);
    case "mythos_consistency":
      return selfConsistency(args as Parameters<typeof selfConsistency>[0]);
    case "mythos_assumptions":
      return mineAssumptionsTool(args as Parameters<typeof mineAssumptionsTool>[0]);
    case "mythos_probe":
      return probeTool(args as Parameters<typeof probeTool>[0]);
    case "mythos_verify_chain":
      return verifyChain(args as Parameters<typeof verifyChain>[0]);
    case "mythos_judge":
      return judgeClaims(args as Parameters<typeof judgeClaims>[0]);
    case "mythos_check_provenance":
      return checkProvenance(args as Parameters<typeof checkProvenance>[0]);
    case "mythos_route":
      return routeClaims(args as Parameters<typeof routeClaims>[0]);
    case "mythos_audit_progress":
      return auditProgress(args as Parameters<typeof auditProgress>[0]);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

const transport = new StdioServerTransport();
server.connect(transport).catch((error) => {
  console.error(error);
  process.exit(1);
});

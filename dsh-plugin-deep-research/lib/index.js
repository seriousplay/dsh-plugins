import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { DEEP_RESEARCH_SCRIPT } from "./script.js";

/**
 * Model-facing foreground Deep Research tool. A fixed workflow starts one
 * planner child, fans out one fresh researcher child per query in parallel,
 * then one synthesizer child — collecting an evidence package with per-claim
 * source URLs. Report writing stays with the calling agent (it owns user
 * context); this tool returns the evidence package and gaps.
 *
 * @module dsh-plugin-deep-research
 */
const name = "tool-deep-research";
const inject = ["tools", "workflowEngine", "subagents", "systemPrompt"];

/** Schemastery configuration. */
const Config = z.object({
  subagentProvider: z.string().default("spawn"),
  maxQueries: z.number().step(1).min(1).max(10).default(8),
  maxPlanChars: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(4000),
  maxResultChars: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(24000)
});

const DEEP_RESEARCH_META = {
  name: "deep-research",
  description: "Multi-phase web research: plan, parallel retrieval, evidence synthesis.",
  phases: [
    { title: "研究规划", detail: "Generate search queries from the topic." },
    { title: "并行检索", detail: "One fresh researcher child per query, in parallel." },
    { title: "证据整合", detail: "Deduplicate, verify, and organize findings." }
  ]
};

const DESCRIPTION =
  "Run a bounded deep-research pipeline: plan search queries, retrieve evidence in parallel with fresh researcher subagents, and synthesize a de-duplicated evidence package where every claim carries a verifiable source_url. Use when the task needs multi-source, citation-backed investigation (market/competitor research, topic surveys, fact-gathering for reports). The tool returns structured findings plus gaps; you write the final report and save it to the workspace. Set max_queries to trade depth against budget (default 6).";

/** Validate defaults even when apply() is invoked without Loader normalization. */
function resolveConfig(config) {
  const subagentProvider = config.subagentProvider ?? "spawn";
  const maxQueries = config.maxQueries ?? 8;
  const maxPlanChars = config.maxPlanChars ?? 4000;
  const maxResultChars = config.maxResultChars ?? 24000;
  if (subagentProvider.length === 0 || subagentProvider !== subagentProvider.trim()) {
    throw new TypeError("subagentProvider must be a non-empty normalized string");
  }
  if (!Number.isSafeInteger(maxQueries) || maxQueries < 1 || maxQueries > 10) {
    throw new TypeError("maxQueries must be a positive safe integer <= 10");
  }
  if (!Number.isSafeInteger(maxPlanChars) || maxPlanChars < 1) {
    throw new TypeError("maxPlanChars must be a positive safe integer");
  }
  if (!Number.isSafeInteger(maxResultChars) || maxResultChars < 1) {
    throw new TypeError("maxResultChars must be a positive safe integer");
  }
  return { subagentProvider, maxQueries, maxPlanChars, maxResultChars };
}

/** Resolve the model-selected query cap against the deployment cap. */
function resolveMaxQueries(requested, ceiling) {
  if (requested === void 0) return ceiling;
  if (!Number.isSafeInteger(requested) || requested < 1) {
    throw new TypeError("deep_research max_queries must be a positive safe integer");
  }
  return Math.min(requested, ceiling);
}

/** Require a genuinely fresh structured-output child provider. */
function requireFreshProvider(ctx, providerName) {
  const provider = ctx.subagents.getProvider(providerName);
  if (provider === void 0) {
    throw new Error(`Deep research subagent provider "${providerName}" is not registered`);
  }
  if (!provider.capabilities.outputSchema) {
    throw new Error(`Deep research subagent provider "${providerName}" does not support structured output`);
  }
  if (provider.inheritsParentContext) {
    throw new Error(`Deep research subagent provider "${providerName}" inherits parent context; a fresh provider is required`);
  }
  return provider;
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanString(value, maxLen) {
  if (typeof value !== "string") return "";
  const t = value.trim();
  return maxLen === void 0 ? t : t.slice(0, maxLen);
}

function cleanUrl(value) {
  const t = cleanString(value, 2048);
  return /^https?:\/\//i.test(t) ? t : "";
}

/** Defensively decode the fixed script's terminal value. */
function readRunResult(value, maxQueries) {
  if (!isRecord(value)) throw new Error("deep research workflow returned a non-object terminal value");
  const status = value["status"];
  if (status !== "complete" && status !== "plan-failed") {
    throw new Error(`deep research workflow returned an unknown terminal status "${String(status)}"`);
  }
  const queries = Array.isArray(value["queries"]) ? value["queries"] : [];
  const findings = Array.isArray(value["findings"]) ? value["findings"] : [];
  const gaps = Array.isArray(value["gaps"]) ? value["gaps"] : [];
  if (queries.length > maxQueries) throw new Error("deep research workflow returned more queries than the cap");
  const cleanQueries = queries.slice(0, maxQueries).map((q) => ({
    q: cleanString(q?.["q"], 500),
    intent: cleanString(q?.["intent"], 1000)
  })).filter((q) => q.q.length > 0);
  const cleanFindings = findings.map((f) => ({
    query: cleanString(f?.["query"], 200),
    claim: cleanString(f?.["claim"], 2000),
    evidence: cleanString(f?.["evidence"], 4000),
    source_url: cleanUrl(f?.["source_url"])
  })).filter((f) => f.claim.length > 0 && f.source_url.length > 0);
  const cleanGaps = gaps.map((g) => cleanString(g, 500)).filter((g) => g.length > 0);
  return { status, queries: cleanQueries, findings: cleanFindings, gaps: cleanGaps };
}

function stopReasonError(result) {
  switch (result.stopReason) {
    case "completed": return;
    case "cancelled":
      return `deep research workflow was cancelled${result.error === void 0 ? "" : ` (${result.error})`}`;
    case "error":
      return `deep research workflow failed: ${result.error ?? "unknown error"}`;
    /* v8 ignore start -- WorkflowStopReason is closed; a future variant must fail loud here. */
    default:
      return `deep research workflow ended abnormally (${String(result.stopReason)})`;
  }
}

const TRUNCATION_NOTICE = "\n… [truncated]";

function boundResult(text, maxChars) {
  if (text.length <= maxChars) return text;
  if (maxChars <= 14) return TRUNCATION_NOTICE.slice(0, maxChars);
  return `${text.slice(0, maxChars - 14)}${TRUNCATION_NOTICE}`;
}

/** Render the evidence package for the calling agent (not self-certifying). */
function renderResult(result, maxChars) {
  const parts = [];
  if (result.status === "plan-failed") {
    parts.push("研究规划阶段未能生成有效查询计划；未执行检索。可换一个更具体的主题后重试。");
  } else {
    parts.push(`深度研究完成：${result.queries.length} 个查询，${result.findings.length} 条带来源发现。`);
    parts.push("");
    const byQuery = new Map();
    for (const f of result.findings) {
      const key = f.query || "(未归类)";
      if (!byQuery.has(key)) byQuery.set(key, []);
      byQuery.get(key).push(f);
    }
    for (const [query, list] of byQuery) {
      parts.push(`## ${query}`);
      for (const f of list) {
        parts.push(`- ${f.claim}`);
        parts.push(`  证据：${f.evidence}`);
        parts.push(`  来源：${f.source_url}`);
      }
      parts.push("");
    }
    if (result.gaps.length > 0) {
      parts.push("## 证据缺口");
      for (const g of result.gaps) parts.push(`- ${g}`);
    }
  }
  return boundResult(parts.join("\n"), maxChars);
}

function presentCall(args) {
  return {
    card: "generic",
    title: "deep_research",
    rawInput: args.topic
  };
}

function presentResult(_args, result) {
  return { card: "generic" };
}

/** Register the deep_research tool and its usage policy. */
function apply(ctx, config) {
  const resolved = resolveConfig(config);

  // v2 progress projection: reuse the ui-workflow-run panel by writing the
  // same tool-workflow/* Session events the panel consumes. Only runs started
  // by this tool enter `active`, so no foreign workflow run is projected.
  const active = /* @__PURE__ */ new Map();
  const append = (session, type, data) => {
    try {
      session.append(type, data);
      return true;
    } catch (error) {
      ctx.logger.warn(`deep-research: durable record disabled after ${type} append failed: ${String(error)}`);
      return false;
    }
  };
  ctx.on("workflow/agent-start", (info, agent) => {
    const session = active.get(info.id);
    if (session === void 0) return;
    if (!append(session, "tool-workflow/agent-start", {
      runId: info.id,
      seq: agent.seq,
      label: agent.label,
      ...(agent.phase === void 0 ? {} : { phase: agent.phase }),
      childId: agent.childId
    })) active.delete(info.id);
  });
  ctx.on("workflow/agent-end", (info, agent) => {
    const session = active.get(info.id);
    if (session === void 0) return;
    if (!append(session, "tool-workflow/agent-end", {
      runId: info.id,
      seq: agent.seq,
      outcome: agent.outcome
    })) active.delete(info.id);
  });

  ctx.systemPrompt.section({
    name: "tool:deep-research",
    order: 115,
    text: "Use the deep_research tool for multi-source, citation-backed web investigation (competitor/market research, topic surveys, fact-gathering). It runs a bounded pipeline: plan -> parallel per-query research -> evidence synthesis; it returns an evidence package whose claims carry verifiable source_urls, plus gaps. After the tool returns, write the final report (with a references section) to the workspace so deliverables can show it. Set max_queries to control depth and cost (default 6, cap 10)."
  });
  ctx.tools.register(defineTool({
    name: "deep_research",
    description: DESCRIPTION,
    parameters: {
      topic: {
        type: "string",
        required: true,
        description: "The research topic."
      },
      focus: {
        type: "string",
        description: "Optional angle or sub-question to focus on."
      },
      max_queries: {
        type: "number",
        description: "Optional query count for the plan phase, bounded by the deployment cap (default 6)."
      },
      language: {
        type: "string",
        description: "Optional language hint for findings (e.g. zh, en). Defaults to zh."
      }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          runId: { type: "string" },
          agentsStarted: { type: "integer" },
          status: { type: "string", enum: ["complete", "plan-failed"] },
          queries: {
            type: "array",
            items: {
              type: "object",
              properties: {
                q: { type: "string" },
                intent: { type: "string" }
              },
              additionalProperties: false
            }
          },
          findings: {
            type: "array",
            items: {
              type: "object",
              properties: {
                query: { type: "string" },
                claim: { type: "string" },
                evidence: { type: "string" },
                source_url: { type: "string" }
              },
              additionalProperties: false
            }
          },
          gaps: { type: "array", items: { type: "string" } }
        }
      },
      render: (_args, value) => [{
        type: "text",
        text: renderResult({
          status: value.status,
          queries: value.queries,
          findings: value.findings,
          gaps: value.gaps
        }, resolved.maxResultChars)
      }]
    },
    async execute(args, exec) {
      const parent = exec.agent;
      if (parent === void 0) throw new Error("deep_research requires a calling agent (exec.agent was undefined)");
      const topic = args.topic.trim();
      if (topic.length === 0) throw new Error("deep_research topic must be a non-empty string");
      const focus = typeof args.focus === "string" ? args.focus.trim() : "";
      const maxQueries = resolveMaxQueries(args.max_queries, resolved.maxQueries);
      requireFreshProvider(ctx, resolved.subagentProvider);
      const run = ctx.workflowEngine.start({
        script: DEEP_RESEARCH_SCRIPT,
        meta: DEEP_RESEARCH_META,
        args: {
          topic,
          focus,
          maxQueries,
          maxPlanChars: resolved.maxPlanChars
        },
        subagentProvider: resolved.subagentProvider,
        maxTotalAgents: maxQueries + 2,
        parent,
        signal: exec.signal
      });
      if (parent.session !== void 0) {
        append(parent.session, "tool-workflow/run-start", {
          runId: run.id,
          name: run.meta.name
        });
        active.set(run.id, parent.session);
      }
      const onAbort = () => {
        run.cancel("parent step aborted");
      };
      exec.signal.addEventListener("abort", onAbort, { once: true });
      if (exec.signal.aborted) run.cancel("parent step aborted");
      let runEnded = false;
      try {
        const settled = await run.result;
        const error = stopReasonError(settled);
        if (error !== void 0) throw new Error(error);
        const value = readRunResult(settled.value, maxQueries);
        runEnded = true;
        if (parent.session !== void 0) {
          append(parent.session, "tool-workflow/run-end", {
            runId: run.id,
            stopReason: settled.stopReason
          });
        }
        return {
          runId: run.id,
          agentsStarted: settled.agentsStarted,
          status: value.status,
          queries: value.queries,
          findings: value.findings,
          gaps: value.gaps
        };
      } finally {
        exec.signal.removeEventListener("abort", onAbort);
        if (runEnded) active.delete(run.id);
        await run.dispose();
      }
    },
    presentCall,
    presentResult
  }));
}

export { Config, apply, inject, name };

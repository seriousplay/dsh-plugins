import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { defineDomain } from "@deepseek-ai/dsh-storage-domain";

/**
 * Autonomous cross-session memory (P0-1, storage + tools layer).
 *
 * Memory entries live in a `memory` storage domain (records keyed by id).
 * Retrieval is a lightweight in-memory relevance score (query term hits on
 * content/tags plus pinned/recency boosts) — no vector store in v1.
 *
 * v2 (next round): pre-step injection of top matches via the same
 * "context user/message" pattern as dsh-session-reference, plus a settings
 * management section in the web UI.
 *
 * @module dsh-plugin-memory
 */
const name = "tool-memory";
const inject = ["tools", "storageDomain", "systemPrompt"];

const Config = z.object({
  maxEntries: z.number().step(1).min(1).max(100000).default(5000),
  defaultRecallLimit: z.number().step(1).min(1).max(20).default(3),
  maxContentChars: z.number().step(1).min(1).max(65536).default(4096)
});

const MEMORY_KINDS = ["fact", "preference", "decision", "task-state", "process"];

/** Memory domain record schema (mirrors the Phase-0 design contract). */
const memorySchema = z.object({
  id: z.string(),
  scope: z.union([z.const("global"), z.const("project")]),
  workspacePath: z.string().default(""),
  kind: z.union(MEMORY_KINDS.map((k) => z.const(k))),
  content: z.string(),
  tags: z.array(z.string()).default([]),
  pinned: z.boolean().default(false),
  sourceSessionId: z.string().default(""),
  createdAt: z.number(),
  updatedAt: z.number(),
  recallCount: z.number().default(0)
});

/** Memory domain declaration (one table: entries). */
const memoryDomain = defineDomain({
  name: "memory",
  version: 1,
  tables: {
    entries: { valueSchema: memorySchema }
  }
});

function resolveConfig(config) {
  const maxEntries = config.maxEntries ?? 5000;
  const defaultRecallLimit = config.defaultRecallLimit ?? 3;
  const maxContentChars = config.maxContentChars ?? 4096;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new TypeError("maxEntries must be a positive safe integer");
  }
  if (!Number.isSafeInteger(defaultRecallLimit) || defaultRecallLimit < 1 || defaultRecallLimit > 20) {
    throw new TypeError("defaultRecallLimit must be an integer in 1..20");
  }
  if (!Number.isSafeInteger(maxContentChars) || maxContentChars < 1) {
    throw new TypeError("maxContentChars must be a positive safe integer");
  }
  return { maxEntries, defaultRecallLimit, maxContentChars };
}

function now() {
  return Date.now();
}

/** Normalize and validate one remember request. */
function buildEntry(args, config, sessionId) {
  const content = args.content.trim();
  if (content.length === 0) throw new Error("memory content must be a non-empty string");
  if (content.length > config.maxContentChars) {
    throw new Error(`memory content exceeds maxContentChars (${content.length} > ${config.maxContentChars})`);
  }
  const kind = args.kind ?? "fact";
  if (!MEMORY_KINDS.includes(kind)) throw new Error(`memory kind must be one of ${MEMORY_KINDS.join(", ")}`);
  const tags = Array.isArray(args.tags)
    ? [...new Set(args.tags.map((t) => String(t).trim()).filter((t) => t.length > 0))].slice(0, 8)
    : [];
  const scope = args.scope === "global" ? "global" : "project";
  return {
    id: args.replace_key ?? crypto.randomUUID(),
    scope,
    kind,
    content,
    tags,
    pinned: Boolean(args.pinned),
    sourceSessionId: sessionId,
    recallCount: 0
  };
}

function isRecord(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Defensively decode a stored record. */
function readEntry(raw) {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id : "";
  const content = typeof raw.content === "string" ? raw.content : "";
  if (id.length === 0 || content.length === 0) return null;
  return {
    id,
    scope: raw.scope === "global" ? "global" : "project",
    workspacePath: typeof raw.workspacePath === "string" ? raw.workspacePath : void 0,
    kind: MEMORY_KINDS.includes(raw.kind) ? raw.kind : "fact",
    content,
    tags: Array.isArray(raw.tags) ? raw.tags.filter((t) => typeof t === "string") : [],
    pinned: Boolean(raw.pinned),
    sourceSessionId: typeof raw.sourceSessionId === "string" ? raw.sourceSessionId : void 0,
    createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
    recallCount: typeof raw.recallCount === "number" ? raw.recallCount : 0
  };
}

/** Tokenize a string into normalized terms. */
function tokenize(text) {
  return String(text).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 0);
}

/** Lightweight relevance: query-term hits (content 2x tags 1.5x), pinned +2, recency decay. */
function scoreEntry(entry, queryTerms, nowMs) {
  const contentTerms = new Set(tokenize(entry.content));
  const tagTerms = new Set(entry.tags.flatMap((t) => tokenize(t)));
  let hits = 0;
  for (const term of queryTerms) {
    if (contentTerms.has(term)) hits += 2;
    if (tagTerms.has(term)) hits += 1;
  }
  if (hits === 0) return 0;
  const ageDays = Math.max(0, (nowMs - entry.updatedAt) / 86400000);
  const recency = Math.exp(-ageDays / 30); // half-life ~21 days
  return hits * (1 + (entry.pinned ? 1 : 0)) * (0.4 + 0.6 * recency);
}

/** Query the entries table and return top-k entries by relevance. */
async function recall(table, query, scope, limit) {
  const queryTerms = tokenize(query);
  const nowMs = now();
  const scored = [];
  for (const [key, raw] of table.entries()) {
    const entry = readEntry(raw);
    if (entry === null) continue;
    if (scope === "project" && entry.scope !== "project") continue;
    const score = scoreEntry(entry, queryTerms, nowMs);
    if (score > 0) scored.push({ entry, score });
  }
  scored.sort((a, b) => b.score - a.score || b.entry.updatedAt - a.entry.updatedAt);
  const top = scored.slice(0, limit);
  return { hits: scored.length, entries: top.map((t) => t.entry) };
}

function presentCall(args) {
  return { card: "generic", title: "memory", rawInput: args.query ?? args.content };
}

function presentResult(_args, value) {
  return { card: "generic" };
}

function apply(ctx, config) {
  const resolved = resolveConfig(config);
  let domainPromise;
  const getTable = async () => {
    domainPromise ??= ctx.storageDomain.open(memoryDomain);
    return (await domainPromise).table("entries");
  };

  ctx.systemPrompt.section({
    name: "tool:memory",
    order: 113,
    text: "You have a cross-session memory. Use memory_remember to store durable facts, user preferences, decisions, and task state the user will expect in later sessions (scope project when it belongs to the current workspace, else global). Use memory_recall before asking the user to repeat background. Use memory_forget when the user asks to remove something. Do not store ephemeral or secret material; prefer concise, self-contained entries."
  });

  ctx.tools.register(defineTool({
    name: "memory_remember",
    description: "Store one durable memory entry (fact/preference/decision/task-state/process) for later cross-session recall.",
    parameters: {
      content: { type: "string", required: true, description: "The memory content, concise and self-contained." },
      scope: { type: "string", enum: ["project", "global"], description: "project = tied to the current workspace; global = all sessions." },
      kind: { type: "string", enum: MEMORY_KINDS, description: "Entry kind. Default fact." },
      tags: { type: "array", items: { type: "string" }, description: "Optional search tags (max 8)." },
      pinned: { type: "boolean", description: "Pin to exempt from automatic eviction." },
      replace_key: { type: "string", description: "Stable id to update an existing entry instead of creating one." }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { id: { type: "string" }, scope: { type: "string" }, kind: { type: "string" }, updatedAt: { type: "number" } }
      },
      render: (_args, value) => [{ type: "text", text: `记忆已写入（id=${value.id}, ${value.scope}/${value.kind}）` }]
    },
    async execute(args, exec) {
      const table = await getTable();
      const sessionId = exec.agent?.session?.id;
      const entry = buildEntry(args, resolved, sessionId);
      const existing = table.get(entry.id);
      const prev = readEntry(existing);
      const record = {
        ...entry,
        workspacePath: entry.scope === "project" && exec.agent?.session?.cwd !== void 0 ? exec.agent.session.cwd : (prev?.workspacePath ?? ""),
        createdAt: prev?.createdAt ?? now(),
        updatedAt: now(),
        recallCount: prev?.recallCount ?? 0
      };
      await table.put(entry.id, record);
      return { id: record.id, scope: record.scope, kind: record.kind, updatedAt: record.updatedAt };
    },
    presentCall,
    presentResult
  }));

  ctx.tools.register(defineTool({
    name: "memory_recall",
    description: "Retrieve the most relevant stored memory entries for a query (cross-session facts, preferences, decisions).",
    parameters: {
      query: { type: "string", required: true, description: "What to look for." },
      scope: { type: "string", enum: ["project", "global"], description: "Restrict to project entries only (default: both)." },
      max_results: { type: "number", description: `Result cap (default ${resolved.defaultRecallLimit}).` }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          totalMatches: { type: "number" },
          entries: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" }, scope: { type: "string" }, kind: { type: "string" },
                content: { type: "string" }, tags: { type: "array", items: { type: "string" } },
                pinned: { type: "boolean" }, updatedAt: { type: "number" }
              },
              additionalProperties: false
            }
          }
        }
      },
      render: (_args, value) => {
        if (value.entries.length === 0) return [{ type: "text", text: "没有相关记忆。" }];
        const lines = value.entries.map((e) => `- [${e.kind}/${e.scope}${e.pinned ? "/pinned" : ""}] ${e.content}`);
        return [{ type: "text", text: lines.join("\n") }];
      }
    },
    async execute(args, exec) {
      const table = await getTable();
      const limit = Math.min(args.max_results ?? resolved.defaultRecallLimit, 20);
      const scope = args.scope === "project" ? "project" : void 0;
      const { hits, entries } = await recall(table, args.query, scope, limit);
      for (const e of entries) {
        await table.put(e.id, { ...e, recallCount: e.recallCount + 1, updatedAt: now() });
      }
      return {
        totalMatches: hits,
        entries: entries.map((e) => ({
          id: e.id, scope: e.scope, kind: e.kind, content: e.content, tags: e.tags, pinned: e.pinned, updatedAt: e.updatedAt
        }))
      };
    },
    presentCall,
    presentResult
  }));

  ctx.tools.register(defineTool({
    name: "memory_forget",
    description: "Delete a stored memory entry by id. Pinned entries require force.",
    parameters: {
      id: { type: "string", required: true, description: "Memory entry id." },
      force: { type: "boolean", description: "Delete a pinned entry." }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { deleted: { type: "boolean" }, id: { type: "string" } }
      },
      render: (_args, value) => [{ type: "text", text: value.deleted ? `已删除记忆 ${value.id}` : `未删除记忆 ${value.id}` }]
    },
    async execute(args, exec) {
      const table = await getTable();
      const existing = table.get(args.id);
      const entry = readEntry(existing);
      if (entry === null) return { deleted: false, id: args.id };
      if (entry.pinned && !args.force) throw new Error("memory entry is pinned; pass force to delete it");
      await table.delete(args.id);
      return { deleted: true, id: args.id };
    },
    presentCall,
    presentResult
  }));
}

export { Config, apply, inject, name };

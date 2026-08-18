// Offline smoke test for dsh-plugin-deep-research, run from the dev profile
// context so @deepseek-ai/* deps resolve: run from the profile dir: node smoke.mjs
import assert from "node:assert/strict";
import vm from "node:vm";
import * as plugin from "dsh-plugin-deep-research";
import { DEEP_RESEARCH_SCRIPT } from "dsh-plugin-deep-research/script";

// 1. module surface
assert.equal(typeof plugin.apply, "function", "apply must be a function");
assert.equal(plugin.name, "tool-deep-research", "plugin name");
assert.deepEqual(plugin.inject, ["tools", "workflowEngine", "subagents", "systemPrompt"], "inject list");
assert.ok(plugin.Config, "Config must be present");

// 2. apply registers the tool + recorder handlers
const registered = [];
const sections = [];
const handlers = {};
const mockCtx = {
  tools: { register: (tool) => registered.push(tool) },
  systemPrompt: { section: (s) => sections.push(s) },
  logger: { warn: () => {} },
  on: (event, fn) => { (handlers[event] ??= []).push(fn); }
};
plugin.apply(mockCtx, { subagentProvider: "spawn", maxQueries: 8, maxResultChars: 24000 });
assert.equal(registered.length, 1, "exactly one tool registered");
const tool = registered[0];
assert.equal(tool.name, "deep_research", "tool name");
assert.equal(typeof tool.execute, "function", "execute is a function");
assert.ok(tool.parameters.required?.includes("topic"), "topic parameter required");
assert.ok(tool.output?.schema, "output schema present");
assert.equal(typeof tool.output.render, "function", "output.render present");
assert.equal(sections.length, 1, "one system-prompt section");
assert.equal(sections[0].name, "tool:deep-research", "section name");
assert.equal(handlers["workflow/agent-start"]?.length, 1, "agent-start recorder registered");
assert.equal(handlers["workflow/agent-end"]?.length, 1, "agent-end recorder registered");

// 3. config validation
assert.throws(() => plugin.apply(mockCtx, { subagentProvider: "spawn", maxQueries: 0 }), /maxQueries/, "rejects maxQueries 0");
assert.throws(() => plugin.apply(mockCtx, { subagentProvider: "spawn", maxQueries: 11 }), /maxQueries/, "rejects maxQueries 11");
assert.throws(() => plugin.apply(mockCtx, { subagentProvider: " " }), /subagentProvider/, "rejects blank provider");

// 4. workflow script is syntactically valid and backtick-free (String.raw embedding)
assert.ok(DEEP_RESEARCH_SCRIPT.length > 500, "script is non-trivial");
assert.ok(!DEEP_RESEARCH_SCRIPT.includes("`"), "script has no backtick (String.raw embedding)");
new vm.Script(`(async () => {\n${DEEP_RESEARCH_SCRIPT}\n})()`); // top-level await is valid inside async
assert.ok(true, "script parses under node:vm");

console.log("SMOKE OK: registration, config validation, script parse all pass");

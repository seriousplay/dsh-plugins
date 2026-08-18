/**
 * Fixed, deployment-owned Deep Research orchestration script.
 *
 * The model supplies data only (topic/focus/max_queries); it cannot alter the
 * pipeline, provider route, schemas, or caps. The script runs inside the
 * workflow engine sandbox: it may use `agent`, `pipeline`, `phase`, `log`,
 * and `args` hooks — nothing else. No backticks or template literals here,
 * since the whole file is embedded via String.raw by the host plugin.
 *
 * Pipeline: plan -> parallel per-query retrieval -> evidence synthesis.
 * Terminal value: { status, queries, findings, gaps }.
 */
export const DEEP_RESEARCH_SCRIPT = String.raw`
const maxQueries = Math.min(args.maxQueries, 8)

// ---- Phase 1: research planning ------------------------------------------
phase('研究规划')
log('为研究主题生成查询计划…')

const planSchema = {
  type: 'object',
  properties: {
    queries: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          q: { type: 'string' },
          intent: { type: 'string' },
        },
        required: ['q', 'intent'],
        additionalProperties: false,
      },
    },
  },
  required: ['queries'],
  additionalProperties: false,
}

const planPrompt = [
  '你是研究规划师，为一次带引用的深度网络研究制定查询计划。',
  '研究主题：' + args.topic,
  args.focus ? '聚焦角度：' + args.focus : '',
  '要求：',
  '- 生成 1 到 ' + maxQueries + ' 个独立的搜索查询，覆盖主题的不同子面；',
  '- 每个查询给出 q（可直接用于 web_search 的具体关键词）和 intent（该查询想验证/收集什么）；',
  '- 避免无法检索的抽象表述；不要编造事实。',
  '工具约束：你只做规划，不要调用任何工具。',
  '返回 JSON 对象。',
].filter(Boolean).join('\n')

const plan = await agent(planPrompt, { label: '研究规划', phase: '研究规划', schema: planSchema })
if (plan === null || !Array.isArray(plan.queries) || plan.queries.length === 0) {
  return { status: 'plan-failed', queries: [], findings: [], gaps: [] }
}
const queries = plan.queries.slice(0, maxQueries)
  .map(function (q) {
    return {
      q: typeof q.q === 'string' && q.q.trim().length > 0 ? q.q.trim() : null,
      intent: typeof q.intent === 'string' ? q.intent.trim() : '',
    }
  })
  .filter(function (q) { return q.q !== null })

// ---- Phase 2: parallel retrieval (one fresh child per query) --------------
phase('并行检索')
log('并行检索 ' + queries.length + ' 个查询…')

const findingSchema = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          claim: { type: 'string' },
          evidence: { type: 'string' },
          source_url: { type: 'string' },
        },
        required: ['claim', 'evidence', 'source_url'],
        additionalProperties: false,
      },
    },
  },
  required: ['findings'],
  additionalProperties: false,
}

const byQuery = await pipeline(queries, async function (item) {
  const prompt = [
    '你是研究员。用 web_search 工具检索，必要时用 web_fetch 抓取页面核实，深入调查以下查询。',
    '查询：' + item.q,
    item.intent ? '意图：' + item.intent : '',
    '要求：',
    '- 至少使用 2 个不同来源；',
    '- 每条发现必须给出可核验的 source_url（真实 URL，禁止编造）；',
    '- claim 是一句可独立核验的事实陈述；evidence 是支撑该 claim 的论据或数据摘录；',
    '- 查不到可靠来源的方面不要写入 findings。',
    '工具约束：只允许使用 web_search 和 web_fetch 两个工具。禁止调用 deep_research、subagent、workflow、skill、bash 或任何其他工具；不要尝试访问本地文件或执行命令。',
    '返回 JSON 对象。',
  ].filter(Boolean).join('\n')
  const r = await agent(prompt, { label: item.q.slice(0, 40), phase: '并行检索', schema: findingSchema })
  if (r === null || !Array.isArray(r.findings)) return { query: item.q, findings: [] }
  return {
    query: item.q,
    findings: r.findings.slice(0, 8).map(function (f) {
      return {
        claim: typeof f.claim === 'string' ? f.claim.trim() : '',
        evidence: typeof f.evidence === 'string' ? f.evidence.trim() : '',
        source_url: typeof f.source_url === 'string' ? f.source_url.trim() : '',
      }
    }).filter(function (f) { return f.claim.length > 0 && f.source_url.length > 0 }),
  }
})

// ---- Phase 3: evidence synthesis ------------------------------------------
phase('证据整合')
log('整合 ' + byQuery.length + ' 组研究发现…')

const synthSchema = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          claim: { type: 'string' },
          evidence: { type: 'string' },
          source_url: { type: 'string' },
        },
        required: ['query', 'claim', 'evidence', 'source_url'],
        additionalProperties: false,
      },
    },
    gaps: { type: 'array', items: { type: 'string' } },
  },
  required: ['findings', 'gaps'],
  additionalProperties: false,
}

const serialized = JSON.stringify(byQuery.map(function (b) {
  return { query: b.query, findings: b.findings }
}))

const synthPrompt = [
  '你是证据整合师。以下是一次深度研究收集的原始发现（按查询分组）：',
  serialized,
  '要求：',
  '- 去重：合并重复或近似的 claim，保留来源更可靠者；',
  '- 剔除：无 source_url 或明显编造的条目；',
  '- 归纳：按主题组织最终发现，每条含 query、claim、evidence、source_url；',
  '- 缺口：列出研究未覆盖或证据不足的方面（gaps）。',
  'findings 中每条 claim 必须能被其 source_url 支撑。',
  '工具约束：你只做整合分析，不要调用任何工具。',
  '返回 JSON 对象。',
].join('\n')

const synth = await agent(synthPrompt, { label: '证据整合', phase: '证据整合', schema: synthSchema })
const finalFindings = (synth !== null && Array.isArray(synth.findings) ? synth.findings : [])
  .slice(0, 40)
  .map(function (f) {
    return {
      query: typeof f.query === 'string' ? f.query.slice(0, 200) : '',
      claim: typeof f.claim === 'string' ? f.claim.trim() : '',
      evidence: typeof f.evidence === 'string' ? f.evidence.trim() : '',
      source_url: typeof f.source_url === 'string' ? f.source_url.trim() : '',
    }
  })
  .filter(function (f) { return f.claim.length > 0 && f.source_url.length > 0 })
const gaps = (synth !== null && Array.isArray(synth.gaps) ? synth.gaps : [])
  .filter(function (g) { return typeof g === 'string' && g.trim().length > 0 })
  .map(function (g) { return g.trim() })
  .slice(0, 10)

return { status: 'complete', queries: queries, findings: finalFindings, gaps: gaps }
`

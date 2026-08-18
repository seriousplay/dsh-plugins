# dsh-plugin-deep-research

DeepSeek Harness 深度研究插件：固定三阶段研究流水线（**规划 → 并行检索 → 证据整合**），把多来源、带引用的网络调研封装为一个阻塞式模型工具。

## 功能

- `deep_research({ topic, focus?, max_queries?, language? })` 一次性返回**证据包**：
  - `queries`：规划阶段生成的搜索查询清单（q + intent）
  - `findings`：去重后的发现（claim + evidence + **source_url**，每条可核验）
  - `gaps`：证据不足/未覆盖的方面
- 每查询一个**新鲜研究员子代理**并行检索（pipeline 无屏障并行），主线程上下文零污染。
- 全程受控：查询数上限、子代理总数上限（maxQueries+2）、输出字符上限、可中断（abort → 取消）。

## 设计要点

- 编排脚本是**固定、宿主所有**的（`lib/script.js`，经 workflow engine 隔离执行）；模型只提供数据（topic/focus/max_queries），不能改流水线、路由或 schema。
- 工具是**阻塞式**（仿 `@deepseek-ai/dsh-tool-ralph`）：`workflowEngine.start(...)` → `await run.result` → 防御式解码 → `run.dispose()`；`exec.signal` abort 会取消运行。
- **报告撰写归主代理**：工具返回证据包后，由调用它的 agent 综合成报告并 `write` 落盘，deliverables 自动展示。
- v2（未实现）：把 engine 事件投影为 Session 事件 + 进度节点 UI（仿 `tool-workflow/*`）。

## 接入

```yaml
# cordis.patch.yml
- insert:
    - id: deep-research
      name: dsh-plugin-deep-research
      config:
        subagentProvider: spawn   # 须支持结构化输出且不继承父上下文
        maxQueries: 8             # 工具级查询上限（模型传参取其小）
        maxResultChars: 24000     # 证据包渲染上限
```

依赖：`@deepseek-ai/schemastery`、`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-workflow`、`@deepseek-ai/dsh-subagent`（与宿主同版本）。

## 验收（S3）

- 场景：竞品/主题研究报告，≤30 分钟产出带引用报告。
- 判定：≥4 查询、≥12 条发现、每发现带可点击 URL；报告含引用章节且 URL 可校验。

## 当前状态

- [x] v1 host 插件（工具 + 固定编排）
- [x] v2 进度复用：host 端写 `tool-workflow/*` 兼容 Session 事件，复用 ui-workflow-run 面板（零 client 代码，实测事件写入）
- [x] 语法检查 / 接入 dev profile / dump-config 注册验证 / dev web server boot（HTTP 200）
- [x] 离线冒烟测试（注册/配置校验/脚本语法）
- [x] **端到端验证通过**（2026-08-17，两步 headless 法）：`deep_research` 真实调用 → 规划 → 并行检索 → 证据整合，**约 7 分钟产出 10 条带可核验 URL 的发现 + 证据缺口**；第二步主代理据证据包撰写报告落盘 `research-report.md`（摘要/核心发现/商业模式/风险质疑/引用列表）
- [x] 修复：output.render 的 value.result 字段错位（ralph 模式残留）
- [ ] （可选）独立 deep-research/* 事件 + 自绘进度节点（当前复用 ui-workflow-run 已覆盖进度展示）

## 已知边界

- headless 一次性多步 prompt（"先调 deep_research 再写报告"）在 deepseek-v4-flash/pro 下均不可靠（模型自行发散、嵌套委托）；**两步会话法**（第一步单动作调工具、第二步写报告）稳定可行，GUI 交互下亦无障碍。
- 子代理脚本 prompt 已显式禁止递归调用 deep_research/subagent/workflow/bash。

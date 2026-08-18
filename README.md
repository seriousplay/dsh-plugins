# DeepSeek Harness 社区插件集（dsh-plugins）

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 手搓的自定义插件。一切皆插件——官方没有的功能，自己写。

| 插件 | 版本 | 功能 | 状态 |
|---|---|---|---|
| [dsh-plugin-deep-research](./dsh-plugin-deep-research/) | 0.1.0 | 深度研究：规划 → 并行检索 → 证据整合，产出带可核验 URL 的证据包 + 证据缺口 | ✅ 端到端验证通过 |
| [dsh-plugin-memory](./dsh-plugin-memory/) | 0.1.0 | 跨会话记忆：`memory_remember / memory_recall / memory_forget` | ✅ 工具层可用（注入/UI 后续版本） |

> 基于 DSH `v0.1.0-rc.6` 开发与验证。使用前请确认你的 DSH 版本兼容。

---

## 快速安装（3 步）

**① 复制插件包**到你的 DSH profile 的 node_modules：

```bash
# 假设你的 DSH 安装在默认位置 ~/.dsh
cd ~/.dsh/profiles
# 从本仓库复制（或用你 clone 的路径）
cp -r <repo>/dsh-plugin-deep-research node_modules/
cp -r <repo>/dsh-plugin-memory node_modules/
```

**② 在 patch 配置里激活**，编辑 `~/.dsh/profiles/web/cordis.patch.yml`：

```yaml
# ⚠️ deep-research 需要工作流引擎：官方 web 包默认禁用了它，必须显式恢复
- id: workflow-worker-thread
  disabled: false

- insert:
    - id: deep-research
      name: dsh-plugin-deep-research
      config:
        subagentProvider: spawn
        maxQueries: 8
        maxResultChars: 24000
    - id: memory
      name: dsh-plugin-memory
      config:
        maxEntries: 5000
        defaultRecallLimit: 3
        maxContentChars: 4096
```

**③ 重启 dsh web**（`dsh web` 或重启 DSH Client），浏览器刷新后即可在对话中使用新工具。

> 需要 `dsh-plugin-deep-research` 与 `dsh-plugin-memory` 的依赖（`@deepseek-ai/schemastery`、`dsh-tools`、`dsh-workflow`、`dsh-subagent`、`dsh-storage-domain` 等）与宿主同版本——这些通常已随 DSH 安装，无需额外操作。

---

## 用法示例

### deep_research（深度研究）

给模型一句话，它会自动完成"研究规划 → 并行检索（每查询一个子代理）→ 证据整合"：

```
调用 deep_research 工具，topic='2026年 AI 原生学校的商业模式'，max_queries=4，把结果原样返回
```

返回结构：

```jsonc
{
  "runId": "...",
  "agentsStarted": 6,
  "status": "complete",
  "queries": [{ "q": "...", "intent": "..." }],
  "findings": [{ "query": "...", "claim": "...", "evidence": "...", "source_url": "https://..." }],
  "gaps": ["融资/估值未覆盖", "..."]
}
```

实测：`max_queries=2` 约 7 分钟产出 10 条带真实来源 URL 的发现 + 8 项证据缺口；GUI 里会显示"研究规划 / 并行检索 / 证据整合"进度节点。

**技巧**：让模型"先只调用 deep_research 并原样返回，再基于结果写报告"（两步）比一次性让它"研究并写报告"更稳定——多步指令下模型容易发散。

### memory（跨会话记忆）

```
记住：我常用的课程主题是 AI 赋能教师培训，输出格式偏好 Markdown。
```

之后的新会话可以直接问"我对什么主题感兴趣？"——记忆在会话间持久化。

---

## 开发与验证（给想自己造插件的人）

- **开发环境**：`DSH_HOME=$PWD/.dsh-dev dsh web --port 3099` 建独立影子环境，真实环境零风险。
- **模板**：工具类插件抄官方 `@deepseek-ai/dsh-tool-ralph`（固定流程 + 工具注册骨架）。
- **三层验证**：`dsh --profile web --dump-config`（配置树）→ 冒烟测试（mock ctx 调 `apply()`）→ 真实模型端到端。
- **避坑清单**（本项目实测）：
  1. 官方 web 包禁用工作流引擎 → patch 里必须显式 `disabled: false`；
  2. `schemastery` 无 `z.literal` / 链式 `.optional()`，用 `z.const()` / `.default()`；
  3. `storageDomain.open()` 需要 `defineDomain()` spec 且是 async；
  4. 工具返回结构改了必须同步改 `output.render`，否则"跑得通、显示崩"；
  5. 给模型的指令一次只说一件事。

详见各插件 README 与测试。

## License

MIT

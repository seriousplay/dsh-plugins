# dsh-plugin-memory

DeepSeek Harness 跨会话记忆插件：模型自主存取用户偏好/事实/决策，新会话无需重复交代背景。

## 功能

三个模型工具：

| 工具 | 参数 | 作用 |
|---|---|---|
| `memory_remember` | `content`, `scope?(project/global)`, `kind?(fact/preference/decision/task-state/process)`, `tags?`, `pinned?`, `replace_key?` | 写入一条记忆（跨会话持久化） |
| `memory_recall` | `query`, `scope?`, `max_results?`(≤20) | 按相关性召回记忆（关键词评分 + pinned/recency 加权） |
| `memory_forget` | `id`, `force?` | 删除记忆（pinned 需 `force: true`） |

- 存储基于 DSH 的 storage domain（`$DSH_HOME/storages/`，JSON 后端），记录级 schema 校验。
- 记忆分级：`project`（绑定当前工作区）与 `global`（跨所有会话）。
- 每条记忆可溯源（记录来源会话 id），召回次数计入冷热排序。

## 设计说明

- 轻量相关性检索：词项命中（content 2×、tags 1×）+ pinned 加成 + 21 天半衰期的时效衰减，v1 不引入向量库。
- **当前版本为存储 + 工具层**：模型可主动存取。注入层（每轮自动召回 top-3 注入上下文）与管理 UI（设置页查看/编辑/删除）为后续版本。
- 仅注册于含 `storage-domain` 的组合（web profile 默认有；headless 无）。

## 接入

```yaml
# cordis.patch.yml
- insert:
    - id: memory
      name: dsh-plugin-memory
      config:
        maxEntries: 5000
        defaultRecallLimit: 3
        maxContentChars: 4096
```

依赖：`@deepseek-ai/schemastery`、`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-storage-domain`（与宿主同版本）。

## 验证

```bash
cd <profile 目录>   # 使 @deepseek-ai/* 可解析
node <repo>/dsh-plugin-memory/../smoke-memory.mjs  # 注册 + 配置校验
```

## 当前状态

- [x] 存储层 + 三工具（写入/召回/删除），web profile boot 验证通过
- [x] 冒烟测试（注册 / 配置校验）
- [ ] v2：pre-step 自动召回注入（复用 session-reference 注入模式）
- [ ] v2：设置页管理 UI（查看/编辑/删除/pinned）

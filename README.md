<div align="center">

# DSH Soul

**本地优先、零 KV-Cache 失效、可自愈的 DeepSeek Harness 长期记忆与经验编译器**

*Local-first, KV-cache-preserving, self-healing memory & experience compiler for DeepSeek Harness (DSH)*

[![Release v3.0.0](https://img.shields.io/badge/release-v3.0.0-0969da?style=flat-square)](https://github.com/icyaaaww/dsh-soul/releases/tag/v3.0.0)
[![DSH Compatibility](https://img.shields.io/badge/DSH-%3E%3D0.2.1--rc.2%20%3C0.4.0--0-6e40c9?style=flat-square)](https://github.com/icyaaaww/dsh-soul)
[![Node.js](https://img.shields.io/badge/Node-%3E%3D24-2da44e?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-1f883d?style=flat-square)](#设计保障)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

[快速开始](#快速开始) · [架构总览](#架构总览) · [实测基准](#实测基准) · [六大核心革新](#六大核心革新) · [`/soul` 命令参考](#统一-soul-命令参考) · [独立压缩后端](#独立图压缩后端) · [升级指南](#从-v2x-平滑升级至-v30)

</div>

---

**DSH Soul v3.0** 为 [DeepSeek Harness (DSH)](https://github.com/icyaaaww/dsh-soul) 提供**零外部依赖**的本地图记忆、原文跨度检索、无模型图压缩与受控演化能力。基于纯 **Node.js 24+ ESM** 与内置 `node:sqlite` 构建，无需向量数据库或常驻守护进程。

- **零 LLM 热路径（`<15 ms`）**：确定性捕获、中英双语混合检索、MemRL 自愈与渐进式披露全程 `0` 次额外模型调用。
- **100% 会话冻结 KV-Cache 前缀**：静态提示段排序（`C1/C2/C4/C3`）+ 每会话冻结的 L0 记忆包（`dsh-soul:l0`，`550` 中英公平 token），消除每轮系统提示漂移。
- **开箱即用（`mode: auto`）**：所有经验证的零 LLM v3.0 能力默认启用；无需手工拼接十几项实验开关，也不污染业务仓库 `git status`。

---

## 架构总览

DSH Soul v3.0 将记忆管线清晰拆分为 **热路径（`<15 ms · 0 LLM`）**、**回合边界（异步落盘）** 与 **休眠整理 / 受控演化** 三个平面：

```mermaid
flowchart LR
  subgraph Hot["热路径 Hot Path (p95 0.11-11.4 ms · 0 LLM)"]
    direction TB
    PRE["agent/pre-step · 0 同步 SQLite 写入"] --> L0["冻结 L0 前缀 dsh-soul:l0 · 550 CJK 公平 Token"]
    L0 --> LLM["DSH 主模型请求 (100% KV-Cache)"]
    LLM --> TOOLS["soul_recall / soul_expand / soul_topic · 6 单位/轮"]
    TOOLS --> RET["CJK FTS5 + 4 视图有向 PPR + FadeMem/MemRL"]
    RET --> L1["L1 紧凑 Markdown / L2 原文摘录 · -79.1% Token"]
    L1 --> LLM
  end

  subgraph Turn["回合边界 Turn Boundary (Async)"]
    direction TB
    CAP["确定性捕获 · 凭据脱敏 · JSON/apply_patch 解析"] --> REV["双时态信念修正 · Worktree Git 作用域 · 防复学墓碑"]
    REV --> HEAL["异步文件过时核验 · 类型守卫 MemRL 奖励归因"]
    HEAL --> DB[("本地 SQLite · node:sqlite · Schema v10")]
  end

  subgraph Sleep["休眠整理与演化 2.0 (Auto-Dream / Evolution)"]
    direction TB
    DREAM["Auto-Dream (SQLite 租约) · 阶段 1 0-LLM / 阶段 2 可选侧路"]
    MIRROR["双向 MEMORY.md 镜像 · 外部存储 · 人工优先 · AGENTS.md 晋升"]
    EVO["Evolution 2.0 (mode: evolve) · ACE 原子增量 · C8 热池"]
    COMP["独立压缩后端 dsh-soul/compaction · dshSoulBridge / 只读回退"]
  end

  LLM -. "turn/end" .-> CAP
  DB --> L0
  DB --> RET
  DB <--> DREAM
  DREAM <--> MIRROR
  DB -. "显式启用" .-> EVO
  DB -. "Cordis Bridge" .-> COMP
```

---

## 实测基准

以下均为仓库内确定性基准与真实宿主实机测得结果（零人工润色，可直接通过 `npm test` 与 `bench/*.mjs` 复现）：

| 维度 | 实测指标 | v3.0.0 实测值 | 对照 / 说明 |
| --- | --- | ---: | --- |
| **热路径延迟** | `agent/pre-step` p95 | **`0.11 ms`** | `0` 次同步 SQLite 写入 |
| **大规模检索** | `soul_recall` p95（5,000 节点，零嵌入） | **`11.41 ms`** | CJK FTS5 + 4 视图有向 PPR + RRF |
| **C8 Hook 沙箱** | `4× C8` 沙箱 Hook 热态 IPC p95（Windows） | **`1.83 ms`** | 较 v2.3 冷启动提速约 **`~500×`** |
| **KV-Cache 稳定度** | 30 轮 System Prefix 字节一致率 | **`100%`** | 对比 v2.3 `dynamics` 的 `0%` |
| **回捞 Token 节省** | `soul_recall` L1 Markdown 输出体积 | **`-79.1%`** | 对比原始 JSON 载荷 |
| **双语召回质量** | Recall@5（60 题 EN/ZH/代码/多跳，零嵌入） | **`100% (60/60)`** | **MRR `0.856`**，无需任何外部 Embedding |
| **工作集自愈** | FadeMem + MemRL 自动清理降幅 | **`-54.0%`** | 事实类节点（约束/决策/产物）误降级 **`0`** |
| **双宿主与兼容验证** | 全量自动化 + 双宿主 + 逐字节兼容 | **`328/328`** | 真实 `@deepseek-ai/dsh@0.3.0-rc.2` 全通 + `0.2.1-rc.5` 宿主 `3/3` + `bench/compat.mjs` `15/15` 逐字节一致 |

> [!NOTE]
> 上述基准覆盖本地存储、检索、KV-Cache 稳定性、自愈 GC、Hook 沙箱与真实 Cordis/AgentLoop 宿主接线（采用确定性模型适配器），不将其夸大为开放任务下的端到端真实模型解题率。

---

## 六大核心革新

### 1. 100% 会话冻结 KV-Cache 前缀 & 渐进式披露 (`L0 → L1 → L2`)
- **静态提示段排序**：固定 `C1 (900)` → `C2 (910)` → `C4 (920)` → `C3 (930)` → `dsh-soul:l0 (935)` → `dsh-soul:collaboration (938)`，避免动态前缀击穿模型推理缓存。
- **中英公平 L0 记忆包**：`dsh-soul:l0` 每会话通过 `buildFrozenL0` 仅构建一次，按 `(kind, created, id)` 确定性排序，采用中英公平 `estTokens()` 计量（消除 v2.x 按 UTF-8 字节计费导致的中文 3× 预算惩罚），仅在用户显式 `/soul` 修改或压缩后重锚时失效重建。
- **渐进式按需加载**：`soul_recall` 默认返回紧凑的 L1 Markdown 卡片（较原始 JSON 减少 **79.1%** token）；需要细节时传入 `depth: 'l2'` 取原文摘录或 `format: 'json'` 取原始结构。单轮检索预算提升至 `6` 单位（`soul_topic` 列表仅占 `0.5`）。
- **原生压缩联动**：主插件直接监听 DSH 预压缩事件并通过 Cordis `dshSoulBridge` (`{ store, flush }`) 与 `dsh-soul/compaction` 共享连接；独立挂载时自动以只读 SQLite 回退。

### 2. 中英双语混合检索 + 有向多视图 PPR
- **代码与中文原生分词**：自动拆分 `camelCase` / `snake_case` / `kebab-case` 标识符并抽取中文领域名词短语；`node_fts` 引入上下文增强列（BM25 权重 `3.0 / 1.5 / 1.0`），取 Top-24 IDF 查询词，不再在 12 词处截断中文长问句。
- **4 视图有向个性化 PageRank**：按 `graphEpoch` 缓存内存稀疏邻接图，区分 `entity`、`causal`、`temporal`、`semantic` 四类有向边视图，由 `<0.5 ms` 查询路由器动态配权执行 8 步有向 PPR，并与 BM25 通过 RRF (`k = 60`) 融合；同时预留严格仅限工具调用触发的 `node_vec` Float32 余弦扩展钩子。
- **跨会话去重溯源**：引入 `span` + `span_ref` 去重关联表，修复重复内容跨会话的 `spanAt` 溯源偏移，并在检索时优先当前会话坐标。

### 3. 双时态信念修正、Worktree 安全 Git 作用域 & 防复学墓碑
- **零子进程 Git & Worktree 感知**：纯 `node:fs` 解析 `.git` 目录与 worktree 文件（`gitdir:` / `commondir` / `HEAD`），主检出项目哈希与 v2.3.0 **逐字节一致**；支持 3 层分支隔离（约束/纠正归属全局基线 `*`，产物/进度隔离至当前分支）。
- **语义槽位作废与过时核验**：内置领域等价槽位（如 `npm ↔ pnpm`、`jest ↔ vitest`）与中英声明式键值取代；回合结束异步核验被修改文件的关联产物与决策，自动标记 `[needs-verify]`。
- **防复学墓碑 (`Tombstone`)**：通过 `/soul forget <id>` 退役的记忆会写入墓碑，阻止后续会话从历史日志或相似句式中反复「复活」已被用户否决的旧记忆；`/soul restore <id>` 或显式 `/soul add` 可安全解除。

### 4. MemRL 运行时 Q 值自愈 & FadeMem 差异化衰减
- **类型守卫的免费奖励归因**：在 `turn/end` 利用宿主天然信号更新节点效用 `q_value`（测试由挂转过 / 验证通过 `+1.0`，实体匹配的干净回合 `+0.35`，工具重试循环中仅对流程/策略规则 `-0.30`），**绝不因工具报错误伤事实类约束与架构决策**。
- **FadeMem + MemRL 联合排序与自愈 GC**：结合拉伸指数可用度 $A(m, t)$ 与效用值 $Q$ 进行复合重排，自动软退役反复有害（`harmful >= 3 && q_value < 0.25`）或长期无助的噪声节点，工作集缩减 **54.0%** 且事实节点误降级为 `0`。

### 5. 分脑「Auto-Dream」休眠整理 & 演化 2.0 (Evolution 2.0)
- **空闲触发、SQLite 租约保护的 Auto-Dream**（`src/dream.js`）：
  - **阶段 1（0 LLM）**：LightMem 感官预过滤、重复节点合并、图式化归纳、FadeMem/MemRL 垃圾回收、40 节点文件过时巡检、零模型 `C6` 高频工作流技能挖掘，以及 `MEMORY.md` 同步。
  - **阶段 2（可选）**：仅在配置侧路模型且未超预算时执行限额反思归纳。
- **演化 2.0（`mode: evolve`）**：
  - 支持面向 `C1–C5` 的 **ACE 原子条目增量**（`ADD_BULLET` / `PATCH_BULLET` / `DEPRECATE_BULLET`），拒绝整段改写漂移。
  - **常驻 `--permission` 沙箱 C8 Worker 池**：复用进程、按堆内存与调用次数自动回收、单 Hook 超时与崩溃隔离，Windows 上 4× Hook 热态延迟降至 **`1.83 ms`**。
  - **非破坏性 Tracked-Only 脏工作区快照**：在存在未提交改动时也能安全运行固定对照验证；`C6` 技能在 `mode: auto` 下即可脱离 `llm.stream` 独立提供；支持 `/soul evolve reopen` 重新打开已退役经验簇。

### 6. 人本透明盒 DX (`MEMORY.md` 镜像、统一 `/soul` CLI & 环境遥测)
- **外部优先的双向 `MEMORY.md` 镜像**：默认写于 `DSH_HOME/dsh-soul/<profile>/repos/<repoScope>/MEMORY.md`（**不弄脏仓库 `git status`**），人工编辑始终覆盖机器抽取（Human-Wins），删除分支记忆采用分支安全语义不误建墓碑；也可通过 `/soul init --repo` 显式迁入仓库 `.dsh-soul/MEMORY.md`。
- **与 `AGENTS.md` / `CLAUDE.md` 协同**：只读感知已有项目规约并自动去重，避免 L0 重复注入；高 Q 值置顶规则可通过 `/soul export-agents` 一键晋升至 `AGENTS.md`。
- **中英双语协作偏好 & 环境遥测**：内置中英封闭词表协作风格偏好（与事实图分账）；提供 `dshSoulTelemetry` Cordis 服务（`version: 1`）与对模型不可见的 `soul/status` 事件（`headless`/`acp` 下静默空操作），所有内部异常记录至有界 `errorRing` 并在 `/soul doctor` 中呈现。

---

## 快速开始

### 环境要求与安装

- **Node.js**：`>= 24`（依赖内置 `node:sqlite` 与 `--permission`）
- **DSH**：`>= 0.2.1-rc.2 < 0.4.0-0`（原生适配 DSH `0.3.0-rc.2` 的 `systemPrompt.section`、`sessionProjections`、`isConcurrencySafe`、`host: 'independent'`，并完整兼容 `0.2.1-rc.2`–`0.2.1-rc.5`）

通过 [v3.0.0 Release](https://github.com/icyaaaww/dsh-soul/releases/tag/v3.0.0) 安装：

```powershell
dsh plugin --profile tui add "https://github.com/icyaaaww/dsh-soul/releases/download/v3.0.0/dsh-soul-3.0.0.tgz"
```

> [!WARNING]
> 将 `tui` 替换为你的实际 profile 名称。请务必使用本仓库的 Release 安装包；npm 上的裸名 `dsh-soul` 可能指向另一位作者的项目。

### 零配置启用（`cordis.patch.yml`）

```yaml
- id: dsh-soul
  config:
    profile: tui
    mode: auto # 默认值：auto | lite | evolve | legacy
```

### `mode` 预设对照

| `mode` | 启用能力范围 | 是否需要配置 LLM |
| --- | --- | :---: |
| **`auto`** *（默认）* | 冻结 L0 前缀、CJK 混合 FTS5+PPR 检索、双时态与 Worktree Git 作用域、MemRL + FadeMem、确定性 Auto-Dream、主题目录、双语协作偏好、独立 `C6` 技能、外部 `MEMORY.md` 镜像、`/soul` CLI | **否**（0 LLM 调用） |
| **`lite`** | 仅保留最小冻结 L0 前缀与原文跨度索引（最低内存占用，关闭 PPR / Auto-Dream / 镜像 / 主题） | **否** |
| **`evolve`** | 包含 `auto` 全部能力 + Evolution 2.0（`C1–C8`、ACE 原子增量、脏工作区快照验证、可选 Stage 2 侧路 LLM Auto-Dream） | **是**（需 `provider` + `model`） |
| **`legacy`** | 保持 v2.3.0 投影卡片（`dsh-soul:memory`）与原始 JSON `soul_recall` 输出，便于灰度对照与差分测试 | 仅在开启 `evolution.enabled` 时 |

所有 v2.x 的 `memory.*` 与 `evolution.*` 配置项均可作为显式覆写叠加在任意 `mode` 预设之上。数据库默认存放在 `DSH_HOME/dsh-soul/<profile>/evolve.sqlite`（未设 `DSH_HOME` 时为 `~/.dsh`）；多 profile 强制隔离，未指定 `profile` 或显式 `database` 路径时会明确拒绝启动，防止跨 profile 静默串库。

---

## 统一 `/soul` 命令参考

v3.0 提供统一入口 `/soul`，同时完整保留 `/mem` 与 `/evolve` 向后兼容别名。

### 日常记忆 CRUD 与检索

| 命令 | 说明 |
| --- | --- |
| `/soul [status]` | 查看当前模式、项目作用域与分支、活跃/置顶/过时计数、L0 Token 占用、Auto-Dream 与观察窗口状态 |
| `/soul add <claim> [--pin] [--glob <g>] [--branch]` | 手动录入一条人工记忆（默认归属仓库基线 `*`，带 `--branch` 绑定当前分支，`Q=1.0`） |
| `/soul edit <id> <text>` | 编辑已有节点正文（人工优先，`Q=1.0`，清除过时标记并即时刷新 L0） |
| `/soul pin <id>` / `/soul unpin <id>` | 将节点置顶到冻结 L0 前缀或取消置顶 |
| `/soul forget <id> [reason]` | 退役节点并写入防复学墓碑，阻止后续自动重复习得 |
| `/soul restore <id>` | 恢复退役 / 过时 / 已立墓碑的节点并清除对应墓碑 |
| `/soul promote <id>` | 将当前分支的局部记忆提升至整个仓库共享基线（`*`） |
| `/soul recall <query> [--history] [--l2]` | 以紧凑 Markdown 表格回捞记忆（默认 L1；`--l2` 附原文摘录；`--history` 查演化时间线） |

### 透明盒溯源、`MEMORY.md` 镜像与 `AGENTS.md`

| 命令 | 说明 |
| --- | --- |
| `/soul why` | 透明盒打分追踪（`BM25 \| PPR \| Decay A \| Utility Q`）与原文/提交溯源 |
| `/soul sync` | 与 `MEMORY.md` 镜像执行人工优先（Human-Wins）双向同步 |
| `/soul init --repo` | 显式 opt-in 启用仓库内 `.dsh-soul/MEMORY.md` 镜像（默认位于仓库外） |
| `/soul export-agents [--dry-run]` | 将高 Q 值置顶不变量晋升导出至项目 `AGENTS.md` |
| `/mem style [history \| set \| accept \| revoke \| global]` | 管理与事实图分账的中英协作偏好规则（角色 `any/review/build`） |

### Auto-Dream 整理与自检诊断

| 命令 | 说明 |
| --- | --- |
| `/soul dream [--dry-run]` | 手动触发 Auto-Dream 整理（阶段 1 确定性清理/合并/C6 挖掘 + 可选阶段 2） |
| `/soul doctor [--reindex]` | 全方位体检：SQLite 完整性、过时节点、L0 置顶压力、`AGENTS.md` 冲突与内部 `errorRing` 诊断 |
| `/mem topics [关键词]` / `/mem topic <id>` | 按需路由查看主题目录并展开带来源坐标的原子成员 |
| `/mem graph <关键词或 id>` / `/mem prune` | 查看图谱一跳关联与边权 / 按容量上限整理非置顶节点 |

### 受控演化 2.0 (`Evolution 2.0`)

| 命令 | 说明 |
| --- | --- |
| `/soul evolve status` | 查看演化能力开关、预算、生效版本与影子试用窗口 |
| `/soul evolve diagnose` | 诊断重复返工模式、经验簇优先级与候选优化组件 |
| `/soul evolve run [C1–C8]` | 显式启动受控精炼（结构门控 → 固定提交成对重放 → 项目验收 → 影子试用） |
| `/soul evolve diff [A] [B]` | 查看人类可读的统一 diff / ACE 原子增量差异 |
| `/soul evolve verify` | 验收最近一次真实影子试用任务并推进转正 |
| `/soul evolve reopen <id>` | 显式重新打开已退役的经验簇，允许基于新证据再次验证 |
| `/soul evolve rollback [rev]` | 安全回滚至指定版本并撤销对应技能/脚本/Hook |
| `/evolve report` / `/evolve log [n]` | 查看经验池转化漏斗、费用账本与完整审计日志 |

---

## 独立图压缩后端

普通插件安装**不会自动替换**宿主默认压缩器。如需启用零 LLM 图压缩后端，请在 profile 中替换原压缩模块：

```yaml
# 先移除 @deepseek-ai/dsh-compaction-basic，再挂载：
- name: dsh-soul/compaction
```

- 与 `dsh-soul` 同进程挂载时，自动通过 Cordis `dshSoulBridge`（`{ store, flush }`）共享数据库并在压缩前先冲刷本轮未落盘事件。
- 独立挂载时，自动以 `readOnly: true` 按路径打开 SQLite，杜绝并发迁移竞态；即使无记忆库也可直接从会话跨度重建约束与可寻址目录。
- 全程 `llmStreamCall: false`，零模型费用；预算按跨度 20% 钳制在 `600–3000` 字节，低于 `1200` 字节框架阈值时显式拒绝，避免反向膨胀。

<details>
<summary><strong>演化 2.0 八大组件（C1–C8）能力一览</strong></summary>

| 组件 | 存储位置 | 接入与运行机制 |
| --- | --- | --- |
| **C1 工作方式** | `system.md` | 静态注入（`order 900`），ACE 原子增量编辑，保护锚定区 |
| **C2 护栏** | `guardrails.md` | 静态注入（`order 910`），不越权修改宿主审批策略 |
| **C3 记忆策略** | `memory.md` | 静态注入（`order 930`），与图记忆解耦 |
| **C4 工具指引** | `tools.md` | 静态注入（`order 920`），支持单条精准修订 |
| **C5 委派指引** | `subagents.md` | `evolve_catalog` + `evolve_delegate` 驱动真实子代理委派并汇总预算 |
| **C6 技能** | `skills/<name>/SKILL.md` | 注册至宿主 `ctx.skills` provider；`mode: auto` 下即可脱离 `llm.stream` 独立提供 |
| **C7 脚本** | `scripts/<name>.mjs` | `evolve_script` 独立纯函数沙箱执行 JSON 转换（无网络/文件/环境变量） |
| **C8 反馈 Hook** | `hooks/<name>.mjs` | 常驻 `--permission` 热池响应 `tools/post-execute`，追加非阻塞建议（`1.83 ms` p95） |

</details>

---

## 从 v2.x 平滑升级至 v3.0

1. **升级前备份**：停止正在读写该库的 DSH 实例，备份对应 profile 目录下的 `evolve.sqlite`（含 `-wal` / `-shm` 文件）。
2. **原子无损迁移（Schema v9 → v10）**：首次启动 `dsh-soul v3.0` 时自动完成：
   - 从现有 `span` 回填 `span_ref`，补充双时态、Git 作用域与效用字段（`branch`、`paths_glob`、`git_sha`、`event_time`、`superseded_by`、`stale_check`、`q_value`、`helpful`、`harmful`、`last_helpful_at`、`context_text`）。
   - 创建 `tombstone`、`node_vec` 及上下文增强 `node_fts`（干净移除旧版 `node_terms_fts` 表与触发器）。
   - 主检出项目的 `projectScope` 哈希与 v2.3.0 **100% 逐字节一致**，历史记忆无缝继承，无需重跑索引。
3. **灰度兼容与回退**：如需在迁移期保留与 v2.3.0 一致的卡片格式与原始 JSON 回捞，只需配置 `mode: 'legacy'`。旧版 v2.x 二进制无法打开 Schema v10 数据库，如需降级请恢复升级前备份。

---

## 设计保障

- **零 npm 运行时依赖**：纯 Node.js 24+ ESM + 原生 `node:sqlite`，无外部向量服务或二进制编译痛点。
- **本地优先与入库脱敏**：所有记忆、原文跨度与审计账本仅保存在本地 SQLite，落盘前统一执行凭据/Token 脱敏。
- **默认零仓库污染**：`MEMORY.md` 镜像与数据库均存放在 `DSH_HOME/dsh-soul/<profile>/` 下，绝不自动在业务仓库生成未追踪文件。
- **热路径绝不偷调 LLM**：`mode: auto` 与 `dsh-soul/compaction` 保持 100% 确定性零模型调用；付费演化与 Stage 2 反思必须显式开启并受硬预算上限保护。
- **人类最终决定权**：透明盒 `/soul why`、人工编辑覆盖、`MEMORY.md` 双向同步与防复学墓碑保证记忆系统始终可控、可解释、可撤销。

---

## 项目结构与本地验证

<details>
<summary><strong>目录结构总览</strong></summary>

```text
dsh-soul/
├─ index.js                  主插件入口：mode 预设、冻结 L0、事件、工具、/soul 命令与遥测
├─ compaction.js             独立图压缩入口（复用 dshSoulBridge 或只读 SQLite）
├─ cordis.patch.yml          DSH 零配置默认挂载片段（mode: auto）
├─ src/
│  ├─ store.js               SQLite Schema v10、原子迁移、tombstone、span_ref 与 node_fts
│  ├─ memory.js              冻结 L0、双时态信念修正、MemRL 归因、过时校验与回捞编排
│  ├─ graph-search.js        CJK 混合 FTS5 + 4 视图有向 PPR + RRF 融合 + 可选向量钩子
│  ├─ graph-memory.js        FadeMem 衰减、MemRL 复合重排与图动力学
│  ├─ dream.js               分脑 Auto-Dream 整理引擎与 SQLite 租约调度
│  ├─ mirror.js              外部/仓库内双向 MEMORY.md 镜像、AGENTS.md 去重与晋升
│  ├─ format.js              紧凑 L1/L2 Markdown 输出、/soul status/why/doctor 格式化
│  ├─ skeleton.js            JSON/apply_patch 参数解析、结构抽取与骨架压缩
│  ├─ span-index.js          增量 FTS5 原文跨度索引（Top-24 IDF 长中文查询支持）
│  ├─ component-worker.js    常驻 --permission 沙箱 C8 Hook 热池
│  ├─ evolve.js / edit.js    Evolution 2.0、ACE 原子增量、重开与门控验证
│  └─ collaboration.js / topics.js / compaction.js / ...
├─ harness/default/          C1–C5 默认框架指引
├─ tests/                    328 项单元、回归、v3 全模块与真实宿主集成测试
├─ bench/                    延迟、KV-Cache、双语召回、自愈、信念修正、ACE 与兼容性基准
└─ docs/                     历史设计与验证记录
```

</details>

```powershell
# 语法检查与完整自动化测试
npm run check
npm test

# 交互演示与基准复现
npm run demo
npm run bench
node bench/latency.mjs
node bench/bilingual-recall.mjs
node bench/cache-tokens.mjs
node bench/self-healing.mjs
node bench/belief-revision.mjs
node bench/evolution-ace.mjs

# 指定真实 DSH 宿主运行集成验证（支持 0.2.1-rc.2+ 及 0.3.0-rc.2）
$env:DSH_TEST_PACKAGE = 'C:/path/to/node_modules/@deepseek-ai/dsh/package.json'
npm run test:host
```

更多版本脉络与历史验证请参阅 [更新日志 (CHANGELOG.md)](CHANGELOG.md)、[2.1 发布说明](RELEASE-2.1.md) 以及 [`docs/`](docs/)。

---

## License

[MIT](LICENSE) © 2026 [icyaaaww](https://github.com/icyaaaww)

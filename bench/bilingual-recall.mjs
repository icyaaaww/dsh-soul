/**
 * KPI Suite 3: Bilingual Retrieval & Cross-Session Provenance (`bench/bilingual-recall.mjs`)
 *
 * Measures (0-embedding FTS5 + Directed Multi-View PPR + RRF default):
 *   1. Recall@5 & MRR across 60 EN + ZH + code queries:
 *      - 15 long Chinese queries (>20 chars, paraphrased, key terms past char 14)
 *      - 15 code identifier & path queries (camelCase, snake_case, kebab-case, paths)
 *      - 15 multi-hop causal & temporal chain queries (derived / fixes / precedes via PPR)
 *      - 15 bilingual mixed EN+ZH architectural & config queries
 *      [Gate: Recall@5 >= 85%]
 *   2. Cross-session duplicate span provenance:
 *      - `spanAt()` exact retrieval across duplicate hashes in multiple sessions
 *      - `searchIndex(..., { sessionId })` `current`-session accuracy
 *      - `pruneSpans()` shared-body preservation
 *      [Gate: 100% spanAt & current-session accuracy]
 *
 * Run:
 *   node bench/bilingual-recall.mjs
 */

import { Store } from '../src/store.js'
import { rankedRecall } from '../src/graph-search.js'
import { ingest, searchIndex } from '../src/span-index.js'
import { hash } from '../src/util.js'

const T0 = 1_800_000_000_000
const pad = (s, n) => String(s).padEnd(n)
const pct = x => `${(x * 100).toFixed(1)}%`

const store = new Store(':memory:', { rankedRecall: true, now: () => T0 })
const gates = []
const gate = (name, measured, target, pass) => gates.push({ name, measured, target, pass })

try {
  const scope = 'project:bilingual-bench'

  // ------------------------------------------------------------------
  // Build rich bilingual corpus (target nodes + distractors + causal/temporal chains)
  // ------------------------------------------------------------------
  const nodes = [
    // Category A: Long ZH domain claims (15)
    { id: 'zh-01', kind: 'decision', claim: '数据库连接池上限已经调整为 64，解决高峰期排队问题', seq: 1 },
    { id: 'zh-02', kind: 'constraint', claim: '权限校验中间件必须在路由分发之前执行令牌签名验证', seq: 2 },
    { id: 'zh-03', kind: 'decision', claim: '缓存穿透防护采用布隆过滤器与空值短缓存双层机制', seq: 3 },
    { id: 'zh-04', kind: 'decision', claim: '服务冷启动预热阶段提前加载只读配置与热键索引', seq: 4 },
    { id: 'zh-05', kind: 'constraint', claim: '所有对外暴露的账单导出接口必须开启幂等令牌校验', seq: 5 },
    { id: 'zh-06', kind: 'decision', claim: '灰度发布流量切分按租户哈希分桶并支持秒级回滚', seq: 6 },
    { id: 'zh-07', kind: 'decision', claim: '审计日志落盘采用异步批量刷盘与本地磁盘缓冲队列', seq: 7 },
    { id: 'zh-08', kind: 'constraint', claim: '禁止在主线程同步解析超过十兆的压缩备份文件', seq: 8 },
    { id: 'zh-09', kind: 'decision', claim: '分布式锁续期看门狗每十秒自动刷新租约超时时间', seq: 9 },
    { id: 'zh-10', kind: 'decision', claim: '多区域容灾切换优先保证核心支付链路只读降级可用', seq: 10 },
    { id: 'zh-11', kind: 'constraint', claim: '静态资源打包必须开启内容哈希指纹与长效浏览器缓存', seq: 11 },
    { id: 'zh-12', kind: 'decision', claim: '消息队列死信积压告警阈值设为连续五分钟超过五百条', seq: 12 },
    { id: 'zh-13', kind: 'decision', claim: '全文检索分词器针对代码驼峰与中文专有名词联合建索引', seq: 13 },
    { id: 'zh-14', kind: 'constraint', claim: '数据库表结构变更脚本必须提供可逆回滚语句与空表验证', seq: 14 },
    { id: 'zh-15', kind: 'decision', claim: '长连接网关心跳探活间隔三十秒并在三次丢失后断连清理', seq: 15 },

    // Category B: Code identifiers & file paths (15)
    { id: 'code-01', kind: 'decision', claim: 'src/auth/jwt_helper.ts 的 getUserAuthToken 强制校验 audience 与 issuer', anchor: 'file:src/auth/jwt_helper.ts', seq: 16 },
    { id: 'code-02', kind: 'decision', claim: 'src/db/pool_manager.ts 中 acquirePoolConnection 超时设为 3500ms', anchor: 'file:src/db/pool_manager.ts', seq: 17 },
    { id: 'code-03', kind: 'constraint', claim: 'CI 脚本必须传入 --frozen-lockfile 防止锁文件漂移', seq: 18 },
    { id: 'code-04', kind: 'decision', claim: 'src/net/http_transport.ts 封装 XMLHttpRequest 兼容层用于流式响应', anchor: 'file:src/net/http_transport.ts', seq: 19 },
    { id: 'code-05', kind: 'decision', claim: 'src/cache/lru_evictor.ts 的 evictStaleBucket 按访问频率淘汰冷键', anchor: 'file:src/cache/lru_evictor.ts', seq: 20 },
    { id: 'code-06', kind: 'decision', claim: 'src/worker/sandbox_pool.ts 的 recycleWorkerHeap 超过 16MB 自动重启进程', anchor: 'file:src/worker/sandbox_pool.ts', seq: 21 },
    { id: 'code-07', kind: 'constraint', claim: 'src/crypto/key_rotator.ts 的 rotateSigningKeyPair 仅允许 EdDSA 与 RS256', anchor: 'file:src/crypto/key_rotator.ts', seq: 22 },
    { id: 'code-08', kind: 'decision', claim: 'src/queue/backoff_scheduler.ts 使用 computeExponentialJitter 避免惊群效应', anchor: 'file:src/queue/backoff_scheduler.ts', seq: 23 },
    { id: 'code-09', kind: 'decision', claim: 'src/parser/ast_walker.ts 的 resolveImportSpecifier 支持 package exports 映射', anchor: 'file:src/parser/ast_walker.ts', seq: 24 },
    { id: 'code-10', kind: 'decision', claim: 'src/telemetry/span_exporter.ts 的 flushOtlpBatch 在退出前同步清空缓冲', anchor: 'file:src/telemetry/span_exporter.ts', seq: 25 },
    { id: 'code-11', kind: 'constraint', claim: 'src/storage/wal_checkpoint.ts 的 runPassiveCheckpoint 不得阻塞读取事务', anchor: 'file:src/storage/wal_checkpoint.ts', seq: 26 },
    { id: 'code-12', kind: 'decision', claim: 'src/cli/command_router.ts 通过 parseSubcommandFlags 统一解析短横参数', anchor: 'file:src/cli/command_router.ts', seq: 27 },
    { id: 'code-13', kind: 'decision', claim: 'src/sync/mirror_writer.ts 的 sanitizeBulletClaim 自动剥离控制字符并脱敏', anchor: 'file:src/sync/mirror_writer.ts', seq: 28 },
    { id: 'code-14', kind: 'decision', claim: 'src/graph/ppr_engine.ts 的 computeDirectedRank 使用八轮稀疏幂迭代', anchor: 'file:src/graph/ppr_engine.ts', seq: 29 },
    { id: 'code-15', kind: 'decision', claim: 'src/git/worktree_locator.ts 的 parseCommonGitDir 无子进程解析工作树路径', anchor: 'file:src/git/worktree_locator.ts', seq: 30 },

    // Category C: Multi-hop causal & temporal chains (15 pairs = 30 nodes)
    // Query hits seed (symptom / step1), expects linked target (fix / downstream step) via PPR!
    ...Array.from({ length: 15 }, (_, i) => {
      const k = i + 1
      const names = [
        ['symptom_oom_heap', 'fix_heap_recycle', '工作进程频繁触发 OOM_HEAP_LIMIT 崩溃报错', '启用每 150 次调用自动回收子进程堆内存机制'],
        ['symptom_enotdir_wt', 'fix_gitfile_parse', '在 linked worktree 下读取 .git/HEAD 抛出 ENOTDIR 异常', '改为解析 .git 文件中的 gitdir 与 commondir 指向'],
        ['symptom_fts_cutoff', 'fix_top24_idf', '长中文检索词超过十四字时出现零召回断崖', '取消 12 词截断改为选取高区分度前 24 词'],
        ['symptom_kv_bust', 'fix_frozen_prefix', '每轮动态改写系统提示词导致下游 KV 缓存全部失效', '将系统前缀按会话完全冻结并改由工具尾部拉取'],
        ['symptom_busy_lock', 'fix_busy_timeout', '高并发写入时 SQLITE_BUSY 锁冲突报错', '将 SQLite busy_timeout 从 200ms 提升到 5000ms'],
        ['symptom_span_dup', 'fix_span_ref_join', '跨会话相同文本片段导致 spanAt 回溯返回空值', '引入 span_ref 引用映射表保留所有会话坐标'],
        ['symptom_nplus1_sql', 'fix_batch_in_sql', '千级节点图召回因 N+1 循环查询导致尾延迟飙升', '改为单次 IN 批量查询节点与反驳边'],
        ['symptom_dirty_evo', 'fix_tracked_snap', '开发过程中工作区脏文件阻塞 /evolve run 执行', '使用临时索引仅对已跟踪文件生成匿名快照提交'],
        ['symptom_c2_shadow', 'fix_guardrail_first', '包含否定词的护栏规则被误路由到 C3 领域事实', '调整诊断优先级让 C2 护栏匹配排在 C3 之前'],
        ['symptom_c8_slow', 'fix_warm_pool', 'Windows 下每次工具调用冷启动 C8 子进程耗时一秒', '替换为常驻权限沙箱工作池通过 NDJSON 通信'],
        ['symptom_edge_gc', 'fix_fademem_gc', '带有关联边的过期进度节点长期死锁无法被软遗忘', '采用 FadeMem 伸展指数衰减替代零度门控'],
        ['symptom_fact_blame', 'fix_kind_guard', '无关文件的编译错误误伤并降权正确的架构事实节点', '按节点类型隔离工具重试负反馈仅作用于策略规则'],
        ['symptom_branch_tomb', 'fix_branch_guard', '切换 git 分支后同步镜像误将另一分支条目建成墓碑', '检测分支或提交变更时跳过删除并仅保留显式遗忘'],
        ['symptom_cjk_budget', 'fix_est_tokens', 'UTF-8 字节上限导致中文记忆卡容量只有英文三分之一', '按中英文真实词元比例统一估算令牌预算'],
        ['symptom_context_drop', 'fix_ace_bullets', '整文件重写提示词导致多轮迭代后细节丢失与坍塌', '改用可寻址原子条目增量增删改补丁机制'],
      ][i]
      return [
        { id: names[0], kind: 'decision', claim: names[2], seq: 100 + k * 2 },
        { id: names[1], kind: 'procedural', claim: names[3], seq: 100 + k * 2 + 1 },
      ]
    }).flat(),

    // Category D: Bilingual mixed EN+ZH architectural/config nodes (15)
    { id: 'bi-01', kind: 'constraint', claim: 'All GraphQL mutations 必须携带 x-idempotency-key 请求头', seq: 201 },
    { id: 'bi-02', kind: 'decision', claim: 'Redis cluster 启用 read-from-replica 降低主节点 CPU 压力', seq: 202 },
    { id: 'bi-03', kind: 'decision', claim: 'Webpack 迁移到 Vite 后本地 HMR 热更新耗时降至 80ms', seq: 203 },
    { id: 'bi-04', kind: 'constraint', claim: 'Production Kubernetes pods 必须配置 readinessProbe 与 livenessProbe', seq: 204 },
    { id: 'bi-05', kind: 'decision', claim: 'OpenTelemetry tracing 采样率在生产环境设为 0.05 避免存储爆炸', seq: 205 },
    { id: 'bi-06', kind: 'decision', claim: 'PostgreSQL 订单表按 created_at 按月分区并建 BRIN 索引', seq: 206 },
    { id: 'bi-07', kind: 'constraint', claim: 'Stripe webhook 处理器必须校验 stripe-signature 原始请求体', seq: 207 },
    { id: 'bi-08', kind: 'decision', claim: 'gRPC Keepalive ping 间隔设为 20s 防止 NAT 网关静默断流', seq: 208 },
    { id: 'bi-09', kind: 'decision', claim: 'Cloudflare Workers 边缘限流采用滑动窗口计数算法', seq: 209 },
    { id: 'bi-10', kind: 'constraint', claim: 'Docker multi-stage 构建镜像必须以非 root 用户运行服务', seq: 210 },
    { id: 'bi-11', kind: 'decision', claim: 'Playwright 端到端测试在 CI 中开启 shard=4 并行分片执行', seq: 211 },
    { id: 'bi-12', kind: 'decision', claim: 'S3 presigned URL 有效期限制为 300 秒且仅允许 PUT 上传', seq: 212 },
    { id: 'bi-13', kind: 'constraint', claim: 'CORS 响应头禁止在带凭证请求时返回通配符 Access-Control-Allow-Origin', seq: 213 },
    { id: 'bi-14', kind: 'decision', claim: 'Kafka consumer group 启用 cooperative-sticky 分区再均衡策略', seq: 214 },
    { id: 'bi-15', kind: 'decision', claim: 'Prometheus alertmanager 按 severity=critical 路由到 PagerDuty 值班组', seq: 215 },

    // 40 noisy distractors so Recall@5 is non-trivial
    ...Array.from({ length: 40 }, (_, i) => ({
      id: `noise-${i}`,
      kind: i % 2 === 0 ? 'progress' : 'artifact',
      claim: `第 ${i} 轮常规巡检：检查 src/misc/util_${i}.ts 日志输出、临时配置与常规测试状态`,
      seq: 300 + i,
    })),
  ]

  const edges = [
    { src: 'symptom_oom_heap', dst: 'fix_heap_recycle', rel: 'fixes', w: 1.0 },
    { src: 'symptom_enotdir_wt', dst: 'fix_gitfile_parse', rel: 'fixes', w: 1.0 },
    { src: 'symptom_fts_cutoff', dst: 'fix_top24_idf', rel: 'fixes', w: 1.0 },
    { src: 'symptom_kv_bust', dst: 'fix_frozen_prefix', rel: 'fixes', w: 1.0 },
    { src: 'symptom_busy_lock', dst: 'fix_busy_timeout', rel: 'fixes', w: 1.0 },
    { src: 'symptom_span_dup', dst: 'fix_span_ref_join', rel: 'fixes', w: 1.0 },
    { src: 'symptom_nplus1_sql', dst: 'fix_batch_in_sql', rel: 'fixes', w: 1.0 },
    { src: 'symptom_dirty_evo', dst: 'fix_tracked_snap', rel: 'fixes', w: 1.0 },
    { src: 'symptom_c2_shadow', dst: 'fix_guardrail_first', rel: 'fixes', w: 1.0 },
    { src: 'symptom_c8_slow', dst: 'fix_warm_pool', rel: 'fixes', w: 1.0 },
    { src: 'symptom_edge_gc', dst: 'fix_fademem_gc', rel: 'fixes', w: 1.0 },
    { src: 'symptom_fact_blame', dst: 'fix_kind_guard', rel: 'fixes', w: 1.0 },
    { src: 'symptom_branch_tomb', dst: 'fix_branch_guard', rel: 'fixes', w: 1.0 },
    { src: 'symptom_cjk_budget', dst: 'fix_est_tokens', rel: 'fixes', w: 1.0 },
    { src: 'symptom_context_drop', dst: 'fix_ace_bullets', rel: 'fixes', w: 1.0 },
  ]

  store.recordNodes(scope, { nodes, edges })

  // ------------------------------------------------------------------
  // 60 Queries (15 per category)
  // ------------------------------------------------------------------
  const querySet = [
    // Category A: Long ZH (>20 chars, key terms past char 14)
    { cat: 'long-zh', q: '请帮我查一下之前架构评审里最终敲定的那个数据库连接池上限具体是多少', want: 'zh-01' },
    { cat: 'long-zh', q: '我想确认一下路由分发之前那个权限校验中间件到底要求怎么验签的', want: 'zh-02' },
    { cat: 'long-zh', q: '前面排查高并发读请求时我们给缓存穿透防护设计了哪两层保护机制', want: 'zh-03' },
    { cat: 'long-zh', q: '应用刚刚启动的时候关于服务冷启动预热阶段都会提前加载哪些东西', want: 'zh-04' },
    { cat: 'long-zh', q: '我们系统对外提供的那些账单导出接口在防重复提交上有什么硬性要求', want: 'zh-05' },
    { cat: 'long-zh', q: '上线新版本的时候灰度发布流量切分是按什么维度分桶并怎么回滚的', want: 'zh-06' },
    { cat: 'long-zh', q: '为了不拖慢业务接口响应我们的审计日志落盘具体是采用什么方式写的', want: 'zh-07' },
    { cat: 'long-zh', q: '之前因为内存飙升踩过坑所以关于压缩备份文件在主线程有什么禁令', want: 'zh-08' },
    { cat: 'long-zh', q: '任务跑久了怕锁提前释放那个分布式锁续期看门狗是隔多久刷新租约的', want: 'zh-09' },
    { cat: 'long-zh', q: '机房出故障要做多区域容灾切换时核心支付链路优先采用哪种降级策略', want: 'zh-10' },
    { cat: 'long-zh', q: '前端上线部署流程里对静态资源打包的内容哈希指纹和缓存有什么规定', want: 'zh-11' },
    { cat: 'long-zh', q: '监控平台上配置的消息队列死信积压告警阈值当时定的是多少条触发', want: 'zh-12' },
    { cat: 'long-zh', q: '搜索模块重构之后全文检索分词器针对代码驼峰和中文词是怎么建索引的', want: 'zh-13' },
    { cat: 'long-zh', q: '团队数据库规范里对于表结构变更脚本提交之前要求准备哪些回滚验证', want: 'zh-14' },
    { cat: 'long-zh', q: '线上长连接网关心跳探活是每隔多少秒发一次以及丢失几次后断连清理', want: 'zh-15' },

    // Category B: Code identifiers & paths (camelCase / snake_case / kebab-case / split tokens)
    { cat: 'code-sym', q: 'src/auth/jwt_helper.ts auth token issuer', want: 'code-01' },
    { cat: 'code-sym', q: 'acquirePoolConnection pool manager timeout', want: 'code-02' },
    { cat: 'code-sym', q: 'frozen lockfile CI 依赖锁文件', want: 'code-03' },
    { cat: 'code-sym', q: 'xml http request 流式响应 http_transport', want: 'code-04' },
    { cat: 'code-sym', q: 'evictStaleBucket lru_evictor 淘汰冷键', want: 'code-05' },
    { cat: 'code-sym', q: 'recycle worker heap sandbox_pool 16MB', want: 'code-06' },
    { cat: 'code-sym', q: 'rotateSigningKeyPair src/crypto/key_rotator.ts', want: 'code-07' },
    { cat: 'code-sym', q: 'exponential jitter backoff_scheduler 惊群', want: 'code-08' },
    { cat: 'code-sym', q: 'resolveImportSpecifier ast_walker exports', want: 'code-09' },
    { cat: 'code-sym', q: 'flushOtlpBatch span_exporter 退出清空', want: 'code-10' },
    { cat: 'code-sym', q: 'runPassiveCheckpoint wal_checkpoint 阻塞', want: 'code-11' },
    { cat: 'code-sym', q: 'parseSubcommandFlags command_router 参数', want: 'code-12' },
    { cat: 'code-sym', q: 'sanitizeBulletClaim mirror_writer 脱敏', want: 'code-13' },
    { cat: 'code-sym', q: 'computeDirectedRank ppr_engine 幂迭代', want: 'code-14' },
    { cat: 'code-sym', q: 'parseCommonGitDir worktree_locator 工作树', want: 'code-15' },

    // Category C: Multi-hop causal chains (query mentions symptom -> expects linked fix node in top-5 via PPR!)
    { cat: 'multi-hop', q: '为什么工作进程频繁 OOM_HEAP_LIMIT 崩溃报错', want: 'fix_heap_recycle' },
    { cat: 'multi-hop', q: '为什么 linked worktree 读取 .git/HEAD 报错 ENOTDIR', want: 'fix_gitfile_parse' },
    { cat: 'multi-hop', q: '为什么长中文检索词超过十四字出现零召回失败', want: 'fix_top24_idf' },
    { cat: 'multi-hop', q: '为什么动态改写系统提示词导致 KV 缓存失效回归', want: 'fix_frozen_prefix' },
    { cat: 'multi-hop', q: '为什么高并发写入触发 SQLITE_BUSY 锁冲突报错', want: 'fix_busy_timeout' },
    { cat: 'multi-hop', q: '为什么跨会话相同文本片段导致 spanAt 回溯失败', want: 'fix_span_ref_join' },
    { cat: 'multi-hop', q: '为什么千级节点图召回出现 N+1 循环查询报错延迟', want: 'fix_batch_in_sql' },
    { cat: 'multi-hop', q: '为什么工作区脏文件阻塞 /evolve run 失败', want: 'fix_tracked_snap' },
    { cat: 'multi-hop', q: '为什么护栏规则被误路由到 C3 领域事实报错', want: 'fix_guardrail_first' },
    { cat: 'multi-hop', q: '为什么 Windows 下冷启动 C8 子进程失败耗时一秒', want: 'fix_warm_pool' },
    { cat: 'multi-hop', q: '为什么带有关联边的过期进度节点死锁软遗忘失败', want: 'fix_fademem_gc' },
    { cat: 'multi-hop', q: '为什么无关文件编译错误误伤架构事实节点回归', want: 'fix_kind_guard' },
    { cat: 'multi-hop', q: '为什么切换 git 分支同步镜像误建墓碑报错', want: 'fix_branch_guard' },
    { cat: 'multi-hop', q: '为什么 UTF-8 字节上限导致中文记忆卡容量缩小回归', want: 'fix_est_tokens' },
    { cat: 'multi-hop', q: '为什么整文件重写提示词导致细节丢失坍塌失败', want: 'fix_ace_bullets' },

    // Category D: Bilingual mixed EN+ZH architectural queries
    { cat: 'bilingual', q: 'GraphQL mutations x-idempotency-key 请求头要求', want: 'bi-01' },
    { cat: 'bilingual', q: 'Redis cluster read-from-replica 主节点 CPU', want: 'bi-02' },
    { cat: 'bilingual', q: 'Webpack 迁移到 Vite HMR 热更新耗时', want: 'bi-03' },
    { cat: 'bilingual', q: 'Kubernetes pods readinessProbe livenessProbe 配置', want: 'bi-04' },
    { cat: 'bilingual', q: 'OpenTelemetry tracing 生产采样率是多少', want: 'bi-05' },
    { cat: 'bilingual', q: 'PostgreSQL 订单表 created_at 按月分区 BRIN', want: 'bi-06' },
    { cat: 'bilingual', q: 'Stripe webhook stripe-signature 原始请求体校验', want: 'bi-07' },
    { cat: 'bilingual', q: 'gRPC Keepalive ping 间隔 NAT 静默断流', want: 'bi-08' },
    { cat: 'bilingual', q: 'Cloudflare Workers 边缘限流滑动窗口', want: 'bi-09' },
    { cat: 'bilingual', q: 'Docker multi-stage 非 root 用户规范', want: 'bi-10' },
    { cat: 'bilingual', q: 'Playwright 端到端测试 CI shard 并行分片', want: 'bi-11' },
    { cat: 'bilingual', q: 'S3 presigned URL 有效期与 PUT 上传限制', want: 'bi-12' },
    { cat: 'bilingual', q: 'CORS 凭据请求 Access-Control-Allow-Origin 通配符', want: 'bi-13' },
    { cat: 'bilingual', q: 'Kafka consumer group cooperative-sticky 再均衡', want: 'bi-14' },
    { cat: 'bilingual', q: 'Prometheus alertmanager critical PagerDuty 路由', want: 'bi-15' },
  ]

  const catStats = new Map()
  let hitsAt5 = 0
  let mrrSum = 0
  const misses = []

  for (const item of querySet) {
    const res = rankedRecall(store, scope, item.q, { limit: 5 })
    const ids = res.nodes.map(n => n.id)
    const rank = ids.indexOf(item.want)
    const hit = rank >= 0 && rank < 5
    if (hit) {
      hitsAt5++
      mrrSum += 1 / (rank + 1)
    } else {
      misses.push({ cat: item.cat, want: item.want, got: ids.slice(0, 3), q: item.q })
    }
    const cs = catStats.get(item.cat) ?? { total: 0, hits: 0, mrr: 0 }
    cs.total++
    if (hit) { cs.hits++; cs.mrr += 1 / (rank + 1) }
    catStats.set(item.cat, cs)
  }

  const recallAt5 = hitsAt5 / querySet.length
  const mrr = mrrSum / querySet.length
  gate('Bilingual Recall@5 (60 queries, 0-embed)', `${hitsAt5}/${querySet.length} (${pct(recallAt5)})`, '>= 85.0%', recallAt5 >= 0.85)

  // ------------------------------------------------------------------
  // Cross-Session Duplicate Span Provenance (span_ref / spanAt / current-session)
  // ------------------------------------------------------------------
  const spanScope = 'project:span-provenance'
  const userEv = text => ({ type: 'user/message', data: { content: [{ type: 'text', text }] } })
  const dupTexts = Array.from({ length: 10 }, (_, i) => `跨会话重复诊断日志_${i}: ERR_CONN_RESET_CODE_${i} 模块检查失败`)

  const sessAEvents = dupTexts.map(t => userEv(t))
  const sessBEvents = [userEv('无关前置消息'), ...dupTexts.map(t => userEv(t))]
  const sessCEvents = [userEv('c-0'), userEv('c-1'), ...dupTexts.map(t => userEv(t))]

  ingest(store, spanScope, { id: 'sess-a', seq: sessAEvents.length, eventAt: s => sessAEvents[s] })
  ingest(store, spanScope, { id: 'sess-b', seq: sessBEvents.length, eventAt: s => sessBEvents[s] })
  ingest(store, spanScope, { id: 'sess-c', seq: sessCEvents.length, eventAt: s => sessCEvents[s] })

  let spanAtTotal = 0
  let spanAtCorrect = 0
  for (let i = 0; i < dupTexts.length; i++) {
    const checks = [
      ['sess-a', i, dupTexts[i]],
      ['sess-b', i + 1, dupTexts[i]],
      ['sess-c', i + 2, dupTexts[i]],
    ]
    for (const [sid, seq, expectedText] of checks) {
      spanAtTotal++
      const sp = store.spanAt(spanScope, sid, seq)
      if (sp && sp.session === sid && sp.seq === seq && sp.text === expectedText) spanAtCorrect++
    }
  }

  let currentTotal = 0
  let currentCorrect = 0
  for (let i = 0; i < dupTexts.length; i++) {
    const query = `ERR_CONN_RESET_CODE_${i}`
    for (const [sid, expectedSeq] of [['sess-a', i], ['sess-b', i + 1], ['sess-c', i + 2]]) {
      currentTotal++
      const res = searchIndex(store, spanScope, query, { sessionId: sid })
      const top = res.spans[0]
      if (top && top.session === sid && top.seq === expectedSeq && top.current === true) currentCorrect++
    }
  }

  // Prune oldest 10 span_refs (sess-a) and verify sess-b & sess-c still resolve shared span bodies!
  store.pruneSpans(spanScope, 23)
  let postPruneOk = true
  for (let i = 0; i < dupTexts.length; i++) {
    const spC = store.spanAt(spanScope, 'sess-c', i + 2)
    if (!spC || spC.text !== dupTexts[i]) postPruneOk = false
  }

  const spanAtAcc = spanAtCorrect / spanAtTotal
  const currentAcc = currentCorrect / currentTotal
  gate('spanAt cross-session duplicate accuracy', `${spanAtCorrect}/${spanAtTotal} (${pct(spanAtAcc)})`, '100.0%', spanAtAcc === 1.0 && postPruneOk)
  gate('searchIndex current-session accuracy', `${currentCorrect}/${currentTotal} (${pct(currentAcc)})`, '100.0%', currentAcc === 1.0)

  // Report
  const lines = [
    '## KPI Suite 3: Bilingual Retrieval & Provenance (bench/bilingual-recall.mjs)\n',
    `  Overall (60 queries, 0-embedding FTS5+PPR): Recall@5 = ${hitsAt5}/${querySet.length} (${pct(recallAt5)})  MRR = ${mrr.toFixed(3)}`,
    '',
    '  Category breakdown:',
    ...[...catStats.entries()].map(([cat, s]) =>
      `    ${pad(cat, 14)} Recall@5 = ${String(s.hits).padStart(2)}/${s.total} (${pct(s.hits / s.total)})   MRR = ${(s.mrr / s.total).toFixed(3)}`),
    ...(misses.length ? ['', '  Misses:', ...misses.map(m => `    [${m.cat}] want=${m.want} got=[${m.got.join(',')}] q="${m.q}"`)] : []),
    '',
    '  Cross-session duplicate span provenance:',
    `    spanAt() accuracy:              ${spanAtCorrect}/${spanAtTotal} (${pct(spanAtAcc)})`,
    `    searchIndex current-session:    ${currentCorrect}/${currentTotal} (${pct(currentAcc)})`,
    `    pruneSpans shared-body intact:  ${postPruneOk ? 'yes' : 'NO'}`,
    '',
    '### Ship Gates',
    ...gates.map(g => `  ${g.pass ? 'PASS' : 'FAIL'}  ${pad(g.name, 42)} measured=${pad(g.measured, 20)} target=${g.target}`),
  ]
  console.log(lines.join('\n'))
  if (gates.some(g => !g.pass)) process.exitCode = 1
} finally {
  store.close()
}

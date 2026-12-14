/**
 * KPI Suite 2: KV-Cache Prefix Stability & Token Budget (`bench/cache-tokens.mjs`)
 *
 * Measures:
 *   1. System-prompt byte-stability across a 30-turn replay in `mode: 'auto'`
 *      vs `mode: 'legacy'` (`dynamics: true`)                    [Gate: 100% auto stability]
 *   2. CJK vs EN effective claim density under `estTokens()`
 *      (550-token frozen L0 budget) vs v2.3 UTF-8 byte cap       [Gate: <15% EN/ZH skew]
 *   3. `soul_recall` L1 compact Markdown vs raw JSON token cut   [Gate: >=65% token reduction]
 *
 * Run:
 *   node bench/cache-tokens.mjs
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { Store } from '../src/store.js'
import { buildFrozenL0 } from '../src/memory.js'
import { project } from '../src/skeleton.js'
import { clearGitContextCache, estTokens, gitContext, hash } from '../src/util.js'

const T0 = 1_800_000_000_000
const pad = (s, n) => String(s).padEnd(n)
const pct = x => `${(x * 100).toFixed(1)}%`

function createFakeContext() {
  const tools = []
  const contexts = []
  const handlers = new Map()
  const provided = new Map()
  const ctx = {
    tools: { register: t => { tools.push(t); return () => {} } },
    commands: { register: () => () => {} },
    systemPrompt: { context: c => { contexts.push(c); return () => {} } },
    on: (event, handler) => {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {
        const i = list.indexOf(handler)
        if (i >= 0) list.splice(i, 1)
      }
    },
    emit: () => {},
    provide: (k, v) => { provided.set(k, v); return () => provided.delete(k) },
    get: k => provided.get(k),
  }
  const dispatchPreStep = async (agent, messages) => {
    const list = handlers.get('agent/pre-step') ?? []
    let result = { kind: 'accept', messages }
    for (const h of list) result = await h({ agent, messages }, async () => result)
    return result
  }
  const dispatchSessionEvent = (session, event) => {
    for (const h of handlers.get('session/event') ?? []) h(session, event)
  }
  const renderSystemPrefix = agent => {
    const sorted = [...contexts]
      .filter(c => !c.name.startsWith('dsh-soul:probe:'))
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    return sorted.map(c => `<!-- ${c.name}@${c.order} -->\n${c.text({ agent }) ?? ''}`).join('\n')
  }
  return { ctx, tools, contexts, dispatchPreStep, dispatchSessionEvent, renderSystemPrefix }
}

const userMsg = text => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })

const MATCHED_PAIRS = [
  ['Use pnpm for package installation in this repo', '本仓库使用 pnpm 安装依赖'],
  ['Keep hot path latency under 15ms without LLM', '保持热路径低于 15ms 无模型'],
  ['Never commit API secrets into git repository', '禁止提交 API 密钥到仓库'],
  ['Sign JWT authentication tokens with RS256', '使用 RS256 签发 JWT 令牌'],
  ['Set database connection pool limit to 64', '数据库连接池上限设为 64'],
  ['Enable SQLite WAL journal mode locally', '本地开启 SQLite WAL 模式'],
  ['Freeze system prompt prefix per session', '按会话冻结系统提示前缀'],
  ['Run unit tests before merging pull requests', '合并代码前必须跑完单测'],
  ['Exclude runtime context from ingestion', '摄取时跳过运行时上下文'],
  ['Mark stale artifacts when files change', '文件变更后标记旧产物过期'],
  ['Isolate C8 hooks inside VM worker pool', '沙箱进程池隔离 C8 钩子'],
  ['Keep branch artifacts local to branch', '分支产物仅在当前分支可见'],
  ['Combine FTS5 BM25 with directed PPR', '结合 FTS5 与有向 PPR 检索'],
  ['Redact credentials before storing claims', '记忆入库前自动脱敏密钥'],
  ['Preserve v2 scope hashes on main checkout', '保留主仓 v2 作用域哈希'],
  ['Track per-bullet Q utility scores in SQL', '按原子条目追踪效用分值'],
  ['Never create tombstones on branch switch', '切分支同步绝不误建墓碑'],
  ['Cap hot span ingest slice at 25ms max', '热路径摄取限时 25ms'],
  ['Reuse warm worker PID across C8 calls', '复用常驻 C8 进程降低延迟'],
  ['Verify touched files asynchronously on end', '回合结束异步校验修改文件'],
  ['Sort L0 invariants deterministically', '冻结 L0 约束按固定排序'],
  ['Export high-Q pinned rules to AGENTS.md', '高分置顶规则导出 AGENTS.md'],
  ['Fuse multi-channel rankings via RRF k=60', '多通道使用 RRF k=60 融合'],
  ['Drop legacy node_terms_fts triggers on v10', '迁移 v10 时删除旧触发器'],
  ['Store default MEMORY.md outside repo dir', '默认 MEMORY.md 存于仓外'],
  ['Prefer current session spans on duplicates', '重复片段优先匹配当前会话'],
  ['Auto-retire harmful procedural rules fast', '自动降权退化错误策略规则'],
  ['Protect factual nodes from compile errors', '编译报错绝不误伤事实节点'],
  ['Split camelCase identifiers when indexing', '索引时拆分 camelCase 标识符'],
  ['Verify anchor blocks byte-for-byte on edit', '编辑后逐字节校验锚点块'],
]

const tmpRoot = mkdtempSync(join(tmpdir(), 'soul-bench-cache-'))
const gates = []
const gate = (name, measured, target, pass) => gates.push({ name, measured, target, pass })

try {
  const repoDir = join(tmpRoot, 'repo')
  mkdirSync(join(repoDir, '.git', 'refs', 'heads'), { recursive: true })
  writeFileSync(join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(repoDir, '.git', 'refs', 'heads', 'main'), 'abcdef1234567890abcdef1234567890abcdef12\n')

  // ------------------------------------------------------------------
  // 1. 30-turn system-prompt byte-stability: mode 'auto' vs 'legacy' (dynamics: true)
  // ------------------------------------------------------------------
  async function run30TurnReplay(mode, extraConfig = {}) {
    const env = createFakeContext()
    const handle = apply(env.ctx, {
      mode,
      profile: `bench-cache-${mode}`,
      database: ':memory:',
      injectHarness: false,
      memory: { mirror: false, ...extraConfig },
    })
    const session = { id: `sess-${mode}`, header: { cwd: repoDir } }
    const agent = { session }
    const scope = gitContext(session).scope
    handle.store.recordNodes(scope, {
      nodes: [
        { id: 'pin-1', kind: 'constraint', claim: '必须使用 pnpm 安装依赖', pin: 1, branch: '*', created: T0, seen: T0 },
        { id: 'pin-2', kind: 'constraint', claim: '不要修改 package.json 锁文件', pin: 1, branch: '*', created: T0, seen: T0 },
        { id: 'dec-0', kind: 'decision', claim: '认证模块 src/auth/jwt.ts 采用 RS256 验签', branch: '*', created: T0, seen: T0 },
      ],
    })

    const snapshots = []
    let sameAsFirst = 0
    let sameAsPrev = 0
    try {
      for (let t = 0; t < 30; t++) {
        const mod = `src/mod${t % 10}/handler_${t}.ts`
        await env.dispatchPreStep(agent, [userMsg(`第 ${t + 1} 轮：检查 ${mod} 并修复连接池与缓存问题`)])
        const prefix = env.renderSystemPrefix(agent)
        if (t > 0) {
          if (prefix === snapshots[0]) sameAsFirst++
          if (prefix === snapshots[t - 1]) sameAsPrev++
        }
        snapshots.push(prefix)
        env.dispatchSessionEvent(session, {
          seq: t * 3 + 1,
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: `决定：在 ${mod} 中启用批处理与连接复用，下一步验证单测。` }] } },
        })
        env.dispatchSessionEvent(session, {
          seq: t * 3 + 2,
          type: 'assistant/message',
          data: { message: { content: [{ type: 'tool-call', callId: `c-${t}`, name: 'write_file', arguments: JSON.stringify({ path: mod }) }] } },
        })
        env.dispatchSessionEvent(session, {
          seq: t * 3 + 3,
          type: 'tool/result',
          data: { toolCallId: `c-${t}`, content: [{ type: 'text', text: 'ok' }], isError: false },
        })
        env.dispatchSessionEvent(session, { type: 'turn/end', data: {} })
      }
    } finally {
      await handle.stop()
    }
    const transitions = snapshots.length - 1
    return {
      turns: snapshots.length,
      prefixStability: sameAsFirst / transitions,
      stepStability: sameAsPrev / transitions,
      mutations: transitions - sameAsPrev,
      prefixBytes: Buffer.byteLength(snapshots[0]),
      prefixTokens: estTokens(snapshots[0]),
    }
  }

  const autoReplay = await run30TurnReplay('auto')
  const legacyReplay = await run30TurnReplay('legacy', { dynamics: true })
  gate('30-turn system-prefix stability (auto)', pct(autoReplay.prefixStability), '100.0%', autoReplay.prefixStability === 1.0)

  // ------------------------------------------------------------------
  // 2. CJK vs EN effective claim density under estTokens() vs v2.3 UTF-8 bytes
  // ------------------------------------------------------------------
  const enStore = new Store(':memory:', { now: () => T0 })
  const zhStore = new Store(':memory:', { now: () => T0 })
  try {
    const enNodes = MATCHED_PAIRS.map(([en], i) => ({
      id: `en-${String(i).padStart(2, '0')}`, kind: 'constraint', claim: en, pin: 1, branch: '*', created: T0 + i, seen: T0 + i, seq: i + 1,
    }))
    const zhNodes = MATCHED_PAIRS.map(([, zh], i) => ({
      id: `zh-${String(i).padStart(2, '0')}`, kind: 'constraint', claim: zh, pin: 1, branch: '*', created: T0 + i, seen: T0 + i, seq: i + 1,
    }))
    enStore.recordNodes('p', { nodes: enNodes })
    zhStore.recordNodes('p', { nodes: zhNodes })

    const l0En = buildFrozenL0(enStore, 'p', { budgetTokens: 550, branch: '*' })
    const l0Zh = buildFrozenL0(zhStore, 'p', { budgetTokens: 550, branch: '*' })
    const enCountV3 = l0En.nodeIds.length
    const zhCountV3 = l0Zh.nodeIds.length
    const skewV3 = Math.abs(enCountV3 - zhCountV3) / Math.max(enCountV3, zhCountV3, 1)

    // v2.3 UTF-8 byte budget baseline (600 B)
    const legacyEnCard = project(enNodes, { budget: 600 })
    const legacyZhCard = project(zhNodes, { budget: 600 })
    const enCountV2 = legacyEnCard.split('\n').filter(l => l.startsWith('- ')).length
    const zhCountV2 = legacyZhCard.split('\n').filter(l => l.startsWith('- ')).length
    const skewV2 = Math.abs(enCountV2 - zhCountV2) / Math.max(enCountV2, zhCountV2, 1)

    gate('EN/ZH L0 capacity skew (estTokens)', pct(skewV3), '< 15.0%', skewV3 < 0.15)

    // ------------------------------------------------------------------
    // 3. soul_recall L1 Markdown vs raw JSON token reduction
    // ------------------------------------------------------------------
    const envRec = createFakeContext()
    const handleRec = apply(envRec.ctx, {
      mode: 'auto',
      profile: 'bench-cache-recall',
      database: ':memory:',
      injectHarness: false,
      memory: { mirror: false },
    })
    const sessRec = { id: 'sess-rec', header: { cwd: repoDir } }
    const agentRec = { session: sessRec }
    const scopeRec = gitContext(sessRec).scope

    const topics = [
      { key: 'jwt_helper', file: 'src/auth/jwt_helper.ts', zh: '令牌验签与密钥轮换策略' },
      { key: 'pool_manager', file: 'src/db/pool_manager.ts', zh: '数据库连接池上限与回收定时器' },
      { key: 'lru_cache', file: 'src/cache/lru_store.ts', zh: '热点缓存穿透防护与容量控制' },
      { key: 'retry_worker', file: 'src/queue/retry_worker.ts', zh: '异步任务队列指数退避重试' },
      { key: 'fts_ranker', file: 'src/search/fts_ranker.ts', zh: '双语全文检索与图扩散重排' },
    ]
    const nodes = []
    const edges = []
    const spans = []
    for (let i = 0; i < 150; i++) {
      const tp = topics[i % topics.length]
      const id = `r-${i}`
      nodes.push({
        id,
        kind: i % 3 === 0 ? 'constraint' : i % 3 === 1 ? 'decision' : 'artifact',
        claim: `${tp.file} ${tp.key} rule #${i}: ${tp.zh} — configured with timeout=${30 + (i % 60)}s and maxRetries=${(i % 5) + 1}`,
        pin: i < 5 ? 1 : 0,
        branch: '*',
        session: 'sess-rec',
        seq: i + 1,
        anchor: `file:${tp.file}`,
        git_sha: 'abcdef123456',
      })
      if (i >= 5) {
        edges.push({ src: `r-${i - 5}`, dst: id, rel: 'derived', w: 0.8 })
      }
      const spanText = `详细排查记录 #${i} (${tp.file} / ${tp.key})：在压测场景下观察到 ${tp.zh} 导致尾延迟抖动，经过对比基准测试最终决定将参数固定为 timeout=${30 + (i % 60)}s、maxRetries=${(i % 5) + 1}，并补充了完整的回归测试与监控告警。`.repeat(2)
      spans.push({ seq: i + 1, kind: 'assistant/message', hash: hash(`${i}:${spanText}`), text: spanText, indexText: spanText })
    }
    handleRec.store.recordNodes(scopeRec, { nodes, edges })
    handleRec.store.putSpans(scopeRec, 'sess-rec', spans)

    const recallTool = envRec.tools.find(t => t.name === 'soul_recall')
    const recallQueries = [
      'jwt_helper 令牌验签',
      'pool_manager 连接池上限',
      'lru_cache 热点缓存穿透',
      'retry_worker 指数退避重试',
      'fts_ranker 双语全文检索',
      'src/auth/jwt_helper.ts 密钥轮换',
      'src/db/pool_manager.ts 回收定时器',
      'src/cache/lru_store.ts 容量控制',
      'src/queue/retry_worker.ts maxRetries',
      'src/search/fts_ranker.ts 图扩散重排',
    ]

    let totalL1Tok = 0
    let totalJsonTok = 0
    let totalL1Bytes = 0
    let totalJsonBytes = 0
    try {
      for (let i = 0; i < recallQueries.length; i++) {
        // Reset per-turn lookup counter cleanly via pre-step every 2 queries
        if (i % 2 === 0) await envRec.dispatchPreStep(agentRec, [userMsg(`query-turn-${i}`)])
        const q = recallQueries[i]
        const l1 = (await recallTool.execute({ query: q, depth: 'l1', format: 'compact' }, { agent: agentRec })).text
        const rawJson = (await recallTool.execute({ query: q, depth: 'l2', format: 'json' }, { agent: agentRec })).text
        totalL1Tok += estTokens(l1)
        totalJsonTok += estTokens(rawJson)
        totalL1Bytes += Buffer.byteLength(l1)
        totalJsonBytes += Buffer.byteLength(rawJson)
      }
    } finally {
      await handleRec.stop()
    }

    const avgL1Tok = totalL1Tok / recallQueries.length
    const avgJsonTok = totalJsonTok / recallQueries.length
    const tokenReduction = (totalJsonTok - totalL1Tok) / Math.max(totalJsonTok, 1)
    const byteReduction = (totalJsonBytes - totalL1Bytes) / Math.max(totalJsonBytes, 1)
    gate('soul_recall L1 vs JSON token reduction', pct(tokenReduction), '>= 65.0%', tokenReduction >= 0.65)

    // Report
    const lines = [
      '## KPI Suite 2: KV-Cache Stability & Token Budget (bench/cache-tokens.mjs)\n',
      '### 1. 30-Turn System-Prefix Stability',
      `  mode: auto    prefixStability=${pct(autoReplay.prefixStability)}  mutations=${autoReplay.mutations}/29  prefix=${autoReplay.prefixTokens} tok (${autoReplay.prefixBytes} B)`,
      `  mode: legacy  prefixStability=${pct(legacyReplay.prefixStability)}  mutations=${legacyReplay.mutations}/29  (v2.3 dynamics:true baseline)`,
      '',
      '### 2. CJK vs EN Effective Claim Density',
      `  v3 estTokens (550 tok):  EN=${enCountV3} claims (${l0En.tokens} tok)  ZH=${zhCountV3} claims (${l0Zh.tokens} tok)  skew=${pct(skewV3)}`,
      `  v2 UTF-8 bytes (600 B):  EN=${enCountV2} claims  ZH=${zhCountV2} claims  skew=${pct(skewV2)}`,
      '',
      '### 3. soul_recall L1 Compact Markdown vs Raw JSON',
      `  L1 Markdown avg: ${avgL1Tok.toFixed(1)} tok (${(totalL1Bytes / recallQueries.length).toFixed(0)} B)`,
      `  Raw JSON avg:    ${avgJsonTok.toFixed(1)} tok (${(totalJsonBytes / recallQueries.length).toFixed(0)} B)`,
      `  Reduction:       ${pct(tokenReduction)} tokens (${pct(byteReduction)} bytes)`,
      '',
      '### Ship Gates',
      ...gates.map(g => `  ${g.pass ? 'PASS' : 'FAIL'}  ${pad(g.name, 42)} measured=${pad(g.measured, 12)} target=${g.target}`),
    ]
    console.log(lines.join('\n'))
    if (gates.some(g => !g.pass)) process.exitCode = 1
  } finally {
    enStore.close()
    zhStore.close()
  }
} finally {
  clearGitContextCache()
  rmSync(tmpRoot, { recursive: true, force: true })
}

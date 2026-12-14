/**
 * KPI Suite 1: Hot-Path Latency & C8 Worker Crash Isolation (`bench/latency.mjs`)
 *
 * Measures p50 / p95 ms (0 LLM calls, 0 embeddings) for:
 *   1. `agent/pre-step` in `mode: 'auto'` (populated 500-node store)       [Gate: p95 < 2 ms]
 *   2. `soul_recall` on 500 nodes & 5,000 nodes (FTS5 + Directed PPR)      [Gate: 5k p95 < 15 ms]
 *   3. Worktree `.git` resolution via `gitContext` (cold + warm)
 *   4. 4x C8 hooks via `ComponentWorkerPool` (warm batch + crash isolation)[Gate: warm p95 < 8 ms]
 *
 * Run:
 *   node bench/latency.mjs
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { Store } from '../src/store.js'
import { rankedRecall } from '../src/graph-search.js'
import { clearGitContextCache, gitContext, hash } from '../src/util.js'
import { ComponentWorkerPool, createComponents, disposeComponentPool } from '../src/components.js'

const T0 = 1_800_000_000_000
const pad = (s, n) => String(s).padEnd(n)
const fmt = n => `${n.toFixed(2)} ms`

function percentile(samples, p) {
  const sorted = [...samples].sort((a, b) => a - b)
  if (!sorted.length) return 0
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return sorted[Math.max(0, idx)]
}

function summarize(samples) {
  return {
    n: samples.length,
    p50: percentile(samples, 50),
    p95: percentile(samples, 95),
    max: Math.max(...samples),
  }
}

function createFakeContext() {
  const tools = []
  const commands = []
  const contexts = []
  const handlers = new Map()
  const provided = new Map()
  const ctx = {
    tools: { register: t => { tools.push(t); return () => {} } },
    commands: { register: c => { commands.push(c); return () => {} } },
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
  return { ctx, tools, commands, contexts, handlers, dispatchPreStep }
}

const MODULES = [
  { area: 'auth', file: 'src/auth/jwt_helper.ts', sym: 'getUserAuthToken', zh: '权限校验与令牌签发' },
  { area: 'db', file: 'src/db/pool_manager.ts', sym: 'acquirePoolConn', zh: '数据库连接池上限管理' },
  { area: 'cache', file: 'src/cache/lru_store.ts', sym: 'evictStaleEntry', zh: '缓存穿透与热点淘汰' },
  { area: 'queue', file: 'src/queue/retry_worker.ts', sym: 'scheduleBackoffJob', zh: '异步任务队列重试策略' },
  { area: 'rpc', file: 'src/rpc/grpc_client.ts', sym: 'encodeFrameHeader', zh: '长连接心跳与帧编解码' },
  { area: 'search', file: 'src/search/fts_ranker.ts', sym: 'scoreBm25Hybrid', zh: '双语全文检索与图扩散' },
  { area: 'build', file: 'src/build/bundle_graph.ts', sym: 'resolveChunkDeps', zh: '构建产物分块与依赖图' },
  { area: 'metrics', file: 'src/metrics/trace_ring.ts', sym: 'flushSpanBatch', zh: '埋点采样与链路追踪' },
]

function seedStore(store, scope, count) {
  const nodes = []
  const edges = []
  const spans = []
  const kinds = ['decision', 'constraint', 'artifact', 'progress', 'procedural']
  const distinctMods = Math.max(MODULES.length, Math.floor(count / 10))
  for (let i = 0; i < count; i++) {
    const base = MODULES[i % MODULES.length]
    const modIdx = i % distinctMods
    const file = modIdx < MODULES.length ? base.file : `src/${base.area}/mod_${modIdx}.ts`
    const sym = modIdx < MODULES.length ? base.sym : `${base.sym}_${modIdx}`
    const kind = i < 6 ? 'constraint' : kinds[i % kinds.length]
    const id = `n-${i}`
    const claim = `${file} ${sym} #${i} ${base.zh} batch-${Math.floor(i / 25)} limit=${32 + (i % 64)}`
    nodes.push({
      id,
      kind,
      claim,
      pin: i < 6 ? 1 : 0,
      branch: '*',
      session: `sess-${i % 10}`,
      seq: i + 1,
      q_value: 0.45 + ((i % 10) * 0.05),
      created: T0 - (i % 20) * 3600_000,
      seen: T0 - (i % 10) * 1800_000,
      anchor: kind === 'artifact' ? `file:${file}` : `seq:${i + 1}`,
    })
    if (i > 0 && i % 4 === 0) {
      edges.push({ src: `n-${i - 1}`, dst: id, rel: i % 8 === 0 ? 'derived' : 'related', w: 0.7 })
    }
    if (i < Math.min(count, 200)) {
      const text = `讨论 ${file} 中的 ${sym}：${base.zh}，参数=${32 + (i % 64)}`
      spans.push({ seq: i + 1, kind: 'assistant/message', hash: hash(`${i}:${text}`), text, indexText: text })
    }
  }
  store.recordNodes(scope, { nodes, edges })
  store.putSpans(scope, 'sess-0', spans)
}

const QUERIES = [
  'src/auth/jwt_helper.ts getUserAuthToken 权限校验',
  '数据库连接池上限管理 acquirePoolConn',
  '缓存穿透与热点淘汰 evictStaleEntry',
  '异步任务队列重试策略 scheduleBackoffJob',
  '为什么 src/rpc/grpc_client.ts encodeFrameHeader 报错',
  '双语全文检索与图扩散 scoreBm25Hybrid',
  '构建产物分块与依赖图 resolveChunkDeps',
  '埋点采样与链路追踪 flushSpanBatch',
]

const tmpRoot = mkdtempSync(join(tmpdir(), 'soul-bench-latency-'))
const gates = []
const gate = (name, measured, target, pass) => {
  gates.push({ name, measured, target, pass })
}

try {
  // Build a real main repo + linked worktree fixture (0 git subprocesses needed).
  const mainRepo = join(tmpRoot, 'main-repo')
  const wtRepo = join(tmpRoot, 'wt-repo')
  const dotGit = join(mainRepo, '.git')
  const wtGitDir = join(dotGit, 'worktrees', 'wt1')
  mkdirSync(join(dotGit, 'refs', 'heads'), { recursive: true })
  mkdirSync(wtGitDir, { recursive: true })
  mkdirSync(wtRepo, { recursive: true })
  writeFileSync(join(dotGit, 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(dotGit, 'refs', 'heads', 'main'), 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2\n')
  writeFileSync(join(wtGitDir, 'HEAD'), 'ref: refs/heads/feat/wt-bench\n')
  writeFileSync(join(dotGit, 'refs', 'heads', 'feat-wt'), '1111222233334444555566667777888899990000\n')
  writeFileSync(join(wtGitDir, 'commondir'), '../..\n')
  writeFileSync(join(wtRepo, '.git'), `gitdir: ${wtGitDir}\n`)

  // ------------------------------------------------------------------
  // 1. Worktree .git resolution (gitContext)
  // ------------------------------------------------------------------
  clearGitContextCache()
  const gitColdSamples = []
  for (let i = 0; i < 100; i++) {
    const t0 = performance.now()
    const g = gitContext(wtRepo, { fresh: true })
    gitColdSamples.push(performance.now() - t0)
    if (!g.scope.startsWith('project:')) throw new Error('unexpected scope')
  }
  const gitWarmSamples = []
  for (let i = 0; i < 200; i++) {
    const t0 = performance.now()
    gitContext(wtRepo)
    gitWarmSamples.push(performance.now() - t0)
  }
  const gitCold = summarize(gitColdSamples)
  const gitWarm = summarize(gitWarmSamples)

  // ------------------------------------------------------------------
  // 2. agent/pre-step (mode: 'auto', 500-node store)
  // ------------------------------------------------------------------
  const env500 = createFakeContext()
  const handle500 = apply(env500.ctx, {
    mode: 'auto',
    profile: 'bench-lat-500',
    database: ':memory:',
    injectHarness: false,
    memory: { mirror: false, maxNodes: 5000 },
  })
  const session500 = { id: 'sess-0', header: { cwd: mainRepo } }
  const agent500 = { session: session500 }
  const scope = gitContext(session500).scope
  seedStore(handle500.store, scope, 500)

  const userMsg = text => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
  // Warm up session start (mirror/git cache/first pre-step)
  await env500.dispatchPreStep(agent500, [userMsg('warmup: 检查 src/auth/jwt_helper.ts 权限校验')])

  const preStepSamples = []
  for (let i = 0; i < 50; i++) {
    const q = QUERIES[i % QUERIES.length]
    const t0 = performance.now()
    await env500.dispatchPreStep(agent500, [userMsg(`第 ${i} 轮：${q}`)])
    preStepSamples.push(performance.now() - t0)
  }
  const preStep = summarize(preStepSamples)
  gate('agent/pre-step p95', fmt(preStep.p95), '< 2.00 ms', preStep.p95 < 2.0)

  // ------------------------------------------------------------------
  // 3. soul_recall (500 nodes)
  // ------------------------------------------------------------------
  const recallTool500 = env500.tools.find(t => t.name === 'soul_recall')
  // Warm up sparse graph cache + FTS5
  await recallTool500.execute({ query: QUERIES[0] }, { agent: agent500 })
  const recall500Samples = []
  for (let i = 0; i < 40; i++) {
    if (i % 5 === 0) await env500.dispatchPreStep(agent500, [userMsg(`turn-${i}`)])
    const q = QUERIES[i % QUERIES.length]
    const t0 = performance.now()
    const res = await recallTool500.execute({ query: q }, { agent: agent500 })
    recall500Samples.push(performance.now() - t0)
    if (!res.text.includes('### Recall')) throw new Error(`unexpected recall500 output: ${res.text.slice(0, 80)}`)
  }
  const recall500 = summarize(recall500Samples)
  await handle500.stop()

  // ------------------------------------------------------------------
  // 4. soul_recall (5,000 nodes)
  // ------------------------------------------------------------------
  const env5k = createFakeContext()
  const handle5k = apply(env5k.ctx, {
    mode: 'auto',
    profile: 'bench-lat-5k',
    database: ':memory:',
    injectHarness: false,
    memory: { mirror: false, maxNodes: 5000 },
  })
  const session5k = { id: 'sess-0', header: { cwd: mainRepo } }
  const agent5k = { session: session5k }
  seedStore(handle5k.store, scope, 5000)

  const recallTool5k = env5k.tools.find(t => t.name === 'soul_recall')
  // Measure raw rankedRecall (warm cached sparseGraph, 0 telemetry writes) for comparison
  rankedRecall(handle5k.store, scope, QUERIES[0], { limit: 6 })
  const ranked5kSamples = []
  for (let i = 0; i < 40; i++) {
    const q = QUERIES[i % QUERIES.length]
    const t0 = performance.now()
    rankedRecall(handle5k.store, scope, q, { limit: 6 })
    ranked5kSamples.push(performance.now() - t0)
  }
  const ranked5k = summarize(ranked5kSamples)

  // Warm up sparse graph cache + SQLite statement cache for full soul_recall tool
  await env5k.dispatchPreStep(agent5k, [userMsg('warmup 5k')])
  await recallTool5k.execute({ query: QUERIES[0] }, { agent: agent5k })
  const recall5kSamples = []
  for (let i = 0; i < 40; i++) {
    if (i % 5 === 0) await env5k.dispatchPreStep(agent5k, [userMsg(`turn5k-${i}`)])
    const q = QUERIES[i % QUERIES.length]
    const t0 = performance.now()
    const res = await recallTool5k.execute({ query: q }, { agent: agent5k })
    recall5kSamples.push(performance.now() - t0)
    if (!res.text.includes('### Recall')) throw new Error(`unexpected recall5k output: ${res.text.slice(0, 80)}`)
  }
  const recall5k = summarize(recall5kSamples)
  await handle5k.stop()
  gate('soul_recall (5k nodes) p95', fmt(recall5k.p95), '< 15.00 ms', recall5k.p95 < 15.0)

  // ------------------------------------------------------------------
  // 5. 4x C8 hooks via ComponentWorkerPool (warm batch + crash isolation)
  // ------------------------------------------------------------------
  const pool = new ComponentWorkerPool({ maxEvals: 150 })
  const hooks = [
    'export const timeoutMs = 200; export const failOpen = true; export function run(x) { return x.tool === "bash" ? { note: "h1:" + x.n } : null }',
    'export const timeoutMs = 200; export const failOpen = true; export function run(x) { return { note: "h2:" + x.n } }',
    'export const timeoutMs = 200; export const failOpen = true; export function run(x) { return { note: "h3:" + x.n } }',
    'export const timeoutMs = 200; export const failOpen = true; export function run(x) { return { note: "h4:" + x.n } }',
  ]
  try {
    // Warm up the persistent worker process (cold spawn excluded from warm IPC batch).
    const coldT0 = performance.now()
    await pool.run(hooks[0], { tool: 'bash', n: 0 }, { kind: 'hook' })
    const c8ColdMs = performance.now() - coldT0

    const c8BatchSamples = []
    for (let i = 0; i < 30; i++) {
      const t0 = performance.now()
      for (let h = 0; h < hooks.length; h++) {
        const out = await pool.run(hooks[h], { tool: 'bash', n: i }, { kind: 'hook' })
        if (!out?.note) throw new Error('missing hook note')
      }
      c8BatchSamples.push(performance.now() - t0)
    }
    const c8Batch = summarize(c8BatchSamples)
    const poolStats = pool.stats()
    gate('4x C8 hooks batch p95 (warm)', fmt(c8Batch.p95), '< 8.00 ms', c8Batch.p95 < 8.0)

    // Crash/throw isolation test: 4 hooks (3 healthy + 1 crashing) via createComponents
    const audited = []
    const compHandlers = new Map()
    const compCtx = {
      tools: { register: () => () => {} },
      on: (name, fn) => { compHandlers.set(name, fn); return () => compHandlers.delete(name) },
    }
    const crashFiles = {
      'hooks/1-good.mjs': 'export const timeoutMs = 200; export const failOpen = true; export function run() { return { note: "ok-1" } }',
      'hooks/2-crash.mjs': 'export const timeoutMs = 200; export const failOpen = true; export function run() { throw new Error("simulated_hook_crash") }',
      'hooks/3-good.mjs': 'export const timeoutMs = 200; export const failOpen = true; export function run() { return { note: "ok-3" } }',
      'hooks/4-good.mjs': 'export const timeoutMs = 200; export const failOpen = true; export function run() { return { note: "ok-4" } }',
    }
    const runtime = createComponents(compCtx, {
      current: () => ({ files: crashFiles }),
      audit: (_, detail) => audited.push(detail),
    })
    let isolationOk = false
    try {
      const post = compHandlers.get('tools/post-execute')
      const exec = { agent: { session: { header: { cwd: mainRepo } } }, signal: new AbortController().signal, name: 'bash' }
      const decision = await post(exec, { isError: true, content: [{ type: 'text', text: 'err' }] }, async () => ({ kind: 'accept' }))
      const texts = decision.content.map(c => c.text)
      const healthyCount = ['ok-1', 'ok-3', 'ok-4'].filter(tag => texts.some(t => t.includes(tag))).length
      const failOpenLogged = audited.length === 1 && audited[0].path === 'hooks/2-crash.mjs' && audited[0].outcome === 'fail_open'
      isolationOk = healthyCount === 3 && failOpenLogged
    } finally {
      await runtime.stop()
      disposeComponentPool()
    }
    gate('C8 4-hook crash isolation (3/3 healthy)', isolationOk ? '3/3 healthy + fail_open' : 'FAILED', '3/3 healthy + fail_open', isolationOk)

    // Report
    const lines = [
      '## KPI Suite 1: Hot-Path Latency (bench/latency.mjs)\n',
      `  ${pad('Metric', 38)} ${pad('p50', 11)} ${pad('p95', 11)} ${pad('max', 11)} N`,
      `  ${'-'.repeat(76)}`,
      `  ${pad('agent/pre-step (auto, 500 nodes)', 38)} ${pad(fmt(preStep.p50), 11)} ${pad(fmt(preStep.p95), 11)} ${pad(fmt(preStep.max), 11)} ${preStep.n}`,
      `  ${pad('soul_recall (500 nodes, 0-embed)', 38)} ${pad(fmt(recall500.p50), 11)} ${pad(fmt(recall500.p95), 11)} ${pad(fmt(recall500.max), 11)} ${recall500.n}`,
      `  ${pad('rankedRecall (5,000 nodes, cached)', 38)} ${pad(fmt(ranked5k.p50), 11)} ${pad(fmt(ranked5k.p95), 11)} ${pad(fmt(ranked5k.max), 11)} ${ranked5k.n}`,
      `  ${pad('soul_recall (5,000 nodes, 0-embed)', 38)} ${pad(fmt(recall5k.p50), 11)} ${pad(fmt(recall5k.p95), 11)} ${pad(fmt(recall5k.max), 11)} ${recall5k.n}`,
      `  ${pad('gitContext worktree .git (cold fs)', 38)} ${pad(fmt(gitCold.p50), 11)} ${pad(fmt(gitCold.p95), 11)} ${pad(fmt(gitCold.max), 11)} ${gitCold.n}`,
      `  ${pad('gitContext worktree .git (cached)', 38)} ${pad(fmt(gitWarm.p50), 11)} ${pad(fmt(gitWarm.p95), 11)} ${pad(fmt(gitWarm.max), 11)} ${gitWarm.n}`,
      `  ${pad('4x C8 hooks batch (warm IPC)', 38)} ${pad(fmt(c8Batch.p50), 11)} ${pad(fmt(c8Batch.p95), 11)} ${pad(fmt(c8Batch.max), 11)} ${c8Batch.n}  (cold spawn: ${fmt(c8ColdMs)}, spawns=${poolStats.spawns})`,
      '',
      '### Ship Gates',
      ...gates.map(g => `  ${g.pass ? 'PASS' : 'FAIL'}  ${pad(g.name, 40)} measured=${pad(g.measured, 24)} target=${g.target}`),
    ]
    console.log(lines.join('\n'))
    if (gates.some(g => !g.pass)) process.exitCode = 1
  } finally {
    pool.dispose()
  }
} finally {
  clearGitContextCache()
  rmSync(tmpRoot, { recursive: true, force: true })
}

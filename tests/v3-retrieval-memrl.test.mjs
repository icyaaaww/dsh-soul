import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/store.js'
import { Budget, budgetSettings } from '../src/budget.js'
import { formatWhy } from '../src/format.js'
import {
  compositeScore, directedPPR, fadeAvailability, getSparseGraph,
  routeQueryWeights, runSelfHealingGC, updateQ,
} from '../src/graph-memory.js'
import {
  clearQueryVecCache, dotProduct, hybridRecallAsync, rankedCandidates, rankedRecall,
} from '../src/graph-search.js'
import { softForget } from '../src/soft-forget.js'
import {
  attributeTurnReward, buildFrozenL0, capture, lastRecallTrace, noteUse,
  recall, recordCorrection, verifyTouchedFiles,
} from '../src/memory.js'
import {
  DreamScheduler, mineRecurringWorkflows, recordWorkflowTrace, runDream, sensoryFilter,
} from '../src/dream.js'

const DAY = 86_400_000
const T0 = 1_800_000_000_000

const user = text => ({ type: 'user/message', data: { message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } } })
const say = text => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
const writeEv = path => ({ type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', name: 'write', input: { path } }] } } })
const okRes = () => ({ type: 'tool/result', data: { content: [{ type: 'text', text: 'ok' }], isError: false } })

test('1. 3-channel RRF hybrid search: soft CJK recall, glass-box trace, opt-in tool-only embeddings + fail-open', async t => {
  clearQueryVecCache()
  const store = new Store(':memory:', { rankedRecall: true, now: () => T0 })
  t.after(() => store.close())

  store.recordNodes('p', {
    nodes: [
      { id: 'pool', kind: 'decision', claim: '数据库连接池上限设为 64', session: 's1', seq: 4, q_value: 0.85 },
      { id: 'cause', kind: 'decision', claim: '高峰期触发连接耗尽报错', session: 's1', seq: 5, q_value: 0.7 },
      { id: 'fix', kind: 'procedural', claim: '启用空闲连接回收定时器避免耗尽', session: 's1', seq: 6, q_value: 0.8 },
      { id: 'semantic-only', kind: 'decision', claim: 'auth jwt rotation interval is 15m', session: 's2', seq: 1, q_value: 0.9 },
    ],
    edges: [
      { src: 'cause', dst: 'fix', rel: 'fixes', w: 1 },
      { src: 'pool', dst: 'cause', rel: 'derived', w: 0.9 },
    ],
  })

  // Long paraphrased Chinese query that v2.3's hard 50% conjunctive drop previously dropped to 0 results.
  const rr = rankedRecall(store, 'p', '为什么我们系统的数据库连接池最大并发上限需要调整', { limit: 5 })
  assert.ok(rr.nodes.length >= 1, 'soft RRF retrieves paraphrased CJK claim without hard 50% drop')
  assert.equal(rr.nodes[0].id, 'pool')
  assert.equal(rr.mode, 'rrf-2ch')
  // Glass-box component breakdown + formatWhy compatibility
  const item = rr.trace.items[0]
  for (const field of ['bm25', 'ppr', 'vec', 'rrf', 'decay', 'q', 'finalScore']) {
    assert.equal(typeof item[field], 'number', `trace item has numeric ${field}`)
  }
  assert.ok(item.weights.causal === 0.45, 'debug query routes causal weight to 0.45')
  const renderedWhy = formatWhy(rr.trace)
  assert.match(renderedWhy, /Recall Provenance \(why\)/)
  assert.match(renderedWhy, /pool/)
  assert.match(renderedWhy, /\[s1#4\]/)

  // Channel 3 (Rank_vec): strictly opt-in (NEVER called when allowEmbed is false).
  store.putNodeVec('semantic-only', new Float32Array([1, 0, 0, 0]))
  store.putNodeVec('pool', new Float32Array([0, 1, 0, 0]))

  let embedCalls = 0
  const embedder = async () => { embedCalls++; return new Float32Array([1, 0, 0, 0]) }

  const blocked = await hybridRecallAsync(store, 'p', '令牌轮换策略', { allowEmbed: false, embedder })
  assert.equal(embedCalls, 0, 'embedder is NEVER called when allowEmbed is false')
  assert.equal(blocked.nodes.length, 0)

  const enabled = await hybridRecallAsync(store, 'p', '令牌轮换策略', { allowEmbed: true, embedder, embedderKey: 'test' })
  assert.equal(embedCalls, 1)
  assert.equal(enabled.mode, 'rrf-3ch')
  assert.equal(enabled.nodes[0].id, 'semantic-only')
  assert.ok(dotProduct(new Float32Array([1, 0]), new Float32Array([1, 0])) === 1)

  // Second call hits LRU cache without invoking embedder again.
  const cached = await hybridRecallAsync(store, 'p', '令牌轮换策略', { allowEmbed: true, embedder, embedderKey: 'test' })
  assert.equal(embedCalls, 1, 'LRU query cache prevents redundant embedder calls')
  assert.equal(cached.nodes[0].id, 'semantic-only')

  // Timeout fails open gracefully to 2-channel RRF without throwing.
  const slowEmbedder = () => new Promise(resolve => {
    const timer = setTimeout(() => resolve(new Float32Array([1, 0, 0, 0])), 500)
    timer.unref()
  })
  const fallback = await hybridRecallAsync(store, 'p', '数据库连接池上限', {
    allowEmbed: true, embedder: slowEmbedder, embedderKey: 'slow', embedTimeoutMs: 15,
  })
  assert.equal(fallback.mode, 'rrf-2ch')
  assert.ok(fallback.nodes.some(n => n.id === 'pool'))
})

test('2. Directed MAGMA 4-view PPR: query router, directionality, non-associative exclusion & graphEpoch cache', t => {
  const store = new Store(':memory:', { now: () => T0 })
  t.after(() => store.close())

  // Query router checks
  assert.deepEqual(routeQueryWeights('为什么 build 报错了'), { entity: 0.25, causal: 0.45, temporal: 0.20, semantic: 0.10 })
  assert.deepEqual(routeQueryWeights('上次之后的执行顺序'), { entity: 0.20, causal: 0.20, temporal: 0.45, semantic: 0.15 })
  assert.deepEqual(routeQueryWeights('模块架构依赖 refactor'), { entity: 0.45, causal: 0.15, temporal: 0.10, semantic: 0.30 })
  assert.deepEqual(routeQueryWeights('连接池配置'), { entity: 0.35, causal: 0.25, temporal: 0.15, semantic: 0.25 })

  store.recordNodes('p', {
    nodes: [
      { id: 'prev', kind: 'progress', claim: 'step 1 init' },
      { id: 'mid', kind: 'decision', claim: 'step 2 core checkpoint' },
      { id: 'next', kind: 'progress', claim: 'step 3 deploy' },
      { id: 'effect', kind: 'decision', claim: 'downstream fix applied' },
      { id: 'peer', kind: 'decision', claim: 'related note' },
      { id: 'obsolete', kind: 'decision', claim: 'replaced old claim' },
    ],
    edges: [
      { src: 'prev', dst: 'mid', rel: 'precedes', w: 1 },
      { src: 'mid', dst: 'next', rel: 'precedes', w: 1 },
      { src: 'mid', dst: 'effect', rel: 'derived', w: 1 },
      { src: 'mid', dst: 'peer', rel: 'related', w: 1 },
      { src: 'mid', dst: 'obsolete', rel: 'contradicts', w: 1 },
    ],
  })

  // Cached sparse graph stays identical for same graphEpoch, invalidates on write.
  const g1 = getSparseGraph(store, 'p')
  const g2 = getSparseGraph(store, 'p')
  assert.strictEqual(g1, g2, 'sparse adjacency is cached in RAM for the same graphEpoch')
  store.link('p', { src: 'effect', dst: 'next', rel: 'related', delta: 0.5 })
  const g3 = getSparseGraph(store, 'p')
  assert.notStrictEqual(g1, g3, 'cache invalidates automatically when store.graphEpoch advances')

  // Temporal forward (`mid -> next`, 0.85) strictly outranks backward (`mid -> prev`, 0.30).
  const timelineRank = directedPPR(store, 'p', { query: '之后发生了什么', seedNodes: ['mid'], steps: 8 })
  assert.ok((timelineRank.get('next') ?? 0) > (timelineRank.get('prev') ?? 0),
    `forward precedes (${timelineRank.get('next')}) should outrank backward (${timelineRank.get('prev')})`)

  // Debug query weights causal (0.45) above semantic (0.10).
  const debugRank = directedPPR(store, 'p', { query: '为什么报错', seedNodes: ['mid'], steps: 8 })
  assert.ok((debugRank.get('effect') ?? 0) > (debugRank.get('peer') ?? 0),
    'debug query routes more mass through causal edge than semantic edge')

  // Excluded non-associative edge (`contradicts`) never receives mass.
  assert.equal(debugRank.get('obsolete') ?? 0, 0, 'contradicts edges are excluded from PPR')
})

test('3. FadeMem stretched-exponential decay, MemRL Q-update, compositeScore & edge-deadlock-free self-healing GC', t => {
  const store = new Store(':memory:', { now: () => T0 })
  t.after(() => store.close())

  // FadeMem decay curves
  const pinA = fadeAvailability({ kind: 'progress', pin: 1, created: T0 - 365 * DAY, helpful: 0 }, T0)
  assert.equal(pinA, 1, 'pinned nodes never decay')

  const constraintA = fadeAvailability({ kind: 'constraint', pin: 0, created: T0 - 30 * DAY, helpful: 0 }, T0)
  const decisionA = fadeAvailability({ kind: 'decision', pin: 0, created: T0 - 30 * DAY, helpful: 0 }, T0)
  const progressA = fadeAvailability({ kind: 'progress', pin: 0, created: T0 - 30 * DAY, helpful: 0 }, T0)
  assert.ok(constraintA > decisionA && decisionA > progressA,
    `constraint (${constraintA}) > decision (${decisionA}) > progress (${progressA})`)

  const helpedA = fadeAvailability({ kind: 'progress', pin: 0, created: T0 - 30 * DAY, helpful: 4 }, T0)
  assert.ok(helpedA > progressA, 'helpful count slows FadeMem decay')

  // MemRL EMA updateQ
  assert.equal(updateQ(0.5, 1.0, 0.25), 0.625)
  assert.equal(updateQ(0.5, -1.0, 0.25), 0.375)
  assert.equal(updateQ(0.05, -1.0, 0.5), 0.05, 'clamped at lower bound 0.05')
  assert.equal(updateQ(1.0, 1.0, 0.5), 1.0, 'clamped at upper bound 1.0')

  // Composite score ordering
  const highQ = compositeScore({ rrfNorm: 0.8, availability: 0.9, qValue: 0.9 })
  const lowQ = compositeScore({ rrfNorm: 0.8, availability: 0.9, qValue: 0.2 })
  const contradicted = compositeScore({ rrfNorm: 0.8, availability: 0.9, qValue: 0.9, contradicted: true })
  assert.ok(highQ > lowQ && highQ > contradicted)

  // Self-healing GC retires both Q-demoted and decayed-with-incidental-edges nodes!
  store.recordNodes('p', {
    nodes: [
      { id: 'harmful-rule', kind: 'procedural', claim: 'bad retry rule', q_value: 0.18, harmful: 3, helpful: 0 },
      { id: 'decayed-linked', kind: 'progress', claim: 'ancient step with incidental edge', helpful: 0 },
      { id: 'anchor-hub', kind: 'constraint', claim: 'keep pinned invariant', pin: 1, q_value: 0.1, harmful: 5 },
      { id: 'helped-old', kind: 'progress', claim: 'old but helpful note', helpful: 2 },
    ],
    edges: [
      { src: 'decayed-linked', dst: 'anchor-hub', rel: 'related', w: 0.8 },
    ],
  })
  store.db.prepare('UPDATE node SET created=?, seen=? WHERE id IN (?,?)')
    .run(T0 - 25 * DAY, T0 - 25 * DAY, 'decayed-linked', 'helped-old')

  const gc = runSelfHealingGC(store, 'p', T0)
  assert.ok(gc.qDemoted.includes('harmful-rule'), 'harmful >= 3 && q < 0.25 auto-retired')
  assert.ok(gc.fadeRetired.includes('decayed-linked'), 'decayed unhelped node retired even with incidental edge')
  assert.equal(store.nodeRow('anchor-hub').state, 'active', 'pinned node is immune to GC')
  assert.equal(store.nodeRow('helped-old').state, 'active', 'helped node is protected')

  // softForget bridge with useFadeMem: true
  store.recordNodes('p2', {
    nodes: [
      { id: 'old-prog', kind: 'progress', claim: 'stale linked progress' },
      { id: 'other', kind: 'constraint', claim: 'pin rule', pin: 1 },
    ],
    edges: [{ src: 'old-prog', dst: 'other', rel: 'related', w: 1 }],
  })
  store.db.prepare('UPDATE node SET created=?, seen=? WHERE id=?').run(T0 - 25 * DAY, T0 - 25 * DAY, 'old-prog')
  assert.deepEqual(softForget(store, 'p2', { now: T0, useFadeMem: false }), [], 'legacy softForget respects edge protection')
  assert.deepEqual(softForget(store, 'p2', { now: T0, useFadeMem: true }), ['old-prog'], 'useFadeMem fixes edge deadlock')
})

test('4. Belief revision: domain equivalence classes, KV slot supersession, cross-kind authority, tombstones & branch/context', t => {
  const store = new Store(':memory:', { now: () => T0 })
  t.after(() => store.close())

  // 4A. Domain equivalence class: "必须用 npm" -> "改用 pnpm" (previously failed due to 0 shared terms!)
  capture(store, 'p', [user('必须用 npm')], { branch: 'feat/auth', gitSha: 'abc1234' })
  const npmNode = store.activeNodes('p').find(n => n.claim.includes('npm'))
  assert.ok(npmNode)
  assert.equal(npmNode.branch, '*', 'human constraints default to repo-wide branch *')
  assert.match(npmNode.context_text, /\[kind:constraint branch:\*\]/)

  const res1 = capture(store, 'p', [user('必须改用 pnpm')], { branch: 'feat/auth', gitSha: 'def5678' })
  assert.equal(res1.superseded, 1, 'domain equivalence class supersedes npm with pnpm')
  assert.ok(store.nodeRow(npmNode.id).valid_to != null)
  assert.ok(store.nodeRow(npmNode.id).superseded_by)

  // 4B. Declarative KV slot supersession without REPLACES keywords
  store.recordNodes('p', { nodes: [{ id: 'kv1', kind: 'decision', claim: '连接池上限为 32' }] })
  capture(store, 'p', [say('决定：连接池上限现在是 64，因为并发翻倍')], { branch: 'feat/auth' })
  assert.ok(store.nodeRow('kv1').valid_to != null, 'declarative KV slot "现在是 64" supersedes "为 32"')

  // 4C. Cross-kind authority hierarchy
  store.recordNodes('p', { nodes: [{ id: 'asst-dec', kind: 'decision', claim: '决定使用 jest 跑测试' }] })
  const corrId = recordCorrection(store, 'p', { text: '不对，测试框架改用 vitest' })
  assert.ok(corrId)
  assert.ok(store.nodeRow('asst-dec').valid_to != null, 'human correction supersedes assistant decision')

  // Assistant progress NEVER supersedes human constraint
  const humanPin = store.activeNodes('p').find(n => n.claim.includes('pnpm'))
  capture(store, 'p', [say('测试阶段改用 yarn 跑了一次脚本，后续继续观察')])
  assert.equal(store.nodeRow(humanPin.id).valid_to, null, 'assistant progress never supersedes human constraint')

  // 4D. Branch scoping for artifact/progress
  capture(store, 'p', [writeEv('src/auth/jwt.js'), okRes()], { branch: 'feat/auth', gitSha: 'def5678' })
  const art = store.activeNodes('p').find(n => n.kind === 'artifact')
  assert.equal(art.branch, 'feat/auth', 'artifact defaults to currentBranch')
  assert.match(art.context_text, /kind:artifact/)
  assert.match(art.context_text, /branch:feat\/auth/)
  assert.match(art.context_text, /files:src\/auth\/jwt\.js/)

  // 4E. Tombstone write-gate skips re-learning forgotten claims
  store.putTombstone('p', { claim: '不要使用 legacy-logger 输出日志', reason: 'user_forget' })
  const blocked = capture(store, 'p', [user('不要使用 legacy-logger 输出日志')])
  assert.equal(blocked.nodes, 0, 'tombstone write-gate blocks re-capturing forgotten claim')
})

test('5. P0-2 decoupling: noteUse & recall(recordTelemetry:true) work even with evidenceRecall:true', t => {
  const store = new Store(':memory:', { rankedRecall: true, now: () => T0 })
  t.after(() => store.close())
  store.evidenceRecall = true

  store.recordNodes('p', {
    nodes: [
      { id: 'n1', kind: 'decision', claim: 'src/cache.js 缓存策略使用 LRU', session: 's1', seq: 1 },
      { id: 'n2', kind: 'decision', claim: 'src/cache.js 最大容量设为 512', session: 's1', seq: 2 },
    ],
  })

  // noteUse works unconditionally regardless of evidenceRecall
  const cueHit = noteUse(store, 'p', { text: '检查 src/cache.js', source: 'cue', turn: 1 })
  assert.ok(cueHit.length >= 1, 'noteUse cue activates even when evidenceRecall=true')
  const ansHit = noteUse(store, 'p', { text: '已经检查了 src/cache.js', source: 'answer', turn: 2 })
  assert.ok(ansHit.length >= 1, 'noteUse answer activates even when evidenceRecall=true')

  // recall with recordTelemetry: true activates & wires coactivated edges despite evidenceRecall=true
  const out = recall(store, 'p', 'src/cache.js 缓存策略', { recordTelemetry: true, turn: 3 })
  assert.ok(out.hits.length >= 1)
  assert.ok(out.whyTrace && out.whyTrace.items.length >= 1)
  assert.strictEqual(lastRecallTrace(store, 'p'), out.whyTrace)
  assert.ok(store.nodeRow('n1').hits >= 2)
})

test('6. Session-frozen L0 envelope: deterministic sort, CJK-fair tokens, axiom dedupe, zero timestamps', t => {
  let clockNow = T0
  const store = new Store(':memory:', { now: () => clockNow })
  t.after(() => store.close())

  store.recordNodes('p', {
    nodes: [
      { id: 'pin-axiom', kind: 'constraint', claim: 'Never commit secrets to git', pin: 1 },
      { id: 'pin-keep', kind: 'constraint', claim: '所有数据库迁移必须保持无损向后兼容', pin: 1 },
      { id: 'dec-1', kind: 'decision', claim: '认证服务采用 RS256 非对称签名', paths_glob: 'src/auth/**' },
      { id: 'dec-2', kind: 'decision', claim: '日志输出采用结构化 JSON 行格式' },
    ],
  })

  const axioms = [{ text: 'Never commit secrets to git' }]
  const l0a = buildFrozenL0(store, 'p', {
    budgetTokens: 550,
    branch: '*',
    axioms,
    handoff: { session: 'prev-s', claim: '完成连接池压测', at: T0 },
    sessionId: 'curr-s',
  })

  // Advance wall clock and bump activations -> frozen L0 MUST stay byte-identical!
  clockNow += 12 * 3600_000
  store.activate('p', { node: 'dec-2', source: 'recall', turn: 9 })
  const l0b = buildFrozenL0(store, 'p', {
    budgetTokens: 550,
    branch: '*',
    axioms,
    handoff: { session: 'prev-s', claim: '完成连接池压测', at: T0 + 12 * 3600_000 },
    sessionId: 'curr-s',
  })

  assert.equal(l0a.text, l0b.text, 'frozen L0 is 100% deterministic across time and activations')
  assert.equal(l0a.frozen, true)
  assert.equal(l0a.skippedAxioms, 1, 'duplicate AGENTS.md axiom is skipped')
  assert.ok(!l0a.text.includes('Never commit secrets to git'))
  assert.ok(l0a.text.includes('所有数据库迁移必须保持无损向后兼容'))
  assert.ok(l0a.text.includes('src/auth/**'))
  assert.ok(l0a.text.includes('[Handoff] 完成连接池压测'))
  assert.ok(!/\d{4}-\d{2}-\d{2}/.test(l0a.text), 'frozen L0 contains ZERO date timestamps')
  assert.ok(l0a.tokens <= 550, `L0 tokens (${l0a.tokens}) within 550 budget`)
})

test('7. Async touched-file staleness verification: marks stale artifacts & flags decisions/constraints', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'soul-stale-'))
  const store = new Store(':memory:', { now: () => T0 })
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })

  const fileA = join(dir, 'src', 'auth.js')
  const fileB = join(dir, 'src', 'old.js')
  writeFileSync(join(dir, 'README.md'), 'root')
  // Create nested dir via capture/fs
  const { mkdirSync } = await import('node:fs')
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(fileA, 'export const algo = "RS256"\n')
  writeFileSync(fileB, 'export const temp = 1\n')

  store.recordNodes('p', {
    nodes: [
      { id: 'art-a', kind: 'artifact', claim: 'src/auth.js 已写入', anchor: 'file:src/auth.js', hash: 'old-hash-1' },
      { id: 'dec-a', kind: 'decision', claim: 'src/auth.js 使用 RS256 验签', q_value: 0.8 },
      { id: 'art-b', kind: 'artifact', claim: 'src/old.js 已写入', anchor: 'file:src/old.js', hash: 'old-hash-2' },
    ],
  })
  // Backdate decision so mtime change is clearly newer
  store.db.prepare('UPDATE node SET created=?, seen=? WHERE id=?').run(T0 - 60_000, T0 - 60_000, 'dec-a')

  // Modify fileA and delete fileB
  writeFileSync(fileA, 'export const algo = "EdDSA"\n')
  unlinkSync(fileB)

  const res = await verifyTouchedFiles(store, 'p', ['src/auth.js', 'src/old.js'], dir, { now: T0 + 1000 })
  assert.equal(res.checked, 2)
  assert.ok(res.staleArtifacts.includes('art-a'))
  assert.ok(res.staleArtifacts.includes('art-b'))
  assert.ok(res.deletedFiles.includes('src/old.js'))
  assert.ok(res.flaggedNodes.includes('dec-a'))

  assert.equal(store.nodeRow('art-a').state, 'stale')
  assert.ok(store.nodeRow('art-a').valid_to != null)
  assert.equal(store.nodeRow('dec-a').state, 'active', 'decision is NOT deleted or retired')
  assert.equal(store.nodeRow('dec-a').stale_check, 1, 'decision is flagged stale_check=1')
  assert.ok(Math.abs(store.nodeRow('dec-a').q_value - 0.56) < 0.001, 'decision q_value multiplied by 0.7')
})

test('8. Kind-guarded Free DSH reward attribution never blames factual decisions/constraints on tool retries', t => {
  const store = new Store(':memory:', { now: () => T0 })
  t.after(() => store.close())

  store.recordNodes('p', {
    nodes: [
      { id: 'fact-dec', kind: 'decision', claim: 'src/auth.js uses RS256', q_value: 0.5 },
      { id: 'fact-con', kind: 'constraint', claim: '必须保留审计日志', q_value: 0.5 },
      { id: 'proc-rule', kind: 'procedural', claim: 'run lint before test', q_value: 0.5 },
      { id: 'strat-card', kind: 'strategy', claim: '[phase:verify] re-run unit tests', q_value: 0.5 },
    ],
  })

  // Tool retry loop (toolErrors >= 2) -> ONLY procedural/strategy penalized (-0.30)
  const retryRes = attributeTurnReward(store, 'p', {
    recalled: ['fact-dec', 'fact-con', 'proc-rule', 'strat-card'],
    toolErrors: 3,
    complete: false,
    now: T0,
  })
  assert.deepEqual(retryRes.updates.map(u => u.id).sort(), ['proc-rule', 'strat-card'])
  assert.equal(store.nodeRow('fact-dec').q_value, 0.5, 'factual decision untouched by tool retry loop')
  assert.equal(store.nodeRow('fact-con').q_value, 0.5, 'constraint untouched by tool retry loop')
  assert.equal(store.nodeRow('proc-rule').harmful, 1)
  assert.ok(store.nodeRow('proc-rule').q_value < 0.5)

  // Test fail->pass (+1.0) rewards active used + recalled nodes
  attributeTurnReward(store, 'p', {
    used: ['fact-dec'],
    recalled: ['strat-card'],
    testTransition: 'fail_to_pass',
    now: T0 + 1000,
  })
  assert.ok(store.nodeRow('fact-dec').q_value > 0.5)
  assert.equal(store.nodeRow('fact-dec').helpful, 1)
  assert.equal(store.nodeRow('fact-dec').last_helpful_at, T0 + 1000)

  // User correction contradicts non-pinned decision (-1.0)
  attributeTurnReward(store, 'p', {
    corrections: 1,
    contradictedIds: ['fact-dec'],
    now: T0 + 2000,
  })
  assert.equal(store.nodeRow('fact-dec').harmful, 1)
  assert.ok(store.nodeRow('fact-dec').q_value < 0.625)
})

test('9. Split-Brain Auto-Dream: sensoryFilter, workflow mining, Stage 1+2, SQLite lease, tombstone & DreamScheduler', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'soul-dream-'))
  const mirrorPath = join(dir, 'MEMORY.md')
  const store = new Store(':memory:', { now: () => T0 })
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })

  // 9A. sensoryFilter: strips ANSI, collapses >2KB logs, detects Struggle-to-Success
  const bigNoise = '\x1b[31mError: ECONNREFUSED on src/db.js\x1b[0m\n' + 'verbose log line '.repeat(220) + '\nexit code 1'
  const filtered = sensoryFilter([
    { type: 'tool/result', tool: 'bash', path: 'src/db.js', text: bigNoise, isError: true, exitCode: 1 },
    { type: 'tool/result', tool: 'bash', path: 'src/db.js', text: 'TypeError: pool undefined in src/db.js', isError: true, exitCode: 1 },
    { type: 'tool/result', tool: 'bash', path: 'src/db.js', text: 'All tests passed for src/db.js', isError: false, exitCode: 0 },
  ])
  assert.equal(filtered.stats.strippedAnsi, 1)
  assert.equal(filtered.stats.collapsedLogs, 1)
  assert.ok(filtered.filtered[0].text.includes('[collapsed'))
  assert.ok(!filtered.filtered[0].text.includes('\x1b['))
  assert.equal(filtered.struggles.length, 1)
  assert.ok(filtered.struggles[0].files.includes('src/db.js'))
  assert.equal(filtered.struggles[0].failures.length, 2)

  // 9B. mineRecurringWorkflows (>= 3 distinct sessions)
  recordWorkflowTrace(store, 'p', { session: 's1', tools: ['read', 'edit', 'bash'] })
  recordWorkflowTrace(store, 'p', { session: 's2', tools: ['read', 'edit', 'bash'] })
  recordWorkflowTrace(store, 'p', { session: 's3', tools: ['read', 'edit', 'bash'] })
  const workflows = mineRecurringWorkflows(store, 'p', { minSessions: 3 })
  assert.ok(workflows.some(w => w.pattern === 'read>edit>bash' && w.target === 'C6' && w.sessions === 3))

  // 9C. SQLite lease prevents concurrent races
  store.writeMeta('dream_lease:p', JSON.stringify({ pid: 99999, owner: 'other-worker', acquiredAt: T0, expiresAt: T0 + 60_000 }))
  const busy = await runDream({ store, scope: 'p', now: T0 })
  assert.equal(busy.ok, false)
  assert.equal(busy.skipped, 'lease_busy')
  // Expire the lease and run full Stage 1 + Stage 2
  store.writeMeta('dream_lease:p', JSON.stringify({ pid: 99999, owner: 'other-worker', acquiredAt: T0 - 10_000, expiresAt: T0 - 1 }))

  // Seed duplicate + tombstone + active node to invalidate
  store.recordNodes('p', {
    nodes: [
      { id: 'dup1', kind: 'decision', claim: '统一使用 ESM 模块' },
      { id: 'dup2', kind: 'decision', claim: '统一使用 ESM 模块' },
      { id: 'stale-dec', kind: 'decision', claim: '旧方案使用轮询' },
    ],
  })
  store.putTombstone('p', { claim: '禁止重新引入全局单例缓存' })

  const mockLlm = async () => JSON.stringify({
    ops: [
      { op: 'ADD', kind: 'decision', claim: '连接池初始化前必须校验环境变量' },
      { op: 'ADD', kind: 'constraint', claim: '禁止重新引入全局单例缓存' }, // MUST be blocked by tombstone!
      { op: 'INVALIDATE', id: 'stale-dec', reason: 'replaced by event-driven' },
      { op: 'LINK', src: 'dup1', dst: 'stale-dec', rel: 'related', w: 0.7 },
    ],
    strategies: [
      { phase: 'verify', when: 'modifying src/db.js', do: 'run pool teardown tests', avoid: 'skipping close()' },
    ],
  })

  // Dry-run makes zero mutations
  const dry = await runDream({ store, scope: 'p', mirrorPath, llm: mockLlm, dryRun: true, now: T0 })
  assert.equal(dry.ok, true)
  assert.equal(dry.dryRun, true)
  assert.equal(dry.stage2.blockedByTombstone, 1)
  assert.equal(store.nodeRow('stale-dec').valid_to, null, 'dryRun must not mutate DB')

  // Real run applies Stage 1 + Stage 2, respects tombstone & budget, syncs MEMORY.md, releases lease
  const budget = new Budget(store, budgetSettings({ dailyCalls: 10 }), () => T0)
  const real = await runDream({
    store, scope: 'p', branch: 'main', gitSha: '1234567', mirrorPath,
    recentEvents: [{ type: 'tool/result', tool: 'bash', path: 'src/db.js', text: 'ok', isError: false }],
    llm: mockLlm, budget, now: T0,
  })
  assert.equal(real.ok, true)
  assert.equal(real.stage, 'stage1+stage2')
  assert.equal(real.stage1.merged, 1)
  assert.equal(real.stage2.blockedByTombstone, 1)
  assert.equal(real.stage2.applied.added.length, 1)
  assert.equal(real.stage2.applied.invalidated.length, 1)
  assert.equal(real.stage2.applied.strategies.length, 1)
  assert.ok(store.nodeRow('stale-dec').valid_to != null)
  assert.equal(store.readMeta('dream_lease:p'), null, 'lease released after run')
  assert.ok(readFileSync(mirrorPath, 'utf8').includes('连接池初始化前必须校验环境变量'))

  // 9D. DreamScheduler idle gating + unref + clean dispose
  let ranCount = 0
  const sched = new DreamScheduler({
    store, scope: 'p', idleMs: 25, minTurns: 10, minSalienceEvents: 3,
    onResult: () => { ranCount++ },
    now: () => T0,
  })
  t.after(() => sched.dispose())
  sched.noteTurn({ highSalience: true })
  sched.noteTurn({ highSalience: true })
  assert.equal(sched.shouldRun(), false, 'below minTurns (10) and minSalienceEvents (3)')
  sched.noteTurn({ highSalience: true })
  assert.equal(sched.shouldRun(), true, '3 high-salience events trigger eligibility')
  const trig = await sched.triggerNow()
  assert.equal(trig.ok, true)
  assert.equal(ranCount, 1)
  assert.equal(sched.stats().turnsSinceDream, 0)
  sched.dispose()
})

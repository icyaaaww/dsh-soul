import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, settings } from '../index.js'
import { clearGitContextCache, gitContext } from '../src/util.js'
import { defaultMirrorPath, repoMirrorPath } from '../src/mirror.js'
import { readDefaults } from '../src/harness.js'

function createFakeContext({ withLlm = false, withSection = false, withSkills = false } = {}) {
  const tools = []
  const commands = []
  const contexts = []
  const sections = []
  const handlers = new Map()
  const provided = new Map()
  const emitted = []
  let skillProvider = null

  const ctx = {
    tools: { register: t => { tools.push(t); return () => {} } },
    commands: { register: c => { commands.push(c); return () => {} } },
    systemPrompt: {
      context: c => { contexts.push(c); return () => {} },
      ...(withSection ? { section: s => { sections.push(s); return () => {} } } : {}),
    },
    on: (event, handler) => {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {
        const idx = list.indexOf(handler)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    emit: (event, payload) => { emitted.push({ event, payload }) },
    provide: (key, value) => {
      provided.set(key, value)
      return () => { provided.delete(key) }
    },
    get: key => {
      if (provided.has(key)) return provided.get(key)
      if (key === 'llm' && withLlm) {
        return {
          stream: async function* () {
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      }
      if (key === 'skills' && withSkills) {
        return {
          registerProvider: fn => {
            skillProvider = fn({ invalidate: () => {} })
            return () => { skillProvider = null }
          },
        }
      }
      return undefined
    },
  }

  const dispatchPreStep = async (agent, messages) => {
    const list = handlers.get('agent/pre-step') ?? []
    let result = { kind: 'accept', messages }
    for (const h of list) {
      result = await h({ agent, messages }, async () => result)
    }
    return result
  }
  const dispatchSessionEvent = (session, event) => {
    for (const h of handlers.get('session/event') ?? []) h(session, event)
  }
  const dispatchEvent = (event, payload) => {
    for (const h of handlers.get(event) ?? []) h(payload)
  }

  return {
    ctx,
    tools,
    commands,
    contexts,
    sections,
    handlers,
    provided,
    emitted,
    getSkillProvider: () => skillProvider,
    dispatchPreStep,
    dispatchSessionEvent,
    dispatchEvent,
  }
}

function makeTempGitRepo(t, prefix = 'soul-v3-int-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => {
    clearGitContextCache()
    rmSync(dir, { recursive: true, force: true })
  })
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true }).trim()
  git('init', '-q')
  writeFileSync(join(dir, 'app.js'), 'export const VERSION = 1\n')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'init')
  return { dir, git }
}

const userMsg = text => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })

test('1. Zero-config mode presets (auto default, lite, evolve, legacy) and explicit overrides', async () => {
  assert.throws(() => settings({}), /无法确定 profile/)
  assert.throws(() => settings({ profile: 'p', mode: 'bogus' }), /mode 必须是/)

  const autoCfg = settings({ profile: 'p' })
  assert.equal(autoCfg.mode, 'auto')
  assert.equal(autoCfg.enabled, false)
  assert.equal(autoCfg.memory.rankedRecall, true)
  assert.equal(autoCfg.memory.topics, true)
  assert.equal(autoCfg.memory.collaboration, true)
  assert.equal(autoCfg.memory.mirror, true)
  assert.equal(autoCfg.dream.enabled, true)

  // Explicit legacy memory.* flags override preset defaults.
  const overridden = settings({ profile: 'p', memory: { topics: false, collaboration: false, l0BudgetTokens: 400 } })
  assert.equal(overridden.mode, 'auto')
  assert.equal(overridden.memory.topics, false)
  assert.equal(overridden.memory.collaboration, false)
  assert.equal(overridden.memory.l0BudgetTokens, 400)

  const liteCfg = settings({ profile: 'p', mode: 'lite' })
  assert.equal(liteCfg.memory.rankedRecall, false)
  assert.equal(liteCfg.memory.topics, false)
  assert.equal(liteCfg.memory.collaboration, false)
  assert.equal(liteCfg.memory.maintenance, false)
  assert.equal(liteCfg.memory.mirror, false)
  assert.equal(liteCfg.dream.enabled, false)

  assert.throws(() => settings({ profile: 'p', mode: 'evolve' }), /显式配置 provider/)
  const evolveCfg = settings({ profile: 'p', mode: 'evolve', provider: 'deepseek', model: 'deepseek-chat' })
  assert.equal(evolveCfg.enabled, true)
  assert.equal(evolveCfg.evolution.allowDirtySnapshot, true)
  assert.equal(evolveCfg.memory.rankedRecall, true)

  // Verify v3 static ordering in mode: 'evolve' (C1:900, C2:910, C4:920, C3:930, l0:935, collaboration:938).
  const env = createFakeContext({ withLlm: true })
  const handle = apply(env.ctx, { mode: 'evolve', profile: 'ev-order', database: ':memory:', provider: 'p', model: 'm' })
  try {
    const normal = env.contexts.filter(c => !c.name.startsWith('dsh-soul:probe:'))
    const pairs = normal.map(c => [c.name, c.order]).sort((a, b) => a[1] - b[1])
    assert.deepEqual(pairs, [
      ['dsh-soul:C1', 900],
      ['dsh-soul:C2', 910],
      ['dsh-soul:C4', 920],
      ['dsh-soul:C3', 930],
      ['dsh-soul:l0', 935],
      ['dsh-soul:collaboration', 938],
    ])
    assert.ok(env.tools.some(t => t.name === 'soul_topic'))
    assert.ok(env.commands.some(c => c.name === 'soul'))
  } finally {
    await handle.stop()
  }

  // Verify lite mode registers minimal tools & contexts.
  const liteEnv = createFakeContext()
  const liteHandle = apply(liteEnv.ctx, { mode: 'lite', profile: 'lite-p', database: ':memory:' })
  try {
    assert.deepEqual(liteEnv.tools.map(t => t.name).sort(), ['soul_expand', 'soul_recall'])
    assert.deepEqual(liteEnv.contexts.map(c => c.name), ['dsh-soul:l0'])
  } finally {
    await liteHandle.stop()
  }
})

test('2. 100% session-frozen L0 prefix, ctx.systemPrompt.section detection, and explicit/compaction invalidation', async t => {
  const { dir } = makeTempGitRepo(t, 'soul-v3-l0-')
  const env = createFakeContext({ withSection: true })
  const handle = apply(env.ctx, { profile: 'l0-test', database: ':memory:', injectHarness: false })
  try {
    assert.equal(env.contexts.length, 0, 'uses ctx.systemPrompt.section when available')
    const l0Provider = env.sections.find(s => s.name === 'dsh-soul:l0')
    assert.ok(l0Provider)
    assert.equal(l0Provider.order, 935)
    assert.equal(l0Provider.interpolate, false)

    const session = { id: 'sess-frozen', header: { cwd: dir } }
    const agent = { session }
    const scope = gitContext(session).scope

    // Seed an initial pinned constraint.
    handle.store.recordNodes(scope, {
      nodes: [{ id: 'pin-1', kind: 'constraint', claim: '必须使用 pnpm 安装依赖', pin: 1, branch: '*' }],
    })

    const firstRender = l0Provider.text({ agent })
    assert.match(firstRender, /必须使用 pnpm 安装依赖/)

    // Normal turn captures another constraint: frozen L0 MUST NOT mutate mid-session!
    await env.dispatchPreStep(agent, [userMsg('不要修改 lockfile 文件')])
    env.dispatchSessionEvent(session, { type: 'turn/end', data: {} })
    const secondRender = l0Provider.text({ agent })
    assert.equal(secondRender, firstRender, 'normal turns never mutate the frozen L0 prefix')

    // Explicit `/soul add --pin` invalidates frozen L0 and re-anchors with the new pin.
    const soul = env.commands.find(c => c.name === 'soul')
    const added = await soul.handler({ agent, rawInput: 'add 禁止直接提交密钥 --pin', signal: new AbortController().signal })
    assert.equal(added.kind, 'success')
    const thirdRender = l0Provider.text({ agent })
    assert.notEqual(thirdRender, firstRender)
    assert.match(thirdRender, /禁止直接提交密钥/)

    // Post-compaction event also invalidates frozen L0 so fresh invariants re-anchor.
    handle.store.recordNodes(scope, {
      nodes: [{ id: 'pin-post', kind: 'constraint', claim: '所有 API 必须携带版本头', pin: 1, branch: '*' }],
    })
    assert.equal(l0Provider.text({ agent }), thirdRender, 'still frozen before compaction')
    env.dispatchSessionEvent(session, { type: 'compaction/end', data: {} })
    const fourthRender = l0Provider.text({ agent })
    assert.match(fourthRender, /所有 API 必须携带版本头/)
  } finally {
    await handle.stop()
  }
})

test('3. Stock DSH pre-compaction flush + dshSoulBridge Cordis service', async t => {
  const { dir } = makeTempGitRepo(t, 'soul-v3-bridge-')
  const env = createFakeContext()
  const handle = apply(env.ctx, { profile: 'bridge-test', database: ':memory:', injectHarness: false })
  try {
    const bridge = env.provided.get('dshSoulBridge')
    assert.ok(bridge, 'dshSoulBridge provided via Cordis')
    assert.equal(bridge.store, handle.store)
    assert.equal(typeof bridge.flush, 'function')

    const rawEvents = [
      { seq: 0, type: 'user/message', data: { message: userMsg('必须保留数据库迁移脚本的向后兼容性') } },
    ]
    const session = {
      id: 'sess-compact',
      header: { cwd: dir },
      seq: rawEvents.length,
      eventAt: i => rawEvents[i] ?? null,
    }
    const agent = { session }
    const scope = gitContext(session).scope

    // Buffer a user message during pre-step without ending the turn yet.
    await env.dispatchPreStep(agent, [userMsg('必须保留数据库迁移脚本的向后兼容性')])
    assert.equal(handle.store.activeNodes(scope).length, 0, 'not flushed before compaction')

    // Trigger pre-compaction event (`compaction/start`) -> flushes buffer into SQLite & ingests spans!
    env.dispatchSessionEvent(session, { type: 'compaction/start', data: {} })
    await new Promise(r => setTimeout(r, 15))
    const nodes = handle.store.activeNodes(scope)
    assert.ok(nodes.some(n => n.claim.includes('向后兼容性')), 'pre-compaction flush captured buffered constraint')
    assert.ok(handle.store.spanCoverage(scope).spans >= 1, 'pre-compaction flush ingested session spans')

    // Trigger tool-result pruning event (`compaction/prune`) -> also flushes buffered turns before truncation.
    await env.dispatchPreStep(agent, [userMsg('禁止跳过单元测试直接发布')])
    env.dispatchSessionEvent(session, { type: 'compaction/prune', data: {} })
    await new Promise(r => setTimeout(r, 15))
    assert.ok(handle.store.activeNodes(scope).some(n => n.claim.includes('跳过单元测试')), 'compaction/prune flushed buffered constraint')

    // Direct bridge.flush(session) also works cleanly when called by compaction.js.
    await env.dispatchPreStep(agent, [userMsg('禁止在热路径调用网络接口')])
    const flushed = await bridge.flush(session)
    assert.ok(flushed.flushed >= 1)
    assert.ok(handle.store.activeNodes(scope).some(n => n.claim.includes('热路径')))
  } finally {
    await handle.stop()
  }
})

test('4. Compact progressive soul_recall, tool-only embedder guard, telemetry, and 6-unit lookup budget', async t => {
  const { dir } = makeTempGitRepo(t, 'soul-v3-recall-')
  let embedCalls = 0
  const embedder = async () => {
    embedCalls++
    return new Float32Array([1, 0, 0, 0])
  }
  const env = createFakeContext()
  const handle = apply(env.ctx, {
    profile: 'recall-test',
    database: ':memory:',
    injectHarness: false,
    memory: { embedder },
  })
  try {
    const session = { id: 'sess-recall', header: { cwd: dir } }
    const agent = { session }
    const scope = gitContext(session).scope

    handle.store.recordNodes(scope, {
      nodes: [
        { id: 'n-auth', kind: 'decision', claim: 'src/auth/jwt_helper.ts 使用 RS256 校验令牌', session: 'sess-recall', seq: 5, branch: '*' },
        { id: 'n-old', kind: 'decision', claim: 'src/auth/jwt_helper.ts 之前使用 HS256', session: 'sess-recall', seq: 2, branch: '*', valid_to: Date.now() - 1000, superseded_by: 'n-auth' },
      ],
    })
    handle.store.putNodeVec('n-auth', new Float32Array([1, 0, 0, 0]))
    handle.store.putSpans(scope, 'sess-recall', [
      { seq: 5, kind: 'assistant/message', text: '决定：src/auth/jwt_helper.ts 使用 RS256 校验令牌', hash: 'h-auth-5' },
    ])

    // agent/pre-step MUST NEVER invoke embedder!
    await env.dispatchPreStep(agent, [userMsg('检查 jwt_helper.ts 的签名算法')])
    assert.equal(embedCalls, 0, 'embedder must NEVER run on agent/pre-step')

    const recallTool = env.tools.find(t => t.name === 'soul_recall')
    const topicTool = env.tools.find(t => t.name === 'soul_topic')
    assert.ok(topicTool, 'soul_topic is enabled by default in mode: auto')

    // Compact Markdown L1 output by default in mode: auto + recordTelemetry: true + embedder runs here!
    const compactOut = (await recallTool.execute({ query: 'jwt_helper RS256' }, { agent })).text
    assert.ok(embedCalls >= 1, 'embedder is invoked on explicit soul_recall')
    assert.match(compactOut, /^### Recall \(L1\)/)
    assert.match(compactOut, /n-auth/)
    assert.throws(() => JSON.parse(compactOut), 'default v3 output is compact Markdown, not raw JSON')
    assert.ok(handle.store.nodeRow('n-auth').hits >= 1, 'recordTelemetry: true activates recalled nodes even with evidenceRecall: true')

    // `/soul why` renders glass-box scoring breakdown from lastRecallTrace.
    const soul = env.commands.find(c => c.name === 'soul')
    const why = await soul.handler({ agent, rawInput: 'why', signal: new AbortController().signal })
    assert.equal(why.kind, 'success')
    assert.match(why.text, /BM25 \| PPR \| Decay A \| Utility Q/)
    assert.match(why.text, /n-auth/)

    // `format: 'json'` & `history: true` work cleanly.
    const jsonOut = JSON.parse((await recallTool.execute({ query: 'jwt_helper', history: true, format: 'json' }, { agent })).text)
    assert.ok(jsonOut.nodes.some(n => n.id === 'n-old'), 'history: true includes superseded nodes')

    // Raised lookup budget: MAX_LOOKUPS_PER_TURN = 6, soul_topic list = 0.5 unit.
    // Already used 2.0 units above; 2 topic list calls (+1.0 -> 3.0) + 3 recalls (+3.0 -> 6.0) all succeed; next fails.
    for (let i = 0; i < 2; i++) {
      const res = JSON.parse((await topicTool.execute({}, { agent })).text)
      assert.ok(Array.isArray(res.topics))
    }
    for (let i = 0; i < 3; i++) {
      const res = (await recallTool.execute({ query: 'RS256' }, { agent })).text
      assert.match(res, /### Recall/)
    }
    const exhausted = JSON.parse((await recallTool.execute({ query: 'RS256' }, { agent })).text)
    assert.equal(exhausted.error, 'retrieval_budget_exhausted')
    assert.equal(exhausted.limit, 6)
  } finally {
    await handle.stop()
  }
})

test('5. Standalone C6 skill serving in mode: auto without llm.stream', async t => {
  const { dir } = makeTempGitRepo(t, 'soul-v3-c6-')
  const env = createFakeContext({ withLlm: false, withSkills: true })
  const handle = apply(env.ctx, { profile: 'c6-auto', database: ':memory:' })
  try {
    assert.equal(handle.evolve, undefined, 'evolution stays off in mode: auto')
    const provider = env.getSkillProvider()
    assert.ok(provider, 'C6 skill provider registered in mode: auto without llm.stream')

    const scope = gitContext({ id: 's', header: { cwd: dir } }).scope
    const files = {
      ...readDefaults(),
      'skills/deploy-check/SKILL.md': '---\nname: deploy-check\ndescription: 部署前检查清单\n---\n先跑单测再发布。',
    }
    handle.store.putRev(scope, files, { state: 'stable', reason: 'test-skill' })

    const listed = await provider.list({ cwd: dir })
    assert.equal(listed.length, 1)
    assert.equal(listed[0].name, 'soul-deploy-check')
    const loaded = await provider.get(listed[0], { cwd: dir })
    assert.match(loaded.content, /先跑单测再发布/)
  } finally {
    await handle.stop()
  }
})

test('6. Unified /soul CLI CRUD, tombstones, mirror sync, AGENTS.md export, doctor, and evolve diff/reopen', async t => {
  const { dir, git } = makeTempGitRepo(t, 'soul-v3-cli-')
  const fakeDshHome = mkdtempSync(join(tmpdir(), 'soul-dsh-home-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = fakeDshHome
  t.after(() => {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(fakeDshHome, { recursive: true, force: true })
  })

  git('checkout', '-qb', 'feat/auth-v3')
  clearGitContextCache()

  const env = createFakeContext({ withLlm: true })
  const handle = apply(env.ctx, {
    mode: 'evolve',
    profile: 'cli-test',
    database: join(fakeDshHome, 'cli.sqlite'),
    provider: 'p',
    model: 'm',
  })
  try {
    const session = { id: 'sess-cli', header: { cwd: dir } }
    const agent = { session }
    const scope = gitContext(session).scope
    const soul = env.commands.find(c => c.name === 'soul')
    const run = rawInput => soul.handler({ agent, rawInput, signal: new AbortController().signal })

    // `/soul` status
    const st = await run('')
    assert.equal(st.kind, 'success')
    assert.match(st.text, /## dsh-soul Status \(evolve\)/)
    assert.match(st.text, /feat\/auth-v3/)

    // `/soul add` with --pin --glob --branch
    const added = await run('add Always validate JWT issuer --pin --glob src/auth/** --branch')
    assert.equal(added.kind, 'success')
    const idMatch = added.text.match(/`([^`]+)`/)
    assert.ok(idMatch)
    const nodeId = idMatch[1]
    assert.equal(handle.store.nodeRow(nodeId).branch, 'feat/auth-v3')
    assert.equal(handle.store.nodeRow(nodeId).paths_glob, 'src/auth/**')
    assert.equal(handle.store.nodeRow(nodeId).pin, 1)

    // `/soul edit`, `/soul unpin`, `/soul pin`, `/soul promote`
    assert.equal((await run(`edit ${nodeId} Always validate JWT issuer and audience`)).kind, 'success')
    assert.match(handle.store.nodeRow(nodeId).claim, /audience/)
    assert.equal((await run(`unpin ${nodeId}`)).kind, 'success')
    assert.equal(handle.store.nodeRow(nodeId).pin, 0)
    assert.equal((await run(`pin ${nodeId}`)).kind, 'success')
    assert.equal(handle.store.nodeRow(nodeId).pin, 1)
    assert.equal((await run(`promote ${nodeId}`)).kind, 'success')
    assert.equal(handle.store.nodeRow(nodeId).branch, '*')

    // `/soul recall`
    const rec = await run('recall JWT issuer')
    assert.equal(rec.kind, 'success')
    assert.match(rec.text, new RegExp(nodeId))

    // `/soul forget` -> tombstone created; `/soul restore` -> node active & tombstone removed
    const forgot = await run(`forget ${nodeId} deprecated_rule`)
    assert.equal(forgot.kind, 'success')
    assert.equal(handle.store.nodeRow(nodeId).state, 'tombstoned')
    assert.ok(handle.store.matchesTombstone(scope, 'Always validate JWT issuer and audience'))

    const restored = await run(`restore ${nodeId}`)
    assert.equal(restored.kind, 'success')
    assert.equal(handle.store.nodeRow(nodeId).state, 'active')
    assert.equal(handle.store.matchesTombstone(scope, 'Always validate JWT issuer and audience'), null)
    await run(`pin ${nodeId}`)

    // External mirror sync keeps repo git status 100% clean!
    const synced = await run('sync')
    assert.equal(synced.kind, 'success')
    const extPath = defaultMirrorPath(fakeDshHome, 'cli-test', scope)
    assert.equal(existsSync(extPath), true, 'external MEMORY.md created under DSH_HOME')
    assert.equal(git('status', '--porcelain'), '', 'external mirror does not pollute repo git status')

    // `/soul dream --dry-run` and `/soul dream`
    const dreamDry = await run('dream --dry-run')
    assert.equal(dreamDry.kind, 'success')
    assert.match(dreamDry.text, /Auto-Dream.*dry-run/)
    const dreamReal = await run('dream')
    assert.equal(dreamReal.kind, 'success')
    assert.match(dreamReal.text, /Merged duplicates:/)

    // `/soul init --repo` creates opt-in `.dsh-soul/MEMORY.md`
    const initRepo = await run('init --repo')
    assert.equal(initRepo.kind, 'success')
    assert.equal(existsSync(repoMirrorPath(dir)), true)

    // `/soul export-agents --dry-run` and real export
    const expDry = await run('export-agents --dry-run')
    assert.equal(expDry.kind, 'success')
    assert.equal(existsSync(join(dir, 'AGENTS.md')), false)
    const expReal = await run('export-agents')
    assert.equal(expReal.kind, 'success')
    const agentsMd = readFileSync(join(dir, 'AGENTS.md'), 'utf8')
    assert.match(agentsMd, /<!-- dsh-soul:begin -->/)
    assert.match(agentsMd, /Always validate JWT issuer and audience/)

    // `/soul doctor` & `/soul doctor --reindex`
    const doc = await run('doctor --reindex')
    assert.equal(doc.kind, 'success')
    assert.match(doc.text, /## dsh-soul Doctor/)
    assert.match(doc.text, /SQLite Integrity: ok/)
    assert.match(doc.text, /Rebuilt FTS5 indexes/)

    // `/soul evolve diff` renders human-readable Markdown + ACE bullet delta
    const baseFiles = readDefaults()
    const rev1 = handle.store.putRev(scope, baseFiles, { state: 'stable', reason: 'seed' })
    const nextFiles = { ...baseFiles, 'tools.md': `${baseFiles['tools.md'].trimEnd()}\n<!-- B:a1b2 --> - [phase:verify] Check exit codes before retrying.\n` }
    handle.store.putRev(scope, nextFiles, { parent: rev1, state: 'shadow', reason: 'ace-delta' })
    const evDiff = await run('evolve diff')
    assert.equal(evDiff.kind, 'success')
    assert.match(evDiff.text, /## Evolution Diff:/)
    assert.match(evDiff.text, /ADD_BULLET \[a1b2\]/)

    // `/soul evolve reopen <lessonId>`
    const lesson = handle.store.recordLesson({ scope, kind: 'tool_error', taskKey: 'k-reopen', task: 'fix tests', summary: 'retry loop' })
    handle.store.settleLesson(lesson.id, { state: 'rejected' })
    handle.store.settleLesson(lesson.id, { state: 'rejected' })
    assert.equal(handle.store.lesson(lesson.id).state, 'retired')
    const reopened = await run(`evolve reopen ${lesson.id} new_commit`)
    assert.equal(reopened.kind, 'success')
    assert.equal(handle.store.lesson(lesson.id).state, 'observed')
  } finally {
    await handle.stop()
  }
})

test('7. Turn boundary: branch/sha capture, async touched-file staleness, kind-guarded MemRL rewards, telemetry & errorRing', async t => {
  const { dir } = makeTempGitRepo(t, 'soul-v3-turn-')
  const env = createFakeContext()
  const handle = apply(env.ctx, { profile: 'tui', database: ':memory:', injectHarness: false })
  try {
    const telemetry = env.provided.get('dshSoulTelemetry')
    assert.ok(telemetry)
    assert.equal(telemetry.version, 1)
    const receivedSnaps = []
    const unsub = telemetry.subscribe(s => receivedSnaps.push(s))

    const session = { id: 'sess-turn', header: { cwd: dir } }
    const agent = { session }
    const scope = gitContext(session).scope

    // Seed factual decisions (one on an untouched file, one on app.js), 1 procedural rule, and 1 artifact.
    handle.store.recordNodes(scope, {
      nodes: [
        { id: 'fact-clean', kind: 'decision', claim: 'config.js uses strict ESM imports', branch: '*', q_value: 0.6 },
        { id: 'fact-1', kind: 'decision', claim: 'app.js exports VERSION constant', anchor: 'file:app.js', branch: '*', q_value: 0.6 },
        { id: 'proc-1', kind: 'procedural', claim: 'app.js retry build without cleaning', branch: '*', q_value: 0.6 },
        { id: 'art-1', kind: 'artifact', claim: 'app.js 已写入', anchor: 'file:app.js', hash: 'stale-old-hash', branch: '*' },
      ],
    })

    await env.dispatchPreStep(agent, [userMsg('修复 app.js 的构建错误')])
    const recallTool = env.tools.find(tool => tool.name === 'soul_recall')
    await recallTool.execute({ query: 'app.js' }, { agent })
    await recallTool.execute({ query: 'config.js' }, { agent })

    // Modify app.js on disk so async verifyTouchedFiles marks art-1 stale!
    writeFileSync(join(dir, 'app.js'), 'export const VERSION = 2\n')

    // Simulate reading app.js (touched file) + 2 failing Bash tool retries in the same turn.
    env.dispatchSessionEvent(session, {
      seq: 1,
      type: 'assistant/message',
      data: { message: { content: [{ type: 'tool-call', id: 'c0', name: 'read_file', arguments: JSON.stringify({ path: 'app.js' }) }] } },
    })
    env.dispatchSessionEvent(session, { seq: 2, type: 'tool/result', data: { message: { toolCallId: 'c0', isError: false, content: [{ type: 'text', text: 'export const VERSION = 2' }] } } })
    env.dispatchSessionEvent(session, { seq: 3, type: 'tool/call', data: { callId: 'c1', name: 'Bash', arguments: JSON.stringify({ cmd: 'npm test' }) } })
    env.dispatchSessionEvent(session, { seq: 4, type: 'tool/result', data: { message: { toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'err 1' }] } } })
    env.dispatchSessionEvent(session, { seq: 5, type: 'tool/call', data: { callId: 'c2', name: 'Bash', arguments: JSON.stringify({ cmd: 'npm test' }) } })
    env.dispatchSessionEvent(session, { seq: 6, type: 'tool/result', data: { message: { toolCallId: 'c2', isError: true, content: [{ type: 'text', text: 'err 2' }] } } })
    env.dispatchSessionEvent(session, { seq: 7, type: 'turn/end', data: {} })

    // Wait briefly for async verifyTouchedFiles background promise.
    await new Promise(r => setTimeout(r, 30))

    assert.equal(handle.store.nodeRow('fact-clean').q_value, 0.6, 'factual decision on untouched file keeps exact Q=0.6 during tool retry loop')
    assert.equal(handle.store.nodeRow('fact-clean').harmful, 0, 'factual decision NEVER penalized by tool retry loop')
    assert.equal(handle.store.nodeRow('fact-1').harmful, 0, 'factual decision on modified file is NOT blamed for tool retry loop')
    assert.equal(handle.store.nodeRow('fact-1').stale_check, 1, 'async verifyTouchedFiles flagged decision referencing modified app.js')
    assert.ok(handle.store.nodeRow('proc-1').q_value < 0.6 && handle.store.nodeRow('proc-1').harmful >= 1, 'procedural rule penalized by tool retry loop')
    assert.equal(handle.store.nodeRow('art-1').state, 'stale', 'async verifyTouchedFiles marked changed artifact stale')

    // Telemetry emitted soul/status in non-headless profile (`tui`).
    assert.ok(receivedSnaps.length >= 1)
    assert.ok(env.emitted.some(e => e.event === 'soul/status' && e.payload.cacheFrozen === true))
    unsub()

    // Error ring captures errors cleanly and surfaces them in `/soul doctor` (bounded to 50).
    const origPrepare = handle.store.db.prepare.bind(handle.store.db)
    const badSub = telemetry.subscribe(() => { throw new Error('telemetry_boom') })
    await recallTool.execute({ query: 'app.js' }, { agent })
    await recallTool.execute({ query: 'config.js' }, { agent })
    badSub()
    assert.ok(handle.errorRing.some(e => e.where === 'telemetry_subscriber' && e.message.includes('telemetry_boom')))
    const soul = env.commands.find(c => c.name === 'soul')
    const doc = await soul.handler({ agent, rawInput: 'doctor', signal: new AbortController().signal })
    assert.match(doc.text, /telemetry_boom/)
    assert.equal(typeof origPrepare, 'function')

    env.dispatchEvent('agent/disposed', { agent })
  } finally {
    await handle.stop()
  }

  // Headless / ACP profiles MUST NOT emit `soul/status` events.
  for (const profile of ['headless', 'acp']) {
    const hEnv = createFakeContext()
    const h = apply(hEnv.ctx, { profile, database: ':memory:', injectHarness: false })
    try {
      const session = { id: `sess-${profile}`, header: { cwd: dir } }
      const agent = { session }
      await hEnv.dispatchPreStep(agent, [userMsg('必须保持输出稳定')])
      hEnv.dispatchSessionEvent(session, { type: 'turn/end', data: {} })
      assert.equal(hEnv.emitted.filter(e => e.event === 'soul/status').length, 0, `${profile} profile suppresses soul/status emit`)
      assert.ok(hEnv.provided.get('dshSoulTelemetry')?.snapshot(session.id), 'Cordis snapshot service still works')
    } finally {
      await h.stop()
    }
  }
})

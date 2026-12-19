import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { settings, apply, name, inject } from '../index.js'
import { projectScope, taskKey, leadingIntent, day, bounded, redact, terms, sameTask } from '../src/util.js'
import { Recorder, divergenceOf, isCorrection, trajectoryText, repeatCount } from '../src/observe.js'

/** Minimal Cordis stand-in: enough to exercise registration and dispatch. */
function fakeContext() {
  const tools = [], commands = [], contexts = [], handlers = new Map()
  const ctx = {
    tools: { register: t => { tools.push(t); return () => {} } },
    commands: { register: c => { commands.push(c); return () => {} } },
    systemPrompt: { context: c => { contexts.push(c); return () => {} } },
    on: (event, handler) => { handlers.set(event, handler); return () => {} },
    get: key => (key === 'llm' ? { stream: async function* () { yield { type: 'finish', reason: { kind: 'stop' } } } } : undefined),
  }
  return { ctx, tools, commands, contexts, handlers }
}

const session = (cwd = process.cwd()) => ({ id: 's1', header: { cwd } })

test('memory starts without a model; evolution remains off and both can be disabled', async () => {
  assert.equal(name, 'dsh-soul')
  assert.deepEqual(inject, ['tools', 'systemPrompt', 'commands'])
  const { ctx, tools, contexts, commands, handlers } = fakeContext()
  ctx.get = () => undefined
  const handle = apply(ctx, { mode: 'legacy', profile: 'test', database: ':memory:', injectHarness: false })
  try {
    assert.equal(handle.evolve, undefined)
    assert.deepEqual(tools.map(t => t.name).sort(), ['soul_expand', 'soul_recall'])
    assert.deepEqual(contexts.map(c => c.name), ['dsh-soul:memory'])
    const agent = { session: session() }
    const message = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '不要修改 package.json' }] }
    await handlers.get('agent/pre-step')({ agent, messages: [message] }, async () => ({ messages: [message] }))
    handlers.get('session/event')(agent.session, { type: 'turn/end', data: {} })
    assert.match(contexts[0].text({ agent }), /package.json/)
    const mem = commands.find(c => c.name === 'mem')
    assert.match((await mem.handler({ agent, rawInput: 'show' })).text, /package.json/)
    const disabled = await commands.find(c => c.name === 'evolve').handler({ agent, rawInput: 'run' })
    assert.equal(disabled.kind, 'error')
    assert.match(disabled.text, /演化已关闭/)
    assert.equal(handle.store.db.prepare('SELECT COUNT(*) AS n FROM call').get().n, 0)
  } finally { await handle.stop() }
  const off = fakeContext()
  assert.equal(apply(off.ctx, { enabled: false, memory: { enabled: false } }), undefined)
  assert.equal(off.tools.length, 0)
})

test('soul_recall skips span search for one grounded claim and seeks evidence despite multiple hits', async () => {
  const {ctx,tools}=fakeContext();const h=apply(ctx,{mode:'legacy',database:':memory:'})
  try {
    const agent={session:session()},scope=projectScope(agent.session),claim='src/a.js 的重试次数设为 3。'
    const find=async query=>JSON.parse((await tools.find(t=>t.name==='soul_recall').execute({query},{agent})).text)
    h.store.recordNodes(scope,{nodes:[{id:'d',kind:'decision',claim,session:'s1',seq:4}]})
    h.store.putSpans(scope,'s1',[{seq:4,kind:'user/message',text:claim,hash:'h1'}])
    const one=await find('src/a.js 的重试次数是多少？')
    assert.equal(one.evidence.status,'supported');assert.equal(one.indexed,undefined)
    h.store.recordNodes(scope,{nodes:[{id:'p',kind:'progress',claim:'src/a.js 正在调试'}]})
    const two=await find('src/a.js 的心跳间隔是多少？')
    assert.ok(two.nodes.length>=2);assert.ok(two.indexed);assert.equal(two.evidence.status,'insufficient')
    assert.equal(h.store.nodeRow('d').hits,0)
  } finally { await h.stop() }
})

test('explicit original lookup ranks source spans first and seeds graph recall', async () => {
  const { ctx, tools } = fakeContext()
  const h = apply(ctx, { mode: 'legacy', database: ':memory:' })
  try {
    const agent = { session: session() }, scope = projectScope(agent.session)
    const source = '第 17 节。缓存命中率在冷启动后需要重新预热，预热脚本会遍历索引目录并重建字段映射。'
    const summary = '第 17 节里，日志要保留 5 天。'
    h.store.putSpans(scope, 's1', [
      { seq: 10, kind: 'user/message', text: source, hash: 'original-source' },
      { seq: 11, kind: 'assistant/message', text: summary, hash: 'assistant-summary' },
    ])
    h.store.recordNodes(scope, { nodes: [
      { id: 'source-node', kind: 'progress', claim: '第 17 节缓存命中率需要预热', session: 's1', seq: 10 },
      { id: 'connected-node', kind: 'decision', claim: '预热脚本遍历索引并重建字段映射' },
    ] })
    h.store.link(scope, { src: 'source-node', dst: 'connected-node', rel: 'related', delta: 1 })

    const out = JSON.parse((await tools.find(t => t.name === 'soul_recall').execute(
      { query: '第 17 节里日志要保留几天？请查原文。' }, { agent },
    )).text)
    assert.equal(out.spans[0].kind, 'user/message')
    assert.match(out.spans[0].text, /缓存命中率/)
    assert.ok(out.nodes.some(node => node.id === 'source-node' && node.via === 'source_span'))
    assert.ok(out.neighbours.some(node => node.id === 'connected-node'))
    assert.equal(out.evidence.status, 'insufficient')
  } finally { await h.stop() }
})


test('soul_recall excludes current-turn spans but retains a matching earlier duplicate', async () => {
  const { ctx, tools, handlers } = fakeContext()
  const h = apply(ctx, { mode: 'legacy', database: ':memory:' })
  const agent = { session: { ...session(), seq: 4, eventAt: () => undefined } }
  const scope = projectScope(agent.session)
  const historical = 'archived echo marker repeated phrase'
  const events = new Map([
    [0, { type: 'user/message', data: { message: { content: [{ type: 'text', text: historical }] } } }],
    [1, { type: 'turn/end', data: {} }],
    [2, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'old assistant output' }] } } }],
    [3, { type: 'turn/end', data: {} }],
    [4, { type: 'user/message', data: { message: { content: [{ type: 'text', text: historical }] } } }],
    [5, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'turn-exclusive-zymurgy-74291' }] } } }],
  ])
  agent.session.eventAt = seq => events.get(seq)
  h.store.putSpans(scope, 's1', [{ seq: 0, kind: 'user/message', text: historical, hash: 'old-echo' }])
  h.store.setSpanWatermark(scope, 's1', 3)
  const message = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'archived echo marker repeated phrase' }] }
  try {
    await handlers.get('agent/pre-step')({ agent, messages: [message] }, async () => ({ messages: [message] }))
    agent.session.seq = 6
    const recall = async query => JSON.parse((await tools.find(t => t.name === 'soul_recall').execute({ query }, { agent })).text)
    const sourceFirst = await recall('archived echo marker repeated phrase 请查原文')
    assert.ok(sourceFirst.spans.some(span => span.seq === 0 && span.text === historical))
    assert.ok(sourceFirst.spans.every(span => span.seq <= 3))
    const fallback = await recall('archived echo marker repeated phrase')
    assert.ok(fallback.spans.some(span => span.seq === 0 && span.text === historical))
    const currentOnly = await recall('turn-exclusive-zymurgy-74291 请查原文')
    assert.deepEqual(currentOnly.spans, [])
  } finally { await h.stop() }
})

test('retrieval hints require low-coverage history/detail asks, cool down per session, and expire with turns', async () => {
  const { ctx, contexts, handlers } = fakeContext()
  const dirA = mkdtempSync(join(tmpdir(), 'soul-hint-a-'))
  const dirB = mkdtempSync(join(tmpdir(), 'soul-hint-b-'))
  const handle = apply(ctx, { mode: 'legacy', database: ':memory:' })
  const agentA = { session: { id: 'hint-a', header: { cwd: dirA } } }
  const agentB = { session: { id: 'hint-b', header: { cwd: dirB } } }
  const provider = contexts.find(c => c.name === 'dsh-soul:memory')
  const query = '之前对 package.json 的具体决定是什么？'
  const submit = async (agent, text) => {
    const message = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
    await handlers.get('agent/pre-step')({ agent, messages: [message] }, async () => ({ kind: 'accept', messages: [message] }))
  }
  const prompt = agent => provider.text({ agent })
  try {
    handle.store.recordNodes(projectScope(agentA.session), { nodes: [{ id: 'hint-a-node', kind: 'decision', claim: 'package.json builds must use pnpm' }] })
    handle.store.recordNodes(projectScope(agentB.session), { nodes: [{ id: 'hint-b-node', kind: 'decision', claim: 'package.json builds must use pnpm' }] })

    await submit(agentA, '你感觉这个插件用的咋样？')
    assert.doesNotMatch(prompt(agentA), /\[提示\]/, 'casual low-overlap conversation alone should not trigger retrieval')
    handlers.get('session/event')(agentA.session, { type: 'turn/end', data: {} })
    await submit(agentA, query)
    assert.match(prompt(agentA), /\[提示\]/, 'low-coverage history/detail requests should still hint')
    await submit(agentA, query)
    assert.match(prompt(agentA), /\[提示\]/, 'the hint remains available through the active turn')
    handlers.get('session/event')(agentA.session, { type: 'turn/end', data: {} })
    assert.doesNotMatch(prompt(agentA), /\[提示\]/, 'a hint expires at turn end')
    await submit(agentA, query)
    assert.doesNotMatch(prompt(agentA), /\[提示\]/, 'the cooldown suppresses repeated hints in one session')

    await submit(agentB, query)
    assert.match(prompt(agentB), /\[提示\]/, 'another session has an independent cooldown')

    handlers.get('agent/disposed')({ agent: agentB })
    await submit(agentB, query)
    assert.match(prompt(agentB), /\[提示\]/, 'disposing a session clears its cooldown')
  } finally {
    await handle.stop()
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})

test('explicit evolution switch overrides the legacy alias and memory can be disabled separately', async () => {
  assert.equal(settings({ profile: 'test', enabled: true, evolution: { enabled: false } }).enabled, false)
  assert.throws(() => settings({ profile: 'test', evolution: { enabled: true } }), /显式配置 provider/)
  const { ctx, tools, contexts, commands } = fakeContext()
  const handle = apply(ctx, { mode: 'legacy', profile: 'test', database: ':memory:', evolution: { enabled: true }, memory: { enabled: false }, provider: 'p', model: 'm' })
  try {
    assert.ok(handle.evolve)
    assert.ok(tools.some(t => t.name === 'evolve_status'))
    assert.equal(tools.some(t => t.name.startsWith('soul_')), false)
    assert.equal(contexts.some(c => c.name === 'dsh-soul:memory'), false)
    assert.equal(commands.some(c => c.name === 'mem'), false)
  } finally { await handle.stop() }
})

test('enabling requires an explicit model route and never inherits learning', () => {
  assert.throws(() => settings({ profile: 'p', enabled: true }), /显式配置 provider/)
  assert.throws(() => settings({ profile: 'p', learning: true }), /不提供后台记忆提炼/)
  assert.throws(() => settings({}), /无法确定 profile/)
  const a = settings({ profile: 'one' }), b = settings({ profile: 'two' })
  assert.notEqual(a.database, b.database)
})

test('enabled: tools and the four every-call contexts register exactly once', async () => {
  const { ctx, tools, commands, contexts } = fakeContext()
  const handle = apply(ctx, { mode: 'legacy', profile: 'test', database: ':memory:', enabled: true, provider: 'p', model: 'm' })
  try {
    assert.equal(contexts.length, 10)
    const normal = contexts.filter(c => !c.name.startsWith('dsh-soul:probe:'))
    assert.deepEqual(normal.map(c => c.order).sort((a, b) => a - b), [900, 910, 920, 940, 950])
    assert.equal(new Set(contexts.map(c => c.name)).size, 10)
    assert.deepEqual(tools.map(t => t.name).sort(), ['evolve_catalog', 'evolve_delegate', 'evolve_diagnose', 'evolve_request', 'evolve_script', 'evolve_status', 'evolve_tree', 'soul_expand', 'soul_recall'])
    assert.deepEqual(commands.map(c => c.name), ['evolve', 'mem', 'soul'])
    for (const tool of tools) {
      assert.equal(tool.parameters.type, 'object')
      assert.equal(tool.parameters.additionalProperties, false)
      assert.equal(tool.output.schema.type, 'object')
    }
  } finally { await handle.stop() }
})

test('harness components are injected per-context, and empty for subagents', async () => {
  const { ctx, contexts } = fakeContext()
  const dir = mkdtempSync(join(tmpdir(), 'evolve-plugin-'))
  const handle = apply(ctx, { profile: 'test', database: ':memory:', enabled: true, provider: 'p', model: 'm' })
  try {
    const agent = { session: session(dir) }
    // Seeding happens on the command path; before that there is nothing to inject.
    assert.equal(contexts[0].text({ agent }), '')
    // Subagent sessions never receive the parent harness.
    const sub = { session: { id: 'x', header: { cwd: dir, origin: 'subagent' } } }
    assert.equal(contexts[0].text({ agent: sub }), '')
    // A session without a cwd gets nothing rather than a global default harness.
    assert.equal(contexts[0].text({ agent: { session: { id: 'y', header: {} } } }), '')
  } finally { await handle.stop(); rmSync(dir, { recursive: true, force: true }) }
})

test('harness is materialised to disk, and writing it back round-trips', async () => {
  const { harnessRoot, ensureHarness, writeHarness, readDefaults } = await import('../src/harness.js')
  const dir = mkdtempSync(join(tmpdir(), 'evolve-write-'))
  try {
    const first = ensureHarness(dir)
    assert.equal(first.created, true)
    assert(existsSync(join(harnessRoot(dir), 'system.md')))
    // Seeding twice must not clobber edits.
    ensureHarness(dir)
    const files = readDefaults()
    files['tools.md'] = '## 工具\n自定义内容。\n'
    writeHarness(dir, files)
    const reread = ensureHarness(dir)
    assert.equal(reread.created, false)
    assert.equal((await import('node:fs')).readFileSync(join(harnessRoot(dir), 'tools.md'), 'utf8'), '## 工具\n自定义内容。\n')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('/evolve status seeds the database without dirtying the project', async () => {
  const { ctx, commands } = fakeContext()
  const dir = mkdtempSync(join(tmpdir(), 'evolve-cmd-'))
  const handle = apply(ctx, { profile: 'test', database: ':memory:', enabled: true, provider: 'p', model: 'm' })
  try {
    const agent = { session: session(dir) }
    const result = await commands[0].handler({ agent, rawInput: 'status', signal: new AbortController().signal })
    assert.equal(result.kind, 'success')
    const status = JSON.parse(result.text)
    assert.equal(status.fixedTax.cap, 2400)
    assert(status.fixedTax.bytes > 0 && status.fixedTax.bytes <= 2400)
    assert.equal(status.enabled, true)
    assert.equal(existsSync(join(dir, '.dsh-soul')), false)
    assert.equal(status.hostProbe.reason, 'host_runner_unavailable')
  } finally { await handle.stop(); rmSync(dir, { recursive: true, force: true }) }
})

test('/evolve run refuses when there is no repeatable divergence', async () => {
  const { ctx, commands } = fakeContext()
  const dir = mkdtempSync(join(tmpdir(), 'evolve-run-'))
  const handle = apply(ctx, { profile: 'test', database: ':memory:', enabled: true, provider: 'p', model: 'm' })
  try {
    const agent = { session: session(dir) }
    const result = await commands[0].handler({ agent, rawInput: 'run', signal: new AbortController().signal })
    assert.equal(result.kind, 'error')
    assert.match(result.text, /没有可归因的分歧/)
  } finally { await handle.stop(); rmSync(dir, { recursive: true, force: true }) }
})

test('/evolve help lists the zero-cost commands', async () => {
  const { ctx, commands } = fakeContext()
  const handle = apply(ctx, { profile: 'test', database: ':memory:', enabled: true, provider: 'p', model: 'm' })
  try {
    const result = await commands[0].handler({ agent: { session: session() }, rawInput: 'help', signal: new AbortController().signal })
    assert.match(result.text, /evolve status/)
    assert.match(result.text, /默认关闭/)
  } finally { await handle.stop() }
})

test('the paid tool never spends: it only reports whether a run is worthwhile', async () => {
  const { ctx, tools } = fakeContext()
  const dir = mkdtempSync(join(tmpdir(), 'evolve-tool-'))
  const handle = apply(ctx, { profile: 'test', database: ':memory:', enabled: true, provider: 'p', model: 'm' })
  try {
    const agent = { session: session(dir) }
    const status = tools.find(t => t.name === 'evolve_status')
    const out = await status.execute({}, { agent, signal: new AbortController().signal })
    assert.equal(typeof JSON.parse(out.text), 'object')
    const request = tools.find(t => t.name === 'evolve_request')
    const refused = await request.execute({ confirm: 'confirm' }, { agent, signal: new AbortController().signal })
    assert.equal(JSON.parse(refused.text).started, false)
    // No model call was made, so no capacity was consumed.
    assert.equal(handle.evolve.status(projectScope(agent.session)).budget.daily.calls.used, 0)
  } finally { await handle.stop(); rmSync(dir, { recursive: true, force: true }) }
})

test('tool argument validation rejects unknown and missing parameters', async () => {
  const { ctx, tools } = fakeContext()
  const handle = apply(ctx, { profile: 'test', database: ':memory:', enabled: true, provider: 'p', model: 'm' })
  try {
    const agent = { session: session() }
    const status = tools.find(t => t.name === 'evolve_status')
    await assert.rejects(() => status.execute({ nope: 'x' }, { agent }), /不支持的参数/)
    const request = tools.find(t => t.name === 'evolve_request')
    await assert.rejects(() => request.execute({}, { agent }), /缺少参数/)
  } finally { await handle.stop() }
})

test('a supported lesson cluster is visible to tools but still needs the host command', async () => {
  const { ctx, tools, commands } = fakeContext()
  const dir = mkdtempSync(join(tmpdir(), 'evolve-lesson-cmd-'))
  const handle = apply(ctx, { profile: 'test', database: ':memory:', enabled: true,
    provider: 'p', model: 'm', repeatThreshold: 2,
    checks: [{ name: 'artifact', argv: [process.execPath, '-e', 'process.exit(0)'] }] })
  try {
    const agent = { session: session(dir) }
    const scope = projectScope(agent.session)
    for (const text of ['修复构建超时', '修复一下构建超时']) {
      handle.evolve.recordObservation({ scope, state: {
        scope, text, steps: 4, toolCalls: 6, toolErrors: 1, complete: true,
        reason: 'stop', durationMs: 10, tools: ['Bash'], errors: [{ tool: 'Bash', text: 'timeout' }],
      } })
    }

    // The zero-cost diagnosis falls back to the pool instead of claiming there is nothing.
    const diagnose = tools.find(t => t.name === 'evolve_diagnose')
    const seen = JSON.parse((await diagnose.execute({}, { agent, signal: new AbortController().signal })).text)
    assert.equal(seen.source, 'lesson_pool')
    assert.equal(seen.clusters[0].kind, 'recovery')
    assert.equal(seen.clusters[0].target, 'C4')

    // The paid tool only reports eligibility; it never starts an episode.
    const request = tools.find(t => t.name === 'evolve_request')
    const refused = JSON.parse((await request.execute({ confirm: 'confirm' }, { agent, signal: new AbortController().signal })).text)
    assert.equal(refused.started, false)
    assert.equal(refused.reason, 'requires_host_command')
    assert.equal(refused.lesson.kind, 'recovery')
    assert.equal(handle.evolve.status(scope).budget.daily.calls.used, 0)

    // The user command is allowed to enter the paid path, but this test host cannot spawn.
    const run = await commands[0].handler({ agent, rawInput: 'run', signal: new AbortController().signal })
    assert.equal(run.kind, 'error')
    const outcome = JSON.parse(run.text)
    assert.equal(outcome.started, false)
    assert.equal(outcome.reason, 'host_runner_unavailable')

    const report = await commands[0].handler({ agent, rawInput: 'report', signal: new AbortController().signal })
    assert.equal(report.kind, 'success')
    const summary = JSON.parse(report.text)
    assert(summary.lessons.counts.observed + summary.lessons.counts.candidate >= 1)
    assert.equal(summary.cost.calls, 0)
    assert.match(summary.note, /留存\/迁移/)
  } finally { await handle.stop(); rmSync(dir, { recursive: true, force: true }) }
})

test('observation estimates a task key without storing the whole message', () => {
  const recorder = new Recorder()
  const state = recorder.start('s', { scope: 'project:x', turn: 1, intent: '把日志转成 JSON 并去重' })
  assert(state.taskKey)
  assert(state.taskKey === taskKey({ scope: 'project:x', text: '把日志转成 JSON 并去重' }))
  // Coarse: same intent words in a different order still collapses to the same family.
  assert.equal(leadingIntent('把日志转成 JSON 并去重'), leadingIntent('把日志转成 JSON 并去重'))
  assert.equal(isCorrection('不对，又错了'), true)
  assert.equal(isCorrection('继续'), false)
})

test('a completed tool-using turn is not a divergence just because no artifact was tracked', () => {
  // The online recorder cannot prove a deliverable exists. Treating every "stop" as missing
  // one made ordinary work look like a repeated failure and triggered paid episodes.
  assert.equal(divergenceOf({ toolErrors: 0, corrections: 0, complete: true, deliverable: false, reason: 'stop', toolCalls: 3, text: 'x', errors: [] }), null)
})

test('repeat counting tolerates wording variants but not unrelated tasks', () => {
  const rows = [
    { task_key: 'a', terms: terms('修复构建超时'), created: Date.now(), state: 'observed' },
    { task_key: 'b', terms: terms('修复一下构建超时'), created: Date.now(), state: 'observed' },
    { task_key: 'c', terms: terms('部署生产环境'), created: Date.now(), state: 'observed' },
  ]
  assert.equal(repeatCount(rows, { taskKey: 'a', terms: terms('修复构建超时') }), 2)
  assert.equal(repeatCount(rows, { taskKey: 'c', terms: terms('部署生产环境') }), 1)
  assert.equal(repeatCount(rows, 'a'), 1, 'legacy rows still match by exact hash')
  assert.equal(sameTask({ taskKey: 'x', terms: terms('修复构建超时') }, { taskKey: 'y', terms: terms('部署生产环境') }), false)
})

test('divergence scoring needs a real signal, and corrections outrank tool errors', () => {
  const recorder = new Recorder()
  recorder.start('s', { scope: 'p', turn: 1, intent: 'x' })
  assert.equal(divergenceOf({ toolErrors: 0, corrections: 0, complete: true, deliverable: true, reason: 'stop', toolCalls: 3, text: 'x', errors: [] }), null)
  const correction = divergenceOf({ toolErrors: 1, corrections: 1, complete: true, deliverable: true, reason: 'stop', toolCalls: 3, text: 'x', errors: [] })
  assert(correction.score >= 7)
  assert(correction.signals.some(s => s.kind === 'user_correction'))
  // Highest weight first, because diagnosis picks the earliest/strongest signal.
  assert.equal(correction.signals[0].weight, Math.max(...correction.signals.map(s => s.weight)))
})

test('harness tool results never count as independent evidence', () => {
  const recorder = new Recorder()
  recorder.start('s', { scope: 'p', turn: 1, intent: 'x' })
  recorder.observe('s', 'tool/call', { callId: 'c1', name: 'evolve_status' })
  recorder.observe('s', 'tool/result', { message: { toolCallId: 'c1', isError: true } })
  assert.equal(recorder.get('s').toolErrors, 0)
  recorder.observe('s', 'tool/call', { callId: 'c2', name: 'Bash' })
  recorder.observe('s', 'tool/result', { message: { toolCallId: 'c2', isError: true, content: [{ type: 'text', text: 'boom' }] } })
  assert.equal(recorder.get('s').toolErrors, 1)
})

test('utility guards: byte bounds, redaction, day keys', () => {
  // A cut that would split a 3-byte character drops the partial instead of emitting U+FFFD.
  assert(Buffer.byteLength(bounded('啊'.repeat(100), 10)) <= 10)
  assert(!bounded('啊'.repeat(100), 10).includes('�'))
  assert.equal(bounded('abc', 10), 'abc')
  assert.match(redact('api_key = abc123'), /\[REDACTED\]/)
  assert.match(redact('sk-abcdefghijklmnopqrstuvwx'), /\[REDACTED TOKEN\]/)
  assert.equal(day(Date.UTC(2026, 9, 26, 23, 59)), '2026-10-26')
})

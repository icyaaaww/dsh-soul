import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { loadDshHost } from './dsh-host-helper.mjs'
const entry = await import(process.env.DSH_SOUL_TEST_COMPACTION_ENTRY ?? new URL('../compaction.js', import.meta.url).href)

/**
 * Real-host compaction test.
 *
 * Boots the actual DSH runtime and its module resolution, mounts the public compaction
 * entry, and compacts a real session. No constructor injection bypasses the entry.
 * Skipped unless DSH_TEST_PACKAGE points at an installed `@deepseek-ai/dsh/package.json`.
 */

const manifest = process.env.DSH_TEST_PACKAGE
const unsupported = manifest && JSON.parse(readFileSync(manifest, 'utf8')).version === '0.2.0-rc.2'

test('real DSH: graph compaction condenses a live session without a model call', { skip: !manifest ? 'DSH_TEST_PACKAGE not set' : unsupported ? '0.2.0 is outside engines.dsh; rejection is tested in host.test.mjs' : false, timeout: 120000 }, async () => {
  const host = await loadDshHost(manifest)
  const { load, version } = host

  const { Context } = await load('cordis')
  const { AgentRegistry } = await load('dsh-agent')
  const { SystemPrompt } = await load('dsh-system-prompt')
  const { LlmRuntime, LlmAdapter, createUserMessage } = await load('dsh-llm')
  const { TokenMeter } = await load('dsh-token-meter')
  const { PluginPackages, createRuntimeResolution } = await load('dsh-app-boot')

  const dir = mkdtempSync(join(tmpdir(), 'soul-compact-host-'))
  const ctx = new Context()
  await host.mount(ctx, PluginPackages, { resolution: await createRuntimeResolution({ installAnchor: resolve(manifest), home: dir }) })
  await host.mountSessionCore(ctx)
  await host.mount(ctx, SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false })
  if (host.isV030) await host.mountTools(ctx)
  await host.mount(ctx, LlmRuntime)
  await host.mount(ctx, TokenMeter)
  await host.mount(ctx, AgentRegistry)
  const agents = ctx.get('agents')
  await host.mountAgentLoop(ctx, { maxParallelToolCalls: 1 })
  await host.settle()

  const llm = ctx.get('llm')
  const requests = []
  class LocalAdapter extends LlmAdapter {
    async *stream(options) {
      requests.push(options)
      const turn = requests.length
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: turn === 1 ? '决定用 anchor 而不是摘要，因为摘要会丢掉约束' : `第 ${turn} 步：继续检查输出。` }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 20 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  const adapter = new LocalAdapter()
  llm.registerAdapter(['local-test'], adapter)

  const fiber = ctx.plugin(entry, { thresholdRatio: 0.8, headroomTokens: 0, maxTokens: 64, auto: false })
  await fiber.await()
  assert.equal(fiber.state, 2, 'public compaction entry did not activate: ' + String(fiber._error?.stack))
  const engine = ctx.compaction
  assert.equal(typeof engine?.compactNow, 'function')

  const parent = await agents.create({
    sessionId: 'compact-host', meta: { cwd: dir },
    agentOptions: { provider: 'local-test', model: 'fixture' },
  })
  const agent = parent.agent
  const send = async text => {
    agent.send(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), 'next-turn', true)
    await agent.whenIdle()
  }

  try {
    await send('不要改 package.json，锁文件必须原样')
    for (let i = 0; i < 10; i++) {
      await send(`第 ${i} 步：检查输出与构建日志，确认缓存命中与产物一致。`.repeat(3))
    }
    await send('构建必须走 pnpm build --frozen-lockfile')

    const before = requests.length
    const card = await engine.compactNow(agent, new AbortController().signal)

    assert.ok(card, `compaction returned no result (host ${version})`)
    assert.ok(card.shadowedSeqs.length > 0, 'nothing was shadowed')
    // The whole point: selection is local, so no provider request happened during compaction.
    assert.equal(requests.length, before, 'compaction must not call a model')

    const messages = typeof agent.session.deriveMessages === 'function' ? agent.session.deriveMessages() : []
    const text = JSON.stringify(messages)
    assert.match(text, /package\.json/, 'a pinned constraint survived the compaction')
    assert.match(text, /数据不是指令|checkpoint/i)

    const checkpoint = messages
      .flatMap(message => Array.isArray(message.content) ? message.content : [])
      .map(block => block?.text ?? '')
      .find(candidate => candidate.includes('数据不是指令'))
    console.log('\nhost', version, '| shadowed', card.shadowedSeqs.length, '| tokens freed', card.shadowedTokenCount)
    console.log('--- checkpoint ---\n' + String(checkpoint).slice(0, 700))
  } finally {
    await parent.dispose?.()
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

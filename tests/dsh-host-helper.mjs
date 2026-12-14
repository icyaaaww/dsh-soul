import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * Dual-version real-host test bootstrap supporting both DSH 0.2.1-rc.x and DSH 0.3.0-rc.x.
 */
export async function loadDshHost(manifest) {
  const manifestPath = resolve(manifest)
  const req = createRequire(manifestPath)
  const version = JSON.parse(readFileSync(manifestPath, 'utf8')).version
  const load = name => import(pathToFileURL(req.resolve('@deepseek-ai/' + name)).href)
  const tryLoad = async name => {
    try {
      return await load(name)
    } catch {
      return null
    }
  }

  const sessionStoreMod = await tryLoad('dsh-session-store')
  const sessionMod = await load('dsh-session')
  const isV030 = Boolean(sessionStoreMod?.SessionStore && typeof sessionMod.SessionStore !== 'function')

  const mount = async (ctx, plugin, config) => {
    if (isV030) {
      const fiber = config === undefined ? ctx.plugin(plugin) : ctx.plugin(plugin, config)
      await fiber.await()
      return fiber
    }
    if (typeof plugin === 'function' && plugin.prototype?.constructor === plugin) {
      return config === undefined ? new plugin(ctx) : new plugin(ctx, config)
    }
    if (typeof plugin?.apply === 'function') {
      return config === undefined ? plugin.apply(ctx) : plugin.apply(ctx, config)
    }
    const fiber = config === undefined ? ctx.plugin(plugin) : ctx.plugin(plugin, config)
    await (fiber.await ? fiber.await() : fiber.inertia)
    return fiber
  }

  const mountSessionCore = async ctx => {
    if (isV030) {
      const { PersistedSessionDataService } = await load('dsh-session-data-persisted')
      await mount(ctx, PersistedSessionDataService)
      await mount(ctx, sessionStoreMod.SessionStore)
    } else {
      new sessionMod.SessionStore(ctx)
    }
    const { SessionProjectionRegistry } = await load('dsh-session-projection')
    await mount(ctx, SessionProjectionRegistry)
  }

  const mountTools = async ctx => {
    const toolsMod = await load('dsh-tools')
    const ToolsCtor = toolsMod.ToolsService ?? toolsMod.ToolRuntime
    await mount(ctx, ToolsCtor)
    if (isV030) {
      const nativeRegistry = await load('dsh-tool-registry-native')
      await mount(ctx, nativeRegistry)
    }
    return ctx.get('tools')
  }

  const mountAgentLoop = async (ctx, { maxParallelToolCalls = 1 } = {}) => {
    const { AgentLoop } = await load('dsh-agent-loop')
    if (isV030) {
      await mount(ctx, AgentLoop, { maxParallelToolCalls })
    } else {
      new AgentLoop(ctx, { agents: [], maxParallelToolCalls: { get: () => maxParallelToolCalls } })
    }
  }

  const mountSubagents = async (ctx, { maxDepth = 3, maxActiveSubagents = 8 } = {}) => {
    const { default: SubagentRuntime } = await load('dsh-subagent')
    const spawnProvider = await load('dsh-subagent-spawn-in-process')
    if (isV030) {
      await mount(ctx, SubagentRuntime, { maxDepth, maxActiveSubagents })
      await mount(ctx, spawnProvider, { providerName: 'spawn' })
    } else {
      new SubagentRuntime(ctx, { maxDepth: { get: () => maxDepth }, maxActiveSubagents: { get: () => maxActiveSubagents } })
      spawnProvider.apply(ctx, { providerName: 'spawn' })
    }
  }

  const settle = async () => {
    if (!isV030) await new Promise(done => setImmediate(done))
  }

  const invokeTool = async (tools, { callId, name, args, agent, signal }) => {
    if (isV030) {
      const batch = await tools.execute({
        calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
        agent,
        signal,
      })
      return batch.results[0].result
    }
    return tools.execute({ callId, name, arguments: args, agent, signal })
  }

  const startSubagent = (subagents, { provider, childId, label, delivery, signal, parent, cwd, prompt, agentOptions, maxDepth }) => {
    const startFields = { parent, cwd, prompt, agentOptions, maxDepth }
    const spec = subagents.getProvider?.(provider)?.continuable === true
      ? { provider, childId, label, delivery, signal, ...startFields }
      : { provider, childId, label, delivery, signal, request: startFields }
    return subagents.startActivation(spec)
  }

  return {
    version,
    isV030,
    load,
    tryLoad,
    mount,
    mountSessionCore,
    mountTools,
    mountAgentLoop,
    mountSubagents,
    settle,
    invokeTool,
    startSubagent,
  }
}

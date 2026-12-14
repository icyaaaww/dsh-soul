import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { bounded, fail, hash, projectScope } from './util.js'

export const MAX_WORKER_EVALS = 150
export const MAX_WORKER_HEAP_BYTES = 32 * 1024 * 1024
const MAX_INPUT_BYTES = 100000
const MAX_OUTPUT_LINE_BYTES = 26000
const WORKER_PATH = fileURLToPath(new URL('./component-worker.js', import.meta.url))

export function skillOf(path, text) {
  const m = /^skills\/([a-z0-9]+(?:-[a-z0-9]+)*)\/SKILL\.md$/.exec(path)
  const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]+)$/.exec(text)
  if (!m || !front) throw fail('invalid_skill', '技能需 skills/<name>/SKILL.md 和 name/description 元数据')
  const fields = Object.fromEntries(front[1].split(/\r?\n/).map(line => {
    const match = /^(name|description):\s*(.+)$/.exec(line)
    if (!match) throw fail('invalid_skill_metadata')
    return [match[1], match[2].replace(/^(["'])(.*)\1$/, '$2')]
  }))
  if (fields.name !== m[1] || !fields.description?.trim() || fields.description.length > 240) throw fail('invalid_skill_metadata')
  return { name: `soul-${m[1]}`, description: fields.description, content: front[2], path }
}

/**
 * Warm persistent `--permission` worker pool communicating over NDJSON stdin/stdout IPC.
 *
 * - Automatically recycles the worker every `maxEvals` (default 150) evaluations OR when
 *   worker `heapUsed > maxHeapBytes` (default 32 MB).
 * - Immediately kills & respawns the worker on timeout, abort, output overflow, or crash,
 *   isolating each hook/script evaluation so 1 bad hook never drops healthy hooks.
 * - Unrefs the worker and all stdio pipes while idle and kills the worker on process exit
 *   or `dispose()` so Node tests never hang.
 */
export class ComponentWorkerPool {
  constructor({ maxEvals = MAX_WORKER_EVALS, maxHeapBytes = MAX_WORKER_HEAP_BYTES } = {}) {
    this.maxEvals = maxEvals
    this.maxHeapBytes = maxHeapBytes
    this.child = null
    this.buffer = ''
    this.nextId = 1
    this.evals = 0
    this.totalEvals = 0
    this.heapUsed = 0
    this.spawns = 0
    this.recycles = 0
    this.crashes = 0
    this.queue = []
    this.active = null
    this.disposed = false
    this._exitHandler = () => { this._killWorker() }
    this._exitBound = false
  }

  stats() {
    return {
      alive: Boolean(this.child && !this.child.killed && this.child.exitCode === null),
      pid: this.child?.pid ?? null,
      evals: this.evals,
      totalEvals: this.totalEvals,
      heapUsed: this.heapUsed,
      spawns: this.spawns,
      recycles: this.recycles,
      crashes: this.crashes,
      maxEvals: this.maxEvals,
      maxHeapBytes: this.maxHeapBytes,
    }
  }

  run(code, input, { kind = 'script', signal, timeoutMs = kind === 'hook' ? 1000 : 5000 } = {}) {
    if (this.disposed) return Promise.reject(fail('component_stopped'))
    if (signal?.aborted) return Promise.reject(signal.reason ?? fail('cancelled'))
    const id = this.nextId++
    let line
    try {
      line = JSON.stringify({ id, code, input, kind, timeoutMs })
    } catch (error) {
      return Promise.reject(fail('component_failed', error?.message ?? 'invalid_input'))
    }
    if (Buffer.byteLength(line) > MAX_INPUT_BYTES) {
      return Promise.reject(fail('component_input_limit'))
    }
    return new Promise((resolveResult, reject) => {
      const job = { id, line, kind, signal, timeoutMs, resolve: resolveResult, reject, timer: null, onAbort: null }
      if (signal) {
        job.onAbort = () => {
          const reason = signal.reason ?? fail('cancelled')
          if (this.active === job) {
            this._failActive(reason, { kill: true })
            this._pump()
          } else {
            const idx = this.queue.indexOf(job)
            if (idx >= 0) {
              this.queue.splice(idx, 1)
              this._cleanupJob(job)
              job.reject(reason)
            }
          }
        }
        signal.addEventListener('abort', job.onAbort, { once: true })
      }
      this.queue.push(job)
      this._pump()
    })
  }

  _bindExit() {
    if (this._exitBound) return
    this._exitBound = true
    process.once('exit', this._exitHandler)
  }

  _setRef(ref) {
    const child = this.child
    if (!child) return
    const fn = ref ? 'ref' : 'unref'
    child[fn]?.()
    child.stdin?.[fn]?.()
    child.stdout?.[fn]?.()
    child.stderr?.[fn]?.()
  }

  _spawn() {
    this._bindExit()
    // Never inherit credentials or NODE_OPTIONS. Node permissions provide another
    // filesystem/process boundary; VM restrictions alone are not a security sandbox.
    const env = {}
    for (const key of ['SystemRoot', 'WINDIR']) if (process.env[key]) env[key] = process.env[key]
    const child = spawn(
      process.execPath,
      ['--permission', `--allow-fs-read=${WORKER_PATH}`, '--experimental-vm-modules', '--max-old-space-size=64', WORKER_PATH],
      { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    )
    this.child = child
    this.buffer = ''
    this.evals = 0
    this.heapUsed = 0
    this.spawns++

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      if (this.child !== child) return
      this.buffer += chunk
      if (Buffer.byteLength(this.buffer) > MAX_OUTPUT_LINE_BYTES) {
        this._failActive(fail('component_output_limit'), { kill: true })
        this._pump()
        return
      }
      let nl
      while ((nl = this.buffer.indexOf('\n')) >= 0) {
        const raw = this.buffer.slice(0, nl).trim()
        this.buffer = this.buffer.slice(nl + 1)
        if (!raw) continue
        this._onMessage(child, raw)
      }
    })
    child.stderr.resume()
    child.stdin.on('error', () => {})
    child.on('error', error => {
      if (this.child !== child) return
      this.crashes++
      this._failActive(error, { kill: true })
      this._pump()
    })
    child.on('exit', () => {
      if (this.child !== child) return
      this.child = null
      this.buffer = ''
      if (this.active) {
        this.crashes++
        this._failActive(fail('component_failed', 'component worker exited unexpectedly'), { kill: false })
      }
      this._pump()
    })
    return child
  }

  _onMessage(child, raw) {
    if (this.child !== child) return
    const job = this.active
    let msg
    try {
      msg = JSON.parse(raw)
    } catch {
      this.crashes++
      this._failActive(fail('component_failed', 'invalid_worker_response'), { kill: true })
      this._pump()
      return
    }
    if (!job || (msg.id !== null && msg.id !== undefined && msg.id !== job.id)) return

    this.active = null
    this._cleanupJob(job)
    this.evals++
    this.totalEvals++
    if (Number.isFinite(msg.heapUsed)) this.heapUsed = msg.heapUsed

    if (msg.fatal) {
      this.crashes++
      this._killWorker()
    } else if (this.evals >= this.maxEvals || this.heapUsed > this.maxHeapBytes) {
      this.recycles++
      this._killWorker()
    }

    if (msg.ok) {
      job.resolve(msg.value)
    } else {
      const code = msg.code || (msg.error === 'component_output_limit' ? 'component_output_limit' : 'component_failed')
      job.reject(fail(code, msg.error))
    }
    this._pump()
  }

  _cleanupJob(job) {
    if (job.timer) { clearTimeout(job.timer); job.timer = null }
    if (job.signal && job.onAbort) {
      job.signal.removeEventListener('abort', job.onAbort)
      job.onAbort = null
    }
  }

  _failActive(error, { kill = true } = {}) {
    const job = this.active
    this.active = null
    if (kill) this._killWorker()
    if (job) {
      this._cleanupJob(job)
      job.reject(error)
    }
  }

  _killWorker() {
    const child = this.child
    this.child = null
    this.buffer = ''
    this.evals = 0
    this.heapUsed = 0
    if (!child) return
    try { child.stdin?.destroy() } catch {}
    try { child.stdout?.destroy() } catch {}
    try { child.stderr?.destroy() } catch {}
    try { child.kill() } catch {}
  }

  _pump() {
    if (this.disposed || this.active) return
    while (this.queue.length) {
      const job = this.queue.shift()
      if (job.signal?.aborted) {
        this._cleanupJob(job)
        job.reject(job.signal.reason ?? fail('cancelled'))
        continue
      }
      const child = this.child && !this.child.killed && this.child.exitCode === null
        ? this.child
        : this._spawn()
      this.active = job
      this._setRef(true)
      // Parent watchdog guarantees bounded execution even if the worker wedges in V8/GC.
      const watchdogMs = Math.max(10, job.timeoutMs)
      job.timer = setTimeout(() => {
        if (this.active !== job) return
        this.crashes++
        this._failActive(fail('component_timeout'), { kill: true })
        this._pump()
      }, watchdogMs)
      try {
        child.stdin.write(job.line + '\n')
      } catch (error) {
        this.crashes++
        this._failActive(error, { kill: true })
        continue
      }
      return
    }
    // No queued or active jobs: unref worker & pipes so Node can exit cleanly without hanging.
    this._setRef(false)
  }

  dispose() {
    this.disposed = true
    if (this._exitBound) {
      process.off('exit', this._exitHandler)
      this._exitBound = false
    }
    const stopped = fail('component_stopped')
    this._failActive(stopped, { kill: true })
    while (this.queue.length) {
      const job = this.queue.shift()
      this._cleanupJob(job)
      job.reject(stopped)
    }
  }
}

let defaultPool = null

function getDefaultPool() {
  if (!defaultPool || defaultPool.disposed) defaultPool = new ComponentWorkerPool()
  return defaultPool
}

export function componentPoolStats() {
  return defaultPool ? defaultPool.stats() : new ComponentWorkerPool().stats()
}

export function disposeComponentPool() {
  if (defaultPool) {
    defaultPool.dispose()
    defaultPool = null
  }
}

export function runComponent(code, input, { kind = 'script', signal, timeoutMs = kind === 'hook' ? 1000 : 5000, pool = null } = {}) {
  signal?.throwIfAborted()
  return (pool ?? getDefaultPool()).run(code, input, { kind, signal, timeoutMs })
}

export function cwdForAgent(ctx, agent) {
  const service = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : ctx.workingDirectory
  return agent?.session ? service?.get?.(agent.session) ?? agent.session.header?.cwd : null
}

function keyOfCwd(cwd) {
  // The host canonicalizes cwd; Windows TEMP can contain an 8.3 alias and
  // directory junctions can also make the same checkout have two spellings.
  let path = resolve(cwd)
  try { path = realpathSync.native(path) } catch (error) { if (error.code !== 'ENOENT') throw error }
  const key = path.replaceAll('\\', '/')
  return process.platform === 'win32' ? key.toLowerCase() : key
}

/**
 * Standalone C6 skill provider registration helper that requires ZERO `llm.stream`
 * dependency (used in `mode: 'auto'` and internally by `createComponents`).
 */
export function createSkillProvider(ctx, { current = () => null, filesAt: customFilesAt = null, enabled = () => true, leases = new Map() } = {}) {
  const get = key => typeof ctx.get === 'function' ? ctx.get(key) : ctx[key]
  let control = null, stopped = false, disposeSkill = null
  const filesAt = customFilesAt ?? (cwd => {
    if (stopped || !cwd || !enabled()) return null
    return leases.get(keyOfCwd(cwd)) ?? current(projectScope({ header: { cwd } }))?.files ?? null
  })
  const cwdFor = agent => cwdForAgent(ctx, agent)
  const filesFor = agent => filesAt(cwdFor(agent))
  const invalidate = () => control?.invalidate()
  const skills = get('skills')
  const supported = Boolean(skills?.registerProvider)
  if (supported) {
    disposeSkill = skills.registerProvider(c => {
      control = c
      return {
        name: 'dsh-soul',
        async list({ cwd, signal } = {}) {
          signal?.throwIfAborted()
          const files = filesAt(cwd) ?? {}
          return Object.entries(files).filter(([p]) => p.startsWith('skills/')).map(([path, text]) => {
            const s = skillOf(path, text)
            return {
              name: s.name, description: s.description, provider: 'dsh-soul', source: 'runtime', rank: 600,
              invocation: { modelInvocable: true, userInvocable: true }, locator: { path, digest: hash(text) },
            }
          })
        },
        async get(candidate, { cwd, signal } = {}) {
          signal?.throwIfAborted()
          const text = filesAt(cwd)?.[candidate.locator.path]
          if (!text || hash(text) !== candidate.locator.digest) return undefined
          return { ...candidate, content: skillOf(candidate.locator.path, text).content }
        },
      }
    })
  }
  return {
    supported,
    filesAt,
    filesFor,
    cwdFor,
    invalidate,
    lease(cwd, files) {
      const key = keyOfCwd(cwd)
      if (leases.has(key)) throw fail('component_lease_busy')
      leases.set(key, files)
      invalidate()
      return () => { if (leases.get(key) === files) { leases.delete(key); invalidate() } }
    },
    stop() {
      stopped = true
      disposeSkill?.()
      disposeSkill = null
      leases.clear()
    },
  }
}

export function createComponents(ctx, { current, enabled = () => true, audit = () => {}, poolOptions } = {}) {
  const leases = new Map(), disposers = []
  const lifetime = new AbortController(), jobs = new Set()
  const pool = new ComponentWorkerPool(poolOptions)
  let stopped = false, delegate

  const executeComponent = (code, input, options = {}) => {
    const promise = Promise.resolve().then(() => runComponent(code, input, {
      ...options,
      pool,
      signal: options.signal ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal,
    }))
    jobs.add(promise)
    promise.finally(() => jobs.delete(promise)).catch(() => {})
    return promise
  }

  const filesAt = cwd => {
    if (stopped || !cwd || !enabled()) return null
    return leases.get(keyOfCwd(cwd)) ?? current(projectScope({ header: { cwd } }))?.files ?? null
  }
  const skillRuntime = createSkillProvider(ctx, { current, filesAt, enabled, leases })
  disposers.push(() => skillRuntime.stop())
  const { cwdFor, filesFor, invalidate, lease } = skillRuntime

  const output = { schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false }, render: (_, value) => [{ type: 'text', text: value.text }] }
  const register = (name, description, properties, required, execute, { concurrencySafe = false } = {}) => disposers.push(ctx.tools.register({
    name, description,
    host: 'independent',
    ...(concurrencySafe ? { isConcurrencySafe: () => true } : {}),
    parameters: { type: 'object', properties, required, additionalProperties: false }, output,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      if (!exec.agent || !filesFor(exec.agent)) throw fail('no_active_harness')
      return { text: JSON.stringify(await execute(args, exec)) }
    },
  }))
  register('evolve_catalog', '列出当前项目版本可用的技能与脚本；技能用宿主 Skill 工具按需加载。', {}, [], async (_, exec) => {
    const files = filesFor(exec.agent)
    return {
      skills: Object.entries(files).filter(([p]) => p.startsWith('skills/')).map(([p, t]) => { const s = skillOf(p, t); return { name: s.name, description: s.description } }),
      scripts: Object.keys(files).filter(p => /^scripts\/[a-zA-Z0-9_-]+\.mjs$/.test(p)),
      delegationPolicy: files['subagents.md'] ?? '',
    }
  }, { concurrencySafe: true })
  register('evolve_script', '运行当前版本的纯 JSON 转换脚本。无文件、网络、进程和宿主工具接口；返回结果，文件写入仍用宿主工具。',
    { name: { type: 'string' }, input: { type: 'string', description: 'JSON 字符串' } }, ['name', 'input'], async (args, exec) => {
      if (!/^[a-zA-Z0-9_-]+$/.test(args.name)) throw fail('invalid_script_name')
      const code = filesFor(exec.agent)[`scripts/${args.name}.mjs`]
      if (!code) throw fail('script_not_found')
      return executeComponent(code, JSON.parse(args.input), { signal: exec.signal })
    })
  register('evolve_delegate', '先用 evolve_catalog 读取委派规则，再启动真实 DSH spawn 子任务。说明具体任务与验收标准；继承宿主深度与权限边界，会调用模型。',
    { task: { type: 'string' } }, ['task'], async (args, exec) => {
      if (!delegate || typeof args.task !== 'string' || !args.task.trim() || args.task.length > 6000) throw fail('invalid_delegation')
      return delegate({ parent: exec.agent, cwd: cwdFor(exec.agent), task: args.task, files: filesFor(exec.agent), signal: exec.signal })
    })

  disposers.push(ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (decision.kind !== 'accept' || 'value' in decision || exec.name?.startsWith('evolve_')) return decision
    const files = filesFor(exec.agent)
    if (!files) return decision
    const notes = []
    const hooks = Object.entries(files).filter(([p]) => p.startsWith('hooks/')).slice(0, 4)
    const hookInput = {
      event: 'tool-result', tool: exec.name, isError: result.isError,
      output: bounded(JSON.stringify(result.content), 4000),
    }
    for (const [path, code] of hooks) {
      if (stopped || exec.signal?.aborted) break
      try {
        const response = await executeComponent(code, hookInput, { kind: 'hook', signal: exec.signal })
        if (typeof response?.note === 'string' && response.note.trim()) {
          notes.push({ type: 'text', text: `[Soul hook ${path}] ${bounded(response.note, 600)}` })
        }
      } catch (error) {
        if (!stopped) audit(exec.agent, { path, outcome: 'fail_open', reason: error.code ?? 'component_failed' })
      }
    }
    // Advisory output only. Never overwrite canonical values, hide errors, or
    // reverse a denial/block from another host policy.
    return notes.length ? { ...decision, content: [...(decision.content ?? result.content), ...notes] } : decision
  }))

  return {
    filesFor, filesAt, cwdFor, invalidate, lease,
    poolStats: () => pool.stats(),
    supportedTargets: skillRuntime.supported ? ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8'] : ['C1', 'C2', 'C3', 'C4', 'C5', 'C7', 'C8'],
    setDelegate(fn) { delegate = fn },
    async stop() {
      stopped = true
      lifetime.abort(fail('component_stopped'))
      pool.dispose()
      for (const dispose of disposers.reverse()) dispose?.()
      leases.clear()
      await Promise.allSettled([...jobs])
    },
  }
}

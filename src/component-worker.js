// Separate, killable persistent worker process. No host objects, imports, filesystem or
// tool APIs are exposed to component code. Each evaluation runs in a fresh null-prototype
// VM context with dynamic codegen and wasm disabled.
import vm from 'node:vm'

const MAX_INPUT_BYTES = 100000
const MAX_OUTPUT_BYTES = 24000
const MAX_MODULE_CACHE = 16
const RUNNER_SCRIPT = new vm.Script('Promise.resolve(__run(JSON.parse(__input))).then(x => JSON.stringify(x))')
const MODULE_CACHE = new Map()

async function compileModule(kind, code) {
  const cacheKey = `${kind}\u0000${code}`
  const cached = MODULE_CACHE.get(cacheKey)
  if (cached) {
    // Refresh LRU recency.
    MODULE_CACHE.delete(cacheKey)
    MODULE_CACHE.set(cacheKey, cached)
    return cached
  }
  const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })
  const module = new vm.SourceTextModule(code, { context })
  await module.link(() => { throw new Error('component_import_forbidden') })
  await module.evaluate({ timeout: 200 })
  const { run, timeoutMs: hookTimeout, failOpen } = module.namespace
  if (typeof run !== 'function') throw new Error('component_run_required')
  if (kind === 'hook' && (failOpen !== true || !Number.isInteger(hookTimeout) || hookTimeout < 1 || hookTimeout > 1000)) {
    throw new Error('invalid_hook_contract')
  }
  context.__run = run
  const entry = { cacheKey, context, hookTimeout }
  MODULE_CACHE.set(cacheKey, entry)
  if (MODULE_CACHE.size > MAX_MODULE_CACHE) {
    const oldest = MODULE_CACHE.keys().next().value
    MODULE_CACHE.delete(oldest)
  }
  return entry
}

async function evaluate(payload) {
  let entry
  try {
    entry = await compileModule(payload.kind, payload.code)
  } catch (error) {
    return {
      ok: false,
      error: String(error?.message ?? error).slice(0, 300),
      ...(error?.code ? { code: error.code } : {}),
    }
  }
  const { cacheKey, context, hookTimeout } = entry
  const requestedTimeout = Number.isFinite(payload.timeoutMs) && payload.timeoutMs > 0 ? payload.timeoutMs : null
  const limitMs = payload.kind === 'hook'
    ? (requestedTimeout ? Math.min(hookTimeout, requestedTimeout) : hookTimeout)
    : (requestedTimeout ?? 4500)

  context.__input = JSON.stringify(payload.input)

  let timer = null
  let timedOut = false
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      reject(Object.assign(new Error('component_timeout'), { code: 'component_timeout', fatal: true }))
    }, limitMs)
  })

  try {
    // Parsing and serialization both occur inside the VM, including any hostile getters.
    const syncTimeout = Math.max(1, Math.min(limitMs, 200))
    const runPromise = RUNNER_SCRIPT.runInContext(context, { timeout: syncTimeout })
    // Prevent unhandled rejection if timeoutPromise wins first.
    Promise.resolve(runPromise).catch(() => {})
    const result = await Promise.race([runPromise, timeoutPromise])
    if (typeof result !== 'string' || Buffer.byteLength(result) > MAX_OUTPUT_BYTES) {
      throw Object.assign(new Error('component_output_limit'), { code: 'component_output_limit' })
    }
    return { ok: true, value: JSON.parse(result) }
  } catch (error) {
    MODULE_CACHE.delete(cacheKey)
    const isTimeout = timedOut || error?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' || error?.code === 'component_timeout'
    return {
      ok: false,
      error: String(error?.message ?? error).slice(0, 300),
      ...(isTimeout ? { code: 'component_timeout', fatal: true } : (error?.code ? { code: error.code } : {})),
    }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function writeLine(obj) {
  return new Promise(resolve => {
    const line = JSON.stringify(obj) + '\n'
    if (process.stdout.write(line)) resolve()
    else process.stdout.once('drain', resolve)
  })
}

async function main() {
  process.stdin.setEncoding('utf8')
  let buffer = ''
  for await (const chunk of process.stdin) {
    buffer += chunk
    if (Buffer.byteLength(buffer) > MAX_INPUT_BYTES + 1024) {
      await writeLine({ id: null, ok: false, code: 'component_input_limit', error: 'component_input_limit', fatal: true, heapUsed: process.memoryUsage().heapUsed })
      process.exit(2)
    }
    let idx
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (!line) continue
      if (Buffer.byteLength(line) > MAX_INPUT_BYTES) {
        await writeLine({ id: null, ok: false, code: 'component_input_limit', error: 'component_input_limit', fatal: true, heapUsed: process.memoryUsage().heapUsed })
        process.exit(2)
      }
      let payload
      try {
        payload = JSON.parse(line)
      } catch {
        await writeLine({ id: null, ok: false, code: 'component_failed', error: 'invalid_payload', heapUsed: process.memoryUsage().heapUsed })
        continue
      }
      const outcome = await evaluate(payload)
      const heapUsed = process.memoryUsage().heapUsed
      await writeLine({ id: payload.id ?? null, ...outcome, heapUsed })
      if (outcome.fatal) process.exit(3)
    }
  }
  // Support legacy one-shot EOF input without trailing newline.
  const tail = buffer.trim()
  if (tail) {
    let payload
    try {
      payload = JSON.parse(tail)
      const outcome = await evaluate(payload)
      await writeLine({ id: payload.id ?? null, ...outcome, heapUsed: process.memoryUsage().heapUsed })
      if (!outcome.ok) process.exitCode = 1
    } catch (error) {
      await writeLine({ id: null, ok: false, error: String(error?.message ?? error).slice(0, 300), heapUsed: process.memoryUsage().heapUsed })
      process.exitCode = 1
    }
  }
}

main().catch(async error => {
  try { await writeLine({ id: null, ok: false, error: String(error?.message ?? error).slice(0, 300), fatal: true }) } catch {}
  process.exit(1)
})

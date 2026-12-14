import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { bounded, projectScope } from './util.js'
import { buildDirectory } from './directory.js'
import { memoryProfile } from './consolidation.js'
import { compact, extract, normalize } from './skeleton.js'
import { Store } from './store.js'

/**
 * Path-keyed cache of read-only stores for standalone compaction fallback.
 *
 * When mounted alongside `dsh-soul`, compaction prefers the Cordis `dshSoulBridge` service
 * (`{ store, flush(sessionId) }`). When mounted standalone, each DB path gets its own
 * read-only `Store` entry so standalone compaction never races Schema v10 migrations or
 * leaks a global singleton across databases/disposals.
 */
const storeCache = new Map()

function cacheKeyOf(file) {
  return file === ':memory:' ? file : resolve(file)
}

function resolveBridge(ctx) {
  if (!ctx || typeof ctx !== 'object') return null
  const bridge = typeof ctx.get === 'function' ? ctx.get('dshSoulBridge') : ctx.dshSoulBridge
  return bridge && typeof bridge === 'object' ? bridge : null
}

/** Close and evict one cached read-only store (or all cached stores when `filePath` is omitted). */
export function closeCompactionStores(filePath = null) {
  if (filePath) {
    const key = cacheKeyOf(filePath)
    const store = storeCache.get(key)
    if (store) {
      storeCache.delete(key)
      try { store.close?.() } catch { /* ignore */ }
    }
    return
  }
  for (const store of storeCache.values()) {
    try { store.close?.() } catch { /* ignore */ }
  }
  storeCache.clear()
}

export function compactionStoreCacheSize() {
  return storeCache.size
}

function graphStore({ store = null, dbPath = null } = {}) {
  if (store) return store
  const file = dbPath ?? process.env.DSH_SOUL_DATABASE
  if (!file) return null
  const key = cacheKeyOf(file)
  if (!existsSync(file)) {
    closeCompactionStores(file)
    return null
  }
  const cached = storeCache.get(key)
  if (cached) return cached
  try {
    const opened = new Store(file, { readOnly: true })
    storeCache.set(key, opened)
    return opened
  } catch {
    return null
  }
}

/**
 * Entity -> centrality, from the knowledge graph.
 *
 * A claim that many other claims hang off is worth more than its word count suggests, and the
 * entities it names are how a compaction block can be recognised as "about" it. 2.0 keyed this
 * map by node seq and looked it up by block seq; the two numbering spaces never met, so the
 * weighting fell on arbitrary blocks. Entities are the one key both sides share.
 */
export function graphBoost(agent, options = {}) {
  const store = graphStore(options)
  const cwd = agent?.session?.header?.cwd
  if (!store || !cwd) return null
  try {
    const scope = projectScope({ id: agent.session.id, header: { cwd } })
    const nodes = store.activeNodes(scope)
    if (!nodes.length) return null
    const weight = new Map()
    for (const row of store.edgeWeights(scope)) {
      if (row.rel === 'supersedes' || row.rel === 'contradicts') continue
      weight.set(row.src, (weight.get(row.src) ?? 0) + row.w)
      weight.set(row.dst, (weight.get(row.dst) ?? 0) + row.w)
    }
    const mentions = store.mentions(scope)
    const fan = new Map()
    for (const list of mentions.values()) for (const entity of list) fan.set(entity, (fan.get(entity) ?? 0) + 1)
    const boost = new Map()
    for (const node of nodes) {
      const value = (weight.get(node.id) ?? 0) + (node.pin ? 3 : 0)
      if (!(value > 0)) continue
      for (const entity of mentions.get(node.id) ?? []) {
        // An entity half the graph names says nothing about any one block.
        if ((fan.get(entity) ?? 0) > Math.max(3, nodes.length * 0.2)) continue
        boost.set(entity, Math.max(boost.get(entity) ?? 0, value))
      }
    }
    return boost.size ? boost : null
  } catch { return null }
}

/**
 * Build a session-scoped consolidation profile lazily for `compact()` fallback.
 */
export function compactionMemoryProfile(agent, options = {}) {
  const store = graphStore(options)
  const cwd = agent?.session?.header?.cwd
  if (!store || !cwd) return null
  try {
    const scope = projectScope({ id: agent.session.id, header: { cwd } })
    const profile = memoryProfile(store, scope, Date.now(), { session: agent?.session?.id ?? null })
    return profile.nodes > 0 ? profile : null
  } catch {
    return null
  }
}

const hasValidSeq = value => Number.isInteger(value) && value >= 0
const messageIdOf = msg => {
  const raw = msg?.id ?? msg?.messageId ?? null
  return (typeof raw === 'string' && raw.length > 0) || Number.isInteger(raw) ? String(raw) : null
}
const eventIdOf = event => {
  const raw = event?.id ?? event?.data?.message?.id ?? event?.message?.id ?? null
  return (typeof raw === 'string' && raw.length > 0) || Number.isInteger(raw) ? String(raw) : null
}
const cheapMatch = (a, b) => {
  if (!a || !b) return false
  if (a.role !== b.role) return false
  if (typeof a.content === 'string' || typeof b.content === 'string') return a.content === b.content
  if (Array.isArray(a.content) !== Array.isArray(b.content)) return false
  if (Array.isArray(a.content) && a.content.length !== b.content.length) return false
  return true
}

/**
 * Host event seqs for the messages of a compaction input.
 *
 * Fast-paths in order:
 *   1. Direct `message.seq` / `event.seq` subsequence match against `session.surface.nodes` (0 stringify)
 *   2. Direct message `id` match against surface events / derived messages (0 stringify)
 *   3. Lazy `JSON.stringify` match gated by cheap role/content pre-checks
 *
 * Any mismatch returns null — a wrong pointer is worse than none.
 */
export function alignSeqs(messages, session) {
  if (!Array.isArray(messages) || !session?.surface?.nodes) return null
  if (!messages.length) {
    return (typeof session.eventAt === 'function' && typeof session.deriveEventMessage === 'function') ? [] : null
  }

  const surfaceSeqs = []
  for (const seq of session.surface.nodes) surfaceSeqs.push(Number(seq))

  // Fast path 1: messages already carry explicit host event `seq`.
  if (messages.every(message => hasValidSeq(message?.seq))) {
    const out = []
    let cursor = 0
    for (const message of messages) {
      const target = message.seq
      while (cursor < surfaceSeqs.length && surfaceSeqs[cursor] !== target) cursor++
      if (cursor >= surfaceSeqs.length) return null
      out.push(surfaceSeqs[cursor])
      cursor++
    }
    return out
  }

  if (typeof session.eventAt !== 'function') return null

  // Fast path 2: every message carries a stable `id` (matched against event.id or derived.id).
  const wantedIds = messages.map(messageIdOf)
  if (wantedIds.every(Boolean)) {
    const out = []
    let cursor = 0
    let sawSurfaceId = false
    for (const wantedId of wantedIds) {
      let matched = false
      while (cursor < surfaceSeqs.length) {
        const seq = surfaceSeqs[cursor++]
        let event = null
        try { event = session.eventAt(seq) } catch { event = null }
        let candidateId = eventIdOf(event)
        if (!candidateId && typeof session.deriveEventMessage === 'function') {
          let derivedMsg = null
          try { derivedMsg = session.deriveEventMessage(event) } catch { derivedMsg = null }
          candidateId = messageIdOf(derivedMsg)
        }
        if (candidateId) sawSurfaceId = true
        if (candidateId === wantedId) {
          out.push(seq)
          matched = true
          break
        }
      }
      if (!matched) {
        if (sawSurfaceId) return null
        break
      }
    }
    if (out.length === messages.length) return out
  }

  if (typeof session.deriveEventMessage !== 'function') return null

  // Fallback: match derived messages in order, computing JSON.stringify lazily only when shape matches.
  const stringify = message => { try { return JSON.stringify(message) } catch { return null } }
  const derived = []
  for (const seq of surfaceSeqs) {
    let message = null
    try { message = session.deriveEventMessage(session.eventAt(seq)) } catch { message = null }
    if (message) derived.push({ seq, message, key: undefined })
  }
  const out = []
  let cursor = 0
  for (const message of messages) {
    let wanted = undefined
    let found = false
    while (cursor < derived.length) {
      const entry = derived[cursor++]
      if (!cheapMatch(entry.message, message)) continue
      if (wanted === undefined) wanted = stringify(message)
      if (entry.key === undefined) entry.key = stringify(entry.message)
      if (entry.key === wanted) {
        out.push(entry.seq)
        found = true
        break
      }
    }
    if (!found) return null
  }
  return out
}

/**
 * Graph compaction backend (1.6).
 *
 * `@deepseek-ai/dsh-compaction-basic` documents one subclass hook: `summarize(input, agent,
 * signal)` decides what text replaces the condensed span; replay, the durable lock, surface
 * replacement and checkpoint framing all stay fixed. This module overrides exactly that hook
 * and answers with a graph-selected skeleton instead of a model-written summary.
 *
 * The consequence is measurable and slightly absurd: replacing the summarizer removes the
 * summarizer call. Compaction becomes a pure function of the span, so it cannot be biased by
 * adversarial content inside the conversation — the failure mode that lets an injected
 * message argue itself into the summary.
 */

/** Keep a fifth of the span, bounded. Small spans still get a usable card; huge ones stay cheap. */
export const BUDGET_RATIO = 0.2
export const MIN_BUDGET_BYTES = 600
export const MAX_BUDGET_BYTES = 3000

const textOfBlock = block => {
  if (typeof block === 'string') return block
  if (Array.isArray(block?.content)) {
    return block.content.filter(item => item?.type === 'text').map(item => String(item.text ?? '')).join('\n')
  }
  if (typeof block?.content === 'string') return block.content
  if (typeof block?.text === 'string') return block.text
  return ''
}

/**
 * Map LLM conversation messages onto the surface events the normalizer understands.
 *
 * The two vocabularies differ: a conversation carries `role` plus content blocks, while the
 * session carries typed events. Doing the mapping here keeps `skeleton.normalize` the only
 * place that decides what a block is.
 */
export function fromConversation(messages = [], seqs = null) {
  const events = []
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]
    if (!message || typeof message !== 'object') continue
    // With aligned host seqs every event of a message carries the message's seq; without them
    // the normalizer numbers blocks itself, and the card must not present those as seqs.
    const seq = Array.isArray(seqs) && Number.isInteger(seqs[index]) ? { seq: seqs[index] } : {}
    const content = Array.isArray(message.content)
      ? message.content
      : typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : []
    const texts = content.filter(block => block?.type === 'text')
    const calls = content.filter(block => block?.type === 'tool-call')
    const results = content.filter(block => block?.type === 'tool-result')

    if (message.role === 'assistant') {
      if (texts.length) events.push({ type: 'assistant/message', ...seq, data: { message: { content: texts } } })
      if (calls.length) events.push({ type: 'assistant/message', ...seq, data: { message: { content: calls } } })
      continue
    }
    // A tool result arrives as a user-role message; emit it before any prose in the same turn
    // so the normalizer pairs it with the call that precedes it.
    if (results.length) {
      events.push({
        type: 'tool/result', ...seq,
        data: {
          content: results.map(block => ({ type: 'text', text: bounded(textOfBlock(block), 4000) })),
          isError: Boolean(results[0]?.isError ?? results[0]?.is_error),
        },
      })
    }
    // Carry the source through: without it a runtime-context message looks like the human and
    // its boilerplate gets pinned as a standing constraint.
    if (texts.length) events.push({ type: 'user/message', ...seq, data: { message: { content: texts }, source: message.source } })
  }
  return events
}

/** Size the card from the span itself: no configuration, no per-project tuning. */
export function spanBytes(input) {
  return (input?.messages ?? []).reduce((sum, message) =>
    sum + Buffer.byteLength(JSON.stringify(message?.content ?? '')), 0)
}

export function budgetFor(input) {
  return Math.min(MAX_BUDGET_BYTES, Math.max(MIN_BUDGET_BYTES, Math.floor(spanBytes(input) * BUDGET_RATIO)))
}

/** The host frames every checkpoint with a preamble, so a very short span cannot shrink. */
export const MIN_COMPACTABLE_SPAN_BYTES = 1200

/**
 * The summarizer override. Returns the exact envelope `compactSurfaceRegion` expects from a
 * backend: text-only summary blocks, the raw output, and the absence of an LLM call.
 *
 * It must beat the shadowed span, or the host rejects the commit. The fixed checkpoint
 * framing is paid by the caller, not by this card, so a span smaller than the framing can
 * never shrink — failing loudly there is better than committing a checkpoint that grew.
 */
export function skeletonSummarize(input, { mode = 'directory', budget = budgetFor(input), boost = null, seqs = null, memory = null } = {}) {
  const span = spanBytes(input)
  if (span < MIN_COMPACTABLE_SPAN_BYTES) {
    throw new Error(`跨度仅 ${span} bytes，小于可压缩下限 ${MIN_COMPACTABLE_SPAN_BYTES}（checkpoint 固定开销所致）`)
  }
  const ceiling = Math.floor(span * 0.45)
  const events = fromConversation(input?.messages ?? [], seqs)
  const limit = Math.min(budget, ceiling)
  // A directory is the default: it never claims to know what the future needs, and every line
  // resolves to bytes that already exist. The skeleton remains the fallback for spans too short
  // to segment into turns.
  let text = ''
  if (mode === 'directory') {
    const blocks = normalize(events)
    // Constraints are the one thing a directory cannot carry, so they ride above it.
    const pinned = extract(blocks, { scope: 'compaction' }).nodes.filter(node => node.pin).slice(0, 3)
    const pinnedText = pinned.map(node => `- 约束: ${bounded(node.claim, 72)}`).join('\n')
    const pinnedBytes = Buffer.byteLength(pinnedText)
    const directory = buildDirectory(blocks, { budget: Math.max(200, limit - pinnedBytes - 1), addressable: Array.isArray(seqs) })
    if (directory.entries.length >= 2) text = [pinnedText, directory.text].filter(Boolean).join('\n')
  }
  if (!text) {
    // Evaluate graphBoost() and memoryProfile() lazily ONLY when directory mode falls back to compact().
    const resolvedBoost = typeof boost === 'function' ? boost() : boost
    const resolvedMemory = typeof memory === 'function' ? memory() : memory
    text = compact({ events, budget: limit, scope: 'compaction', boost: resolvedBoost, memory: resolvedMemory }).text.trim()
  }
  if (!text) throw new Error('跨度没有可提炼的结构，放弃压缩而不是提交一个空 checkpoint')
  if (Buffer.byteLength(text) > ceiling) {
    throw new Error(`骨架 ${Buffer.byteLength(text)} bytes 超过跨度的 45%（${ceiling}），放弃压缩`)
  }
  const summary = [{ type: 'text', text }]
  return {
    summary,
    rawOutput: summary,
    provider: '',
    model: '',
  }
}

/**
 * Build the backend class from whatever base the host provides.
 *
 * Passing the base in (instead of importing it) keeps this module loadable — and testable —
 * without the host package present.
 */
export function createSkeletonEngine(Base) {
  if (typeof Base !== 'function') throw new Error('createSkeletonEngine 需要一个 CompactionEngine 基类')
  return class SkeletonCompactionEngine extends Base {
    // The base class owns configuration, the durable lock, replay and surface replacement.
    // Only `summarize` is ours.
    constructor(ctx, config = {}) {
      super(ctx, config)
      this._soulCtx = ctx
      if (typeof ctx?.on === 'function') {
        this._unsubSoulDispose = ctx.on('dispose', () => closeCompactionStores())
      }
    }

    async summarize(input, agent, signal) {
      signal?.throwIfAborted?.()
      if (!Array.isArray(input?.messages) || !input.messages.length) {
        throw new Error('compaction 需要可重放的消息前缀')
      }
      const bridge = resolveBridge(this.ctx ?? this._soulCtx)
      const sessionId = agent?.session?.id
      if (bridge && typeof bridge.flush === 'function' && sessionId) {
        try { await bridge.flush(sessionId) } catch { /* fail-open: never block compaction */ }
        signal?.throwIfAborted?.()
      }
      const bridgeStore = bridge?.store ?? null
      const result = skeletonSummarize(input, {
        budget: budgetFor(input),
        boost: () => graphBoost(agent, { store: bridgeStore }),
        memory: () => compactionMemoryProfile(agent, { store: bridgeStore }),
        seqs: alignSeqs(input.messages, agent?.session),
      })
      // Re-check after building: a cancellation between selection and return must not produce
      // a checkpoint that the caller then aborts halfway through writing.
      signal?.throwIfAborted?.()
      return result
    }

    dispose() {
      try { this._unsubSoulDispose?.() } catch { /* ignore */ }
      this._unsubSoulDispose = null
      closeCompactionStores()
      return super.dispose?.()
    }
  }
}

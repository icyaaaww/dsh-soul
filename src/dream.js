import { bounded, entities as entitySet, hash, id, oneLine, redact, terms as termSet, NODE_TERMS } from './util.js'
import { runSelfHealingGC } from './graph-memory.js'
import { buildNodeContextText, consolidate, fileFingerprint, mergeDuplicates, verifyArtifacts } from './memory.js'
import { syncMirror } from './mirror.js'

const ANSI_RE = /\x1B\[[0-?]*[ -/]*[@-~]|\x1B\][^\x07]*(?:\x07|\x1B\\)/g
const ERROR_LINE_RE = /(?:error|err!|exception|failed|fail\b|fatal|panic|traceback|assertionerror|syntaxerror|typeerror|referenceerror|enoent|enospc|econnrefused|exit\s+code\s*[1-9]|^\s*at\s+\S+\s*\(|✖|✗)/i
const EXIT_CODE_RE = /exit(?:\s+code)?\s*[:=]?\s*(\d+)/i
const LOG_COLLAPSE_BYTES = 2048
const DEFAULT_LEASE_TTL_MS = 5 * 60_000
const DEFAULT_IDLE_MS = 5 * 60_000
const DEFAULT_MIN_TURNS = 10
const DEFAULT_MIN_SALIENCE = 3
const VALID_PHASES = new Set(['localize', 'edit', 'verify', 'env'])
const ALLOWED_LINK_RELS = new Set(['fixes', 'caused_by', 'derived', 'related', 'precedes', 'coactivated'])

function stripAnsi(text) {
  const s = String(text ?? '')
  const cleaned = s.replace(ANSI_RE, '')
  return { text: cleaned, stripped: cleaned.length !== s.length }
}

function collapseLargeLog(text, exitCode = null) {
  const raw = String(text ?? '')
  const lines = raw.split(/\r?\n/)
  const errorFrames = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (ERROR_LINE_RE.test(trimmed)) errorFrames.push(bounded(trimmed, 220))
    if (errorFrames.length >= 8) break
  }
  const detectedExit = exitCode ?? (() => {
    const m = EXIT_CODE_RE.exec(raw)
    return m ? Number(m[1]) : null
  })()
  const parts = []
  if (detectedExit !== null && Number.isFinite(detectedExit)) parts.push(`exit_code=${detectedExit}`)
  if (errorFrames.length) {
    parts.push(...errorFrames)
  } else {
    // Keep concise head + tail when no explicit error frame matched.
    const head = bounded(lines.slice(0, 3).join(' | '), 260)
    const tail = bounded(lines.slice(-3).join(' | '), 260)
    if (head) parts.push(head)
    if (tail && tail !== head) parts.push('...', tail)
  }
  return bounded(`[collapsed ${Buffer.byteLength(raw)}B] ${parts.join('\n')}`, 900)
}

function extractEventText(ev) {
  if (!ev || typeof ev !== 'object') return ''
  if (typeof ev.text === 'string') return ev.text
  if (typeof ev.output === 'string') return ev.output
  const msg = ev.data?.message ?? ev.message ?? ev.data
  if (typeof msg === 'string') return msg
  const content = msg?.content ?? ev.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(b => (typeof b === 'string' ? b : (typeof b?.text === 'string' ? b.text : '')))
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

function extractEventPaths(ev, text) {
  const paths = new Set()
  const add = p => {
    const s = String(p ?? '').trim().replaceAll('\\', '/')
    if (s && s.includes('/')) paths.add(s)
    else if (s && /^[\w-]+\.[a-z0-9]{1,8}$/i.test(s)) paths.add(s)
  }
  if (ev?.path) add(ev.path)
  if (Array.isArray(ev?.paths)) for (const p of ev.paths) add(p)
  if (ev?.data?.path) add(ev.data.path)
  if (ev?.data?.input?.path) add(ev.data.input.path)
  for (const ent of entitySet(text)) if (ent.includes('/') || /^[\w-]+\.[a-z0-9]{1,8}$/i.test(ent)) paths.add(ent)
  return [...paths]
}

function inferToolName(ev) {
  return String(
    ev?.tool
    ?? ev?.name
    ?? ev?.data?.name
    ?? ev?.data?.toolName
    ?? ev?.data?.message?.toolName
    ?? '',
  ).trim() || null
}

function inferIsError(ev, text) {
  if (ev?.isError === true || ev?.error === true) return true
  if (ev?.data?.isError === true || ev?.data?.message?.isError === true) return true
  if (Number.isFinite(Number(ev?.exitCode)) && Number(ev.exitCode) !== 0) return true
  const m = EXIT_CODE_RE.exec(text)
  if (m && Number(m[1]) !== 0) return true
  return false
}

function inferExitCode(ev, text) {
  if (Number.isFinite(Number(ev?.exitCode))) return Number(ev.exitCode)
  if (Number.isFinite(Number(ev?.data?.exitCode))) return Number(ev.data.exitCode)
  const m = EXIT_CODE_RE.exec(text)
  return m ? Number(m[1]) : null
}

/**
 * LightMem sensory pre-filter (0 LLM, deterministic):
 * - Strips ANSI escape sequences.
 * - Collapses >2KB tool logs to error frames + exit status.
 * - Detects Struggle-to-Success episodes (`>= 2` failures followed by a passing/clean turn on overlapping files).
 */
export function sensoryFilter(events = []) {
  const list = Array.isArray(events) ? events : []
  const filtered = []
  let collapsedLogs = 0
  let strippedAnsi = 0
  const lastToolByCallId = new Map()
  let lastPath = null

  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue
    const type = String(ev.type ?? ev.kind ?? 'event')
    const rawText = extractEventText(ev)
    const { text: noAnsi, stripped } = stripAnsi(rawText)
    if (stripped) strippedAnsi++
    let cleanText = redact(noAnsi)

    const callId = ev.callId ?? ev.data?.callId ?? ev.data?.message?.toolCallId ?? null
    let tool = inferToolName(ev)
    const paths = extractEventPaths(ev, cleanText)
    if (type === 'tool/call' || type === 'tool-call') {
      if (callId) lastToolByCallId.set(callId, { tool, paths })
      if (paths.length) lastPath = paths[0]
    }
    if ((type === 'tool/result' || type === 'tool-result') && callId && lastToolByCallId.has(callId)) {
      const prev = lastToolByCallId.get(callId)
      if (!tool && prev.tool) tool = prev.tool
      if (!paths.length && prev.paths?.length) paths.push(...prev.paths)
    }

    const exitCode = inferExitCode(ev, cleanText)
    const isError = inferIsError(ev, cleanText)
    const isToolOutput = type.includes('tool') || Boolean(tool)
    let collapsed = false
    if (isToolOutput && Buffer.byteLength(cleanText) > LOG_COLLAPSE_BYTES) {
      cleanText = collapseLargeLog(cleanText, exitCode)
      collapsed = true
      collapsedLogs++
    } else {
      cleanText = bounded(cleanText.trim(), 1200)
    }

    if (!paths.length && isToolOutput && lastPath) paths.push(lastPath)

    filtered.push({
      type,
      tool,
      paths,
      text: cleanText,
      isError,
      exitCode,
      collapsed,
      session: ev.session ?? null,
      turn: ev.turn ?? null,
    })
  }

  // Detect Struggle-to-Success episodes: >=2 failures followed by a passing/clean result on overlapping files.
  const struggles = []
  const failureBuckets = new Map() // fileKey -> Array<failure>

  for (const item of filtered) {
    const fileKeys = item.paths.length ? item.paths : (item.tool ? [`tool:${item.tool}`] : [])
    if (!fileKeys.length) continue

    if (item.isError) {
      const failEntry = {
        tool: item.tool ?? item.type,
        errorFrame: bounded(oneLine(item.text), 240),
        exitCode: item.exitCode,
        paths: item.paths,
      }
      for (const key of fileKeys) {
        let bucket = failureBuckets.get(key)
        if (!bucket) failureBuckets.set(key, bucket = [])
        bucket.push(failEntry)
      }
      continue
    }

    // Passing/clean tool result or assistant resolution on overlapping files.
    const isPassingEvent = item.type === 'tool/result'
      || item.type === 'tool-result'
      || item.type === 'turn/end'
      || item.type === 'verify/pass'
      || (item.exitCode === 0)
    if (!isPassingEvent) continue

    const matchedKeys = fileKeys.filter(k => (failureBuckets.get(k)?.length ?? 0) >= 2)
    if (!matchedKeys.length) continue

    const collected = []
    const seenFail = new Set()
    const files = new Set()
    for (const k of matchedKeys) {
      if (!k.startsWith('tool:')) files.add(k)
      for (const f of failureBuckets.get(k) ?? []) {
        const sig = `${f.tool}|${f.errorFrame}`
        if (!seenFail.has(sig)) { seenFail.add(sig); collected.push(f) }
        for (const p of f.paths ?? []) files.add(p)
      }
      failureBuckets.delete(k)
    }
    if (collected.length >= 2) {
      struggles.push({
        files: [...files],
        failures: collected.slice(0, 6),
        resolution: {
          tool: item.tool ?? item.type,
          summary: bounded(oneLine(item.text || 'passed'), 240),
          paths: item.paths,
        },
      })
    }
  }

  const digestLines = []
  for (const item of filtered.slice(-30)) {
    if (!item.text && !item.tool) continue
    const prefix = item.isError ? '[ERR]' : `[${item.tool || item.type}]`
    const filePart = item.paths.length ? ` (${item.paths.slice(0, 2).join(', ')})` : ''
    digestLines.push(`${prefix}${filePart} ${bounded(oneLine(item.text), 200)}`)
  }
  const digest = bounded(redact(digestLines.join('\n')), 4000)

  return {
    filtered,
    digest,
    struggles,
    stats: {
      inputEvents: list.length,
      collapsedLogs,
      strippedAnsi,
      struggleCount: struggles.length,
    },
  }
}

/**
 * Record a compact per-session tool workflow trace in `meta` (`workflows:${scope}`)
 * for zero-LLM C6 recurring workflow mining.
 */
export function recordWorkflowTrace(store, scope, { session, tools = [], intent = '' } = {}) {
  const cleanTools = (tools ?? [])
    .map(t => String(t ?? '').trim().toLowerCase())
    .filter(Boolean)
    .filter((t, i, arr) => i === 0 || arr[i - 1] !== t)
  if (!scope || !session || cleanTools.length < 2) return null
  const key = `workflows:${scope}`
  let traces = []
  try { traces = JSON.parse(store.readMeta(key) ?? '[]') } catch { traces = [] }
  if (!Array.isArray(traces)) traces = []
  traces.push({
    session: String(session),
    tools: cleanTools.slice(0, 12),
    intent: bounded(oneLine(redact(String(intent ?? ''))), 120),
    at: typeof store.now === 'function' ? store.now() : Date.now(),
  })
  if (traces.length > 200) traces = traces.slice(-200)
  store.writeMeta(key, JSON.stringify(traces))
  return traces[traces.length - 1]
}

/**
 * 0-LLM detection of recurring multi-tool patterns across distinct sessions for `C6` skill proposals.
 * Mines `workflows:${scope}`, `observations:${scope}`, and `lesson.trajectory` records.
 */
export function mineRecurringWorkflows(store, scope, { minSessions = 3, maxProposals = 10 } = {}) {
  if (!store || !scope) return []
  const sessionSequences = new Map() // sessionId -> Set<sequenceString>

  const addTools = (sessionId, rawTools) => {
    const sid = String(sessionId ?? '').trim()
    if (!sid || !Array.isArray(rawTools)) return
    const seq = rawTools
      .map(t => String(t ?? '').trim().toLowerCase())
      .filter(Boolean)
      .filter((t, i, arr) => i === 0 || arr[i - 1] !== t)
    if (seq.length < 2) return
    let set = sessionSequences.get(sid)
    if (!set) sessionSequences.set(sid, set = new Set())
    // Extract contiguous multi-tool n-grams of length 2..4
    for (let len = 2; len <= Math.min(4, seq.length); len++) {
      for (let i = 0; i <= seq.length - len; i++) {
        set.add(seq.slice(i, i + len).join('>'))
      }
    }
  }

  // Source 1: explicit workflow traces in meta
  try {
    const raw = store.readMeta(`workflows:${scope}`)
    const traces = raw ? JSON.parse(raw) : []
    if (Array.isArray(traces)) {
      for (const tr of traces) addTools(tr?.session, tr?.tools)
    }
  } catch { /* ignore malformed meta */ }

  // Source 2: observation ring in meta (`observations:${scope}`)
  try {
    const raw = store.readMeta(`observations:${scope}`)
    const obs = raw ? JSON.parse(raw) : []
    if (Array.isArray(obs)) {
      for (const item of obs) addTools(item?.session ?? item?.id ?? item?.turn, item?.tools)
    }
  } catch { /* ignore */ }

  // Source 3: lesson trajectories (if structured with tools/session)
  try {
    const rows = store.db.prepare('SELECT id, task_key, trajectory FROM lesson WHERE scope=? AND trajectory IS NOT NULL').all(scope)
    for (const row of rows) {
      let traj = null
      try { traj = JSON.parse(row.trajectory) } catch { continue }
      if (Array.isArray(traj?.tools)) addTools(traj.session ?? row.id, traj.tools)
      else if (Array.isArray(traj)) addTools(row.id, traj.map(step => step?.tool ?? step?.name ?? (typeof step === 'string' ? step : null)))
    }
  } catch { /* ignore */ }

  const patternSessions = new Map() // pattern -> Set<sessionId>
  for (const [sid, patterns] of sessionSequences) {
    for (const pat of patterns) {
      let set = patternSessions.get(pat)
      if (!set) patternSessions.set(pat, set = new Set())
      set.add(sid)
    }
  }

  const proposals = []
  for (const [pattern, sessions] of patternSessions) {
    if (sessions.size < minSessions) continue
    const tools = pattern.split('>')
    proposals.push({
      id: hash(`${scope}\u0000workflow\u0000${pattern}`).slice(0, 16),
      pattern,
      tools,
      sessions: sessions.size,
      target: 'C6',
      proposal: `Recurring workflow (${sessions.size} sessions): ${tools.join(' -> ')}`,
    })
  }

  // Prefer longer, more frequent patterns; drop shorter sub-patterns subsumed by an equally frequent longer pattern.
  proposals.sort((a, b) => (b.sessions - a.sessions) || (b.tools.length - a.tools.length) || a.pattern.localeCompare(b.pattern))
  const kept = []
  for (const p of proposals) {
    const subsumed = kept.some(k => k.tools.length > p.tools.length && k.sessions >= p.sessions && k.pattern.includes(p.pattern))
    if (subsumed) continue
    kept.push(p)
    if (kept.length >= maxProposals) break
  }
  return kept
}

function leaseKey(scope) {
  return `dream_lease:${scope}`
}

function acquireDreamLease(store, scope, now, ttlMs) {
  const owner = `${process.pid}:${id()}`
  const key = leaseKey(scope)
  return store.tx(() => {
    const raw = store.readMeta(key)
    if (raw) {
      try {
        const existing = JSON.parse(raw)
        if (existing && Number(existing.expiresAt) > now) {
          return { acquired: false, existing }
        }
      } catch { /* corrupt lease -> overwrite */ }
    }
    const lease = { pid: process.pid, owner, acquiredAt: now, expiresAt: now + ttlMs }
    store.writeMeta(key, JSON.stringify(lease))
    return { acquired: true, lease }
  })
}

function releaseDreamLease(store, scope, owner) {
  const key = leaseKey(scope)
  try {
    store.tx(() => {
      const raw = store.readMeta(key)
      if (!raw) return
      const existing = JSON.parse(raw)
      if (existing?.owner === owner) {
        store.db.prepare('DELETE FROM meta WHERE key=?').run(key)
      }
    })
  } catch { /* ignore release failure on closed store */ }
}

async function invokeSideLlm(llm, { system, prompt, maxTokens = 900 }) {
  if (typeof llm === 'function') {
    return await llm({ system, prompt, maxTokens })
  }
  if (typeof llm?.complete === 'function') {
    return await llm.complete({ system, prompt, maxTokens })
  }
  if (typeof llm?.generate === 'function') {
    return await llm.generate({ system, prompt, maxTokens })
  }
  if (typeof llm?.stream === 'function') {
    let text = ''
    let usage = null
    for await (const chunk of llm.stream({
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens,
    })) {
      if (chunk?.type === 'text-delta' || chunk?.type === 'text') text += String(chunk.text ?? chunk.delta ?? '')
      else if (typeof chunk === 'string') text += chunk
      if (chunk?.usage) usage = chunk.usage
    }
    return { text, usage }
  }
  throw new Error('Unsupported dream llm adapter')
}

function parseDreamJson(raw) {
  if (raw && typeof raw === 'object' && (Array.isArray(raw.ops) || Array.isArray(raw.strategies))) {
    return raw
  }
  const text = typeof raw === 'string' ? raw : String(raw?.text ?? raw?.content ?? '')
  if (!text.trim()) return null
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  const candidate = (fence ? fence[1] : text).trim()
  try {
    return JSON.parse(candidate)
  } catch {
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try { return JSON.parse(candidate.slice(start, end + 1)) } catch { return null }
    }
    return null
  }
}

function buildDreamPrompt(sensory, neighbors, branch) {
  const neighborLines = neighbors
    .slice(0, 8)
    .map(n => `- [${n.id}] (${n.kind}, q=${Number(n.q_value ?? 0.5).toFixed(2)}) ${bounded(oneLine(n.claim), 140)}`)
    .join('\n')
  const struggleLines = sensory.struggles
    .slice(0, 4)
    .map((s, idx) => `Episode ${idx + 1} (files: ${s.files.join(', ') || 'n/a'}):\n  Failures: ${s.failures.map(f => `${f.tool}: ${f.errorFrame}`).join(' | ')}\n  Resolution: ${s.resolution.tool}: ${s.resolution.summary}`)
    .join('\n')
  return bounded([
    `Branch: ${branch}`,
    'Existing Active Neighbors:',
    neighborLines || '(none)',
    '',
    'Sensory-Filtered Recent Activity Digest:',
    sensory.digest || '(none)',
    '',
    'Struggle-to-Success Episodes:',
    struggleLines || '(none)',
    '',
    'Return strict JSON only: {"ops":[{"op":"ADD|UPDATE|INVALIDATE|LINK",...}],"strategies":[{"phase":"localize|edit|verify|env","when":"...","do":"...","avoid":"..."}]}',
  ].join('\n'), 8000)
}

/**
 * Split-Brain "Auto-Dream" sleep-time consolidator (Innovation 5).
 *
 * - Guarded by a SQLite PID/timestamp lease in `meta` (`dream_lease:<scope>`).
 * - Stage 1 (Deterministic, ALWAYS runs, 0 LLM, <50ms):
 *   sensoryFilter -> mergeDuplicates -> consolidate (decay + scale + schematize) ->
 *   runSelfHealingGC (FadeMem + MemRL) -> background file-hash staleness sweep (<=40 nodes) ->
 *   mineRecurringWorkflows -> optional syncMirror.
 * - Stage 2 (Optional side-LLM, ONLY when `llm` is provided and budget allows):
 *   single batched prompt returning structured JSON deltas (`ADD/UPDATE/INVALIDATE/LINK` +
 *   phase-typed `strategy` cards), strictly respecting tombstones and `dryRun`.
 */
export async function runDream({
  store,
  scope,
  root = null,
  branch = '*',
  gitSha = null,
  mirrorPath = null,
  recentEvents = [],
  llm = null,
  budget = null,
  dryRun = false,
  now = typeof store?.now === 'function' ? store.now() : Date.now(),
  leaseTtlMs = DEFAULT_LEASE_TTL_MS,
} = {}) {
  if (!store || !scope) throw new Error('runDream requires store and scope')

  const activeBranch = typeof branch === 'string' && branch.trim() ? branch.trim() : '*'
  let leaseOwner = null

  if (!dryRun) {
    const acquired = acquireDreamLease(store, scope, now, leaseTtlMs)
    if (!acquired.acquired) {
      return {
        ok: false,
        skipped: 'lease_busy',
        lease: acquired.existing,
        stage1: null,
        stage2: { ran: false, reason: 'lease_busy' },
      }
    }
    leaseOwner = acquired.lease.owner
  }

  try {
    // --- Stage 1: Deterministic Dream (0 LLM, ALWAYS runs) ---
    const sensory = sensoryFilter(recentEvents)
    const workflows = mineRecurringWorkflows(store, scope)

    let merged = []
    let consolidated = null
    let gc = { retired: [], ids: [], qDemoted: [], fadeRetired: [] }
    let staleArtifacts = []
    let mirror = null

    if (!dryRun) {
      merged = mergeDuplicates(store, scope)
      consolidated = consolidate(store, scope)
      gc = runSelfHealingGC(store, scope, now)
      if (root) {
        staleArtifacts = verifyArtifacts(store, scope, rel => fileFingerprint(root, rel), { limit: 40 })
      }
      if (mirrorPath) {
        mirror = syncMirror({ filePath: mirrorPath, store, scope, branch: activeBranch, gitSha })
      }
    }

    const stage1 = {
      dryRun: Boolean(dryRun),
      sensory: sensory.stats,
      struggles: sensory.struggles,
      merged: merged.length,
      consolidated,
      gc,
      staleArtifacts,
      workflows,
      mirror,
    }

    // --- Stage 2: Optional Side-LLM Dream (strictly opt-in + budget-capped) ---
    const stage2 = {
      ran: false,
      reason: llm ? null : 'no_llm',
      applied: { added: [], updated: [], invalidated: [], linked: [], strategies: [] },
      blockedByTombstone: 0,
      planned: null,
    }

    if (llm) {
      const neighbors = store.activeNodes(scope, 16, { branch: activeBranch === '*' ? null : activeBranch })
      const system = 'You are an offline memory consolidator for a coding agent. Output strict JSON deltas only.'
      const prompt = buildDreamPrompt(sensory, neighbors, activeBranch)

      let callId = null
      if (budget && !dryRun) {
        const can = budget.canStart?.(scope)
        if (can && !can.ok) {
          stage2.reason = can.reason || 'budget_exhausted'
        } else {
          const res = budget.request?.(scope, null, 'dream', `${system}\n${prompt}`)
          if (res && !res.ok) {
            stage2.reason = res.reason || 'budget_denied'
          } else {
            callId = res?.callId ?? null
          }
        }
      }

      if (!stage2.reason) {
        try {
          const raw = await invokeSideLlm(llm, { system, prompt, maxTokens: 900 })
          const parsed = parseDreamJson(raw)
          if (callId) budget?.settle?.(callId, parsed ? 'ok' : 'invalid_json', raw?.usage ?? null)

          if (!parsed) {
            stage2.ran = true
            stage2.reason = 'invalid_json'
          } else {
            stage2.ran = true
            const ops = Array.isArray(parsed.ops) ? parsed.ops : []
            const strategies = Array.isArray(parsed.strategies) ? parsed.strategies : []
            stage2.planned = { ops, strategies }

            const canCheckTomb = typeof store.matchesTombstone === 'function'

            for (const op of ops) {
              if (!op || typeof op !== 'object') continue
              const action = String(op.op ?? '').toUpperCase()
              if (action === 'ADD') {
                const claim = bounded(oneLine(redact(String(op.claim ?? '').trim())), 400)
                if (!claim) continue
                if (canCheckTomb && store.matchesTombstone(scope, claim)) {
                  stage2.blockedByTombstone++
                  continue
                }
                const kind = ['constraint', 'decision', 'procedural', 'strategy', 'reference'].includes(op.kind)
                  ? op.kind : 'decision'
                const nodeBranch = typeof op.branch === 'string' && op.branch.trim()
                  ? op.branch.trim()
                  : (kind === 'constraint' ? '*' : activeBranch)
                const nodeId = op.id ? String(op.id) : hash(`${scope}\u0000dream\u0000${kind}\u0000${claim}`).slice(0, 16)
                const node = {
                  id: nodeId, kind, claim, source: 'dream', branch: nodeBranch, git_sha: gitSha ?? null,
                  pin: op.pin ? 1 : 0,
                }
                node.context_text = buildNodeContextText(node)
                if (!dryRun) store.recordNodes(scope, { nodes: [node] })
                stage2.applied.added.push(nodeId)
              } else if (action === 'UPDATE' && op.id && op.claim) {
                const existing = store.nodeRow(String(op.id))
                if (!existing || existing.scope !== scope || existing.state !== 'active') continue
                const claim = bounded(oneLine(redact(String(op.claim).trim())), 400)
                if (!claim) continue
                if (canCheckTomb && store.matchesTombstone(scope, claim)) {
                  stage2.blockedByTombstone++
                  continue
                }
                if (!dryRun) {
                  const ctxText = buildNodeContextText({ ...existing, claim })
                  store.db.prepare('UPDATE node SET claim=?, terms=?, context_text=?, seen=? WHERE id=? AND scope=?')
                    .run(claim, JSON.stringify(termSet(claim, NODE_TERMS)), ctxText, now, existing.id, scope)
                  store.indexMentions([{ id: existing.id, scope, claim }])
                }
                stage2.applied.updated.push(existing.id)
              } else if (action === 'INVALIDATE' && op.id) {
                const existing = store.nodeRow(String(op.id))
                if (!existing || existing.scope !== scope || existing.pin || existing.valid_to != null) continue
                if (!dryRun) {
                  store.supersede(existing.id, now, op.by ?? null)
                  store.log?.({ scope, action: 'dream_invalidate', actor: 'dream', detail: { node: existing.id, reason: op.reason ?? null } })
                }
                stage2.applied.invalidated.push(existing.id)
              } else if (action === 'LINK' && op.src && op.dst) {
                const rel = String(op.rel ?? 'related')
                if (!ALLOWED_LINK_RELS.has(rel)) continue
                const w = Math.max(0.1, Math.min(1, Number(op.w) || 0.5))
                if (!dryRun) store.link(scope, { src: String(op.src), dst: String(op.dst), rel, delta: w, mode: 'max', cap: 1 })
                stage2.applied.linked.push({ src: String(op.src), dst: String(op.dst), rel })
              }
            }

            for (const strat of strategies) {
              if (!strat || typeof strat !== 'object') continue
              const phase = VALID_PHASES.has(String(strat.phase ?? '').toLowerCase())
                ? String(strat.phase).toLowerCase()
                : 'verify'
              const parts = [`[phase:${phase}]`]
              if (strat.when) parts.push(`when: ${oneLine(redact(strat.when)).trim()}`)
              if (strat.do) parts.push(`do: ${oneLine(redact(strat.do)).trim()}`)
              if (strat.avoid) parts.push(`avoid: ${oneLine(redact(strat.avoid)).trim()}`)
              if (parts.length < 2) continue
              const claim = bounded(parts.join(' | '), 400)
              if (canCheckTomb && store.matchesTombstone(scope, claim)) {
                stage2.blockedByTombstone++
                continue
              }
              const stratId = hash(`${scope}\u0000strategy\u0000${claim}`).slice(0, 16)
              const node = {
                id: stratId, kind: 'strategy', claim, source: 'dream_strategy',
                branch: '*', git_sha: gitSha ?? null, pin: 0,
              }
              node.context_text = buildNodeContextText(node)
              if (!dryRun) store.recordNodes(scope, { nodes: [node] })
              stage2.applied.strategies.push({ id: stratId, phase, claim })
            }

            // Re-sync mirror after Stage 2 additions if configured.
            if (!dryRun && mirrorPath && (stage2.applied.added.length || stage2.applied.updated.length || stage2.applied.invalidated.length || stage2.applied.strategies.length)) {
              stage1.mirror = syncMirror({ filePath: mirrorPath, store, scope, branch: activeBranch, gitSha })
            }
          }
        } catch (err) {
          if (callId) budget?.settle?.(callId, 'error', null)
          stage2.ran = false
          stage2.reason = 'llm_error'
          stage2.error = err?.message ?? String(err)
        }
      }
    }

    if (!dryRun) {
      store.writeMeta(`last_dream:${scope}`, JSON.stringify({
        at: now,
        stage: stage2.ran ? 'stage1+stage2' : 'stage1',
        merged: stage1.merged,
        retired: stage1.gc.ids.length,
        workflows: stage1.workflows.length,
      }))
    }

    return {
      ok: true,
      dryRun: Boolean(dryRun),
      stage: stage2.ran ? 'stage1+stage2' : 'stage1',
      stage1,
      stage2,
    }
  } finally {
    if (leaseOwner) releaseDreamLease(store, scope, leaseOwner)
  }
}

/**
 * Idle-gated, unref'd Auto-Dream scheduler.
 *
 * Fires ONLY after `>= idleMs` (default 5 min) of inactivity AND
 * (`>= minTurns` (default 10) OR `>= minSalienceEvents` (default 3)).
 * All timers are `.unref()`'d so they never keep a Node process or test suite alive.
 */
export class DreamScheduler {
  constructor({
    store,
    scope,
    root = null,
    branch = '*',
    gitSha = null,
    mirrorPath = null,
    llm = null,
    budget = null,
    idleMs = DEFAULT_IDLE_MS,
    minTurns = DEFAULT_MIN_TURNS,
    minSalienceEvents = DEFAULT_MIN_SALIENCE,
    onResult = null,
    onError = null,
    now = () => Date.now(),
  } = {}) {
    this.store = store
    this.scope = scope
    this.root = root
    this.branch = branch
    this.gitSha = gitSha
    this.mirrorPath = mirrorPath
    this.llm = llm
    this.budget = budget
    this.idleMs = Math.max(10, Number(idleMs) || DEFAULT_IDLE_MS)
    this.minTurns = Math.max(1, Number(minTurns) || DEFAULT_MIN_TURNS)
    this.minSalienceEvents = Math.max(1, Number(minSalienceEvents) || DEFAULT_MIN_SALIENCE)
    this.onResult = onResult
    this.onError = onError
    this.now = now

    this.turnsSinceDream = 0
    this.salienceSinceDream = 0
    this.recentEvents = []
    this.lastActivityAt = null
    this.timer = null
    this.running = null
    this.disposed = false
  }

  shouldRun() {
    return this.turnsSinceDream >= this.minTurns || this.salienceSinceDream >= this.minSalienceEvents
  }

  noteTurn({ highSalience = false, events = [], branch = undefined, gitSha = undefined } = {}) {
    if (this.disposed) return
    this.turnsSinceDream++
    if (highSalience) this.salienceSinceDream++
    if (branch !== undefined) this.branch = branch
    if (gitSha !== undefined) this.gitSha = gitSha
    if (Array.isArray(events) && events.length) {
      this.recentEvents.push(...events)
      if (this.recentEvents.length > 200) this.recentEvents.splice(0, this.recentEvents.length - 200)
    }
    this.lastActivityAt = this.now()
    this._reschedule()
  }

  _reschedule() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    if (this.disposed || !this.shouldRun()) return
    this.timer = setTimeout(() => {
      this.timer = null
      if (this.disposed || !this.shouldRun()) return
      void this.triggerNow()
    }, this.idleMs)
    this.timer.unref?.()
  }

  async triggerNow(overrides = {}) {
    if (this.disposed) return { ok: false, skipped: 'disposed' }
    if (this.running) return this.running
    const eventsSnapshot = this.recentEvents.splice(0, this.recentEvents.length)
    const run = (async () => {
      try {
        const res = await runDream({
          store: this.store,
          scope: this.scope,
          root: this.root,
          branch: this.branch,
          gitSha: this.gitSha,
          mirrorPath: this.mirrorPath,
          recentEvents: eventsSnapshot,
          llm: this.llm,
          budget: this.budget,
          now: this.now(),
          ...overrides,
        })
        if (res?.ok && !overrides.dryRun) {
          this.turnsSinceDream = 0
          this.salienceSinceDream = 0
        }
        this.onResult?.(res)
        return res
      } catch (err) {
        this.onError?.(err)
        return { ok: false, error: err?.message ?? String(err) }
      } finally {
        this.running = null
      }
    })()
    this.running = run
    return run
  }

  stats() {
    return {
      turnsSinceDream: this.turnsSinceDream,
      salienceSinceDream: this.salienceSinceDream,
      bufferedEvents: this.recentEvents.length,
      lastActivityAt: this.lastActivityAt,
      running: Boolean(this.running),
      disposed: this.disposed,
      eligible: this.shouldRun(),
    }
  }

  dispose() {
    this.disposed = true
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    this.recentEvents.length = 0
  }
}

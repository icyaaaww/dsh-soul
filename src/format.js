import { bounded, oneLine } from './util.js'

const cleanCell = (value, max = 140) => {
  const s = oneLine(String(value ?? '')).replaceAll('|', '\\|').trim()
  return max > 0 ? bounded(s, max) : s
}

const fmtNum = (value, digits = 2) => {
  const n = Number(value)
  return Number.isFinite(n) ? n.toFixed(digits) : '-'
}

const fmtTime = value => {
  if (value === null || value === undefined || value === '') return 'never'
  if (typeof value === 'string') return value
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return 'never'
  try { return new Date(n).toISOString().replace('T', ' ').slice(0, 19) + 'Z' } catch { return String(value) }
}

function provenanceOf(item) {
  if (!item || typeof item !== 'object') return '-'
  const parts = []
  if (item.session && Number.isInteger(Number(item.seq)) && Number(item.seq) >= 0) {
    parts.push(`[${oneLine(String(item.session))}#${Number(item.seq)}]`)
  } else if (Number.isInteger(Number(item.seq)) && Number(item.seq) >= 0) {
    parts.push(`[#${Number(item.seq)}]`)
  }
  if (item.anchor && !String(item.anchor).startsWith('seq:')) {
    parts.push(oneLine(String(item.anchor)))
  }
  if (item.git_sha ?? item.gitSha) {
    parts.push(`@${String(item.git_sha ?? item.gitSha).slice(0, 7)}`)
  }
  return parts.length ? parts.join(' ') : '-'
}

function statusTagsOf(item, { history = false } = {}) {
  const tags = []
  if (item?.pin) tags.push('pin')
  if (item?.valid_to != null || item?.superseded_by || item?.supersededBy) {
    const by = item.superseded_by ?? item.supersededBy
    tags.push(history && by ? `superseded:${by}` : 'superseded')
  }
  if (item?.stale_check || item?.needsVerify) tags.push('needs-verify')
  if (item?.contradictedBy || item?.contradicted) tags.push('contradicted')
  if (item?.state && item.state !== 'active') tags.push(String(item.state))
  return tags.length ? tags.map(t => `[${t}]`).join(' ') : 'active'
}

/**
 * Format `/soul status` output as a concise, scannable Markdown summary.
 */
export function formatStatus(info = {}) {
  const mode = info.mode ?? 'auto'
  const profile = info.profile ?? 'default'
  const scope = info.scope ?? 'unknown'
  const branch = info.branch ?? '*'
  const counts = info.counts ?? {}
  const active = counts.active ?? info.active ?? info.byState?.active ?? 0
  const pinned = counts.pinned ?? info.pinned ?? 0
  const stale = counts.stale ?? info.stale ?? info.byState?.stale ?? 0
  const retired = counts.retired ?? info.retired ?? info.byState?.retired ?? 0
  const tombstoned = counts.tombstoned ?? info.tombstoned ?? info.byState?.tombstoned ?? 0
  const edges = info.edges ?? counts.edges ?? 0
  const spans = info.spans ?? counts.spans ?? 0

  const l0Tokens = info.l0Tokens ?? info.l0?.tokens ?? null
  const l0Budget = info.l0Budget ?? info.l0?.budget ?? null
  const cacheFrozen = info.cacheFrozen ?? info.l0?.frozen ?? true
  const cacheLabel = cacheFrozen ? 'frozen (KV-cache safe)' : 'unfrozen'

  const lines = [
    `## dsh-soul Status (${mode})`,
    `- Profile / Scope: \`${cleanCell(profile, 48)}\` · \`${cleanCell(scope, 80)}\` (branch: \`${cleanCell(branch, 48)}\`)`,
    `- Memory Nodes: ${active} active · ${pinned} pinned · ${stale} stale · ${retired} retired${tombstoned ? ` · ${tombstoned} tombstoned` : ''}`,
    `- Graph / Spans: ${edges} edges · ${spans} indexed spans`,
  ]

  if (l0Tokens !== null) {
    const budgetPart = l0Budget ? ` / ${l0Budget} tok` : ' tok'
    lines.push(`- L0 Prefix: ${l0Tokens}${budgetPart} · ${cacheLabel}`)
  } else {
    lines.push(`- L0 Prefix: ${cacheLabel}`)
  }

  if (info.lastDream !== undefined || info.dream !== undefined) {
    const dream = info.lastDream ?? info.dream
    const dreamText = typeof dream === 'object' && dream
      ? `${fmtTime(dream.at ?? dream.timestamp)}${dream.stage ? ` (${dream.stage})` : ''}`
      : fmtTime(dream)
    lines.push(`- Last Auto-Dream: ${dreamText}`)
  }

  if (info.watch || info.openWatches !== undefined) {
    const watch = info.watch
    if (watch && typeof watch === 'object') {
      lines.push(`- Open Watch: rev \`${cleanCell(watch.rev ?? watch.id, 16)}\` (${watch.remaining ?? '?'} tasks remaining)`)
    } else if (typeof info.openWatches === 'number') {
      lines.push(`- Open Watches: ${info.openWatches}`)
    }
  }

  if (info.mirrorPath) {
    lines.push(`- Mirror: \`${cleanCell(info.mirrorPath, 140)}\``)
  }

  return lines.join('\n')
}

function formatSpanHandle(span, depth) {
  const from = span.from ?? span.seq ?? 0
  const to = span.to ?? from
  const range = from === to ? `seq ${from}` : `seq ${from}-${to}`
  const sess = span.session ? `${oneLine(String(span.session))} ` : ''
  const raw = oneLine(String(span.window ?? span.excerpt ?? span.text ?? '')).trim()
  const limit = depth === 'l2' ? 400 : 80
  const snippet = bounded(raw, limit)
  return `- [${sess}${range}] ${snippet || '(empty)'}`
}

/**
 * Format `soul_recall` / `/soul recall` results into a compact L1 (or detailed L2) Markdown card.
 * Keeps default L1 payloads around ~350-700 tokens instead of 6-10 KB raw JSON.
 */
export function formatRecall(result = {}, { depth = 'l1', history = false } = {}) {
  const level = String(depth || 'l1').toLowerCase() === 'l2' ? 'l2' : 'l1'
  const hits = Array.isArray(result?.hits)
    ? result.hits
    : Array.isArray(result?.nodes) ? result.nodes : []
  const neighbors = Array.isArray(result?.neighbors)
    ? result.neighbors
    : Array.isArray(result?.neighbours) ? result.neighbours : []
  const spans = Array.isArray(result?.spans)
    ? result.spans
    : Array.isArray(result?.excerpts) ? result.excerpts : []

  const query = result?.query ? ` for "${cleanCell(result.query, 80)}"` : ''
  const lines = [
    `### Recall (${level.toUpperCase()}${history ? ', history' : ''})${query}`,
  ]

  if (!hits.length && !neighbors.length && !spans.length) {
    lines.push('_No matching memories or spans found._')
    return lines.join('\n')
  }

  const maxHits = level === 'l2' ? 10 : 5
  const shownHits = hits.slice(0, maxHits)
  if (shownHits.length) {
    lines.push('id | kind | Q | status | claim | source')
    lines.push('---|------|---|--------|-------|-------')
    for (const item of shownHits) {
      const id = cleanCell(item.id ?? '-', 24)
      const kind = cleanCell(item.kind ?? '-', 14)
      const q = fmtNum(item.q_value ?? item.qValue ?? 0.5, 2)
      const status = statusTagsOf(item, { history })
      const claim = cleanCell(item.claim ?? item.text ?? '', level === 'l2' ? 280 : 120)
      const src = provenanceOf(item)
      lines.push(`${id} | ${kind} | ${q} | ${status} | ${claim} | ${src}`)
      if (level === 'l2' && item.excerpt) {
        lines.push(`  > ${cleanCell(item.excerpt, 360)}`)
      }
    }
    if (hits.length > shownHits.length) {
      lines.push(`_(+${hits.length - shownHits.length} more hits; use depth=l2 or refine query)_`)
    }
  }

  const maxNeighbors = level === 'l2' ? 8 : 4
  const shownNeighbors = neighbors.slice(0, maxNeighbors)
  if (shownNeighbors.length) {
    lines.push('', 'Neighbors:')
    for (const nb of shownNeighbors) {
      const rel = nb.rel ? ` via ${nb.rel}` : ''
      lines.push(`- ${cleanCell(nb.id ?? '-', 20)} (${cleanCell(nb.kind ?? 'node', 12)}${rel}): ${cleanCell(nb.claim ?? nb.text ?? '', 100)}`)
    }
  }

  const maxSpans = level === 'l2' ? 8 : 5
  const shownSpans = spans.slice(0, maxSpans)
  if (shownSpans.length) {
    lines.push('', 'Spans:')
    for (const span of shownSpans) {
      lines.push(formatSpanHandle(span, level))
    }
  }

  return lines.join('\n')
}

/**
 * Format `/soul why` glass-box scoring breakdown (`BM25 | PPR | Decay A | Utility Q`) and provenance.
 */
export function formatWhy(trace = null) {
  if (!trace || typeof trace !== 'object') {
    return '## Recall Provenance (why)\n_No recent recall or L0 trace recorded._'
  }
  const items = Array.isArray(trace.items)
    ? trace.items
    : Array.isArray(trace.hits) ? trace.hits : []
  const lines = ['## Recall Provenance (why)']
  if (trace.query) lines.push(`- Query: "${cleanCell(trace.query, 100)}"`)
  if (trace.mode) lines.push(`- Mode: \`${cleanCell(trace.mode, 32)}\``)
  if (trace.router || trace.weights) {
    const w = trace.router ?? trace.weights
    const parts = Object.entries(w).map(([k, v]) => `${k}=${fmtNum(v, 2)}`)
    if (parts.length) lines.push(`- Edge Router: ${parts.join(', ')}`)
  }

  if (!items.length) {
    lines.push('_No scored candidates in trace._')
    return lines.join('\n')
  }

  lines.push('', 'id | BM25 | PPR | Decay A | Utility Q | Score | Provenance')
  lines.push('---|------|-----|---------|-----------|-------|-----------')
  for (const item of items.slice(0, 12)) {
    const s = item.scores ?? item
    const id = cleanCell(item.id ?? '-', 24)
    const bm25 = fmtNum(s.bm25 ?? s.lex ?? s.lexical, 3)
    const ppr = fmtNum(s.ppr ?? s.graph, 3)
    const decay = fmtNum(s.decay ?? s.A ?? s.availability, 3)
    const q = fmtNum(s.q ?? s.q_value ?? s.qValue ?? s.utility, 2)
    const total = fmtNum(s.score ?? s.total ?? s.final, 3)
    const prov = provenanceOf(item)
    lines.push(`${id} | ${bm25} | ${ppr} | ${decay} | ${q} | ${total} | ${prov}`)
  }
  return lines.join('\n')
}

/**
 * Format `/soul doctor` diagnostic output covering DB integrity, stale files, L0 pressure,
 * `AGENTS.md` conflicts, and `errorRing` recent errors.
 */
export function formatDoctor(report = {}) {
  const integrity = report.integrity ?? {}
  const dbOk = integrity.integrity === 'ok' && (integrity.foreignKeys ?? 0) === 0
  const staleFiles = Array.isArray(report.staleFiles) ? report.staleFiles : []
  const staleCount = report.staleCount ?? staleFiles.length
  const l0 = report.l0 ?? {}
  const pinnedTokens = l0.pinnedTokens ?? 0
  const l0Budget = l0.budget ?? 550
  const l0Ratio = l0Budget > 0 ? pinnedTokens / l0Budget : 0
  const l0Pressure = l0Ratio > 0.7

  const conflicts = Array.isArray(report.agentsConflicts)
    ? report.agentsConflicts
    : Array.isArray(report.conflicts) ? report.conflicts : []
  const errors = Array.isArray(report.errorRing)
    ? report.errorRing
    : Array.isArray(report.errors) ? report.errors : []

  const hasIssues = !dbOk || staleCount > 0 || l0Pressure || conflicts.length > 0 || errors.length > 0
  const overall = !dbOk ? 'ERROR' : hasIssues ? 'WARN' : 'OK'

  const lines = [
    `## dsh-soul Doctor [${overall}]`,
    `- SQLite Integrity: ${integrity.integrity ?? 'unknown'} · FK violations: ${integrity.foreignKeys ?? 0}${integrity.schemaVersion ? ` · schema v${integrity.schemaVersion}` : ''}${integrity.epoch !== undefined ? ` · epoch ${integrity.epoch}` : ''}`,
    `- Stale Files / Nodes: ${staleCount}${staleFiles.length ? ` (${staleFiles.slice(0, 5).map(f => cleanCell(typeof f === 'string' ? f : (f.path ?? f.anchor ?? f.id), 48)).join(', ')})` : ''}`,
    `- L0 Pin Budget Pressure: ${pinnedTokens} / ${l0Budget} tok (${Math.round(l0Ratio * 100)}%)${l0Pressure ? ' [WARN: pins exceed 70% of L0 budget]' : ''}`,
    `- AGENTS.md / CLAUDE.md Conflicts: ${conflicts.length}`,
  ]

  if (conflicts.length) {
    for (const conflict of conflicts.slice(0, 6)) {
      const claim = cleanCell(conflict.node?.claim ?? conflict.claim ?? '-', 80)
      const axiom = cleanCell(conflict.axiom?.text ?? conflict.axiom ?? '-', 80)
      const reason = cleanCell(conflict.reason ?? 'conflict', 32)
      lines.push(`  - [${reason}] memory "${claim}" vs axiom "${axiom}"`)
    }
  }

  lines.push(`- Recent Caught Errors (errorRing): ${errors.length}`)
  if (errors.length) {
    for (const err of errors.slice(-8)) {
      const at = fmtTime(err.at ?? err.time ?? err.ts)
      const where = cleanCell(err.where ?? err.source ?? err.code ?? 'runtime', 32)
      const msg = cleanCell(err.message ?? err.error ?? String(err), 120)
      lines.push(`  - [${at}] ${where}: ${msg}`)
    }
  }

  if (hasIssues) {
    lines.push('', '_Tip: run `/soul doctor --reindex` to rebuild derived indexes or `/soul sync` to refresh MEMORY.md._')
  }

  return lines.join('\n')
}

function buildSimpleLineDiff(before, after, maxLines = 40) {
  const oldLines = String(before ?? '').split(/\r?\n/)
  const newLines = String(after ?? '').split(/\r?\n/)
  const oldSet = new Set(oldLines)
  const newSet = new Set(newLines)
  const diff = []
  for (const line of oldLines) {
    if (!newSet.has(line)) diff.push(`- ${line}`)
  }
  for (const line of newLines) {
    if (!oldSet.has(line)) diff.push(`+ ${line}`)
  }
  if (diff.length > maxLines) {
    return [...diff.slice(0, maxLines), `... (${diff.length - maxLines} more diff lines)`]
  }
  return diff
}

/**
 * Format an evolution proposal / episode diff & ACE atomic bullet summary for human review.
 */
export function formatEvolveDiff(proposal = null) {
  if (!proposal || typeof proposal !== 'object') {
    return '## Evolution Diff\n_No evolution proposal available._'
  }

  const target = proposal.target ?? proposal.component ?? proposal.path ?? 'unknown'
  const state = proposal.state ?? proposal.status ?? 'draft'
  const lines = [
    `## Evolution Diff: \`${cleanCell(target, 64)}\` (${cleanCell(state, 24)})`,
  ]
  if (proposal.episode || proposal.rev) {
    const meta = [
      proposal.episode ? `episode=${cleanCell(proposal.episode, 24)}` : null,
      proposal.rev ? `rev=${cleanCell(proposal.rev, 16)}` : null,
      proposal.parent ? `parent=${cleanCell(proposal.parent, 16)}` : null,
    ].filter(Boolean)
    lines.push(`- Lineage: ${meta.join(' · ')}`)
  }
  if (proposal.reason) lines.push(`- Reason: ${cleanCell(proposal.reason, 140)}`)
  if (proposal.lesson) {
    const lessonText = typeof proposal.lesson === 'string'
      ? proposal.lesson
      : (proposal.lesson.summary ?? proposal.lesson.id ?? '')
    if (lessonText) lines.push(`- Lesson: ${cleanCell(lessonText, 140)}`)
  }

  const ops = Array.isArray(proposal.ops)
    ? proposal.ops
    : Array.isArray(proposal.bullets) ? proposal.bullets : []
  if (ops.length) {
    lines.push('', '### ACE Atomic Bullet Deltas')
    for (const op of ops) {
      const action = String(op.op ?? op.action ?? 'UPDATE').toUpperCase()
      const bid = op.id ? ` [${cleanCell(op.id, 16)}]` : ''
      const phase = op.phase ? ` (phase:${cleanCell(op.phase, 16)})` : ''
      const text = cleanCell(op.text ?? op.content ?? op.claim ?? '', 140)
      lines.push(`- ${action}${bid}${phase}: ${text}`)
    }
  }

  let diffLines = []
  if (typeof proposal.diff === 'string' && proposal.diff.trim()) {
    diffLines = proposal.diff.trim().split(/\r?\n/)
  } else if (proposal.before !== undefined || proposal.after !== undefined) {
    diffLines = buildSimpleLineDiff(proposal.before, proposal.after)
  }
  if (diffLines.length) {
    lines.push('', '```diff', ...diffLines.slice(0, 60))
    if (diffLines.length > 60) lines.push(`... (${diffLines.length - 60} more lines)`)
    lines.push('```')
  }

  if (proposal.verdict || proposal.trials) {
    const t = proposal.trials ?? proposal.verdict
    if (typeof t === 'string') {
      lines.push('', `- Verdict: ${cleanCell(t, 120)}`)
    } else if (t && typeof t === 'object') {
      const parts = []
      if (t.qualityWins !== undefined) parts.push(`qualityWins=${t.qualityWins}`)
      if (t.efficiencyWins !== undefined) parts.push(`efficiencyWins=${t.efficiencyWins}`)
      if (t.regressions !== undefined) parts.push(`regressions=${t.regressions}`)
      if (t.passed !== undefined) parts.push(`passed=${t.passed}`)
      if (parts.length) lines.push('', `- Verification: ${parts.join(' · ')}`)
    }
  }

  return lines.join('\n')
}

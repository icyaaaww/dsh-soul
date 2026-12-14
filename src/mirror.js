import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { bounded, entities, hash, NODE_TERMS, oneLine, redact, similarity, terms as termSet } from './util.js'

const AGENTS_BEGIN = '<!-- dsh-soul:begin -->'
const AGENTS_END = '<!-- dsh-soul:end -->'

const META_RE = /<!--\s*dsh-soul:meta\s+([^>]*?)-->/i
const ENTRY_META_RE = /<!--\s*([^>]*?\bid:[^\s>]+[^>]*?)-->/i
const FORGET_RE = /<!--\s*forget(?:\s*:\s*([^>]*?))?\s*-->/i
const PROVENANCE_RE = /\s*\[[^\[\]\s#]+#\d+\]\s*$/

const NEGATIVE_POLARITY = /(?:不要|不能|禁止|别|不许|(?<![\w-])(?:don't|do not|never|avoid|forbid|no)\b)/i
const POSITIVE_POLARITY = /(?:必须|只能|只准|务必|始终|(?<![\w-])(?:must|always|only|use|prefer|require)\b)/i

const SLOT_GROUPS = [
  ['npm', 'pnpm', 'yarn', 'bun'],
  ['jest', 'vitest', 'mocha', 'pytest'],
  ['webpack', 'vite', 'esbuild', 'rspack', 'rollup'],
  ['prisma', 'drizzle', 'typeorm', 'sequelize'],
  ['eslint', 'biome', 'oxlint'],
  ['sqlite', 'postgres', 'postgresql', 'mysql', 'mongodb', 'redis'],
]

function safeSegment(value, fallback = 'default') {
  const cleaned = String(value ?? '').trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .replace(/\.{2,}/g, '_')
  return cleaned || fallback
}

/**
 * Default external Glass-Box mirror path under DSH_HOME.
 * Never touches the repository working tree or `git status`.
 */
export function defaultMirrorPath(dshHome, profile, repoScope) {
  if (!dshHome) throw new Error('defaultMirrorPath requires dshHome')
  return join(
    String(dshHome),
    'dsh-soul',
    safeSegment(profile, 'default'),
    'repos',
    safeSegment(repoScope, 'global'),
    'MEMORY.md',
  )
}

/** Strictly opt-in in-repo mirror path (enabled via `/soul init --repo`). */
export function repoMirrorPath(repoRoot) {
  if (!repoRoot) throw new Error('repoMirrorPath requires repoRoot')
  return join(String(repoRoot), '.dsh-soul', 'MEMORY.md')
}

/** Default human-input sanitizer matching `dsh-soul` anti-injection & secret redaction rules. */
export function sanitizeMirrorText(text) {
  return bounded(oneLine(redact(String(text ?? '').trim())), 400).trim()
}

function parseKvComment(body) {
  const out = {}
  for (const match of String(body ?? '').matchAll(/([a-zA-Z_][a-zA-Z0-9_-]*):([^\s]+)/g)) {
    out[match[1].toLowerCase()] = match[2]
  }
  return out
}

function sortNodesDeterministic(nodes) {
  return [...nodes].sort((a, b) =>
    (Number(Boolean(b.pin)) - Number(Boolean(a.pin)))
    || ((Number(b.q_value) || 0.5) - (Number(a.q_value) || 0.5))
    || ((Number(a.created) || 0) - (Number(b.created) || 0))
    || String(a.id).localeCompare(String(b.id)))
}

function formatBullet(node) {
  const claim = sanitizeMirrorText(node.claim)
  const branch = String(node.branch || '*').replace(/\s+/g, '')
  const pin = node.pin ? 1 : 0
  const prov = node.session && Number.isInteger(Number(node.seq)) && Number(node.seq) >= 0
    ? ` [${oneLine(String(node.session))}#${Number(node.seq)}]`
    : ''
  return `- ${claim}${prov} <!-- id:${node.id} kind:${node.kind || 'constraint'} branch:${branch} pin:${pin} -->`
}

/**
 * Render active durable memory nodes into clean, deterministic, human-editable Markdown.
 */
export function renderMemoryMarkdown(nodes = [], meta = {}) {
  const scope = meta.scope ? oneLine(String(meta.scope)).replace(/\s+/g, '') : 'default'
  const branch = meta.branch ? oneLine(String(meta.branch)).replace(/\s+/g, '') : '*'
  const gitSha = meta.gitSha ?? meta.git_sha ?? null
  const active = (nodes ?? []).filter(node =>
    node && (!node.state || node.state === 'active') && node.valid_to == null && String(node.claim ?? '').trim())

  const pinned = sortNodesDeterministic(active.filter(n => Boolean(n.pin)))
  const rest = active.filter(n => !n.pin)
  const constraints = sortNodesDeterministic(rest.filter(n => n.kind === 'constraint'))
  const decisions = sortNodesDeterministic(rest.filter(n => n.kind === 'decision'))
  const procedural = sortNodesDeterministic(rest.filter(n =>
    n.kind === 'procedural' || n.kind === 'strategy' || n.kind === 'reference'))
  const others = sortNodesDeterministic(rest.filter(n =>
    !['constraint', 'decision', 'procedural', 'strategy', 'reference'].includes(n.kind)))

  const metaParts = [`scope:${scope}`, `branch:${branch}`]
  if (gitSha) metaParts.push(`git_sha:${oneLine(String(gitSha)).replace(/\s+/g, '')}`)

  const lines = [
    '# dsh-soul Memory Mirror',
    '',
    `<!-- dsh-soul:meta ${metaParts.join(' ')} -->`,
    '> Edit any bullet directly to update memory (human edits win). Add `- ...` to pin a rule. Append `<!-- forget -->` to permanently tombstone a rule.',
    '',
  ]

  const sections = [
    ['Pinned Invariants', pinned],
    ['Constraints', constraints],
    ['Decisions', decisions],
    ['Procedural Rules', procedural],
  ]
  if (others.length) sections.push(['Other Notes', others])

  for (const [title, list] of sections) {
    lines.push(`## ${title}`)
    if (!list.length) lines.push('_None._')
    else for (const node of list) lines.push(formatBullet(node))
    lines.push('')
  }

  return lines.join('\n')
}

function sectionKind(heading) {
  const lower = String(heading ?? '').toLowerCase()
  if (lower.includes('decision')) return 'decision'
  if (lower.includes('procedural') || lower.includes('rule') || lower.includes('strategy')) return 'procedural'
  if (lower.includes('other')) return 'reference'
  return 'constraint'
}

/**
 * Parse a `MEMORY.md` file back into structured metadata and entries.
 */
export function parseMemoryMarkdown(markdown) {
  const text = String(markdown ?? '')
  const metaMatch = META_RE.exec(text)
  const rawMeta = metaMatch ? parseKvComment(metaMatch[1]) : {}
  const meta = {
    scope: rawMeta.scope ?? null,
    branch: rawMeta.branch ?? null,
    gitSha: rawMeta.git_sha ?? null,
  }

  const entries = []
  let currentSection = 'Pinned Invariants'
  const rawLines = text.split(/\r?\n/)
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]
    const heading = /^#{1,6}\s+(.+)$/.exec(line.trim())
    if (heading) {
      currentSection = heading[1].trim()
      continue
    }
    const bullet = /^\s*[-*]\s+(.+)$/.exec(line)
    if (!bullet) continue
    let body = bullet[1].trim()
    const forgetMatch = FORGET_RE.exec(body)
    const forget = Boolean(forgetMatch)
    const forgetReason = forgetMatch?.[1]?.trim() || null
    body = body.replace(FORGET_RE, '').trim()

    const kvMatch = ENTRY_META_RE.exec(body)
    const kv = kvMatch ? parseKvComment(kvMatch[1]) : {}
    body = body.replace(/<!--[\s\S]*?-->/g, '').trim()
    body = body.replace(PROVENANCE_RE, '').trim()

    const isPinnedSection = currentSection.toLowerCase().includes('pinned')
    entries.push({
      id: kv.id ?? null,
      kind: kv.kind ?? sectionKind(currentSection),
      branch: kv.branch ?? (isPinnedSection ? '*' : (meta.branch ?? '*')),
      pin: kv.pin !== undefined ? kv.pin === '1' : true,
      text: body,
      forget,
      forgetReason,
      section: currentSection,
      line: i + 1,
    })
  }
  return { meta, entries }
}

function tableColumns(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name))
  } catch {
    return new Set()
  }
}

function hasTable(db, table) {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
  } catch {
    return false
  }
}

function syncMetaKey(scope, filePath) {
  return `mirror:state:${hash(`${scope}\u0000${resolve(filePath)}`)}`
}

function loadSyncState(store, scope, filePath) {
  try {
    const raw = store.readMeta?.(syncMetaKey(scope, filePath))
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

function saveSyncState(store, scope, filePath, state) {
  try {
    store.writeMeta?.(syncMetaKey(scope, filePath), JSON.stringify(state))
  } catch { /* ignore if read-only */ }
}

function activeNodesForBranch(store, scope, branch, nodeCols) {
  const all = store.activeNodes(scope)
  if (!branch || branch === '*' || !nodeCols.has('branch')) return all
  return all.filter(node => !node.branch || node.branch === '*' || node.branch === branch)
}

function createExplicitTombstone(store, scope, row, reason, now) {
  const db = store.db
  db.prepare("UPDATE node SET state='tombstoned', pin=0, valid_to=?, seen=? WHERE id=? AND scope=?")
    .run(now, now, row.id, scope)

  if (typeof store.addTombstone === 'function') {
    store.addTombstone(scope, {
      id: row.id,
      claim: row.claim,
      reason: reason || 'mirror_forget',
    })
    return
  }

  const claimHash = hash(row.claim)
  const termsJson = JSON.stringify(termSet(row.claim, NODE_TERMS))
  const entitiesJson = JSON.stringify(entities(row.claim))
  if (hasTable(db, 'tombstone')) {
    db.prepare(`INSERT OR REPLACE INTO tombstone(id, scope, claim_hash, terms, entities, reason, created)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(`tomb-${hash(`${scope}\u0000${row.id}`).slice(0, 16)}`, scope, claimHash, termsJson, entitiesJson, reason || 'mirror_forget', now)
    return
  }

  // Fallback for pre-v10 databases that have not created the `tombstone` table yet.
  const key = `tombstones:${scope}`
  const existing = (() => {
    try { return JSON.parse(store.readMeta?.(key) ?? '[]') } catch { return [] }
  })()
  existing.push({ id: row.id, claim_hash: claimHash, reason: reason || 'mirror_forget', created: now })
  store.writeMeta?.(key, JSON.stringify(existing.slice(-200)))
}

/**
 * Bidirectional human-wins Glass-Box sync between SQLite and `MEMORY.md`.
 *
 * Performance: uses `statSync` mtime + SHA-256 fast-path (<5ms).
 * Safety:
 *   - All human edits and newly added bullets pass through `bounded(oneLine(redact(text)), 400)`.
 *   - NEVER auto-creates permanent `tombstone` rows on implicit file-sync diffs.
 *   - If `branch` or `gitSha` changed since last render, skips deletions and re-renders for the active branch.
 *   - On the same branch/SHA, removed lines become reversible `retired` (unpinned), NOT tombstoned.
 *   - Only an explicit `<!-- forget -->` marker creates a tombstone.
 */
export function syncMirror({
  filePath,
  store,
  scope,
  branch = '*',
  gitSha = null,
  sanitize = sanitizeMirrorText,
  createIfMissing = true,
} = {}) {
  if (!filePath) throw new Error('syncMirror requires filePath')
  if (!store || !scope) throw new Error('syncMirror requires store and scope')

  const now = typeof store.now === 'function' ? store.now() : Date.now()
  const nodeCols = tableColumns(store.db, 'node')
  const prev = loadSyncState(store, scope, filePath)
  const activeBranch = branch || '*'

  const result = {
    action: 'noop',
    filePath,
    branch: activeBranch,
    gitSha: gitSha ?? null,
    added: [],
    updated: [],
    retired: [],
    tombstoned: [],
    skippedDeletions: 0,
    branchChanged: false,
    shaChanged: false,
    written: false,
  }

  const writeRendered = () => {
    const nodes = activeNodesForBranch(store, scope, activeBranch, nodeCols)
    const rendered = renderMemoryMarkdown(nodes, { scope, branch: activeBranch, gitSha })
    const renderedSha = hash(rendered)
    const existed = existsSync(filePath)
    let onDiskSha = null
    if (existed) {
      try { onDiskSha = hash(readFileSync(filePath, 'utf8')) } catch { onDiskSha = null }
    }
    if (!existed || onDiskSha !== renderedSha) {
      mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(filePath, rendered, 'utf8')
      result.written = true
    }
    const st = statSync(filePath)
    saveSyncState(store, scope, filePath, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      sha256: renderedSha,
      branch: activeBranch,
      gitSha: gitSha ?? null,
      renderedIds: nodes.map(n => n.id),
      updatedAt: now,
    })
    return nodes
  }

  if (!existsSync(filePath)) {
    if (!createIfMissing) {
      result.action = 'missing'
      return result
    }
    writeRendered()
    result.action = 'created'
    return result
  }

  const stat = statSync(filePath)
  const branchChangedFromPrev = Boolean(prev?.branch && prev.branch !== activeBranch)
  const shaChangedFromPrev = Boolean(gitSha && prev?.gitSha && prev.gitSha !== gitSha)
  const racyWindow = Math.abs(Date.now() - stat.mtimeMs) < 50

  // Fast path (git racy-clean style): mtime + byte size unchanged outside the OS timer granularity window.
  if (prev && !racyWindow && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size
    && !branchChangedFromPrev && !shaChangedFromPrev) {
    const nodes = activeNodesForBranch(store, scope, activeBranch, nodeCols)
    const rendered = renderMemoryMarkdown(nodes, { scope, branch: activeBranch, gitSha })
    const renderedSha = hash(rendered)
    if (renderedSha === prev.sha256) {
      return result
    }
    // DB changed since last render; flush updated DB state to mirror.
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, rendered, 'utf8')
    const nextStat = statSync(filePath)
    saveSyncState(store, scope, filePath, {
      mtimeMs: nextStat.mtimeMs,
      size: nextStat.size,
      sha256: renderedSha,
      branch: activeBranch,
      gitSha: gitSha ?? null,
      renderedIds: nodes.map(n => n.id),
      updatedAt: now,
    })
    result.action = 'rendered'
    result.written = true
    return result
  }

  const raw = readFileSync(filePath, 'utf8')
  const fileSha = hash(raw)

  // File touched without content modification; only re-render if branch/SHA or DB changed.
  if (prev && prev.sha256 === fileSha) {
    result.branchChanged = branchChangedFromPrev
    result.shaChanged = shaChangedFromPrev
    writeRendered()
    result.action = result.written ? 'rendered' : 'noop'
    return result
  }

  const parsed = parseMemoryMarkdown(raw)
  const branchChanged = branchChangedFromPrev || Boolean(parsed.meta.branch && parsed.meta.branch !== activeBranch)
  const shaChanged = shaChangedFromPrev || Boolean(gitSha && parsed.meta.gitSha && parsed.meta.gitSha !== gitSha)
  result.branchChanged = branchChanged
  result.shaChanged = shaChanged

  const presentIds = new Set()
  const tombstonedIds = new Set()

  store.tx(() => {
    const existingActiveClaims = new Set(
      store.activeNodes(scope).map(n => sanitize(n.claim)),
    )

    for (const entry of parsed.entries) {
      if (entry.id) {
        presentIds.add(entry.id)
        const row = store.nodeRow(entry.id)
        if (!row || row.scope !== scope) continue

        if (entry.forget) {
          createExplicitTombstone(store, scope, row, entry.forgetReason || 'mirror_forget', now)
          tombstonedIds.add(entry.id)
          result.tombstoned.push(entry.id)
          continue
        }

        const sanitized = sanitize(entry.text)
        if (!sanitized) continue
        const nextPin = entry.pin ? 1 : 0
        const changedClaim = sanitized !== row.claim
        const changedPin = nextPin !== (row.pin ? 1 : 0)
        if (changedClaim || changedPin) {
          const sets = ['claim=?', 'terms=?', 'pin=?', "source='human_edit'", 'seen=?']
          const vals = [sanitized, JSON.stringify(termSet(sanitized, NODE_TERMS)), nextPin, now]
          if (nodeCols.has('q_value')) { sets.push('q_value=?'); vals.push(1.0) }
          if (row.state === 'retired') { sets.push("state='active'", 'valid_to=NULL') }
          vals.push(entry.id, scope)
          store.db.prepare(`UPDATE node SET ${sets.join(', ')} WHERE id=? AND scope=?`).run(...vals)
          if (changedClaim) store.indexMentions([{ id: entry.id, scope, claim: sanitized }])
          result.updated.push(entry.id)
        }
        continue
      }

      // Newly added human bullet (no existing `<!-- id:... -->`).
      if (entry.forget) continue
      const sanitized = sanitize(entry.text)
      if (!sanitized) continue
      if (existingActiveClaims.has(sanitized)) continue
      existingActiveClaims.add(sanitized)

      const newId = `human-${hash(`${scope}\u0000${sanitized}`).slice(0, 16)}`
      const kind = entry.kind || 'constraint'
      store.db.prepare(`INSERT INTO node(
        id,scope,kind,claim,terms,anchor,hash,source,seq,pin,valid_from,valid_to,recorded_at,
        weight,support,hits,state,created,seen,session,salience,turn) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET claim=excluded.claim, terms=excluded.terms, pin=1,
          source='human', state='active', valid_to=NULL, seen=excluded.seen`)
        .run(
          newId, scope, kind, sanitized, JSON.stringify(termSet(sanitized, NODE_TERMS)),
          null, null, 'human', 0, 1, now, null, now,
          1, 1, 0, 'active', now, now, null, 1, null,
        )
      const extras = []
      const extraVals = []
      if (nodeCols.has('q_value')) { extras.push('q_value=?'); extraVals.push(1.0) }
      if (nodeCols.has('branch')) { extras.push('branch=?'); extraVals.push(entry.branch || '*') }
      if (nodeCols.has('git_sha') && gitSha) { extras.push('git_sha=?'); extraVals.push(gitSha) }
      if (extras.length) {
        store.db.prepare(`UPDATE node SET ${extras.join(', ')} WHERE id=? AND scope=?`).run(...extraVals, newId, scope)
      }
      store.indexMentions([{ id: newId, scope, claim: sanitized }])
      presentIds.add(newId)
      result.added.push(newId)
    }

    // Branch-Safe Deletion Rule:
    // NEVER create tombstones on implicit deletions. If branch or gitSha changed, skip deletions entirely.
    // On the same branch & gitSha, missing lines become reversible `retired` (unpinned).
    const prevIds = Array.isArray(prev?.renderedIds) ? prev.renderedIds : []
    const missingIds = prevIds.filter(id => !presentIds.has(id) && !tombstonedIds.has(id))
    if (missingIds.length) {
      if (branchChanged || shaChanged) {
        result.skippedDeletions = missingIds.length
      } else {
        const retire = store.db.prepare(
          "UPDATE node SET state='retired', pin=0, seen=? WHERE id=? AND scope=? AND state='active'",
        )
        for (const id of missingIds) {
          const info = retire.run(now, id, scope)
          if (info.changes) result.retired.push(id)
        }
      }
    }
  })

  writeRendered()
  result.action = (result.added.length || result.updated.length || result.retired.length || result.tombstoned.length)
    ? 'synced'
    : (result.written ? 'rendered' : 'noop')
  return result
}

function competingSlot(aText, bText) {
  const aLower = String(aText ?? '').toLowerCase()
  const bLower = String(bText ?? '').toLowerCase()
  for (const group of SLOT_GROUPS) {
    const aHits = group.filter(tok => new RegExp(`\\b${tok}\\b`, 'i').test(aLower))
    const bHits = group.filter(tok => new RegExp(`\\b${tok}\\b`, 'i').test(bLower))
    if (aHits.length === 1 && bHits.length === 1 && aHits[0] !== bHits[0]) {
      return `${aHits[0]} vs ${bHits[0]}`
    }
  }
  return null
}

/**
 * Compare candidate memory nodes against read-only repo axioms (`AGENTS.md` / `CLAUDE.md`)
 * to identify duplicates (skip auto-memorizing) and conflicts (report in `/soul doctor`).
 */
export function detectAxiomConflicts(axioms = [], nodes = []) {
  const duplicates = []
  const conflicts = []
  for (const node of nodes ?? []) {
    if (!node || (node.state && node.state !== 'active') || node.valid_to != null) continue
    const claim = oneLine(String(node.claim ?? '')).trim()
    if (!claim) continue
    const nodeTerms = termSet(claim, NODE_TERMS)
    const nodeNeg = NEGATIVE_POLARITY.test(claim)
    const nodePos = POSITIVE_POLARITY.test(claim)

    for (const axiom of axioms) {
      const axText = axiom.text
      const sim = similarity(nodeTerms, axiom.terms)
      if (claim.toLowerCase() === axText.toLowerCase() || sim >= 0.75) {
        if ((nodeNeg && !NEGATIVE_POLARITY.test(axText) && POSITIVE_POLARITY.test(axText))
          || (nodePos && !nodeNeg && NEGATIVE_POLARITY.test(axText))) {
          conflicts.push({ node, axiom, reason: 'polarity_conflict' })
        } else {
          duplicates.push({ node, axiom })
        }
        continue
      }
      const slot = competingSlot(claim, axText)
      if (slot && (sim >= 0.15 || node.kind === 'constraint' || node.kind === 'decision')) {
        conflicts.push({ node, axiom, reason: `slot_conflict:${slot}` })
        continue
      }
      if (sim >= 0.35 && ((nodeNeg && !NEGATIVE_POLARITY.test(axText) && POSITIVE_POLARITY.test(axText))
        || (nodePos && !nodeNeg && NEGATIVE_POLARITY.test(axText)))) {
        conflicts.push({ node, axiom, reason: 'polarity_conflict' })
      }
    }
  }
  return { duplicates, conflicts }
}

/**
 * Read-only detection of `AGENTS.md` / `CLAUDE.md` rules so auto-memory avoids duplicating
 * Tier-0 repo axioms and `/soul doctor` can surface rule conflicts.
 */
export function readRepoAxioms(repoRoot, nodes = null) {
  const candidates = ['AGENTS.md', 'CLAUDE.md', join('.claude', 'CLAUDE.md')]
  const files = []
  const axioms = []
  const exported = []

  if (repoRoot && existsSync(repoRoot)) {
    for (const rel of candidates) {
      const full = join(repoRoot, rel)
      if (!existsSync(full)) continue
      let content = ''
      try { content = readFileSync(full, 'utf8') } catch { continue }
      files.push(rel.replaceAll('\\', '/'))

      let inExported = false
      const lines = content.split(/\r?\n/)
      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim()
        if (trimmed.includes(AGENTS_BEGIN)) { inExported = true; continue }
        if (trimmed.includes(AGENTS_END)) { inExported = false; continue }
        const bullet = /^[-*]\s+(.+)$/.exec(trimmed)
        if (!bullet) continue
        const text = oneLine(bullet[1].replace(/<!--[\s\S]*?-->/g, '')).trim()
        if (text.length < 4) continue
        const item = {
          source: rel.replaceAll('\\', '/'),
          line: i + 1,
          text,
          terms: termSet(text, NODE_TERMS),
        }
        if (inExported) exported.push(item)
        else axioms.push(item)
      }
    }
  }

  const checked = Array.isArray(nodes) ? detectAxiomConflicts(axioms, nodes) : { duplicates: [], conflicts: [] }
  return {
    files,
    axioms,
    exported,
    duplicates: checked.duplicates,
    conflicts: checked.conflicts,
  }
}

/**
 * Graduate high-Q pinned invariants into a clearly delimited
 * `<!-- dsh-soul:begin --> ... <!-- dsh-soul:end -->` section of `AGENTS.md`.
 */
export function exportAgentsMd({
  repoRoot,
  nodes = [],
  dryRun = false,
  minQ = 0.6,
  maxItems = 25,
  targetFile = 'AGENTS.md',
} = {}) {
  if (!repoRoot) throw new Error('exportAgentsMd requires repoRoot')
  const filePath = join(String(repoRoot), targetFile)
  const existed = existsSync(filePath)
  const existingContent = existed ? readFileSync(filePath, 'utf8') : ''

  // Read existing human-authored axioms outside our delimited section to avoid duplicating them.
  const humanContent = existingContent.replace(
    new RegExp(`${AGENTS_BEGIN}[\\s\\S]*?${AGENTS_END}`, 'g'),
    '',
  )
  const humanLines = new Set(
    humanContent
      .split(/\r?\n/)
      .map(line => /^[-*]\s+(.+)$/.exec(line.trim())?.[1]?.trim().toLowerCase())
      .filter(Boolean),
  )

  const eligible = sortNodesDeterministic(
    (nodes ?? []).filter(node => {
      if (!node || !node.pin) return false
      if (node.state && node.state !== 'active') return false
      if (node.valid_to != null) return false
      // If a pre-v10 row lacks `q_value`, treat pinned invariants as eligible; explicit q_value must meet minQ.
      const q = node.q_value === undefined || node.q_value === null ? 0.75 : Number(node.q_value)
      return Number.isFinite(q) && q >= minQ
    }),
  )

  const exported = []
  const seenClaims = new Set()
  for (const node of eligible) {
    if (exported.length >= maxItems) break
    const claim = sanitizeMirrorText(node.claim)
    if (!claim) continue
    const lower = claim.toLowerCase()
    if (seenClaims.has(lower) || humanLines.has(lower)) continue
    seenClaims.add(lower)
    exported.push({ id: node.id, kind: node.kind || 'constraint', claim, qValue: Number(node.q_value ?? 0.75) })
  }

  const blockLines = [
    AGENTS_BEGIN,
    '## dsh-soul Graduated Invariants',
    ...(exported.length
      ? exported.map(item => `- ${item.claim}`)
      : ['_No graduated invariants yet._']),
    AGENTS_END,
  ]
  const block = blockLines.join('\n')

  const sectionRe = new RegExp(`${AGENTS_BEGIN}[\\s\\S]*?${AGENTS_END}`)
  let nextContent
  if (sectionRe.test(existingContent)) {
    nextContent = existingContent.replace(sectionRe, block)
  } else if (existingContent.trim()) {
    nextContent = `${existingContent.replace(/\s+$/, '')}\n\n${block}\n`
  } else {
    nextContent = `# AGENTS.md\n\n${block}\n`
  }

  const changed = nextContent !== existingContent
  let written = false
  if (!dryRun && (changed || !existed)) {
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, nextContent, 'utf8')
    written = true
  }

  return {
    filePath,
    dryRun: Boolean(dryRun),
    written,
    changed,
    count: exported.length,
    exported,
    content: nextContent,
  }
}

export const AGENTS_MARKERS = Object.freeze({ begin: AGENTS_BEGIN, end: AGENTS_END })

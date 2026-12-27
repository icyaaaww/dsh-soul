import { readFileSync, statSync, existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { bounded, estTokens, oneLine, hash, similarity, terms as termSet, entities as entitySet, isInstance, NODE_TERMS } from './util.js'
import { rankedRecall } from './graph-search.js'
import { cueCandidates } from './recall-cues.js'
import { extract, normalize, project } from './skeleton.js'
import { memoryView, propagate, render, fadeAvailability, updateQ, routeQueryWeights, patchCoactivation } from './graph-memory.js'
import { promoteUncovered } from './consolidation.js'
import { isGuardedConflict, propagateSelfHealWave, broadcastStressedWave, formatStressedPrefix } from './healer.js'
import { parseSymbolAnchor, symbolHashFor, verifySymbolStaleness } from './symbol-hash.js'
import { localHashEmbed } from './embedder.js'
import { GngTopology } from './gng.js'
import { packSubmodularL0 } from './submodular.js'
import { CORRECTION } from './observe.js'

/**
 * Session-side memory: buffer raw surface events, then compile them into nodes at turn end.
 *
 * The buffer holds events, not blocks, so exactly one normalizer (`skeleton.normalize`) decides
 * what a block is. Two normalizers would drift, and the drift would show up as silently
 * missing constraints rather than as an error.
 */

export class MemoryBuffer {
  constructor({ maxEvents = 800 } = {}) {
    this.maxEvents = maxEvents
    this.sessions = new Map()
  }

  /**
   * Buffer one event. Its `seq` is the host's event seq when known — the one coordinate that
   * node anchors, the span index and `soul_expand` share — and -1 otherwise.
   */
  push(sessionId, event) {
    if (!sessionId || !event) return
    const entry = this.sessions.get(sessionId) ?? { events: [] }
    entry.events.push({ ...event, seq: Number.isInteger(event.seq) && event.seq >= 0 ? event.seq : -1 })
    if (entry.events.length > this.maxEvents) entry.events.splice(0, entry.events.length - this.maxEvents)
    this.sessions.set(sessionId, entry)
  }

  /** Give the newest unsettled buffered event that matches its host seq. Returns true on a match. */
  settle(sessionId, matches, seq) {
    const events = this.sessions.get(sessionId)?.events ?? []
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].seq === -1 && matches(events[i])) { events[i].seq = seq; return true }
    }
    return false
  }

  /** Drain the buffer: a turn is compiled once, then forgotten, so a crash costs one turn. */
  take(sessionId) {
    const entry = this.sessions.get(sessionId)
    this.sessions.delete(sessionId)
    return entry?.events ?? []
  }

  peek(sessionId) { return this.sessions.get(sessionId)?.events ?? [] }
  clear(sessionId) { this.sessions.delete(sessionId) }
  get size() { return this.sessions.size }
}

const currentTurn = (store, scope) => Number(store.readMeta(`turns:${scope}`) ?? 0)

/** Build deterministic contextual metadata header for `node_fts` (`[kind:... branch:... files:...]`). */
export function buildNodeContextText(node) {
  const parts = []
  if (node?.kind) parts.push(`kind:${node.kind}`)
  const branch = typeof node?.branch === 'string' && node.branch.trim() ? node.branch.trim() : '*'
  parts.push(`branch:${branch}`)
  const files = new Set()
  if (node?.anchor && String(node.anchor).startsWith('file:')) files.add(String(node.anchor).slice(5))
  for (const e of entitySet(node?.claim ?? '')) if (e.includes('/')) files.add(e)
  if (files.size) parts.push(`files:${[...files].slice(0, 4).join(',')}`)
  if (node?.paths_glob) parts.push(`glob:${node.paths_glob}`)
  return `[${parts.join(' ')}]`
}

/**
 * Predictive Coding Admission Gate (0-LLM, <1ms):
 * Checks if a candidate claim is already covered by an active high-confidence node
 * in the same scope/kind (exact claim or entity+term Jaccard >= 0.85).
 * Explicit `constraint`/`correction` pins, `artifact` nodes, and superseding claims always pass.
 */
function findCoveredNode(candidate, existingByKind, now) {
  if (!candidate) return null
  if (candidate.pin || candidate.kind === 'constraint' || candidate.source === 'correction' || candidate.kind === 'artifact') {
    return null
  }
  const claim = oneLine(String(candidate.claim ?? '')).trim()
  if (!claim || REPLACES.test(claim) || extractKvSlot(claim)) return null
  const pool = existingByKind.get(candidate.kind)
  if (!pool?.length) return null

  const normClaim = claim.toLowerCase()
  const candBranch = candidate.branch || '*'
  const candTokens = [...new Set([...termSet(claim, NODE_TERMS), ...entitySet(claim)])]
  const candInstances = nonClassInstances(claim)

  for (const row of pool) {
    const rowBranch = row.branch || '*'
    if (rowBranch !== '*' && candBranch !== '*' && rowBranch !== candBranch) continue
    if (row.normClaim === normClaim) return row
    if (candTokens.length < 2 || row.tokens.length < 2) continue
    if (candInstances.length && row.instances.length) {
      const rSet = new Set(row.instances)
      if (!candInstances.some(e => rSet.has(e))) continue
    }
    if (similarity(candTokens, row.tokens) >= 0.85) return row
  }
  return null
}

/**
 * Compile one turn's events into the graph. Free: no model call, no prompt bytes.
 * `hashOf(path)` lets artifact nodes remember the content they were written with, which is
 * what later makes "this evidence is stale" decidable instead of a guess.
 */
export function capture(
  store,
  scope,
  events,
  {
    hashOf = null,
    session = null,
    turn = currentTurn(store, scope),
    temporal = true,
    branch = '*',
    gitSha = null,
    pathsGlob = null,
    admissionGate = true,
    embedTopology = false,
  } = {},
) {
  const blocks = normalize(events)
  if (!blocks.length) return { nodes: 0, edges: 0, superseded: 0 }
  const extracted = extract(blocks, { scope, hashOf, session })
  const currentBranch = typeof branch === 'string' && branch.trim() ? branch.trim() : '*'

  // Repeated human instructions reinforce one live node. Retired/invalidated nodes must
  // retain their history, and artifact identities remain temporal.
  const live = store.db.prepare("SELECT id, claim FROM node WHERE scope=? AND kind='constraint' AND state='active' AND valid_to IS NULL").all(scope)
  const byClaim = new Map(live.map(row => [row.claim, row.id]))
  // A correction was already recorded at pre-step; when extraction finds the same sentence as an
  // instruction, it reinforces that node instead of pinning a second copy.
  const corrections = store.db.prepare("SELECT id, claim FROM node WHERE scope=? AND source='correction' AND state='active' AND valid_to IS NULL").all(scope)
  const unique = new Map()
  const skippedIds = new Set()
  const canCheckTombstone = typeof store.matchesTombstone === 'function'

  for (const node of extracted.nodes) {
    // Anti-relearning tombstone write-gate: skip capturing any claim matching an explicit tombstone.
    if (canCheckTombstone && store.matchesTombstone(scope, node.claim)) {
      skippedIds.add(node.id)
      continue
    }
    if (node.kind === 'constraint') {
      node.id = byClaim.get(node.claim) ?? corrections.find(row => row.claim.endsWith(`：${node.claim}`) || row.claim.includes(`：${node.claim}`))?.id ?? node.id
      byClaim.set(node.claim, node.id)
    }
    node.turn = turn
    // 3-layer branch policy: human constraints/corrections default to repo-wide `*`;
    // artifacts & progress default to the current branch.
    if (!node.branch) {
      node.branch = (node.kind === 'constraint' || node.source === 'correction') ? '*' : currentBranch
    }
    if (gitSha && !node.git_sha) node.git_sha = gitSha
    if (pathsGlob && !node.paths_glob) node.paths_glob = pathsGlob
    node.context_text = buildNodeContextText(node)
    unique.set(node.id, node)
  }

  let nodes = [...unique.values()]
  let edges = extracted.edges.filter(e => !skippedIds.has(e.src) && !skippedIds.has(e.dst))
  if (!nodes.length) {
    const emptyRes = { nodes: 0, edges: 0, superseded: 0 }
    Object.defineProperty(emptyRes, 'ids', { value: [], enumerable: false })
    Object.defineProperty(emptyRes, 'tombstoned', { value: skippedIds.size, enumerable: false })
    Object.defineProperty(emptyRes, 'folded', { value: 0, enumerable: false })
    return emptyRes
  }

  // Predictive Coding Admission Gate: fold redundant non-constraint claims into support++.
  const foldedIds = new Map() // droppedNodeId -> existingNodeId
  if (admissionGate !== false) {
    const nowMs = typeof store.now === 'function' ? store.now() : Date.now()
    const candidateKinds = [...new Set(nodes
      .filter(n => !n.pin && n.kind !== 'constraint' && n.source !== 'correction' && n.kind !== 'artifact')
      .map(n => n.kind))]
    if (candidateKinds.length) {
      const slots = candidateKinds.map(() => '?').join(',')
      const existingRows = store.db.prepare(
        `SELECT id, kind, claim, branch, q_value FROM node
         WHERE scope=? AND state='active' AND valid_to IS NULL
           AND q_value >= 0.5 AND kind IN (${slots})`,
      ).all(scope, ...candidateKinds)
      if (existingRows.length) {
        const existingByKind = new Map()
        for (const r of existingRows) {
          const normClaim = oneLine(String(r.claim ?? '')).trim().toLowerCase()
          const entry = {
            id: r.id,
            branch: r.branch || '*',
            normClaim,
            tokens: [...new Set([...termSet(normClaim, NODE_TERMS), ...entitySet(normClaim)])],
            instances: nonClassInstances(r.claim),
          }
          let list = existingByKind.get(r.kind)
          if (!list) existingByKind.set(r.kind, list = [])
          list.push(entry)
        }
        const bumpStmt = store.db.prepare('UPDATE node SET support=support+1, hits=hits+1, seen=? WHERE id=? AND scope=?')
        const kept = []
        for (const node of nodes) {
          const covered = findCoveredNode(node, existingByKind, nowMs)
          if (covered && covered.id !== node.id) {
            bumpStmt.run(nowMs, covered.id, scope)
            foldedIds.set(node.id, covered.id)
          } else {
            kept.push(node)
          }
        }
        if (foldedIds.size) {
          nodes = kept
          edges = edges
            .map(e => ({
              ...e,
              src: foldedIds.get(e.src) ?? e.src,
              dst: foldedIds.get(e.dst) ?? e.dst,
            }))
            .filter(e => e.src !== e.dst)
          if (typeof store.bumpGraphEpoch === 'function') store.bumpGraphEpoch()
        }
      }
    }
  }

  if (!nodes.length) {
    const foldedRes = { nodes: 0, edges: 0, superseded: 0 }
    Object.defineProperty(foldedRes, 'ids', { value: [...new Set(foldedIds.values())], enumerable: false })
    Object.defineProperty(foldedRes, 'tombstoned', { value: skippedIds.size, enumerable: false })
    Object.defineProperty(foldedRes, 'folded', { value: foldedIds.size, enumerable: false })
    return foldedRes
  }

  noveltySalience(store, scope, nodes)
  // Close the validity interval of whatever these claims replace *before* writing, so the old
  // row is already out of the card by the time the new one is projected in the same turn.
  const supEdges = supersedeConflicts(store, scope, nodes)
  const supersededRootIds = supEdges.filter(e => e.rel === 'supersedes').map(e => e.dst)
  edges.push(...supEdges)
  edges.push(...supersedeArtifacts(store, scope, nodes))
  store.recordNodes(scope, { nodes, edges })

  // Broadcast 2-hop stressed warning wave after new nodes/edges are committed.
  if (supersededRootIds.length && typeof store.setNodeStatus === 'function') {
    broadcastStressedWave(store, scope, supersededRootIds, '上游认知已被推翻', {
      maxHops: 2,
      now: typeof store.now === 'function' ? store.now() : Date.now(),
    })
  }

  // Optional 128d localHashEmbed -> node_vec & GNG lobe assignment (v3.5 non-legacy capture).
  if (embedTopology && (typeof store.upsertNodeVec === 'function' || typeof store.putNodeVec === 'function')) {
    const putVec = typeof store.upsertNodeVec === 'function'
      ? store.upsertNodeVec.bind(store)
      : store.putNodeVec.bind(store)
    const gng = typeof store.getGngUnits === 'function' ? new GngTopology(store) : null
    for (const node of nodes) {
      try {
        const vec = localHashEmbed(node.claim)
        putVec(node.id, vec)
        if (gng && typeof store.setNodeLobe === 'function') {
          const hints = [...entitySet(node.claim), ...termSet(node.claim, 4)].slice(0, 3)
          const obs = gng.observe(scope, node.branch || currentBranch, vec, hints)
          if (obs?.lobeId) store.setNodeLobe(node.id, obs.lobeId)
        }
      } catch { /* non-fatal topology enrichment */ }
    }
  }

  const related = linkSemantically(store, scope, nodes)
  // The plugin passes `temporal: false` and wires the turn itself, once the outcome is known.
  if (temporal) linkTemporal(store, scope, nodes.map(node => node.id), turn)
  const result = { nodes: nodes.length, edges: edges.length + related, superseded: edges.filter(e => e.rel === 'supersedes').length }
  // Not part of the reported shape: the ids are for the caller that wires the turn.
  Object.defineProperty(result, 'ids', { value: nodes.map(node => node.id), enumerable: false })
  Object.defineProperty(result, 'tombstoned', { value: skippedIds.size, enumerable: false })
  Object.defineProperty(result, 'folded', { value: foldedIds.size, enumerable: false })
  return result
}

/**
 * Novelty at encoding: a progress line or decision that introduces entities the graph has
 * never seen is more surprising, and is encoded more strongly.
 */
function noveltySalience(store, scope, nodes) {
  const known = new Set(store.db.prepare('SELECT DISTINCT entity FROM mention WHERE scope=?').all(scope).map(row => row.entity))
  if (!known.size) return
  for (const node of nodes) {
    if (node.kind !== 'progress' && node.kind !== 'decision') continue
    const own = entitySet(node.claim)
    if (!own.length) continue
    const fresh = own.filter(entity => !known.has(entity)).length / own.length
    node.salience = Math.max(Number(node.salience) || 0, Math.round(0.3 * fresh * 100) / 100)
  }
}

/**
 * Words that make a sentence an instruction or a replacement, not what it is about.
 */
const MARKERS = /(?:改成|改用|换成|换用|不再|不用|改掉|改为|作废|废弃|取代|替换为|替换|而不是|不要|不能|禁止|必须|只能|只准|不许|务必|记得|决定|因为|所以|因此|以后|今后|一律|instead of|instead|switch(?:ed)? to|no longer|replace[ds]?|don't|do not|never|must|only|always|because)/gi
const contentTerms = text => termSet(String(text ?? '').replace(MARKERS, ' '), NODE_TERMS).filter(term => term.length >= 2)

/**
 * Domain equivalence classes: mutually exclusive developer-tool slots so
 * `"必须用 npm"` -> `"改用 pnpm"` supersedes deterministically without LLM calls.
 */
export const DOMAIN_EQUIVALENCE_CLASSES = Object.freeze({
  pkg_manager: Object.freeze(['npm', 'pnpm', 'yarn', 'bun']),
  test_runner: Object.freeze(['jest', 'vitest', 'mocha', 'node:test', 'pytest']),
  bundler: Object.freeze(['webpack', 'vite', 'esbuild', 'rspack', 'rollup']),
  orm: Object.freeze(['prisma', 'drizzle', 'typeorm', 'sequelize']),
  linter: Object.freeze(['eslint', 'biome', 'oxlint']),
  db: Object.freeze(['sqlite', 'postgres', 'postgresql', 'mysql', 'mongodb', 'redis']),
})

const DOMAIN_CLASS_MEMBERS = new Set(Object.values(DOMAIN_EQUIVALENCE_CLASSES).flat())
const DOMAIN_CLASS_PATTERNS = Object.entries(DOMAIN_EQUIVALENCE_CLASSES).map(([slot, members]) => [
  slot,
  members.map(m => [m, new RegExp(`(?<![A-Za-z0-9_:-])${m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_:-])`, 'i')]),
])

function domainSlotsOf(text) {
  const s = String(text ?? '')
  const found = new Map()
  for (const [slot, patterns] of DOMAIN_CLASS_PATTERNS) {
    for (const [member, re] of patterns) {
      if (re.test(s)) {
        const canonical = member === 'postgresql' ? 'postgres' : member
        let set = found.get(slot)
        if (!set) found.set(slot, set = new Set())
        set.add(canonical)
      }
    }
  }
  return found
}

const KV_SUBJECT_PREFIX = /^(?:纠正(?:（[^）]*）)?[：:]\s*|约束[：:]\s*|注意[：:]\s*|(?:decided|decision|note|config)\s*[:：]\s*|决定(?:[：:]|把|将)?|以后|今后|目前|当前|现在|必须|只能|默认|把|将|请把|请将)\s*/i
const KV_SUBJECT_STOP = new Set(['这', '那', '它', '其', '此', '这里', '那里', '我们', '你们', '他们', 'it', 'this', 'that', 'we', 'they', 'here', 'value', 'result'])
const KV_SLOT_RE = /^(.{2,60}?)\s*(?:现在是|如今是|调整为|更新为|变更为|改为|设为|定为|改成|变成|(?<![A-Za-z0-9_])is\s+now(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])set\s+to(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])changed\s+to(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])is(?![A-Za-z0-9_])|为|=)\s*([^\s。，,;；!！？?]+(?:\s+[A-Za-z0-9._/-]+)?)/i

/**
 * Extract a declarative key-value slot (`<subject> (is|set to|现在是|改为|设为|为|=) <val>`).
 * Enables `"连接池上限现在是 64"` to supersede `"连接池上限为 32"` without replacement keywords.
 */
export function extractKvSlot(text) {
  const raw = oneLine(String(text ?? '')).trim()
  if (!raw) return null
  // Take first clause so reason clauses ("因为...") don't pollute subject/value.
  const clause = raw.split(/[，,;；。]/)[0].trim()
  const match = KV_SLOT_RE.exec(clause)
  if (!match) return null
  let subject = match[1].trim()
  // Strip leading instruction prefixes repeatedly (e.g. "以后 必须 把 连接池上限").
  for (let i = 0; i < 3; i++) {
    const next = subject.replace(KV_SUBJECT_PREFIX, '').trim()
    if (next === subject) break
    subject = next
  }
  subject = subject.replace(/的$/, '').trim().toLowerCase()
  const value = match[2].trim().replace(/[。，,;；!！？?]+$/, '').toLowerCase()
  if (subject.length < 2 || !value || KV_SUBJECT_STOP.has(subject)) return null
  // Avoid treating plain negative polarity verbs as a KV slot subject.
  if (/(?:不要|不能|禁止|不许|don't|do not|never)/.test(subject)) return null
  return { subject, value }
}

const REPLACES = /(?:改成|改用|换成|换用|改为|不再|不用|改掉|作废|废弃|取代|替换|而不是|替换为|instead|switch(?:ed)? to|no longer|replace)/i

function nonClassInstances(claim) {
  return entitySet(claim).filter(e => isInstance(e) && !DOMAIN_CLASS_MEMBERS.has(e))
}

function hasConflictingInstances(aClaim, bClaim) {
  const ia = nonClassInstances(aClaim)
  const ib = nonClassInstances(bClaim)
  if (!ia.length || !ib.length) return false
  const ibSet = new Set(ib)
  return !ia.some(e => ibSet.has(e))
}

function hasSharedDomainSwap(aClaim, bClaim) {
  const da = domainSlotsOf(aClaim)
  const db = domainSlotsOf(bClaim)
  if (!da.size || !db.size) return false
  for (const [slot, valsA] of da) {
    const valsB = db.get(slot)
    if (!valsB) continue
    // Same domain equivalence class with a different value (e.g. npm -> pnpm)
    for (const v of valsA) if (!valsB.has(v)) return true
  }
  return false
}

export function sameObject(a, b, { rare = () => true } = {}) {
  const claimA = String(a?.claim ?? '')
  const claimB = String(b?.claim ?? '')
  const ea = new Set(entitySet(claimA))
  const eb = new Set(entitySet(claimB))
  const sharedEntities = [...ea].filter(entity => eb.has(entity))
  if (sharedEntities.some(e => isInstance(e) && !DOMAIN_CLASS_MEMBERS.has(e))) return true
  if (hasConflictingInstances(claimA, claimB)) return false

  // Innovation 3A: Domain equivalence classes (`npm` <-> `pnpm`, `jest` <-> `vitest`, etc.)
  if (hasSharedDomainSwap(claimA, claimB)) return true

  // Innovation 3B: Declarative KV slot matching (`连接池上限现在是 64` <-> `连接池上限为 32`)
  const kvA = extractKvSlot(claimA)
  const kvB = extractKvSlot(claimB)
  if (kvA && kvB && kvA.subject === kvB.subject && kvA.value !== kvB.value) return true

  const ta = new Set(contentTerms(claimA))
  const shared = contentTerms(claimB).filter(term => ta.has(term) && rare(term))
  return shared.length >= 2
}

/**
 * Cross-kind authority hierarchy:
 * - Human `correction` / `constraint` can supersede `constraint`, `decision`, and `progress`.
 * - Assistant `decision` can supersede `decision`.
 * - Assistant `progress` NEVER supersedes human `constraint` or `decision`.
 */
function canSupersedeKind(newer, older) {
  const newerIsHumanRule = newer.kind === 'constraint' || newer.source === 'correction'
  if (newerIsHumanRule) return older.kind === 'constraint' || older.kind === 'decision' || older.kind === 'progress'
  if (newer.kind === 'decision') return older.kind === 'decision'
  return false
}

export function supersedeConflicts(store, scope, nodes, { now = Date.now(), sameTurnKey = null, guardrails = true } = {}) {
  const candidates = nodes.filter(node => !node.pin || node.kind === 'constraint' || node.source === 'correction')
  if (!candidates.length) return []
  const existing = store.activeNodes(scope)
  if (!existing.length) return []

  const frequency = new Map()
  for (const other of existing) for (const term of contentTerms(other.claim)) frequency.set(term, (frequency.get(term) ?? 0) + 1)
  const rareFloor = Math.max(2, Math.round(existing.length * 0.15))
  const rare = term => (frequency.get(term) ?? 1) <= rareFloor

  const edges = []
  const closed = new Map()
  for (const node of candidates) {
    const claim = String(node.claim ?? '')
    const hasReplaceWording = REPLACES.test(claim)
    const kvNode = extractKvSlot(claim)
    if (!hasReplaceWording && !kvNode) continue

    for (const other of existing) {
      if (other.id === node.id) continue
      if (!canSupersedeKind(node, other)) continue
      if (closed.has(other.id) || other.valid_to !== null) continue

      let matched = false
      if (hasReplaceWording && sameObject(node, other, { rare })) {
        matched = true
      } else if (kvNode && !hasConflictingInstances(claim, other.claim)) {
        const kvOther = extractKvSlot(other.claim)
        if (kvOther && kvNode.subject === kvOther.subject && kvNode.value !== kvOther.value) {
          matched = true
        }
      }
      if (!matched) continue

      // 3+1 Self-Heal Guardrails: authority, scoped exception, same-polarity agreement, same-turn.
      // Only enforce turn-based same_turn blocking when the caller explicitly passes `sameTurnKey`
      // (consecutive `capture()` calls without a bumped turn counter both default to turn=0).
      const candidateForGuard = sameTurnKey ? other : { ...other, turn: null }
      if (guardrails && isGuardedConflict(node, candidateForGuard, { sameTurnKey }).blocked) continue

      closed.set(other.id, node.id)
      edges.push({ src: node.id, dst: other.id, rel: 'supersedes', w: 1 })
    }
  }
  // Validity is closed after the edge list is complete: one write, one transaction.
  for (const [old, by] of closed) {
    store.supersede(old, now, by)
    store.log({ scope, action: 'memory_supersede', actor: 'capture', detail: { node: old, by } })
  }
  return edges
}

/**
 * Explicit self-heal operation (`/soul heal <nodeId> <correction>`):
 * Records a pinned correction node and runs the 2-hop Self-Heal Wave against `nodeId`
 * respecting `authority_guardrail`, `scoped_exception`, `same_polarity_agreement`, and `same_turn`.
 */
export function healNode(
  store,
  scope,
  nodeId,
  correction,
  { now = typeof store?.now === 'function' ? store.now() : Date.now(), maxHops = 2, branch = null, gitSha = null, session = null } = {},
) {
  const target = store.nodeRow(nodeId)
  if (!target || target.scope !== scope) {
    return { ok: false, reason: 'node_not_found', nodeId, quarantinedIds: [], stressedIds: [], edges: [] }
  }
  const statement = bounded(oneLine(String(correction ?? '').trim()), 240)
  if (!statement) {
    return { ok: false, reason: 'empty_correction', nodeId, quarantinedIds: [], stressedIds: [], edges: [] }
  }
  const correctionId = `heal-${hash([scope, nodeId, statement].join('\u0000')).slice(0, 12)}`
  const correctionNode = {
    id: correctionId,
    kind: target.kind === 'constraint' ? 'constraint' : 'decision',
    claim: statement,
    pin: 1,
    source: 'correction',
    branch: branch || target.branch || '*',
    git_sha: gitSha ?? target.git_sha ?? null,
    session: session ?? null,
    turn: currentTurn(store, scope),
    q_value: 1.0,
  }
  correctionNode.context_text = buildNodeContextText(correctionNode)
  const guard = isGuardedConflict(correctionNode, target)
  if (guard.blocked && guard.reason !== 'same_turn') {
    return { ok: false, blocked: true, reason: guard.reason, nodeId, correctionId: null, quarantinedIds: [], stressedIds: [], edges: [] }
  }
  store.recordNodes(scope, { nodes: [correctionNode] })
  const wave = propagateSelfHealWave(store, scope, correctionNode, [target], { now, maxHops })
  store.log?.({
    scope,
    action: 'soul_heal',
    actor: 'user',
    detail: { node: nodeId, by: correctionId, quarantined: wave.quarantinedIds.length, stressed: wave.stressedIds.length },
  })
  return {
    ok: true,
    nodeId,
    correctionId,
    quarantinedIds: wave.quarantinedIds,
    stressedIds: wave.stressedIds,
    edges: wave.edges,
  }
}

/** A file written again in a later turn replaces the earlier artifact: same path, newer content. */
function supersedeArtifacts(store, scope, nodes, { now = Date.now() } = {}) {
  const edges = []
  const anchors = new Map()
  for (const node of nodes) if (node.kind === 'artifact' && node.anchor) anchors.set(node.anchor, node.id)
  if (!anchors.size) return edges
  const find = store.db.prepare("SELECT id FROM node WHERE scope=? AND kind='artifact' AND anchor=? AND id!=? AND state='active' AND valid_to IS NULL")
  for (const [anchor, id] of anchors) {
    for (const row of find.all(scope, anchor, id)) {
      store.supersede(row.id, now, id)
      edges.push({ src: id, dst: row.id, rel: 'supersedes', w: 1 })
    }
  }
  return edges
}

/**
 * Check recorded fingerprints against the files as they are now.
 * Supports symbol-level anchors (`file:path#symbol` with `symbol_hash`) so unrelated-line
 * edits stay fresh while changes to the anchored symbol trigger staleness.
 */
export function verifyArtifacts(store, scope, hashOf, { limit = 40, readSource = null } = {}) {
  if (typeof hashOf !== 'function' && typeof readSource !== 'function') return []
  const hasSymHash = store.db.prepare('PRAGMA table_info(node)').all().some(c => c.name === 'symbol_hash')
  const cols = hasSymHash ? 'id, anchor, hash, symbol_hash' : 'id, anchor, hash'
  const where = hasSymHash ? '(hash IS NOT NULL OR symbol_hash IS NOT NULL)' : 'hash IS NOT NULL'
  const rows = store.db.prepare(`SELECT ${cols} FROM node WHERE scope=? AND kind='artifact' AND state='active'
    AND valid_to IS NULL AND ${where} AND anchor LIKE 'file:%' ORDER BY seen DESC LIMIT ?`).all(scope, limit)
  const stale = []
  for (const row of rows) {
    const parsed = parseSymbolAnchor(row.anchor)
    if (hasSymHash && row.symbol_hash && parsed.symbolName && typeof readSource === 'function') {
      const currentSource = readSource(parsed.filePath)
      if (currentSource === null || currentSource === undefined) continue
      const check = verifySymbolStaleness(row.anchor, row.symbol_hash, currentSource)
      if (!check.stale) continue
      store.markStale(row.id, check.reason || 'symbol_changed')
      stale.push(row.id)
      continue
    }
    if (typeof hashOf !== 'function' || !row.hash) continue
    const current = hashOf(parsed.filePath || row.anchor.slice(5))
    if (current === null || current === row.hash) continue
    store.markStale(row.id, 'content_changed')
    stale.push(row.id)
  }
  return stale
}

/** In-RAM stat cache `(Store -> Map<absPath, { mtimeMs, size, hash }>)` for async touched-file checks. */
const FILE_STAT_CACHE = new WeakMap()

function getStatCache(store) {
  let cache = FILE_STAT_CACHE.get(store)
  if (!cache) { cache = new Map(); FILE_STAT_CACHE.set(store, cache) }
  return cache
}

/**
 * Async touched-file staleness verification (designed for `turn/end`, NEVER called on `agent/pre-step`).
 *
 * Checks mtime+size before SHA-256 ONLY for the 1–5 files actually touched in a turn:
 * - Changed/deleted file on `artifact` -> `state = 'stale', valid_to = now`.
 * - Changed/deleted file on `decision`/`constraint` -> `stale_check = 1`, `q_value *= 0.7` (renders `[needs-verify]`).
 */
export async function verifyTouchedFiles(store, scope, paths, root, { now = typeof store?.now === 'function' ? store.now() : Date.now() } = {}) {
  const uniquePaths = [...new Set((paths ?? []).map(p => String(p ?? '').trim()).filter(Boolean))]
  const result = { checked: 0, staleArtifacts: [], flaggedNodes: [], deletedFiles: [] }
  if (!uniquePaths.length || !root) return result

  const absRoot = resolve(root)
  const statCache = getStatCache(store)
  const fileStates = new Map() // normalizedRelPath -> { deleted, mtimeMs, size, hash }

  for (const rawPath of uniquePaths) {
    const full = resolve(absRoot, rawPath)
    if (full !== absRoot && !full.startsWith(absRoot + sep)) continue
    const normRel = relative(absRoot, full).replaceAll('\\', '/')
    result.checked++

    try {
      const info = await stat(full)
      if (!info.isFile() || info.size > 2 * 1024 * 1024) continue
      const cached = statCache.get(full)
      let digest = null
      let contentChangedFromCache = true
      if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        digest = cached.hash
        contentChangedFromCache = false
      } else {
        const buf = await readFile(full)
        digest = hash(buf)
        contentChangedFromCache = !cached || cached.hash !== digest
        statCache.set(full, { mtimeMs: info.mtimeMs, size: info.size, hash: digest, text: buf.toString('utf8') })
      }
      fileStates.set(normRel, {
        deleted: false,
        mtimeMs: info.mtimeMs,
        size: info.size,
        hash: digest,
        text: statCache.get(full)?.text ?? null,
        contentChangedFromCache,
      })
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        statCache.delete(full)
        result.deletedFiles.push(normRel)
        fileStates.set(normRel, { deleted: true, mtimeMs: 0, size: 0, hash: null })
      }
    }
  }

  if (!fileStates.size) return result

  // Find candidate active nodes referencing any touched path via anchor (incl. `#symbol`) OR mention (zero N+1).
  const candidateIds = new Set()
  const anchors = [...fileStates.keys()].map(p => `file:${p}`)
  const anchorSlots = anchors.map(() => '?').join(',')
  for (const row of store.db.prepare(`SELECT id FROM node WHERE scope=? AND state='active' AND valid_to IS NULL AND anchor IN (${anchorSlots})`).all(scope, ...anchors)) {
    candidateIds.add(row.id)
  }
  const symStmt = store.db.prepare("SELECT id FROM node WHERE scope=? AND state='active' AND valid_to IS NULL AND anchor LIKE ?")
  for (const p of fileStates.keys()) {
    for (const row of symStmt.all(scope, `file:${p}#%`)) candidateIds.add(row.id)
  }
  const pathEntities = [...fileStates.keys()].map(p => p.toLowerCase())
  const entSlots = pathEntities.map(() => '?').join(',')
  for (const row of store.db.prepare(`SELECT DISTINCT m.node AS id FROM mention m JOIN node n ON n.id=m.node
    WHERE m.scope=? AND m.entity IN (${entSlots}) AND n.state='active' AND n.valid_to IS NULL`).all(scope, ...pathEntities)) {
    candidateIds.add(row.id)
  }

  if (!candidateIds.size) return result

  const nodes = store.nodesByIds([...candidateIds])
  const relByLower = new Map([...fileStates.entries()].map(([k, v]) => [k.toLowerCase(), { path: k, ...v }]))

  for (const node of nodes) {
    // Identify matching touched file state for this node.
    let matchedState = null
    const parsedAnchor = node.anchor ? parseSymbolAnchor(node.anchor) : { filePath: '', symbolName: '' }
    if (node.anchor && String(node.anchor).startsWith('file:')) {
      const p = parsedAnchor.filePath.replaceAll('\\', '/').toLowerCase()
      matchedState = relByLower.get(p) ?? null
    }
    if (!matchedState) {
      for (const e of entitySet(node.claim)) {
        const hit = relByLower.get(e.toLowerCase())
        if (hit) { matchedState = hit; break }
      }
    }
    if (!matchedState) continue

    // Symbol-level staleness check: if the node tracks a symbol_hash and the file still exists,
    // verify only that symbol block so unrelated edits never trigger false staleness.
    if (node.symbol_hash && parsedAnchor.symbolName && !matchedState.deleted && typeof matchedState.text === 'string') {
      const symCheck = verifySymbolStaleness(node.anchor, node.symbol_hash, matchedState.text)
      if (!symCheck.stale) continue
    }

    const isChanged = matchedState.deleted
      || (node.symbol_hash && parsedAnchor.symbolName && matchedState.deleted)
      || (node.hash && matchedState.hash && node.hash !== matchedState.hash)
      || (!node.hash && matchedState.contentChangedFromCache !== false)

    if (!isChanged) continue

    if (node.kind === 'artifact') {
      store.markStale(node.id, matchedState.deleted ? 'file_deleted' : 'content_changed')
      result.staleArtifacts.push(node.id)
    } else if (node.kind === 'decision' || node.kind === 'constraint') {
      const qOld = Number.isFinite(Number(node.q_value)) ? Number(node.q_value) : 0.5
      const qNext = Math.max(0.05, Math.round(qOld * 0.7 * 10000) / 10000)
      store.setNodeStaleCheck(node.id, 1)
      store.updateNodeUtility(node.id, { q_value: qNext })
      result.flaggedNodes.push(node.id)
    }
  }

  return result
}

/**
 * Bound a correction while keeping both ends, so a trailing fix is not dropped.
 */
function boundedCorrection(text) {
  if (Buffer.byteLength(text) <= 160) return text
  const buf = Buffer.from(text)
  const tail = buf.subarray(Math.max(0, buf.length - 60)).toString().replace(/^\uFFFD/u, '')
  return `${bounded(text, 96)}…${tail}`
}

/**
 * Keep the sentence carrying the correction cue instead of an earlier neutral preface,
 * then bound it without dropping the end of the correction.
 */
function correctionStatement(text) {
  if (Buffer.byteLength(text) <= 160) return text
  const cue = CORRECTION.exec(text)
  if (!cue) return boundedCorrection(text)
  const boundaries = ['\n', '。', '！', '？', '.', '!', '?']
  const before = text.slice(0, cue.index)
  let start = 0
  for (const boundary of boundaries) start = Math.max(start, before.lastIndexOf(boundary) + 1)
  const afterCue = cue.index + cue[0].length
  let end = text.length
  for (const boundary of boundaries) {
    const at = text.indexOf(boundary, afterCue)
    if (at !== -1) end = Math.min(end, at + 1)
  }
  return boundedCorrection(text.slice(start, end).trim())
}

/**
 * A correction is the strongest memory signal a session produces.
 */
export function recordCorrection(
  store,
  scope,
  { text, intent = '', seq = -1, session = null, turn = currentTurn(store, scope), branch = '*', gitSha = null } = {},
  { now = Date.now() } = {},
) {
  const raw = String(text ?? '').trim()
  const statement = correctionStatement(raw)
  if (statement.length < 6) return null
  const before = bounded(String(intent ?? '').trim(), 48)
  const claim = before ? `纠正（针对「${before}」）：${statement}` : `纠正：${statement}`
  const nodeBranch = typeof branch === 'string' && branch.trim() ? branch.trim() : '*'
  const node = {
    id: hash([scope, 'correction', raw].join('\u0000')).slice(0, 16),
    kind: 'constraint', claim: bounded(claim, 240), seq, pin: 1, source: 'correction',
    session, turn, salience: 1, anchor: Number.isInteger(seq) && seq >= 0 ? `seq:${seq}` : null,
    branch: nodeBranch, git_sha: gitSha ?? null,
  }
  node.context_text = buildNodeContextText(node)
  // A correction may also replace an earlier standing instruction or decision ("不对，改用 pnpm").
  const edges = supersedeConflicts(store, scope, [node], { now })
  store.recordNodes(scope, { nodes: [node], edges })
  return node.id
}

/**
 * Reconsolidation: retrieval re-opens a memory, and a correction right after it rewrites it.
 */
export function reconsolidate(store, scope, correctionId, recentIds = []) {
  const correction = store.nodeRow(correctionId)
  if (!correction || !recentIds.length) return []
  const uniqueIds = [...new Set(recentIds)].filter(id => id && id !== correctionId)
  if (!uniqueIds.length) return []
  const candidates = store.nodesByIds(uniqueIds)
  const ec = new Set(entitySet(correction.claim))
  const tc = new Set(contentTerms(correction.claim))
  const linked = []
  for (const node of candidates) {
    if (!node || node.pin || node.valid_to || node.state !== 'active') continue
    if (node.kind !== 'decision' && node.kind !== 'progress') continue
    const sharedInstance = entitySet(node.claim).some(entity => ec.has(entity) && isInstance(entity))
    const sharedTerms = contentTerms(node.claim).filter(term => tc.has(term)).length
    if (!sharedInstance && sharedTerms < 2) continue
    store.link(scope, { src: correctionId, dst: node.id, rel: 'contradicts', mode: 'max', cap: 1, delta: 1 })
    linked.push(node.id)
  }
  return linked
}

/**
 * Connect new knowledge to old knowledge by shared rare content terms.
 */
function linkSemantically(store, scope, nodes) {
  const existing = store.activeNodes(scope)
  if (existing.length < 2) return 0
  const termsOf = new Map(existing.map(node => [node.id, new Set(contentTerms(node.claim))]))
  const frequency = new Map()
  for (const set of termsOf.values()) for (const term of set) frequency.set(term, (frequency.get(term) ?? 0) + 1)
  const rareFloor = Math.max(2, Math.round(existing.length * 0.15))
  const rare = term => (frequency.get(term) ?? 1) <= rareFloor

  let linked = 0
  for (const node of nodes) {
    const own = new Set(contentTerms(node.claim))
    if (own.size < 2) continue
    const scored = []
    for (const other of existing) {
      if (other.id === node.id) continue
      const theirs = termsOf.get(other.id)
      let shared = 0
      for (const term of own) if (theirs.has(term) && rare(term)) shared++
      if (shared < 2) continue
      scored.push({ other, score: shared })
    }
    scored.sort((a, b) => b.score - a.score || a.other.id.localeCompare(b.other.id))
    for (const { other, score } of scored.slice(0, 3)) {
      const [src, dst] = node.id < other.id ? [node.id, other.id] : [other.id, node.id]
      store.link(scope, { src, dst, rel: 'related', mode: 'max', cap: 1, delta: Math.round((0.2 + score * 0.15) * 100) / 100 })
      linked++
    }
  }
  return linked
}

/**
 * Temporal structure: what this turn touched follows what the last turn touched.
 */
function linkTemporal(store, scope, createdIds, turn, { modulation = 1, cap = 6 } = {}) {
  const key = `turnset:${scope}`
  let previous = null
  try { previous = JSON.parse(store.readMeta(key) ?? 'null') } catch { previous = null }
  const used = store.db.prepare('SELECT DISTINCT node FROM activation WHERE scope=? AND turn=?').all(scope, turn).map(row => row.node)
  const current = [...new Set([...createdIds, ...used])].slice(0, cap)
  if (previous && previous.turn < turn && modulation > 0) {
    for (const src of previous.ids.slice(0, cap)) for (const dst of current) {
      if (src === dst) continue
      store.link(scope, { src, dst, rel: 'precedes', delta: Math.round(0.1 * modulation * 100) / 100, cap: 1 })
    }
  }
  const ids = previous && previous.turn === turn ? [...new Set([...previous.ids, ...current])].slice(0, cap * 2) : current
  store.writeMeta(key, JSON.stringify({ turn, ids, prev: previous && previous.turn < turn ? previous.ids : (previous?.prev ?? []) }))
}

/** The nodes this turn and the previous one touched: the synaptic tags a strong event can capture. */
export function recentlyTouched(store, scope) {
  try {
    const value = JSON.parse(store.readMeta(`turnset:${scope}`) ?? 'null')
    return value ? [...new Set([...(value.ids ?? []), ...(value.prev ?? [])])] : []
  } catch { return [] }
}

/**
 * Use, not exposure. Decoupled from `evidenceRecall` (P0-2): ALWAYS records activations
 * so MemRL Q-values govern reinforcement instead of starving telemetry.
 */
export function noteUse(store, scope, { text = '', paths = [], source = 'cue', turn = currentTurn(store, scope), max = 8 } = {}) {
  const wanted = [...new Set([...entitySet(text), ...paths.flatMap(path => entitySet(String(path ?? '')))])]
  if (!wanted.length) return []
  const rows = store.nodesMentioning(scope, wanted)
  if (!rows.length) return []
  const fan = new Map()
  for (const row of store.db.prepare(`SELECT entity, COUNT(*) n FROM mention WHERE scope=? AND entity IN (${wanted.map(() => '?').join(',')}) GROUP BY entity`).all(scope, ...wanted)) fan.set(row.entity, row.n)
  const total = store.db.prepare("SELECT COUNT(*) n FROM node WHERE scope=? AND state='active'").get(scope)?.n ?? 0
  const maxFan = Math.max(3, Math.floor(total * 0.2))
  const already = new Set(store.db.prepare('SELECT node FROM activation WHERE scope=? AND turn=? AND source=?').all(scope, turn, source).map(row => row.node))
  const hit = []
  for (const row of rows) {
    if ((fan.get(row.entity) ?? 0) > maxFan || already.has(row.id) || hit.includes(row.id)) continue
    hit.push(row.id)
    if (hit.length >= max) break
  }
  for (const node of hit) store.activate(scope, { node, query: bounded(text || paths.join(' '), 120), source, turn })
  return hit
}

/**
 * What a finished turn used, from its buffered events: the paths its tools touched and the
 * identifiers its replies referred to. Runs before `capture`, so a node is not "used" by the
 * very sentence that created it.
 */
export function noteTurnUse(store, scope, events, { turn = currentTurn(store, scope) } = {}) {
  const paths = []
  const replies = []
  for (const block of normalize(events)) {
    if (block.kind === 'tool-call' && block.path) paths.push(block.path)
    if (block.kind === 'assistant') replies.push(block.text)
  }
  const used = [
    ...(paths.length ? noteUse(store, scope, { paths, source: 'tool', turn, max: 8 }) : []),
    ...(replies.length ? noteUse(store, scope, { text: bounded(replies.join('\n'), 4000), source: 'answer', turn, max: 6 }) : []),
  ]
  return [...new Set(used)]
}

/**
 * Three-factor Hebbian learning over one turn (batched, zero N+1).
 */
export function wireTurn(store, scope, { used = [], created = [], outcome = {}, turn = currentTurn(store, scope) } = {}) {
  const { corrections = 0, toolErrors = 0, complete = true } = outcome
  const modulation = corrections > 0 ? 0 : !complete ? 0.5 : toolErrors > 0 ? 1.5 : 1
  const live = store.nodesByIds(used)
    .filter(node => node && !node.valid_to && node.state === 'active')
    .map(node => node.id)
    .slice(0, 6)
  let wired = 0
  if (modulation > 0) {
    for (let i = 0; i < live.length; i++) for (let j = i + 1; j < live.length; j++) {
      const [src, dst] = live[i] < live[j] ? [live[i], live[j]] : [live[j], live[i]]
      store.link(scope, { src, dst, rel: 'coactivated', delta: Math.round(0.05 * modulation * 100) / 100 })
      wired++
    }
  }
  linkTemporal(store, scope, [...created, ...live], turn, { modulation })
  let captured = []
  if (toolErrors > 0 && complete && corrections === 0) {
    captured = recentlyTouched(store, scope)
    const bump = store.db.prepare('UPDATE node SET salience=MIN(1, salience+0.2) WHERE id=? AND scope=?')
    for (const id of captured) bump.run(id, scope)
  }
  return { wired, modulation, captured }
}

const PROCEDURAL_KINDS = new Set(['procedural', 'strategy', 'rule'])

/**
 * Kind-guarded Free DSH Reward Attribution (0 LLM calls, Innovation 4).
 *
 * Separates factual/architectural nodes (`decision`, `constraint`, `artifact`, `reference`) from
 * procedural/strategy/compiled-rule nodes so unrelated compile/test typos never falsely blame
 * and retire valid repository facts!
 */
export function attributeTurnReward(store, scope, telemetry = {}) {
  const {
    recalled = [],
    used = [],
    cited = null,
    entities = [],
    citationText = '',
    testTransition = null,
    verifyPassed = false,
    complete = true,
    toolErrors = 0,
    corrections = 0,
    contradictedIds = [],
    pinnedIds = [],
    now = typeof store?.now === 'function' ? store.now() : Date.now(),
    alpha = undefined,
  } = telemetry ?? {}

  const allIds = [...new Set([...recalled, ...used, ...(Array.isArray(cited) ? cited : []), ...contradictedIds, ...pinnedIds].filter(Boolean))]
  if (!allIds.length) return { updates: [], citations: { citedIds: [], decayedIds: [] } }

  const byId = new Map(store.nodesByIds(allIds).filter(n => n.scope === scope).map(n => [n.id, n]))
  const updates = []
  const touched = new Set()

  // Citation-Aware MemRL: detect which recalled/shown nodes were actually cited
  // in tool inputs or assistant reply via specific entities or rare content terms.
  const CITATION_STOP = new Set([
    'src', 'lib', 'app', 'pkg', 'bin', 'test', 'tests', 'dist', 'build', 'docs',
    'js', 'ts', 'mjs', 'cjs', 'jsx', 'tsx', 'py', 'go', 'rs', 'md', 'json', 'yaml', 'yml', 'sql',
    'index', 'main', 'util', 'utils', 'file', 'code', 'node', 'data', 'config', 'type', 'types',
    'with', 'from', 'that', 'this', 'have', 'into', 'used', 'using', 'update', 'updated',
  ])
  const isRareCitationTerm = t => t.length >= 3 && !CITATION_STOP.has(t.toLowerCase())
  const turnEntitySet = new Set((entities ?? []).map(e => String(e).toLowerCase()).filter(Boolean))
  const citationTermSet = citationText
    ? new Set(termSet(citationText, NODE_TERMS).filter(isRareCitationTerm))
    : new Set()
  const explicitCitedSet = new Set(Array.isArray(cited) ? cited : [])
  const usedSet = new Set(used)
  const citedIds = []
  const recalledSet = new Set(recalled.filter(Boolean))

  if (recalledSet.size) {
    for (const id of recalledSet) {
      const node = byId.get(id)
      if (!node || node.state !== 'active' || node.valid_to != null) continue
      let isCited = explicitCitedSet.has(id) || usedSet.has(id)
      if (!isCited && turnEntitySet.size) {
        const nodeEnts = entitySet(node.claim).map(e => e.toLowerCase())
        if (nodeEnts.some(e => turnEntitySet.has(e))) isCited = true
      }
      if (!isCited && citationTermSet.size) {
        const nodeTerms = contentTerms(node.claim).filter(isRareCitationTerm)
        const hits = nodeTerms.filter(t => citationTermSet.has(t)).length
        if (hits >= 2 || (nodeTerms.length === 1 && hits === 1 && nodeTerms[0].length >= 4)) isCited = true
      }
      if (isCited) citedIds.push(id)
    }
  }
  const citedSet = new Set(citedIds)

  const applyReward = (node, reward, reason, { pin = undefined } = {}) => {
    if (!node || touched.has(node.id)) return
    const oldQ = Number.isFinite(Number(node.q_value)) ? Number(node.q_value) : 0.5
    const newQ = updateQ(oldQ, reward, alpha)
    const fields = { q_value: newQ }
    if (reward > 0) {
      fields.helpfulDelta = 1
      fields.last_helpful_at = now
    } else if (reward < 0) {
      fields.harmfulDelta = 1
    }
    if (pin !== undefined) fields.pin = pin
    store.updateNodeUtility(node.id, fields)
    touched.add(node.id)
    updates.push({ id: node.id, kind: node.kind, reward, oldQ, newQ, reason })
  }

  // Track shown vs cited counts in meta and apply gentle implicit irrelevance decay
  // when shown >= 5 && cited === 0 (never deleting fact/constraint nodes!).
  const decayedIds = []
  if (recalledSet.size && typeof store.readMeta === 'function' && typeof store.writeMeta === 'function') {
    const metaKey = `citations:${scope}`
    let stats = {}
    try { stats = JSON.parse(store.readMeta(metaKey) ?? '{}') } catch { stats = {} }
    if (!stats || typeof stats !== 'object' || Array.isArray(stats)) stats = {}
    for (const id of recalledSet) {
      const node = byId.get(id)
      if (!node || node.state !== 'active' || node.valid_to != null) continue
      const cur = stats[id] ?? { shown: 0, cited: 0 }
      cur.shown = (Number(cur.shown) || 0) + 1
      if (citedSet.has(id)) cur.cited = (Number(cur.cited) || 0) + 1
      stats[id] = cur
      if (cur.shown >= 5 && cur.cited === 0 && !node.pin && node.kind !== 'constraint') {
        const oldQ = Number.isFinite(Number(node.q_value)) ? Number(node.q_value) : 0.5
        const decayedQ = Math.max(0.15, Math.round(oldQ * 0.94 * 10000) / 10000)
        if (decayedQ < oldQ) {
          store.updateNodeUtility(node.id, { q_value: decayedQ })
          decayedIds.push(id)
          updates.push({ id, kind: node.kind, reward: -0.1, oldQ, newQ: decayedQ, reason: 'implicit_irrelevance_decay' })
        }
      }
    }
    try { store.writeMeta(metaKey, JSON.stringify(stats)) } catch { /* ignore meta write errors */ }
  }

  // 1) Explicit user pin/confirm (+1.0 + pin=1)
  for (const id of pinnedIds) {
    const node = byId.get(id)
    if (node) applyReward(node, 1.0, 'user_pin', { pin: 1 })
  }

  // 2) User correction contradicting recently recalled/used non-pinned nodes (-1.0)
  if (corrections > 0 && contradictedIds.length) {
    for (const id of contradictedIds) {
      const node = byId.get(id)
      if (!node || node.pin || node.state !== 'active') continue
      applyReward(node, -1.0, 'user_correction')
    }
  }

  // 3) Test fail->pass OR verify pass (+1.0) -> strongly reward cited/used nodes;
  // only fall back to uncited recalled nodes when nothing in the turn was cited or used.
  const recovered = testTransition === 'fail_to_pass' || verifyPassed === true
  if (recovered) {
    const activeSet = [...new Set([...citedIds, ...used])]
    const prioritized = activeSet.length ? activeSet : [...new Set([...recalled])]
    for (const id of prioritized) {
      const node = byId.get(id)
      if (!node || node.state !== 'active' || node.valid_to != null) continue
      const isCitedOrUsed = citedSet.has(id) || usedSet.has(id)
      applyReward(node, isCitedOrUsed ? 1.0 : 0.75, citedSet.has(id) ? 'cited_verify_pass' : 'verify_pass')
    }
  } else if (complete && toolErrors === 0 && corrections === 0) {
    // 4) Clean turn (+0.35) -> entity-matched `used` or `cited` nodes
    for (const id of [...new Set([...citedIds, ...used])]) {
      const node = byId.get(id)
      if (!node || node.state !== 'active' || node.valid_to != null) continue
      if (turnEntitySet.size && !citedSet.has(id)) {
        const nodeEntities = entitySet(node.claim).map(e => e.toLowerCase())
        if (!nodeEntities.some(e => turnEntitySet.has(e))) continue
      }
      applyReward(node, citedSet.has(id) ? 0.5 : 0.35, citedSet.has(id) ? 'cited_clean_turn' : 'clean_turn')
    }
  } else if (toolErrors >= 2) {
    // 5) Tool retry loop (-0.65) -> STRICTLY procedural / strategy / compiled-rule nodes!
    // NEVER blame factual `decision`, `constraint`, `artifact`, or `reference` nodes.
    for (const id of [...new Set([...recalled, ...used])]) {
      const node = byId.get(id)
      if (!node || node.pin || node.state !== 'active' || node.valid_to != null) continue
      const isProcedural = PROCEDURAL_KINDS.has(node.kind) || node.source === 'compiled'
      if (!isProcedural) continue
      applyReward(node, -0.65, 'tool_retry_loop')
    }
  }

  return { updates, citations: { citedIds, decayedIds } }
}

/**
 * The drifting topic: c <- rho*c + (1-rho)*terms(turn).
 */
export function driftContext(store, scope, text, { rho = 0.7, size = 48 } = {}) {
  const key = `drift:${scope}`
  let current = []
  try { current = JSON.parse(store.readMeta(key) ?? '[]') } catch { current = [] }
  const next = new Map(current.map(([term, weight]) => [term, weight * rho]))
  const fresh = termSet(text, NODE_TERMS).filter(term => term.length >= 2)
  for (const term of fresh) next.set(term, (next.get(term) ?? 0) + (1 - rho) / Math.max(1, Math.sqrt(fresh.length)))
  const kept = [...next].filter(([, weight]) => weight > 0.01).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, size)
    .map(([term, weight]) => [term, Math.round(weight * 1000) / 1000])
  store.writeMeta(key, JSON.stringify(kept))
  return kept
}

export function driftOf(store, scope) {
  try { return new Map(JSON.parse(store.readMeta(`drift:${scope}`) ?? '[]')) } catch { return new Map() }
}

/** Record where a session left off. */
export function recordHandoff(store, scope, sessionId, claim, at = Date.now()) {
  const text = bounded(oneLine(claim).trim(), 120)
  if (!text) return null
  store.writeMeta(`handoff:${scope}`, JSON.stringify({ claim: text, session: String(sessionId), at }))
  return text
}

export function handoffFor(store, scope) {
  const raw = store.readMeta(`handoff:${scope}`)
  if (!raw) return null
  try { return JSON.parse(raw) } catch { return null }
}

/** Cue terms and entities of a message, in the shape the read path takes. */
export const cuesOf = text => ({ terms: termSet(text), entities: entitySet(text) })

// ============================================================================
// Innovation 1: Session-Frozen L0 Envelope Builder (KV-Cache Safe, CJK-Fair)
// ============================================================================

const L0_KIND_ORDER = Object.freeze({
  constraint: 0,
  procedural: 1,
  strategy: 2,
  decision: 3,
  reference: 4,
  artifact: 5,
  progress: 6,
})

function normalizeAxioms(axioms) {
  if (!axioms) return []
  const list = []
  const rawItems = typeof axioms === 'string'
    ? axioms.split(/\r?\n/).map(line => line.replace(/^\s*[-*•]\s+/, '').trim()).filter(Boolean)
    : Array.isArray(axioms)
      ? axioms.map(item => typeof item === 'string' ? item : (item?.text ?? item?.claim ?? ''))
      : Array.isArray(axioms?.axioms)
        ? axioms.axioms.map(item => typeof item === 'string' ? item : (item?.text ?? item?.claim ?? ''))
        : []
  for (const item of rawItems) {
    const clean = oneLine(String(item ?? '')).trim().toLowerCase()
    if (clean.length < 4) continue
    list.push({ text: clean, tokens: [...new Set([...termSet(clean, 64), ...entitySet(clean)])] })
  }
  return list
}

function duplicatesAxiom(claim, axiomList) {
  if (!axiomList.length) return false
  const norm = oneLine(String(claim ?? '')).trim().toLowerCase()
  if (!norm) return false
  const claimTokens = [...new Set([...termSet(norm, 64), ...entitySet(norm)])]
  for (const ax of axiomList) {
    if (ax.text === norm) return true
    if (norm.length >= 8 && (ax.text.includes(norm) || norm.includes(ax.text))) return true
    if (claimTokens.length >= 2 && ax.tokens.length >= 2 && similarity(claimTokens, ax.tokens) >= 0.85) return true
  }
  return false
}

/**
 * Build the 100% session-frozen L0 system-prefix envelope (`dsh-soul:l0`).
 *
 * Guarantees:
 * - Deterministic sort `(kind, created, id)` — ZERO timestamps, ZERO fluctuating activation floats.
 * - CJK-fair `estTokens()` accounting (no 3x UTF-8 byte penalty for Chinese).
 * - Budget split: top pinned invariants (<=300 tok) + compact L0 topic/glob index (<=200 tok)
 *   + previous-session handoff (<=50 tok), skipping any duplicate already present in `axioms` (`AGENTS.md`).
 */
function axiomsToText(axioms) {
  if (!axioms) return ''
  if (typeof axioms === 'string') return axioms
  if (Array.isArray(axioms)) {
    return axioms.map(item => (typeof item === 'string' ? item : (item?.text ?? item?.claim ?? ''))).filter(Boolean).join('\n')
  }
  if (Array.isArray(axioms?.axioms)) {
    return axioms.axioms.map(item => (typeof item === 'string' ? item : (item?.text ?? item?.claim ?? ''))).filter(Boolean).join('\n')
  }
  return ''
}

export function buildFrozenL0(
  store,
  scope,
  { budgetTokens = 550, branch = '*', handoff = null, axioms = null, sessionId = null, submodular = true } = {},
) {
  const budget = Math.max(120, Math.floor(Number(budgetTokens) || 550))
  const pinCap = Math.floor((budget * 300) / 550)
  const indexCap = Math.floor((budget * 200) / 550)
  const handoffCap = Math.max(30, budget - pinCap - indexCap)

  const activeBranch = typeof branch === 'string' && branch.trim() ? branch.trim() : '*'
  const all = store.activeNodes(scope, Math.max(store.maxNodes ?? 500, 500), { branch: activeBranch === '*' ? null : activeBranch })
  const contradictions = typeof store.contradictionsFor === 'function'
    ? store.contradictionsFor(scope, all.map(n => n.id))
    : new Map()

  const axiomList = normalizeAxioms(axioms)
  const agentsText = axiomsToText(axioms)
  let skippedAxioms = 0

  const deterministicSort = (a, b) =>
    ((L0_KIND_ORDER[a.kind] ?? 9) - (L0_KIND_ORDER[b.kind] ?? 9))
    || ((Number(a.created) || 0) - (Number(b.created) || 0))
    || String(a.id).localeCompare(String(b.id))

  const eligible = all.filter(node => {
    if (!node || node.valid_to != null || node.state !== 'active') return false
    // Compiled guardrails execute deterministically outside the prompt budget.
    if (node.compiled_guardrail === 1 || node.compiled_guardrail === true) return false
    if (!node.pin && contradictions.has(node.id)) return false
    if (duplicatesAxiom(node.claim, axiomList)) { skippedAxioms++; return false }
    return true
  })

  const pinnedRaw = eligible.filter(n => Boolean(n.pin)).sort(deterministicSort)
  const unpinnedRaw = eligible
    .filter(n => !n.pin && ['constraint', 'procedural', 'strategy', 'decision', 'reference'].includes(n.kind))
    .sort(deterministicSort)

  let pinned = pinnedRaw
  let unpinned = unpinnedRaw
  if (submodular && (pinnedRaw.length > 1 || unpinnedRaw.length > 1)) {
    const packed = packSubmodularL0([...pinnedRaw, ...unpinnedRaw], {
      budgetTokens: pinCap + indexCap,
      agentsText,
      pinShare: pinCap / Math.max(1, pinCap + indexCap),
    })
    skippedAxioms += packed.skippedAgentsDup ?? 0
    if (packed.selected.length) {
      const picked = new Set(packed.selected.map(n => n.id))
      pinned = pinnedRaw.filter(n => picked.has(n.id))
      unpinned = unpinnedRaw.filter(n => picked.has(n.id))
    }
  }

  const nodeIds = []
  const seenClaims = new Set()

  // 1) Top pinned invariants (<=300 tok at default 550)
  const pinLines = []
  let pinnedTokens = 0
  if (pinned.length) {
    const header = '[Pinned Invariants]'
    let used = estTokens(header)
    for (const node of pinned) {
      const claim = oneLine(node.claim).trim()
      if (!claim || seenClaims.has(claim)) continue
      const stressBadge = formatStressedPrefix(node)
      const badge = node.stale_check ? ' [needs-verify]' : ''
      const line = `- [${node.kind}] ${stressBadge}${claim}${badge}`
      const cost = estTokens(line)
      if (used + cost > pinCap) continue
      pinLines.push(line)
      used += cost
      seenClaims.add(claim)
      nodeIds.push(node.id)
    }
    if (pinLines.length) pinnedTokens = used
  }

  // 2) Compact L0 topic/glob index (<=200 tok at default 550): `id | kind | glob | title`
  const indexLines = []
  let indexTokens = 0
  if (unpinned.length) {
    const header = '[L0 Index] (use soul_recall / soul_topic for details)'
    let used = estTokens(header)
    for (const node of unpinned) {
      const title = bounded(oneLine(node.claim).trim(), 96)
      if (!title || seenClaims.has(title)) continue
      const glob = node.paths_glob
        ? oneLine(node.paths_glob)
        : (node.anchor?.startsWith('file:') ? oneLine(node.anchor.slice(5)) : '*')
      const stressBadge = formatStressedPrefix(node)
      const line = `${node.id} | ${node.kind} | ${glob} | ${stressBadge}${title}`
      const cost = estTokens(line)
      if (used + cost > indexCap) break
      indexLines.push(line)
      used += cost
      seenClaims.add(title)
      nodeIds.push(node.id)
    }
    if (indexLines.length) indexTokens = used
  }

  // 3) Previous-session handoff (<=50 tok, strictly ZERO timestamps for KV-cache stability!)
  let handoffLine = ''
  let handoffTokens = 0
  const ho = handoff ?? handoffFor(store, scope)
  const hoClaim = typeof ho === 'string'
    ? oneLine(ho).trim()
    : (ho && (!sessionId || !ho.session || ho.session !== sessionId) ? oneLine(ho.claim ?? '').trim() : '')
  if (hoClaim && !seenClaims.has(hoClaim)) {
    let candidate = `[Handoff] ${hoClaim}`
    if (estTokens(candidate) > handoffCap) {
      // Trim conservatively to fit handoffCap
      let trimmed = hoClaim
      while (trimmed.length > 8 && estTokens(`[Handoff] ${trimmed}…`) > handoffCap) {
        trimmed = trimmed.slice(0, Math.floor(trimmed.length * 0.8))
      }
      candidate = `[Handoff] ${trimmed}…`
    }
    const cost = estTokens(candidate)
    if (cost <= handoffCap) {
      handoffLine = candidate
      handoffTokens = cost
    }
  }

  const sections = []
  if (pinLines.length) sections.push(['[Pinned Invariants]', ...pinLines].join('\n'))
  if (indexLines.length) sections.push(['[L0 Index] (use soul_recall / soul_topic for details)', ...indexLines].join('\n'))
  if (handoffLine) sections.push(handoffLine)

  const text = sections.join('\n\n')
  const tokens = text ? estTokens(text) : 0
  return {
    text,
    tokens,
    pinnedTokens,
    indexTokens,
    handoffTokens,
    budget,
    budgetTokens: budget,
    skippedAxioms,
    nodeIds,
    frozen: true,
  }
}

/**
 * The per-turn card (legacy / dynamics projection).
 * Preserves byte-exact v2.3.0 compatibility for `tests/projection.test.mjs`, while passing
 * `contradictedIds` into `project()` in default mode (P0-5).
 */
export function projectionText(store, scope, budget = 600, { sessionId = null, dynamics = false, promote = false, now = undefined, cues = null, turn = null } = {}) {
  const admitted = store.cardAdmission ? new Set(store.db.prepare(`SELECT node FROM activation WHERE scope=? AND source='tool' AND turn IS NOT NULL GROUP BY node HAVING COUNT(DISTINCT turn)>=2`).all(scope).map(r => r.node)) : null
  const allow = n => !admitted || n.kind !== 'progress' || n.pin || admitted.has(n.id)
  const nodes = dynamics ? null : store.activeNodes(scope, 200).filter(allow)
  const viewObj = dynamics ? memoryView(store, scope, { now: now ?? Date.now(), cues, context: driftOf(store, scope), turn: Number.isInteger(turn) ? turn : currentTurn(store, scope) }) : null
  if (dynamics ? !viewObj.list.length : !nodes.length) return ''
  const coverage = store.spanCoverage(scope)
  const line = coverage.spans
    ? `[索引] ${coverage.spans} 条可检索（seq ${coverage.from}–${coverage.to}${coverage.sessions > 1 ? `，跨 ${coverage.sessions} 个会话` : ''}；用 soul_recall）`
    : ''
  const handoff = handoffFor(store, scope)
  const previous = handoff && sessionId && handoff.session !== sessionId
    ? `[上次会话 ${new Date(handoff.at).toISOString().slice(0, 10)}] ${oneLine(handoff.claim)}`
    : ''
  const room = Math.max(160, budget - Buffer.byteLength(line) - Buffer.byteLength(previous) - 2)
  let card = ''
  if (dynamics) {
    card = render({ ...viewObj, list: viewObj.list.filter(entry => allow(entry) && entry.claim !== handoff?.claim) }, { budget: room })
  } else {
    const body = previous ? nodes.filter(node => node.claim !== handoff.claim) : nodes
    const contradictions = typeof store.contradictionsFor === 'function'
      ? store.contradictionsFor(scope, body.map(n => n.id))
      : new Map()
    const contradictedIds = contradictions.size ? new Set(contradictions.keys()) : null
    card = body.length ? project(body, { budget: room, referenceLast: dynamics || promote, contradictedIds }) : ''
  }
  return [previous, card, line].filter(Boolean).join('\n')
}

/** Close the coverage gap left by extraction, at the end of a turn. */
export function promoteTurn(store, scope, events, { max = 2, now = Date.now(), session = null } = {}) {
  const blocks = normalize(events)
  if (!blocks.length) return []
  return promoteUncovered(store, scope, blocks, { max, now, session })
}

/** In-RAM last recall trace per `(Store, scope)` for `/soul why` (`formatWhy`). */
const LAST_TRACE = new WeakMap()

export function setLastRecallTrace(store, scope, trace) {
  if (!store || !scope || !trace) return
  let byScope = LAST_TRACE.get(store)
  if (!byScope) { byScope = new Map(); LAST_TRACE.set(store, byScope) }
  byScope.set(scope, trace)
}

export function lastRecallTrace(store, scope) {
  return LAST_TRACE.get(store)?.get(scope) ?? null
}

/** Legacy candidate lookup (batch-fetched, zero N+1). */
export function legacyCandidates(store, scope, query, limit, { branch = null, includeSuperseded = true, includeRetired = true } = {}) {
  const queryTerms = termSet(query)
  const queryEntities = entitySet(query)
  const lexical = store.searchNodes(scope, queryTerms, limit, { includeSuperseded, includeRetired, branch })
  const entityNodeIds = queryEntities.length
    ? store.db.prepare(`SELECT DISTINCT node FROM mention WHERE scope=? AND entity IN (${queryEntities.map(() => '?').join(',')})`)
      .all(scope, ...queryEntities).map(row => row.node)
    : []
  const byEntity = entityNodeIds.length
    ? store.nodesByIds(entityNodeIds).filter(n =>
      n.scope === scope
      && (includeRetired || n.state === 'active')
      && (includeSuperseded || n.valid_to == null)
      && (!branch || !n.branch || n.branch === '*' || n.branch === branch))
    : []
  const seen = new Set()
  const hits = []
  for (const row of [...byEntity, ...lexical]) {
    if (seen.has(row.id) || hits.length >= limit) continue
    seen.add(row.id)
    hits.push(row)
  }
  return hits
}

export function recall(
  store,
  scope,
  query,
  {
    limit = 8,
    dynamicsView = null,
    spread = true,
    turn = null,
    previousObject = null,
    evidenceSpans = [],
    recordTelemetry = !store.evidenceRecall,
    hybrid = Boolean(store.rankedRecall),
    includeV3Meta = Boolean(hybrid),
    branch = null,
    history = true,
    allowEmbed = false,
    queryVec = null,
    embedder = null,
    now = typeof store?.now === 'function' ? store.now() : Date.now(),
  } = {},
) {
  let direct = []
  let whyTrace = null
  let hybridPpr = null
  const scoreById = new Map()

  if (hybrid) {
    const rr = rankedRecall(store, scope, query, {
      limit,
      includeSuperseded: history,
      includeRetired: true,
      branch,
      now,
      allowEmbed,
      queryVec,
      embedder,
    })
    direct = rr.nodes
    whyTrace = rr.trace
    hybridPpr = rr.pprMap ?? null
    for (const item of rr.items) scoreById.set(item.id, item.scores)
  } else {
    direct = legacyCandidates(store, scope, query, limit, { branch, includeSuperseded: history, includeRetired: true })
  }

  const evidenceHits = []
  const evidenceIds = new Set()
  for (const span of evidenceSpans) for (const row of store.nodesAt(scope, span.session, span.seq)) {
    if (evidenceIds.has(row.id)) continue
    evidenceIds.add(row.id)
    evidenceHits.push({ ...row, via: 'source_span' })
  }
  const cues = store.adaptiveRecall ? cueCandidates(store, scope, query, previousObject, limit) : []
  const seen = new Set()
  const hits = []
  for (const row of [...evidenceHits, ...cues, ...direct]) {
    if (seen.has(row.id) || hits.length >= limit) continue
    seen.add(row.id)
    hits.push(row)
  }
  const liveHits = hits.filter(row => (!row.via || row.via === 'source_span') && row.state === 'active' && !row.valid_to)
  const t = Number.isInteger(turn) ? turn : currentTurn(store, scope)

  const neighbours = store.neighbours(scope, liveHits.map(row => row.id), { associative: true })
    .filter(row => row.state === 'active' && !row.valid_to)

  const pairs = []
  const add = (a, b) => {
    if (a === b || pairs.length >= 24) return
    const [src, dst] = a < b ? [a, b] : [b, a]
    if (!pairs.some(pair => pair.src === src && pair.dst === dst)) pairs.push({ src, dst })
  }
  const top = liveHits.slice(0, 4)
  for (let i = 0; i < top.length; i++) for (let j = i + 1; j < top.length; j++) add(top[i].id, top[j].id)
  for (const hit of top) for (const near of neighbours.slice(0, 6)) add(hit.id, near.id)

  if (recordTelemetry && (hits.length || pairs.length)) {
    // Batch all recall telemetry writes into one SQLite transaction (instead of up to 30
    // auto-commits) and fold coactivation deltas into the cached sparse graph in place.
    store.tx(() => {
      let activated = false
      for (const row of hits) {
        if (!row.via || row.via === 'source_span') {
          store.activate(scope, { node: row.id, query: String(query ?? ''), source: 'recall', turn: t, prune: false })
          activated = true
        }
      }
      if (activated) store.pruneActivations(scope)
      for (const pair of pairs) store.link(scope, { ...pair, rel: 'coactivated', delta: 0.1, bumpEpoch: false })
    })
    patchCoactivation(store, scope, pairs, { delta: 0.1 })
  }

  // Hybrid recall already ran directed PPR over the cached sparse graph; reuse it instead of
  // re-scanning the whole node/edge/mention tables for a second, redundant spread.
  const spreadRank = !spread ? new Map() : hybridPpr ?? spreadFrom(store, scope, liveHits)
  const extra = spread ? transitive(store, spreadRank, hits, neighbours, limit) : []

  const strengths = strengthsTo(store, scope, hits)
  const rankOf = row => {
    const reach = spreadRank.get(row.id) ?? 0
    const strength = strengths.get(row.id) ?? 0
    const entry = dynamicsView?.byId.get(row.id)
    return 1.5 * reach + Math.log(1 + strength) + (entry ? 0.3 * entry.score : 0)
  }
  const ordered = [...neighbours, ...extra]
    .map(row => ({ row, rank: rankOf(row) }))
    .sort((a, b) => b.rank - a.rank || a.row.id.localeCompare(b.row.id))
    .map(({ row }) => row)

  // Single batched contradiction lookup for all hits + neighbours (zero N+1).
  const allDescribedIds = [...hits, ...ordered].map(row => row.id)
  const contradictions = typeof store.contradictionsFor === 'function'
    ? store.contradictionsFor(scope, allDescribedIds)
    : new Map()

  if (!whyTrace) {
    const weights = routeQueryWeights(query)
    whyTrace = {
      query: String(query ?? ''),
      mode: 'legacy',
      weights,
      items: hits.map((row, idx) => {
        const decay = Number(fadeAvailability(row, now).toFixed(4))
        const q = Number((Number.isFinite(Number(row.q_value)) ? Number(row.q_value) : 0.5).toFixed(3))
        const bm25 = row.bm !== undefined && Number.isFinite(Number(row.bm)) ? Number(Math.abs(Number(row.bm)).toFixed(4)) : Number((1 / (1 + idx)).toFixed(4))
        const ppr = Number((spreadRank.get(row.id) ?? 0).toFixed(4))
        const finalScore = Number((bm25 * (0.5 + 0.5 * decay) * (0.35 + 0.65 * q)).toFixed(4))
        const scores = { bm25, ppr, vec: 0, rrf: 0, decay, q, finalScore, score: finalScore, weights }
        scoreById.set(row.id, scores)
        return {
          id: row.id,
          kind: row.kind,
          claim: row.claim,
          session: row.session ?? null,
          seq: row.seq ?? null,
          anchor: row.anchor ?? null,
          git_sha: row.git_sha ?? null,
          ...scores,
          scores,
        }
      }),
    }
  }
  setLastRecallTrace(store, scope, whyTrace)

  // v3 metadata (q_value, branch, session/seq, scores, whyTrace) is opt-in so the default
  // path keeps returning exactly the v2.3.0 shape.
  const shape = item => includeV3Meta ? item : stripV3Meta(item)
  return {
    query: String(query ?? ''),
    hits: hits.map(row => shape({
      ...describe(row, dynamicsView, contradictions, includeV3Meta ? scoreById : null),
      ...(row.via ? { via: row.via } : {}),
    })),
    neighbours: ordered.map(row => shape({
      ...describe(row, dynamicsView, contradictions, includeV3Meta ? scoreById : null),
      strength: Math.round((strengths.get(row.id) ?? 0) * 100) / 100,
      ...(spreadRank.has(row.id) ? { reach: Number(spreadRank.get(row.id).toFixed(3)) } : {}),
    })),
    next: successors(store, scope, liveHits).map(shape),
    links: recordTelemetry ? pairs.length : 0,
    spread: spreadRank.size,
    ...(includeV3Meta ? { whyTrace } : {}),
  }
}

const V3_ONLY_FIELDS = ['q_value', 'branch', 'session', 'seq', 'stale_check', 'needsVerify', 'superseded_by', 'scores']
function stripV3Meta(item) {
  const out = { ...item }
  for (const key of V3_ONLY_FIELDS) delete out[key]
  return out
}

/** Rank the live project graph from the live hits, entities included, or nothing. */
function spreadFrom(store, scope, hits) {
  if (!hits.length) return new Map()
  const nodes = store.activeNodes(scope)
  if (nodes.length < 3) return new Map()
  const edges = store.edgeWeights(scope)
  const mentions = store.mentions(scope)
  if (!edges.length && !mentions.size) return new Map()
  return propagate(nodes, edges, hits, { mentions })
}

/** Nodes the walk reached that one hop did not (batched fetch, zero N+1). */
function transitive(store, rank, hits, neighbours, limit) {
  if (!rank.size) return []
  const skip = new Set([...hits.map(row => row.id), ...neighbours.map(row => row.id)])
  const wantedIds = [...rank.entries()]
    .filter(([id, share]) => share >= 0.05 && !skip.has(id))
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit * 2)
    .map(([id]) => id)
  return wantedIds.length ? store.nodesByIds(wantedIds) : []
}

/** Strongest associative edge from each node to any hit, in one query. */
function strengthsTo(store, scope, hits) {
  const out = new Map()
  if (!hits.length) return out
  const ids = new Set(hits.map(row => row.id))
  const idList = [...ids]
  const slots = idList.map(() => '?').join(',')
  const rows = store.db.prepare(`SELECT src, dst, w FROM edge WHERE scope=? AND rel NOT IN ('supersedes','contradicts','tombstones') AND src IN (${slots})
    UNION ALL
    SELECT src, dst, w FROM edge WHERE scope=? AND rel NOT IN ('supersedes','contradicts','tombstones') AND dst IN (${slots})`)
    .all(scope, ...idList, scope, ...idList)
  for (const row of rows) {
    const other = ids.has(row.src) ? row.dst : row.src
    out.set(other, Math.max(out.get(other) ?? 0, row.w))
  }
  return out
}

/** "And after that, usually…": the strongest `precedes` successors of the hits (batched, zero N+1). */
function successors(store, scope, hits, { limit = 3 } = {}) {
  if (!hits.length) return []
  const ids = hits.map(row => row.id)
  const idSet = new Set(ids)
  const rows = store.db.prepare(`SELECT dst, MAX(w) w FROM edge WHERE scope=? AND rel='precedes' AND src IN (${ids.map(() => '?').join(',')})
    GROUP BY dst ORDER BY w DESC LIMIT ?`).all(scope, ...ids, limit * 2)
  const weightByDst = new Map()
  const dstIds = []
  for (const row of rows) {
    if (idSet.has(row.dst)) continue
    weightByDst.set(row.dst, row.w)
    dstIds.push(row.dst)
  }
  if (!dstIds.length) return []
  return store.nodesByIds(dstIds)
    .filter(node => node && node.state === 'active' && !node.valid_to)
    .slice(0, limit)
    .map(node => ({ ...view(node), strength: Math.round((weightByDst.get(node.id) ?? 0) * 100) / 100 }))
}

/** Node view plus provenance, contradiction and the numbers the read path used (zero N+1). */
function describe(row, dynamicsView, contradictions, scoreById) {
  const base = view(row)
  const by = contradictions?.get(row.id) ?? []
  if (by.length) base.contradictedBy = by
  if (row.session && Number.isInteger(row.seq) && row.seq >= 0) base.source = { session: row.session, seq: row.seq }
  const scores = scoreById?.get(row.id)
  if (scores) base.scores = scores
  const entry = dynamicsView?.byId.get(row.id)
  return entry ? { ...base, A: Number(entry.A.toFixed(3)), need: Number(entry.need.toFixed(2)), deg: entry.deg, core: entry.core } : base
}

/** Write a lookup back as a pointer. */
export function recordLookup(store, scope, query, spans) {
  const q = String(query ?? '').trim()
  if (!q || !Array.isArray(spans) || !spans.length) return null
  const first = spans[0]
  const id = hash(`${scope}\u0000lookup\u0000${q.toLowerCase()}`).slice(0, 16)
  const claim = `常用检索：${bounded(q, 40)}`
  const existing = store.nodeRow(id)
  if (existing && existing.state === 'active' && existing.claim === claim) {
    store.db.prepare('UPDATE node SET support=support+1, seen=? WHERE id=?').run(store.now(), id)
    return id
  }
  const node = {
    id, kind: 'reference', claim,
    anchor: `seq:${first.seq}`, seq: first.seq, session: first.session ?? null, source: 'lookup',
    branch: '*',
  }
  node.context_text = buildNodeContextText(node)
  store.recordNodes(scope, { nodes: [node] })
  return id
}

/** The neighbourhood of one node, ranked by edge weight (batched, zero N+1). */
export function neighbourhood(store, scope, id, { limit = 8 } = {}) {
  const seen = new Set()
  const ordered = []
  for (const row of store.edgesOf(scope, id)) {
    const other = row.src === id ? row.dst : row.src
    if (seen.has(other)) continue
    seen.add(other)
    ordered.push({ other, rel: row.rel, w: row.w })
    if (ordered.length >= limit * 2) break
  }
  if (!ordered.length) return []
  const byId = new Map(store.nodesByIds(ordered.map(x => x.other)).map(n => [n.id, n]))
  const out = []
  for (const item of ordered) {
    const node = byId.get(item.other)
    if (!node) continue
    out.push({ ...view(node), rel: item.rel, strength: Math.round(item.w * 100) / 100 })
    if (out.length >= limit) break
  }
  return out
}

/**
 * Fold duplicate nodes into one (batched degree lookup, zero N+1 inside sort).
 */
export function mergeDuplicates(store, scope, { limit = store.maxNodes } = {}) {
  const nodes = store.activeNodes(scope, limit)
  const groups = new Map()
  for (const node of nodes) {
    const key = node.kind + '\u0000' + String(node.claim ?? '').trim()
    const list = groups.get(key)
    if (list) list.push(node)
    else groups.set(key, [node])
  }

  // Precompute edge counts once if any duplicate group exists.
  let hasDups = false
  for (const list of groups.values()) if (list.length >= 2) { hasDups = true; break }
  if (!hasDups) return []

  const edgesByNode = new Map()
  const allEdges = typeof store.edgesForScope === 'function'
    ? store.edgesForScope(scope)
    : store.db.prepare('SELECT * FROM edge WHERE scope=?').all(scope)
  for (const edge of allEdges) {
    let a = edgesByNode.get(edge.src); if (!a) edgesByNode.set(edge.src, a = []); a.push(edge)
    let b = edgesByNode.get(edge.dst); if (!b) edgesByNode.set(edge.dst, b = []); b.push(edge)
  }

  const merged = []
  for (const list of groups.values()) {
    if (list.length < 2) continue
    const ranked = [...list].sort((a, b) =>
      ((edgesByNode.get(b.id)?.length ?? 0) - (edgesByNode.get(a.id)?.length ?? 0))
      || Number(b.support) - Number(a.support)
      || Number(b.hits) - Number(a.hits)
      || Number(a.created) - Number(b.created))
    const keep = ranked[0]
    for (const node of ranked.slice(1)) {
      for (const edge of edgesByNode.get(node.id) ?? []) {
        const src = edge.src === node.id ? keep.id : edge.src
        const dst = edge.dst === node.id ? keep.id : edge.dst
        if (src === dst) continue
        store.link(scope, { src, dst, rel: edge.rel, mode: 'max', cap: 5, delta: Number(edge.w) })
      }
      store.tx(() => {
        store.db.prepare('UPDATE node SET support=support+?, hits=hits+? WHERE id=?')
          .run(Number(node.support) || 1, Number(node.hits) || 0, keep.id)
        store.db.prepare("UPDATE node SET state='retired' WHERE id=?").run(node.id)
      })
      if (typeof store.graphEpoch === 'number') store.graphEpoch++
      merged.push({ id: node.id, into: keep.id, claim: keep.claim })
    }
  }
  store.db.prepare('DELETE FROM edge WHERE scope=? AND (src NOT IN (SELECT id FROM node WHERE scope=?) OR dst NOT IN (SELECT id FROM node WHERE scope=?))')
    .run(scope, scope, scope)
  return merged
}

/** Edges that are learned from use, and therefore decay; structure and similarity do not. */
export const LEARNED = Object.freeze(['coactivated', 'precedes'])

/** Sleep: what an idle pass does to the graph. */
export function consolidate(store, scope, { factor = 0.97, floor = 0.05, budget = 3 } = {}) {
  const removed = store.decayEdges(scope, { factor, floor, rels: [...LEARNED] })
  const scaled = store.scaleEdges(scope, { rels: [...LEARNED], budget })
  const schematized = schematize(store, scope)
  return { pruned: removed, scaled, schematized, ...store.graphStats(scope) }
}

/** Fold the source span into lookups that keep being needed. */
export function schematize(store, scope, { minHits = 2, limit = 8 } = {}) {
  const rows = store.db.prepare(`SELECT * FROM node WHERE scope=? AND kind='reference' AND source='lookup' AND state='active'
    AND hits>=? AND session IS NOT NULL AND claim NOT LIKE '%→%' ORDER BY hits DESC LIMIT ?`).all(scope, minHits, limit)
  const update = store.db.prepare('UPDATE node SET claim=?, terms=? WHERE id=?')
  const done = []
  for (const row of rows) {
    const span = store.spanAt(scope, row.session, Number(row.seq))
    if (!span?.text) continue
    const gist = identifierGist(span.text)
    if (!gist) continue
    const claim = bounded(oneLine(`${row.claim} → ${gist}`), 240)
    update.run(claim, JSON.stringify(termSet(claim, NODE_TERMS)), row.id)
    store.indexMentions([{ id: row.id, scope, claim }])
    done.push(row.id)
  }
  return done
}

/** The identifier-dense 80 bytes of a span: what makes it worth remembering. */
function identifierGist(text, limit = 80) {
  const source = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (Buffer.byteLength(source) <= limit) return source
  const first = /[A-Za-z0-9_]*[/.][A-Za-z0-9_./-]+|--[a-z][a-z-]+|\bv?\d+\.\d+\.\d+\b|\b[A-Z]{3,}\b/.exec(source)
  const start = first ? Math.max(0, first.index - 16) : 0
  return bounded(source.slice(start), limit).trim()
}

export const view = node => ({
  id: node.id, kind: node.kind, claim: node.claim, anchor: node.anchor ?? null,
  pin: Boolean(node.pin), weight: Number(node.weight) || 1, hits: Number(node.hits) || 0,
  state: node.state,
  q_value: Number.isFinite(Number(node.q_value)) ? Number(node.q_value) : 0.5,
  ...(node.status && node.status !== 'healthy' ? { status: node.status } : {}),
  ...(node.stress_reason ? { stress_reason: node.stress_reason } : {}),
  ...(node.symbol_hash ? { symbol_hash: node.symbol_hash } : {}),
  ...(node.lobe_id ? { lobe_id: node.lobe_id } : {}),
  ...(node.compiled_guardrail ? { compiled_guardrail: 1 } : {}),
  ...(node.branch ? { branch: node.branch } : {}),
  ...(node.session ? { session: node.session } : {}),
  ...(Number.isInteger(Number(node.seq)) && Number(node.seq) >= 0 ? { seq: Number(node.seq) } : {}),
  ...(node.stale_check ? { stale_check: 1, needsVerify: true } : {}),
  ...(node.superseded_by ? { superseded_by: node.superseded_by } : {}),
  ...(node.valid_to ? { supersededAt: Number(node.valid_to) } : {}),
})

/**
 * Pure `node:fs` content reader for symbol-level staleness verification.
 */
export function readSourceFile(cwd, path) {
  try {
    const root = resolve(cwd)
    const full = resolve(root, String(path ?? ''))
    if (full !== root && !full.startsWith(root + sep)) return null
    const info = statSync(full)
    if (!info.isFile() || info.size > 2 * 1024 * 1024) return null
    return readFileSync(full, 'utf8')
  } catch { return null }
}

/**
 * Pure `node:fs` Git `.git/logs/HEAD` merge detection (zero subprocesses).
 * Detects when `branch` was merged into `targetBranch` (or current HEAD reflog)
 * and promotes high-Q (`>= 0.75` or `pin=1`) nodes from that branch to baseline `'*'`.
 */
export function autoPromoteMergedBranch(store, scope, gitDir, targetBranch = 'main', { minQ = 0.75 } = {}) {
  if (!store || !scope || !gitDir) return { mergedBranches: [], promoted: [] }
  const reflogPath = join(gitDir, 'logs', 'HEAD')
  if (!existsSync(reflogPath)) return { mergedBranches: [], promoted: [] }

  let raw = ''
  try { raw = readFileSync(reflogPath, 'utf8') } catch { return { mergedBranches: [], promoted: [] } }

  const mergedSet = new Set()
  const mergeRe = /\bmerge\s+([^\s:]+)(?:\s|:|$)/i
  for (const line of raw.split(/\r?\n/)) {
    const tab = line.indexOf('\t')
    const msg = tab >= 0 ? line.slice(tab + 1) : line
    const m = mergeRe.exec(msg)
    if (m && m[1] && m[1] !== targetBranch && m[1] !== 'HEAD') {
      mergedSet.add(m[1].replace(/^refs\/heads\//, ''))
    }
  }
  const mergedBranches = [...mergedSet]
  if (!mergedBranches.length) return { mergedBranches: [], promoted: [] }

  const slots = mergedBranches.map(() => '?').join(',')
  const candidates = store.db.prepare(
    `SELECT * FROM node WHERE scope=? AND state='active' AND valid_to IS NULL
       AND branch IN (${slots}) AND (pin=1 OR q_value >= ?)`,
  ).all(scope, ...mergedBranches, minQ)

  const promoted = []
  const now = typeof store.now === 'function' ? store.now() : Date.now()
  const update = store.db.prepare("UPDATE node SET branch='*', context_text=?, seen=? WHERE id=? AND scope=?")
  for (const row of candidates) {
    const nextCtx = buildNodeContextText({ ...row, branch: '*' })
    const res = update.run(nextCtx, now, row.id, scope)
    if (res.changes) promoted.push(row.id)
  }
  if (promoted.length) {
    if (typeof store.bumpGraphEpoch === 'function') store.bumpGraphEpoch()
    else if (typeof store.graphEpoch === 'number') store.graphEpoch++
    store.log?.({ scope, action: 'branch_auto_promote', actor: 'git_reflog', detail: { targetBranch, mergedBranches, promoted: promoted.length } })
  }
  return { mergedBranches, promoted }
}

/**
 * Content fingerprint of a project file, or null when it cannot be read safely.
 */
export function fileFingerprint(cwd, path) {
  try {
    const root = resolve(cwd)
    const full = resolve(root, String(path ?? ''))
    if (full !== root && !full.startsWith(root + sep)) return null
    const info = statSync(full)
    if (!info.isFile() || info.size > 2 * 1024 * 1024) return null
    return hash(readFileSync(full))
  } catch { return null }
}

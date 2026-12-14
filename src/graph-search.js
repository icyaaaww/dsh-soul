import { entities, isInstance, terms } from './util.js'
import { compositeScore, directedPPR, fadeAvailability, routeQueryWeights } from './graph-memory.js'

export const RRF_K = 60
const MAX_VEC_CACHE = 64
const DEFAULT_EMBED_TIMEOUT_MS = 300

const queryVecCache = new Map()

function cacheGet(key) {
  if (!queryVecCache.has(key)) return null
  const val = queryVecCache.get(key)
  // Refresh LRU recency
  queryVecCache.delete(key)
  queryVecCache.set(key, val)
  return val
}

function cacheSet(key, vec) {
  if (queryVecCache.has(key)) queryVecCache.delete(key)
  queryVecCache.set(key, vec)
  if (queryVecCache.size > MAX_VEC_CACHE) {
    const oldest = queryVecCache.keys().next().value
    queryVecCache.delete(oldest)
  }
}

export function clearQueryVecCache() {
  queryVecCache.clear()
}

/**
 * Ensure the contextualized external-content FTS5 index (`node_fts`) exists.
 * Drops any legacy `node_terms_fts` triggers/table to prevent double FTS5 write amplification.
 */
export function prepareGraphSearch(db) {
  const hasNodeFts = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name='node_fts'").get())
  if (hasNodeFts) {
    // Clean up any leftover v9 index if present.
    const hasLegacy = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name='node_terms_fts'").get())
    if (hasLegacy) {
      db.exec(`
        DROP TRIGGER IF EXISTS node_terms_ai;
        DROP TRIGGER IF EXISTS node_terms_ad;
        DROP TRIGGER IF EXISTS node_terms_au;
        DROP TABLE IF EXISTS node_terms_fts;
      `)
    }
    return
  }
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS node_fts USING fts5(
      claim, context_text, terms, content='node', content_rowid='rowid'
    );
    CREATE TRIGGER IF NOT EXISTS node_fts_ai AFTER INSERT ON node BEGIN
      INSERT INTO node_fts(rowid, claim, context_text, terms)
      VALUES (new.rowid, new.claim, new.context_text, new.terms);
    END;
    CREATE TRIGGER IF NOT EXISTS node_fts_ad AFTER DELETE ON node BEGIN
      INSERT INTO node_fts(node_fts, rowid, claim, context_text, terms)
      VALUES ('delete', old.rowid, old.claim, old.context_text, old.terms);
    END;
    CREATE TRIGGER IF NOT EXISTS node_fts_au AFTER UPDATE OF claim, context_text, terms ON node
    WHEN old.claim IS NOT new.claim OR old.context_text IS NOT new.context_text OR old.terms IS NOT new.terms BEGIN
      INSERT INTO node_fts(node_fts, rowid, claim, context_text, terms)
      VALUES ('delete', old.rowid, old.claim, old.context_text, old.terms);
      INSERT INTO node_fts(rowid, claim, context_text, terms)
      VALUES (new.rowid, new.claim, new.context_text, new.terms);
    END;
    INSERT INTO node_fts(node_fts) VALUES('rebuild');
  `)
}

function toFloat32(vec) {
  if (!vec) return null
  if (vec instanceof Float32Array) return vec.length ? vec : null
  if (Array.isArray(vec) && vec.length) return Float32Array.from(vec)
  if (ArrayBuffer.isView(vec) && vec.byteLength >= 4) {
    const copy = new Uint8Array(vec.byteLength)
    copy.set(new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength))
    return new Float32Array(copy.buffer)
  }
  return null
}

/** Fast pure-JS dot product over Float32Arrays (and L2-normalized cosine similarity). */
export function dotProduct(a, b) {
  if (!a || !b || a.length !== b.length || !a.length) return 0
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i]
  return Number.isFinite(sum) ? sum : 0
}

function rankVectors(store, scope, queryVec, { includeInactive = false, limit = 24 } = {}) {
  const qv = toFloat32(queryVec)
  if (!qv || typeof store.listNodeVecs !== 'function') return []
  const rows = store.listNodeVecs(scope, { includeInactive })
  if (!rows.length) return []
  const scored = []
  for (const row of rows) {
    if (row.dim !== qv.length) continue
    const sim = dotProduct(qv, row.vec)
    if (sim > 0) scored.push({ id: row.node_id, score: sim })
  }
  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
  return scored.slice(0, limit)
}

const POINTING_QUERY = /^(?:刚才那个|这个文件|那它|它们|它|这个|那个|上一个|该文件|这份|那份)/u

function basenameOf(path) {
  const idx = path.lastIndexOf('/')
  return idx >= 0 ? path.slice(idx + 1) : ''
}

function queryAnchors(query) {
  const words = terms(query)
  const allEntities = entities(query)
  const objects = allEntities.filter(isInstance)
  const paths = objects.filter(x => x.includes('/'))
  const pathBasenames = new Set(paths.map(basenameOf).filter(Boolean))
  const anchors = paths.length ? paths : objects
  const objectTerms = new Set(anchors.flatMap(x => terms(x)))
  const qualifiers = words.filter(x => !objectTerms.has(x))
  // Exclude bare basenames of queried full paths so `src/beta/index.js` never leaks via `index.js`
  // into `src/alpha/index.js`.
  const pprEntities = paths.length
    ? allEntities.filter(e => !pathBasenames.has(e))
    : allEntities
  return { words, allEntities, objects, paths, anchors, qualifiers, pprEntities }
}

/**
 * Synchronous 3-channel RRF hybrid retrieval (`Rank_lex` + `Rank_ppr` + optional `Rank_vec`)
 * reranked by FadeMem availability and MemRL Q-values, returning full glass-box provenance traces.
 *
 * Channel 3 (`Rank_vec`) NEVER runs unless `allowEmbed === true` AND a `queryVec` (or synchronous
 * `embedder`) is explicitly provided — keeping `agent/pre-step` strictly 0-embedding and <15ms.
 */
export function rankedRecall(
  store,
  scope,
  query,
  {
    limit = 8,
    includeSuperseded = true,
    includeRetired = true,
    branch = null,
    now = typeof store?.now === 'function' ? store.now() : Date.now(),
    pprSteps = 8,
    pprAlpha = 0.5,
    allowEmbed = false,
    queryVec = null,
    embedder = null,
    rrfK = RRF_K,
  } = {},
) {
  const qText = String(query ?? '').trim()
  const weights = routeQueryWeights(qText)
  const empty = {
    query: qText,
    mode: 'rrf-2ch',
    weights,
    nodes: [],
    items: [],
    pprMap: new Map(),
    trace: { query: qText, mode: 'rrf-2ch', weights, items: [] },
  }
  if (!qText || limit <= 0) return empty

  const { words, paths, anchors, qualifiers, pprEntities } = queryAnchors(qText)

  // Resolve optional synchronous query vector ONLY when explicitly allowed.
  let vecQuery = null
  if (allowEmbed === true) {
    vecQuery = toFloat32(queryVec)
    if (!vecQuery && embedder) {
      try {
        const fn = typeof embedder === 'function' ? embedder : embedder.embed?.bind(embedder)
        const out = fn ? fn(qText) : null
        if (out && typeof out.then !== 'function') vecQuery = toFloat32(out)
      } catch {
        vecQuery = null
      }
    }
  }

  if (!words.length && !pprEntities.length && !vecQuery) return empty

  const fetchLimit = Math.max(24, limit * 4)

  // Anchor lookup for path / explicit-instance disambiguation.
  const anchorNodeIds = new Set()
  if (anchors.length) {
    const slots = anchors.map(() => '?').join(',')
    const stateFilter = includeRetired ? "n.state IN ('active','retired','stale')" : "n.state='active'"
    const supFilter = includeSuperseded ? '' : 'AND n.valid_to IS NULL'
    const branchFilter = branch ? "AND n.branch IN ('*', ?)" : ''
    // Bounded: an identifier that half the graph mentions is not an anchor, and hydrating all
    // of its holders dominated 5k-node recall. Freshest/pinned holders win the slots.
    const sql = `SELECT m.node AS id
      FROM mention m JOIN node n ON n.id = m.node
      WHERE m.scope = ? AND m.entity IN (${slots})
        AND ${stateFilter} ${supFilter} ${branchFilter}
      GROUP BY m.node ORDER BY MAX(n.pin) DESC, MAX(n.seen) DESC LIMIT ?`
    const args = [scope, ...anchors, ...(branch ? [branch] : []), Math.max(96, fetchLimit * 4)]
    for (const row of store.db.prepare(sql).all(...args)) anchorNodeIds.add(row.id)
  }

  // If the query explicitly names a full file path that does not exist in this scope (and no vec channel),
  // abstain rather than returning false-positive basename collisions.
  if (paths.length && !anchorNodeIds.size && !vecQuery) return empty

  // Channel 1: Contextualized FTS5 BM25 (`node_fts` weights 3.0 / 1.5 / 1.0, no 12-term cutoff).
  // When full file path(s) are explicitly queried, only anchored nodes can survive filtering below,
  // so hydrate the exact anchored set directly instead of scanning all nodes matching `"src"`/`"ts"`.
  const lexById = new Map()
  if (paths.length && anchorNodeIds.size) {
    const wordSet = new Set(words)
    for (const node of store.nodesByIds([...anchorNodeIds])) {
      if (node.scope !== scope) continue
      if (!includeRetired && node.state !== 'active') continue
      if (!includeSuperseded && node.valid_to != null) continue
      if (branch && node.branch && node.branch !== '*' && node.branch !== branch) continue
      let overlap = 0
      for (const t of node.terms ?? []) if (wordSet.has(t)) overlap++
      lexById.set(node.id, { ...node, bm: -(1 + overlap) })
    }
  } else {
    const lexRows = typeof store.searchNodeTerms === 'function'
      ? store.searchNodeTerms(scope, words, fetchLimit, { includeSuperseded, includeRetired, branch })
      : store.searchNodes(scope, words, fetchLimit, { includeSuperseded, includeRetired, branch })
    for (const row of lexRows) lexById.set(row.id, row)

    if (anchorNodeIds.size) {
      const missingAnchors = [...anchorNodeIds].filter(id => !lexById.has(id))
      if (missingAnchors.length) {
        for (const node of store.nodesByIds(missingAnchors)) {
          if (node.scope !== scope) continue
          if (!includeRetired && node.state !== 'active') continue
          if (!includeSuperseded && node.valid_to != null) continue
          if (branch && node.branch && node.branch !== '*' && node.branch !== branch) continue
          lexById.set(node.id, { ...node, bm: 0 })
        }
      }
    }
  }

  // When full path(s) are explicitly queried, keep path-anchored hits (disambiguating basenames
  // like `src/beta/index.js` vs `src/alpha/index.js`) and require qualifier alignment if qualifiers exist.
  let lexRanked = [...lexById.values()]
  if (paths.length) {
    const anchored = lexRanked.filter(node => anchorNodeIds.has(node.id))
    if (qualifiers.length) {
      const qualMatched = anchored.filter(node => {
        const own = new Set(node.terms ?? [])
        return qualifiers.some(t => own.has(t))
      })
      if (!qualMatched.length && !vecQuery) return empty
      lexRanked = qualMatched
    } else {
      lexRanked = anchored
    }
  } else if (anchors.length && qualifiers.length) {
    // Non-path instance anchor (e.g. `mod3` or `v1.2.3`) + qualifier: prioritize anchor+qualifier matches,
    // without hard-dropping non-anchored partial matches unless anchor matches exist with zero qualifier overlap.
    const anchored = lexRanked.filter(node => anchorNodeIds.has(node.id))
    if (anchored.length) {
      const qualMatched = anchored.filter(node => {
        const own = new Set(node.terms ?? [])
        return qualifiers.some(t => own.has(t))
      })
      if (qualMatched.length) lexRanked = qualMatched
    }
  } else if (!anchors.length && words.length >= 3) {
    // Soft floor: avoid matching an unrelated multi-word/pronoun query on a single incidental bigram.
    // Still allows partial matches (2+ shared terms) instead of v2.3's hard 50% conjunctive cliff.
    lexRanked = lexRanked.filter(node => {
      const own = new Set(node.terms ?? [])
      let matched = 0
      for (const w of words) if (own.has(w)) matched++
      return matched >= 2
    })
  }

  // Order lexical channel by BM25 score (lower is better), breaking ties by recency and id.
  lexRanked.sort((a, b) =>
    (Number(a.bm ?? 0) - Number(b.bm ?? 0))
    || Number(!!a.valid_to || a.state === 'stale') - Number(!!b.valid_to || b.state === 'stale')
    || a.id.localeCompare(b.id))

  const rankLex = new Map()
  const bm25ById = new Map()
  lexRanked.forEach((node, idx) => {
    rankLex.set(node.id, idx + 1)
    // SQLite FTS5 bm25() is negative (more negative = better). Expose positive magnitude for glass-box trace.
    const rawBm = Number(node.bm)
    bm25ById.set(node.id, Number.isFinite(rawBm) ? Math.abs(rawBm) : 0)
  })

  // Channel 2: Directed Multi-View Entity+Passage PPR (8 steps, in-RAM cached by graphEpoch).
  // Seeded by top active lexical passage hits AND matched entity hubs.
  const seedNodes = lexRanked
    .filter(n => n.state === 'active' && n.valid_to == null)
    .slice(0, 8)
    .map((n, idx) => ({ id: n.id, score: 1 / (1 + idx) }))

  // When a full path is explicitly specified, seed PPR only from the verified path-anchored hits
  // (never from unrelated entities that could pull in sibling files). For pointing pronoun queries
  // without an explicit anchor or lexical hit, abstain so `cueCandidates` resolves the referent.
  const allowEntityOnlyPpr = !paths.length && !POINTING_QUERY.test(qText) && pprEntities.length > 0
  const pprMap = (seedNodes.length || allowEntityOnlyPpr)
    ? directedPPR(store, scope, {
        query: qText,
        seedNodes,
        seedEntities: paths.length ? paths : (POINTING_QUERY.test(qText) && !seedNodes.length ? [] : pprEntities),
        steps: pprSteps,
        alpha: pprAlpha,
        weights,
      })
    : new Map()

  const pprOrdered = [...pprMap.entries()]
    .filter(([id, score]) => {
      if (!(score > 0)) return false
      // When full paths are explicitly queried, only allow PPR hits that are either the anchored
      // node itself or reachable via explicit graph edges (not basename-shared siblings).
      if (paths.length && !anchorNodeIds.has(id) && score < 0.15) return false
      return true
    })
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    // Only the head of the walk can out-rank a lexical hit under RRF; hydrating thousands of
    // near-zero-mass vertices from SQLite is what made 5k-node recall cost ~80ms.
    .slice(0, Math.max(48, limit * 8))

  const rankPpr = new Map()
  pprOrdered.forEach(([id], idx) => rankPpr.set(id, idx + 1))

  // Channel 3: Optional float32 vector search (STRICTLY opt-in via allowEmbed: true).
  const vecOrdered = vecQuery
    ? rankVectors(store, scope, vecQuery, { includeInactive: includeSuperseded || includeRetired, limit: fetchLimit })
    : []
  const rankVec = new Map()
  const vecScoreById = new Map()
  vecOrdered.forEach(({ id, score }, idx) => {
    rankVec.set(id, idx + 1)
    vecScoreById.set(id, score)
  })

  // Candidate union across all active channels.
  const candidateIds = new Set([...rankLex.keys(), ...rankPpr.keys(), ...rankVec.keys()])
  if (!candidateIds.size) return empty

  // Batch fetch any candidate nodes not already materialized from lex channel (zero N+1).
  const nodeById = new Map()
  for (const node of lexRanked) nodeById.set(node.id, node)
  const missingIds = [...candidateIds].filter(id => !nodeById.has(id))
  if (missingIds.length) {
    for (const node of store.nodesByIds(missingIds)) {
      if (node.scope !== scope) continue
      if (!includeRetired && node.state !== 'active') continue
      if (!includeSuperseded && node.valid_to != null) continue
      if (branch && node.branch && node.branch !== '*' && node.branch !== branch) continue
      nodeById.set(node.id, node)
    }
  }

  // Batch fetch contradictions for all candidates in one SQL query (zero N+1).
  const validIds = [...candidateIds].filter(id => nodeById.has(id))
  if (!validIds.length) return empty
  const contradictions = typeof store.contradictionsFor === 'function'
    ? store.contradictionsFor(scope, validIds)
    : new Map()

  const hasVec = rankVec.size > 0
  const wLex = 1.0
  const wPpr = hasVec ? 0.80 : 0.85
  const wVec = hasVec ? 0.90 : 0

  const rawEntries = []
  let maxRrf = 0
  for (const id of validIds) {
    const rL = rankLex.get(id) ?? 0
    const rP = rankPpr.get(id) ?? 0
    const rV = rankVec.get(id) ?? 0
    const rrf = (rL ? wLex / (rrfK + rL) : 0)
      + (rP ? wPpr / (rrfK + rP) : 0)
      + (rV ? wVec / (rrfK + rV) : 0)
    if (rrf > maxRrf) maxRrf = rrf
    rawEntries.push({ id, node: nodeById.get(id), rrf })
  }

  const scored = rawEntries.map(({ id, node, rrf }) => {
    const rrfNorm = maxRrf > 0 ? rrf / maxRrf : 0
    const decay = fadeAvailability(node, now)
    const q = Number.isFinite(Number(node.q_value)) ? Number(node.q_value) : 0.5
    const contradicted = contradictions.has(id)
    const stale = node.state === 'stale' || Boolean(node.stale_check)
    const superseded = node.valid_to != null
    const finalScore = compositeScore({ rrfNorm, availability: decay, qValue: q, contradicted, stale, superseded })
    const bm25 = bm25ById.get(id) ?? 0
    const ppr = pprMap.get(id) ?? 0
    const vec = vecScoreById.get(id) ?? 0
    const breakdown = {
      bm25: Number(bm25.toFixed(4)),
      ppr: Number(ppr.toFixed(4)),
      vec: Number(vec.toFixed(4)),
      rrf: Number(rrf.toFixed(6)),
      decay: Number(decay.toFixed(4)),
      q: Number(q.toFixed(3)),
      finalScore: Number(finalScore.toFixed(4)),
      score: Number(finalScore.toFixed(4)),
      weights,
    }
    return {
      id,
      node,
      ...breakdown,
      scores: breakdown,
      kind: node.kind,
      claim: node.claim,
      session: node.session ?? null,
      seq: node.seq ?? null,
      anchor: node.anchor ?? null,
      git_sha: node.git_sha ?? null,
      contradictedBy: contradictions.get(id) ?? null,
    }
  })

  scored.sort((a, b) =>
    (b.finalScore - a.finalScore)
    || (Number(!!a.node.valid_to || a.node.state === 'stale') - Number(!!b.node.valid_to || b.node.state === 'stale'))
    || a.id.localeCompare(b.id))

  const top = scored.slice(0, limit)
  const mode = hasVec ? 'rrf-3ch' : 'rrf-2ch'
  const trace = {
    query: qText,
    mode,
    weights,
    items: top.map(({ node: _n, ...rest }) => rest),
  }

  return {
    query: qText,
    mode,
    weights,
    nodes: top.map(entry => entry.node),
    items: top,
    pprMap,
    trace,
  }
}

/**
 * Asynchronous 3-channel RRF hybrid recall with optional tool-only embedding channel,
 * small LRU query cache, timeout, and fail-open fallback to 0-embedding 2-channel RRF.
 */
export async function hybridRecallAsync(
  store,
  scope,
  query,
  {
    allowEmbed = false,
    embedder = null,
    embedTimeoutMs = DEFAULT_EMBED_TIMEOUT_MS,
    embedderKey = 'default',
    ...rest
  } = {},
) {
  let queryVec = null
  const qText = String(query ?? '').trim()
  if (allowEmbed === true && embedder && qText) {
    const cacheKey = `${embedderKey}\u0000${qText}`
    const cached = cacheGet(cacheKey)
    if (cached) {
      queryVec = cached
    } else {
      const fn = typeof embedder === 'function' ? embedder : embedder.embed?.bind(embedder)
      if (fn) {
        let timer = null
        try {
          const timeoutPromise = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('embed_timeout')), embedTimeoutMs)
            timer.unref?.()
          })
          const raw = await Promise.race([Promise.resolve().then(() => fn(qText)), timeoutPromise])
          queryVec = toFloat32(raw)
          if (queryVec) cacheSet(cacheKey, queryVec)
        } catch {
          // Fail-open to 0-embedding 2-channel RRF.
          queryVec = null
        } finally {
          if (timer) clearTimeout(timer)
        }
      }
    }
  }
  return rankedRecall(store, scope, query, { ...rest, allowEmbed: Boolean(queryVec), queryVec })
}

/**
 * Backward-compatible candidate selector returning ordered Node rows.
 * Used by `recall()`, `cueCandidates()`, `tests/ranked-recall.test.mjs`, and `bench/retrieval-holdout.mjs`.
 */
export function rankedCandidates(store, scope, query, limit, opts = {}) {
  return rankedRecall(store, scope, query, { ...opts, limit }).nodes
}

import { oneLine } from './util.js'

/**
 * Graph memory — the read path.
 *
 * The question the card answers is "what will the model need *now*", and the reader matters:
 * the model is stateless. Nothing it saw last call is still in its head unless it is in the
 * context again, so a spacing-effect schedule — show what is about to be forgotten — has no
 * reader whose forgetting it could slow down. 2.0 shipped exactly that schedule (`due(A)`:
 * lower activation, higher priority) and in production it showed the *oldest* items of every
 * kind, statically, because nothing logged an exposure.
 *
 * Anderson & Schooler (1991) is the right reading of ACT-R here: base-level activation is the
 * log-odds that an item is needed, estimated from when it was needed before. So activation is
 * computed from *use* — a recall, the user naming it, a tool touching its path, the reply
 * referring to it — and a higher value ranks *higher*.
 *
 * Everything is summed in that log-odds space, the way ACT-R sums it:
 *
 *   need  = B            base level: ln Σ (t − t_j)^−d over creation and every use
 *         + ln(1 + W)    working memory: a leaky integrator over the last few turns
 *         + Σ w_j S_ji   cue: the current message (and the drifting topic), S_ji = S − ln fan_j
 *         + β·P          graph context: personalized PageRank from the cue-matched nodes
 *         + ln(1 + 2s)   salience: surprise at encoding (a failure, a recovery, a correction)
 *         − penalty      contradicted by a later correction (reconsolidation)
 *   score = need + ln(importance)
 *
 * Three signals still stay out of the sum because they answer other questions: coreness
 * explains, degree gates retirement, and `pin` puts a constraint on the card regardless.
 *
 * Cost: one pass over nodes, edges, mentions and the activation log, O(V + E + A), no model
 * call. The log is read only up to the start of the current clock bucket, so a recall in the
 * middle of a turn cannot change the card under the next model call.
 */

const DAY = 86_400_000
const MIN_EDGE_WEIGHT = 0.1
// `supersedes` means "replaced" and `contradicts` means "corrected": neither is an association.
// Letting them carry the walk would make an obsolete claim look central precisely because
// something newer points at it.
export const NON_ASSOCIATIVE = new Set(['supersedes', 'contradicts', 'tombstones'])

/** Time quantum for the projection: same bucket, same bytes. */
export const QUANTUM_MS = 5 * 60_000
export const clock = (now = Date.now(), quantum = QUANTUM_MS) => Math.floor(now / quantum) * quantum

/** Tunables, named once. Fitted values (see `bench/replay.mjs --fit`) replace these, not code. */
export const PARAMS = Object.freeze({
  d: 0.5,          // ACT-R decay
  leak: 0.5,       // working-memory retention per turn
  beta: 1.5,       // weight of the graph context term
  inhibition: Math.LN2, // each already-shown node about the same object halves the next one
  contradicted: 1.5,
  pinShare: 0.6,   // pinned lines may take this much of the card before they compete
})

/**
 * ACT-R base-level activation: `B = ln Σ (t - t_j)^-d`, t in days.
 *
 * One parameter, and it produces power-law forgetting, the spacing effect and the frequency
 * effect together. Creation counts as an encoding event, so a node that was never used still
 * has a finite value that decays from birth.
 */
export function activation(times, now = Date.now(), { d = PARAMS.d, floorMs = 60_000 } = {}) {
  if (!times?.length) return -Infinity
  let sum = 0
  for (const at of times) {
    const days = Math.max(floorMs / DAY, (now - Number(at)) / DAY)
    sum += days ** -d
  }
  return sum > 0 ? Math.log(sum) : -Infinity
}

/** ACT-R's recall probability, mapped to [0,1]. Ordinal, not calibrated. */
export function availability(B, { threshold = 0, noise = 0.4 } = {}) {
  if (!Number.isFinite(B)) return 0
  return 1 / (1 + Math.exp(-(B - threshold) / noise))
}

/**
 * k-core decomposition, Batagelj–Zaversnik O(V + E). Explains *why* a node is peripheral; it is
 * not the retirement gate (a star's centre and a leaf both have coreness 1 — degree is).
 */
export function coreness(ids, edges, { minWeight = MIN_EDGE_WEIGHT } = {}) {
  const { core } = adjacency(ids, edges, { minWeight })
  return core
}

/** Degree and coreness in one pass: they are computed from the same adjacency. */
export function adjacency(ids, edges, { minWeight = MIN_EDGE_WEIGHT } = {}) {
  const index = new Map(ids.map((id, i) => [id, i]))
  const n = ids.length
  const deg = new Int32Array(n)
  const adj = Array.from({ length: n }, () => [])
  for (const edge of edges) {
    if (NON_ASSOCIATIVE.has(edge.rel)) continue
    if ((edge.w ?? 1) < minWeight) continue
    const a = index.get(edge.src)
    const b = index.get(edge.dst)
    if (a == null || b == null || a === b) continue
    adj[a].push(b)
    adj[b].push(a)
    deg[a]++
    deg[b]++
  }
  const degree = new Map(ids.map((id, i) => [id, deg[i]]))
  const maxDeg = deg.reduce((m, v) => Math.max(m, v), 0)
  const bin = new Int32Array(maxDeg + 2)
  for (let i = 0; i < n; i++) bin[deg[i]]++
  let start = 0
  for (let d = 0; d <= maxDeg; d++) { const num = bin[d]; bin[d] = start; start += num }
  const pos = new Int32Array(n)
  const vert = new Int32Array(n)
  for (let i = 0; i < n; i++) { pos[i] = bin[deg[i]]; vert[pos[i]] = i; bin[deg[i]]++ }
  for (let d = maxDeg; d >= 1; d--) bin[d] = bin[d - 1]
  bin[0] = 0
  const core = new Int32Array(n)
  for (let i = 0; i < n; i++) {
    const v = vert[i]
    core[v] = deg[v]
    for (const u of adj[v]) {
      if (deg[u] > deg[v]) {
        const du = deg[u]
        const pu = pos[u]
        const pw = bin[du]
        const wv = vert[pw]
        if (u !== wv) { pos[u] = pw; vert[pu] = wv; pos[wv] = pu; vert[pw] = u }
        bin[du]++
        deg[u]--
      }
    }
  }
  return { degree, core: new Map(ids.map((id, i) => [id, core[i]])) }
}

/** Importance: what happens if this is wrong. Assigned by kind and pin, never by age. */
export function importanceOf(node) {
  if (node.pin) return 1000
  switch (node.kind) {
    case 'constraint': return 12
    case 'decision': return 6
    case 'artifact': return 3
    case 'reference': return 2
    default: return 2
  }
}

/**
 * The activation log, read incrementally.
 *
 * Keyed by `(MAX(rowid), COUNT(*))`: appends move the rowid, pruning moves the count. Keyed by
 * store instance, so a closed store drops its entry with it. The rows themselves stay the single
 * source of truth — no running summary to drift out of sync.
 */
const ACTIVATIONS = new WeakMap()

function activationLog(store, scope) {
  const stamp = store.db.prepare(
    'SELECT COALESCE(MAX(rowid),0) m, COUNT(*) n FROM activation WHERE scope=?').get(scope)
  const key = `${stamp.m}:${stamp.n}`
  const cached = ACTIVATIONS.get(store)?.get(scope)
  if (cached && cached.key === key) return cached
  const rows = new Map()
  let activations = 0
  for (const row of store.db.prepare('SELECT node, at, turn FROM activation WHERE scope=?').all(scope)) {
    const list = rows.get(row.node)
    const entry = { at: Number(row.at), turn: row.turn == null ? null : Number(row.turn) }
    if (list) list.push(entry)
    else rows.set(row.node, [entry])
    activations++
  }
  const value = { key, rows, activations }
  const byScope = ACTIVATIONS.get(store) ?? new Map()
  byScope.set(scope, value)
  ACTIVATIONS.set(store, byScope)
  return value
}

const PREPARED = new WeakMap()
function statements(store) {
  let set = PREPARED.get(store)
  if (set) return set
  set = {
    edge: store.db.prepare('SELECT src, dst, rel, w FROM edge WHERE scope=?'),
    retire: store.db.prepare("UPDATE node SET state='retired', seen=? WHERE id=? AND pin=0"),
    restore: store.db.prepare("UPDATE node SET state='active', seen=? WHERE id=? AND state='retired'"),
  }
  PREPARED.set(store, set)
  return set
}

/** Normalise a cue argument: a term list (2.0 callers) or `{ terms, entities }`. */
function cueSources(cues, context) {
  const sources = new Map()
  const add = (key, weight) => { if (key) sources.set(key, (sources.get(key) ?? 0) + weight) }
  if (Array.isArray(cues)) for (const term of cues) add(term, 1)
  else if (cues) {
    for (const term of cues.terms ?? []) add(term, 1)
    // A named path or package says much more about what is needed than a shared bigram.
    for (const entity of cues.entities ?? []) add(entity, 2)
  }
  // The drifting topic of the last few turns (a temporal context model, TCM): weaker than what
  // was just said, but it keeps "what we have been working on" in play across a short question.
  if (context) for (const [term, weight] of context) add(term, 0.5 * weight)
  return sources
}

/**
 * Build the whole read view in one pass.
 *
 * `cues` is the current message; `context` the drifting topic; `turn` the current turn number,
 * for the working-memory term. All optional: without them the view is the base level plus
 * importance and salience, which is still a pure function of (graph, clock bucket).
 */
export function memoryView(store, scope, { now = Date.now(), quantum = QUANTUM_MS, limit = store.maxNodes ?? 500, cues = null, context = null, turn = null, params = PARAMS } = {}) {
  const at = clock(now, quantum)
  const all = store.activeNodes(scope, limit)
  // A lookup written back in the middle of a bucket waits for the next one; a constraint does
  // not — a correction is meant to change the very next call.
  const nodes = all.filter(node => node.kind !== 'reference' || Number(node.created) <= at)
  const empty = { at, byId: new Map(), list: [], q25: 0, maxCore: 0, sizes: { nodes: 0, edges: 0, activations: 0 } }
  if (!nodes.length) return empty

  const sql = statements(store)
  const log = activationLog(store, scope)
  const edges = sql.edge.all(scope)
  const ids = nodes.map(node => node.id)
  const index = new Map(ids.map((id, i) => [id, i]))
  const { degree, core } = adjacency(ids, edges)
  const mentions = typeof store.mentions === 'function' ? store.mentions(scope) : new Map()

  // Cue: ACT-R's associative term. Each source j spreads W_j·(S − ln fan_j) to the nodes that
  // contain it; a term every node shares carries no information (fan = N, strength 0).
  const sources = cueSources(cues, context)
  const fan = new Map()
  const featuresOf = node => {
    const own = new Set(node.terms ?? [])
    for (const entity of mentions.get(node.id) ?? []) own.add(entity)
    return own
  }
  const features = nodes.map(featuresOf)
  if (sources.size) for (const set of features) for (const key of set) if (sources.has(key)) fan.set(key, (fan.get(key) ?? 0) + 1)
  const S = Math.log(nodes.length + 1)
  const total = [...sources.values()].reduce((sum, w) => sum + w, 0) || 1
  const cueOf = i => {
    if (!sources.size) return 0
    let sum = 0
    for (const key of features[i]) {
      const weight = sources.get(key)
      if (!weight) continue
      sum += (weight / total) * Math.max(0, S - Math.log(fan.get(key) ?? 1))
    }
    // The sum is over the node's features, so a long claim cannot win by repeating a cue: the
    // normaliser is the cue's total weight, and the result is bounded by S.
    return sum
  }
  const cue = nodes.map((_, i) => cueOf(i))

  // Graph context: what the cue-matched nodes are connected to. Without it, a question about
  // the loader lifts the loader node and nothing that explains it.
  const seeds = []
  cue.forEach((value, i) => { if (value > 0) seeds.push({ id: ids[i], score: value }) })
  const seeded = new Set(seeds.map(seed => seed.id))
  const reach = seeds.length ? propagate(nodes, edges, seeds, { mentions }) : new Map()

  // Contradicted by a live correction: the memory was re-opened and found wrong.
  const contradicted = new Set()
  for (const edge of edges) if (edge.rel === 'contradicts' && index.has(edge.src)) contradicted.add(edge.dst)

  const byId = new Map()
  const scored = []
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]
    const uses = (log.rows.get(node.id) ?? []).filter(row => row.at <= at)
    const B = activation([Number(node.created), ...uses.map(row => row.at)], at, { d: params.d })
    let W = 0
    if (Number.isInteger(turn)) {
      const turns = [Number.isInteger(node.turn) ? node.turn : null, ...uses.map(row => row.turn)]
      for (const t of turns) if (t != null && t <= turn) W += params.leak ** (turn - t)
    }
    const P = reach.get(node.id) ?? 0
    const salience = Number(node.salience) || 0
    const importance = importanceOf(node)
    const need = (Number.isFinite(B) ? B : -10)
      + Math.log(1 + W)
      + cue[i]
      // A seed already counts through its cue; P is for what the cue reaches, not what it hit.
      + params.beta * (seeded.has(node.id) ? 0 : P)
      + Math.log(1 + 2 * salience)
      - (contradicted.has(node.id) ? params.contradicted : 0)
    const entry = {
      id: node.id, kind: node.kind, claim: node.claim, pin: Boolean(node.pin),
      hits: Number(node.hits) || 0, seq: Number(node.seq) || 0, created: Number(node.created) || 0,
      anchor: node.anchor ?? null,
      A: availability(B), fadeA: fadeAvailability(node, at), qValue: Number(node.q_value ?? 0.5),
      need, score: need + Math.log(importance),
      deg: degree.get(node.id) ?? 0, core: core.get(node.id) ?? 0,
      importance, salience, contradicted: contradicted.has(node.id),
      entities: mentions.get(node.id) ?? [],
      ageDays: (at - Number(node.created)) / DAY,
      cue: cue[i], reach: P,
    }
    byId.set(node.id, entry)
    scored.push(entry)
  }

  const A = scored.map(entry => entry.A).sort((a, b) => a - b)
  const q25 = A.length ? A[Math.floor(A.length * 0.25)] : 0
  const maxCore = scored.reduce((m, entry) => Math.max(m, entry.core), 0)
  return { at, byId, list: scored, q25, maxCore, sizes: { nodes: nodes.length, edges: edges.length, activations: log.activations } }
}

/** Pinned first, then by score; equal scores fall back to the static order's tiebreak. */
export function orderProjection(view) {
  return [...view.list].sort((a, b) =>
    (b.pin ? 1 : 0) - (a.pin ? 1 : 0)
    || b.score - a.score
    || b.created - a.created
    || b.seq - a.seq)
}

/** Order for recall: the query is the cue, so the score already contains it. */
export function rankRecall(view, ids) {
  return [...ids]
    .map(id => view.byId.get(id))
    .filter(Boolean)
    .sort((a, b) => b.score - a.score)
}

/**
 * Spread a query's mass over the association graph (HippoRAG's mechanism at project scale).
 *
 * Edges carry the walk in proportion to weight; `supersedes` and `contradicts` never do. When
 * `mentions` is given, entities act as hub nodes: two claims that never share a rare bigram
 * still meet at the path or package they both name (HippoRAG's phrase nodes, Graphiti's entity
 * nodes). Entities everyone mentions are skipped — they connect everything to everything.
 *
 * `alpha` is the teleport share; three shallow rounds, because at ≤500 nodes a long walk makes
 * everything reachable and the ranking stops discriminating.
 */
export function propagate(nodes, edges, seeds, { alpha = 0.5, iterations = 3, minWeight = MIN_EDGE_WEIGHT, mentions = null, entityWeight = 0.5 } = {}) {
  const rank = new Map()
  if (!nodes.length || !seeds.length) return rank
  const index = new Map(nodes.map((node, i) => [node.id, i]))
  let n = nodes.length
  const out = Array.from({ length: n }, () => [])
  for (const edge of edges) {
    if (NON_ASSOCIATIVE.has(edge.rel)) continue
    if ((edge.w ?? 1) < minWeight) continue
    const a = index.get(edge.src)
    const b = index.get(edge.dst)
    if (a == null || b == null || a === b) continue
    // Undirected: a seed lifts what points at it as well as what it points at.
    out[a].push({ to: b, w: edge.w })
    out[b].push({ to: a, w: edge.w })
  }
  if (mentions?.size) {
    const holders = new Map()
    for (const node of nodes) for (const entity of mentions.get(node.id) ?? []) {
      const list = holders.get(entity)
      if (list) list.push(index.get(node.id))
      else holders.set(entity, [index.get(node.id)])
    }
    const maxFan = Math.max(3, Math.floor(nodes.length * 0.2))
    for (const list of holders.values()) {
      if (list.length < 2 || list.length > maxFan) continue
      const hub = n++
      out.push([])
      for (const i of list) { out[i].push({ to: hub, w: entityWeight }); out[hub].push({ to: i, w: entityWeight }) }
    }
  }

  const prefer = new Float64Array(n)
  let seeded = 0
  for (const seed of seeds) {
    const i = index.get(seed?.id ?? seed)
    if (i == null) continue
    prefer[i] += Math.max(0.2, Number(seed?.score ?? 1) || 1)
    seeded++
  }
  if (!seeded) return rank
  const total = prefer.reduce((sum, v) => sum + v, 0) || 1
  for (let i = 0; i < n; i++) prefer[i] /= total

  let mass = Float64Array.from(prefer)
  for (let step = 0; step < iterations; step++) {
    const next = new Float64Array(n)
    for (let i = 0; i < n; i++) {
      next[i] += alpha * prefer[i]
      const links = out[i]
      if (!links.length) continue
      const weight = links.reduce((sum, link) => sum + link.w, 0) || 1
      for (const link of links) next[link.to] += (1 - alpha) * mass[i] * (link.w / weight)
    }
    mass = next
  }

  let peak = 0
  for (let i = 0; i < nodes.length; i++) peak = Math.max(peak, mass[i])
  if (!(peak > 0)) return rank
  for (let i = 0; i < nodes.length; i++) if (mass[i] > 0) rank.set(nodes[i].id, mass[i] / peak)
  return rank
}

/**
 * What may be retired: old, never used, unconnected, unimportant — all four at once. Any single
 * condition retires something load-bearing (a hub, a fresh constraint, a node created seconds
 * ago, an edge-less decision). Retirement hides; recall still reads retired rows.
 */
export function periphery(view, { degFloor = 1, minAgeDays = 7, maxImportance = 3 } = {}) {
  const floor = view.q25
  return view.list.filter(entry =>
    !entry.pin
    && entry.importance <= maxImportance
    && entry.hits === 0
    && entry.ageDays >= minAgeDays
    && entry.A <= floor
    && entry.deg <= degFloor)
}

/** Apply retirement. Returns the ids changed, so the caller can log them. */
export function retire(store, scope, view, options) {
  const gone = periphery(view, options)
  if (!gone.length) return []
  const stmt = statements(store).retire
  const now = Date.now()
  for (const entry of gone) stmt.run(now, entry.id)
  return gone.map(entry => entry.id)
}

/**
 * Restore a retired node. Only retirement is undone: a node that a later claim superseded stays
 * superseded, because restoring visibility must not resurrect an instruction the user replaced.
 */
export function restore(store, ids) {
  const stmt = statements(store).restore
  const out = []
  for (const id of ids) if (stmt.run(store.now(), id).changes) out.push(id)
  return out
}

const LABELS = { constraint: '约束', decision: '决策', artifact: '产物', progress: '进度', reference: '索引' }

/** Artifacts in one directory share a card line: `src/area1/ 下 a.js、b.js 已写入`. */
const artifactPath = entry => entry.kind === 'artifact' && typeof entry.anchor === 'string' && entry.anchor.startsWith('file:')
  ? entry.anchor.slice(5) : null
const dirOf = path => path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : ''

/** What a node is about, for inhibition: its instance entities, or its directory for artifacts. */
function topicsOf(entry) {
  const path = artifactPath(entry)
  if (path) return [`dir:${dirOf(path)}`]
  return (entry.entities ?? []).filter(entity => /[\d/.]/.test(entity)).slice(0, 4)
}

/**
 * Choose the card: greedy by score under a byte budget, with lateral inhibition.
 *
 * k-winners-take-all with inhibition between competitors about the same object: every node
 * already chosen for a topic lowers the next one on that topic by `inhibition` (a halving in
 * odds). Without it a session that wrote twenty files fills the card with twenty "已写入"
 * lines and nothing else. Pinned lines go first up to `pinShare` of the budget, then compete
 * like constraints — an unbounded pin set was how a few long corrections ate the whole card.
 */
export function selectCard(view, { budget = 600, labels = LABELS, params = PARAMS } = {}) {
  const lines = []         // { kind, text } or { kind: 'artifact', dir, names: [] }
  const groups = new Map() // dir -> line
  const seen = new Set()
  const chosen = []
  let spent = Buffer.byteLength('[骨架]')
  // The exact byte change the line makes to the card: a second member turns a plain-path line
  // into the grouped form, so the price is the difference between the two renderings.
  const priceOf = entry => {
    const path = artifactPath(entry)
    const dir = path ? dirOf(path) : ''
    if (path && dir) {
      const group = groups.get(dir)
      const name = path.slice(dir.length)
      if (group) return Buffer.byteLength(renderLine({ ...group, names: [...group.names, name] }, labels)) - Buffer.byteLength(renderLine(group, labels))
      return Buffer.byteLength(renderLine({ kind: 'artifact', dir, names: [name] }, labels)) + 1
    }
    return Buffer.byteLength(`- ${labels[entry.kind] ?? entry.kind}: ${entry.claim}`) + 1
  }
  const take = entry => {
    const path = artifactPath(entry)
    const dir = path ? dirOf(path) : ''
    if (path && dir) {
      const group = groups.get(dir)
      if (group) group.names.push(path.slice(dir.length))
      else { const line = { kind: 'artifact', dir, names: [path.slice(dir.length)] }; groups.set(dir, line); lines.push(line) }
    } else lines.push({ kind: entry.kind, text: entry.claim })
    seen.add(entry.claim)
    chosen.push(entry)
  }

  const ordered = orderProjection(view)
  const pins = ordered.filter(entry => entry.pin)
  const pinBudget = Math.floor(budget * params.pinShare)
  const rest = []
  for (const entry of pins) {
    if (seen.has(entry.claim)) continue
    const price = priceOf(entry)
    if (spent + price <= pinBudget) { take(entry); spent += price }
    // Over the pin share, a pin competes as an ordinary constraint.
    else rest.push({ ...entry, score: entry.need + Math.log(12) })
  }
  rest.push(...ordered.filter(entry => !entry.pin))

  const load = new Map()
  const remaining = rest.filter(entry => !seen.has(entry.claim))
  while (remaining.length) {
    let best = -1
    let bestScore = -Infinity
    for (let i = 0; i < remaining.length; i++) {
      const entry = remaining[i]
      if (spent + priceOf(entry) > budget) continue
      let effective = entry.score
      for (const topic of topicsOf(entry)) effective -= params.inhibition * (load.get(topic) ?? 0)
      if (effective > bestScore) { bestScore = effective; best = i }
    }
    if (best < 0) break
    const [entry] = remaining.splice(best, 1)
    if (seen.has(entry.claim)) continue
    spent += priceOf(entry)
    take(entry)
    for (const topic of topicsOf(entry)) load.set(topic, (load.get(topic) ?? 0) + 1)
  }
  return { lines, chosen, spent }
}

/** Plain-text card, byte-budgeted, same contract as `skeleton.project`. */
export function render(view, { budget = 600, labels = LABELS, params = PARAMS } = {}) {
  const { lines } = selectCard(view, { budget, labels, params })
  if (!lines.length) return ''
  return ['[骨架]', ...lines.map(line => renderLine(line, labels))].join('\n')
}

/** One card line. A one-member artifact group reads as its plain path. */
function renderLine(line, labels = LABELS) {
  // Single-line by construction: the card is a system prompt, so a newline in a claim
  // would render as a second line that is indistinguishable from a real entry.
  if (!(line.kind === 'artifact' && line.names)) return `- ${labels[line.kind] ?? line.kind}: ${oneLine(line.text)}`
  const dir = oneLine(line.dir)
  const names = line.names.map(oneLine)
  return names.length === 1
    ? `- ${labels.artifact}: ${dir}${names[0]} 已写入`
    : `- ${labels.artifact}: ${dir} 下 ${names.join('、')} 已写入`
}

/** Ledger line for `/mem dynamics`: what the read path currently believes, and why. */
export function explain(view, ids, { limit = 12 } = {}) {
  return [...ids].slice(0, limit).map(id => {
    const entry = view.byId.get(id)
    if (!entry) return { id, missing: true }
    return {
      id, kind: entry.kind, A: Number(entry.A.toFixed(3)),
      fadeA: entry.fadeA !== undefined ? Number(entry.fadeA.toFixed(3)) : undefined,
      qValue: entry.qValue !== undefined ? Number(entry.qValue.toFixed(3)) : undefined,
      need: Number(entry.need.toFixed(2)), score: Number(entry.score.toFixed(2)),
      cue: Number(entry.cue.toFixed(2)), reach: Number(entry.reach.toFixed(2)),
      deg: entry.deg, core: entry.core,
      importance: entry.importance, salience: entry.salience, hits: entry.hits,
      ageDays: Number(entry.ageDays.toFixed(1)),
      fate: entry.pin ? 'pinned' : entry.contradicted ? 'contradicted' : entry.A <= view.q25 ? 'periphery' : 'active',
    }
  })
}

// ============================================================================
// v3.0: Directed MAGMA 4-View PPR, FadeMem Decay, MemRL Reranker & Self-Healing
// ============================================================================

const ROUTER_DEBUG = /(?:error|fail|stack|为什么|报错|失败|崩|回归)/i
const ROUTER_TIMELINE = /(?:上次|之前|顺序|之后|history|sequence|after)/i
const ROUTER_ARCH = /(?:设计|架构|依赖|模块|file|path|refactor)/i

/**
 * Zero-LLM query-adaptive edge router (<0.5ms) selecting weights across the
 * 4 orthogonal MAGMA graph views (`entity`, `causal`, `temporal`, `semantic`).
 */
export function routeQueryWeights(query) {
  const q = String(query ?? '')
  if (ROUTER_DEBUG.test(q)) return { entity: 0.25, causal: 0.45, temporal: 0.20, semantic: 0.10 }
  if (ROUTER_TIMELINE.test(q)) return { entity: 0.20, causal: 0.20, temporal: 0.45, semantic: 0.15 }
  if (ROUTER_ARCH.test(q)) return { entity: 0.45, causal: 0.15, temporal: 0.10, semantic: 0.30 }
  return { entity: 0.35, causal: 0.25, temporal: 0.15, semantic: 0.25 }
}

/**
 * In-RAM cached sparse directed multi-view adjacency + entity mention hubs,
 * keyed by `(Store, scope)` and invalidated automatically whenever `store.graphEpoch` advances.
 *
 * Per-vertex out-weight sums are precomputed once per view so PPR never re-scans the graph.
 */
const GRAPH_CACHE = new WeakMap()
const VIEW_INDEX = Object.freeze({ entity: 0, causal: 1, temporal: 2, semantic: 3 })
const VIEW_NAMES = Object.freeze(['entity', 'causal', 'temporal', 'semantic'])
const PPR_EPSILON = 1e-4

export function getSparseGraph(store, scope, { minWeight = MIN_EDGE_WEIGHT } = {}) {
  const epoch = typeof store?.graphEpoch === 'number' ? store.graphEpoch : null
  const dataVersion = store?.db ? (store.db.prepare('PRAGMA data_version').get()?.data_version ?? 0) : 0
  const cacheKey = epoch !== null ? `${epoch}:${dataVersion}` : null
  if (cacheKey !== null) {
    const cached = GRAPH_CACHE.get(store)?.get(scope)
    if (cached && cached.cacheKey === cacheKey && cached.minWeight === minWeight) return cached
  }

  const limit = Math.max(store.maxNodes ?? 500, 1000)
  const nodes = store.activeNodes(scope, limit)
  const n = nodes.length
  const nodeIndex = new Map()
  const nodeById = new Map()
  for (let i = 0; i < n; i++) {
    nodeIndex.set(nodes[i].id, i)
    nodeById.set(nodes[i].id, nodes[i])
  }

  const edges = typeof store.edgesForScope === 'function'
    ? store.edgesForScope(scope)
    : statements(store).edge.all(scope)

  const mentionRows = typeof store.mentionsForScope === 'function'
    ? store.mentionsForScope(scope)
    : store.db.prepare('SELECT node, entity FROM mention WHERE scope=?').all(scope)

  // Group mentions by entity (for active nodes only) to compute inverse-fan weights.
  const entityHolders = new Map()
  for (const row of mentionRows) {
    const idx = nodeIndex.get(row.node)
    if (idx === undefined) continue
    const key = String(row.entity).toLowerCase()
    let list = entityHolders.get(key)
    if (!list) entityHolders.set(key, list = [])
    list.push(idx)
  }

  // Build bipartite entity hubs for entities shared by 2..maxFan nodes. The cap keeps giant
  // hubs (an entity half the graph mentions) from flooding PPR with near-uniform mass.
  const maxFan = Math.min(48, Math.max(8, Math.floor(n * 0.25)))
  const entityHubIndex = new Map() // entity -> vertex index >= n
  let totalVerts = n
  for (const [entity, holders] of entityHolders) {
    if (holders.length >= 2 && holders.length <= maxFan) {
      entityHubIndex.set(entity, totalVerts++)
    }
  }

  // Adjacency list: each vertex holds `{ to, w, view, vi }` directed entries.
  const out = Array.from({ length: totalVerts }, () => [])
  const vsum = VIEW_NAMES.map(() => new Float64Array(totalVerts))
  const push = (from, to, w, view) => {
    const vi = VIEW_INDEX[view]
    const link = { to, w, view, vi, from }
    out[from].push(link)
    vsum[vi][from] += w
    return link
  }

  // View 1: entity hubs, inverse-fan weighted `1 / Math.log(1 + fan(e))`.
  for (const [entity, hubIdx] of entityHubIndex) {
    const holders = entityHolders.get(entity)
    const invFan = 1 / Math.log(1 + holders.length)
    for (const u of holders) {
      push(u, hubIdx, invFan, 'entity')
      push(hubIdx, u, invFan, 'entity')
    }
  }

  // Views 2, 3, 4: directed causal, directed temporal, bidirectional semantic.
  const semanticLinks = new Map() // "a|b" (a<b) -> [linkAB, linkBA] for incremental coactivation patches
  for (const edge of edges) {
    if (NON_ASSOCIATIVE.has(edge.rel)) continue
    const w = Number(edge.w ?? 1)
    if (!(w >= minWeight)) continue
    const a = nodeIndex.get(edge.src)
    const b = nodeIndex.get(edge.dst)
    if (a === undefined || b === undefined || a === b) continue
    switch (edge.rel) {
      case 'derived':
      case 'fixes':
      case 'caused_by':
        push(a, b, 0.85 * w, 'causal')
        push(b, a, 0.35 * w, 'causal')
        break
      case 'precedes':
        push(a, b, 0.85 * w, 'temporal')
        push(b, a, 0.30 * w, 'temporal')
        break
      case 'related':
      case 'coactivated':
      default: {
        const l1 = push(a, b, w, 'semantic')
        const l2 = push(b, a, w, 'semantic')
        if (edge.rel === 'coactivated') semanticLinks.set(a < b ? `${a}|${b}` : `${b}|${a}`, [l1, l2])
        break
      }
    }
  }

  const graph = {
    epoch,
    cacheKey,
    minWeight,
    nodes,
    nodeCount: n,
    totalVerts,
    nodeIndex,
    nodeById,
    entityHolders,
    entityHubIndex,
    maxFan,
    out,
    vsum,
    semanticLinks,
    scratchPrefer: new Float64Array(totalVerts),
    scratchMass: new Float64Array(totalVerts),
    scratchNext: new Float64Array(totalVerts),
  }

  if (cacheKey !== null) {
    let byScope = GRAPH_CACHE.get(store)
    if (!byScope) { byScope = new Map(); GRAPH_CACHE.set(store, byScope) }
    byScope.set(scope, graph)
  }
  return graph
}

/**
 * Fold freshly written `coactivated` edges into the cached sparse graph in place, so the
 * per-recall Hebbian wiring never forces a full SQLite rebuild of a multi-thousand-node graph.
 * The caller writes the rows with `store.link(..., { bumpEpoch: false })`; this keeps the RAM
 * view in step. A no-op when nothing is cached for the scope.
 */
export function patchCoactivation(store, scope, pairs, { delta = 0.1, cap = 5 } = {}) {
  const graph = GRAPH_CACHE.get(store)?.get(scope)
  if (!graph || !pairs?.length) return false
  const epoch = typeof store?.graphEpoch === 'number' ? store.graphEpoch : null
  const dataVersion = store?.db ? (store.db.prepare('PRAGMA data_version').get()?.data_version ?? 0) : 0
  if (graph.cacheKey !== `${epoch}:${dataVersion}`) return false // already stale: next call rebuilds
  const semantic = VIEW_INDEX.semantic
  for (const { src, dst } of pairs) {
    const a = graph.nodeIndex.get(src)
    const b = graph.nodeIndex.get(dst)
    if (a === undefined || b === undefined || a === b) continue
    const key = a < b ? `${a}|${b}` : `${b}|${a}`
    const existing = graph.semanticLinks.get(key)
    if (existing) {
      for (const link of existing) {
        const next = Math.min(cap, link.w + delta)
        graph.vsum[semantic][link.from] += next - link.w
        link.w = next
      }
    } else {
      const w = Math.min(cap, delta)
      if (!(w >= graph.minWeight)) continue
      const l1 = { to: b, w, view: 'semantic', vi: semantic, from: a }
      const l2 = { to: a, w, view: 'semantic', vi: semantic, from: b }
      graph.out[a].push(l1)
      graph.out[b].push(l2)
      graph.vsum[semantic][a] += w
      graph.vsum[semantic][b] += w
      graph.semanticLinks.set(key, [l1, l2])
    }
  }
  return true
}

/**
 * 8-Step Sparse Directed Multi-View Personalized PageRank (MAGMA + HippoRAG-2).
 *
 * Seeded by BOTH top lexical passage hits (`seedNodes`) AND matched entity hubs (`seedEntities`).
 * Frontier-sparse: only vertices carrying mass above `1e-6` are expanded, so a 5k-node graph
 * costs a few hundred vertex visits per step instead of a full sweep.
 * Returns a `Map<nodeId, normalizedScore>` in `[0, 1]` with `.weights` and `.epoch` attached.
 */
export function directedPPR(
  store,
  scope,
  { query = '', seedNodes = [], seedEntities = [], steps = 8, alpha = 0.5, weights = null, minWeight = MIN_EDGE_WEIGHT } = {},
) {
  const viewWeights = weights ?? routeQueryWeights(query)
  const rank = new Map()
  rank.weights = viewWeights

  const graph = getSparseGraph(store, scope, { minWeight })
  rank.epoch = graph.epoch
  if (!graph.nodeCount) return rank

  const { totalVerts, nodeCount, nodeIndex, entityHolders, entityHubIndex, maxFan, out, nodes, vsum } = graph
  const prefer = graph.scratchPrefer
  let mass = graph.scratchMass
  let next = graph.scratchNext
  const seedIdx = []
  let active = []
  let touched = []
  let seeded = 0
  const seed = (idx, amount) => {
    if (prefer[idx] === 0) seedIdx.push(idx)
    prefer[idx] += amount
  }

  try {
    // Seed 1: passage hits
    for (const s of seedNodes ?? []) {
      const id = typeof s === 'string' ? s : s?.id
      const idx = nodeIndex.get(id)
      if (idx === undefined) continue
      const amount = typeof s === 'object' && s !== null ? Math.max(0.2, Number(s.score ?? 1) || 1) : 1
      seed(idx, amount)
      seeded++
    }

    // Seed 2: matched entity hubs (and directly seed single-holder entities)
    const seenEntities = new Set()
    for (const raw of seedEntities ?? []) {
      const entity = String(raw ?? '').toLowerCase()
      if (!entity || seenEntities.has(entity)) continue
      seenEntities.add(entity)
      const holders = entityHolders.get(entity)
      if (!holders?.length) continue
      const invFan = 1 / Math.log(1 + holders.length)
      const hubIdx = entityHubIndex.get(entity)
      if (hubIdx !== undefined) {
        seed(hubIdx, invFan)
        seeded++
      } else if (holders.length === 1) {
        seed(holders[0], invFan)
        seeded++
      } else {
        // High-fan entity skipped from hub creation: light direct split over its freshest holders
        // (nodes arrive newest-first), capped so one ubiquitous entity cannot seed the whole graph.
        const top = holders.length > maxFan ? holders.slice(0, maxFan) : holders
        const share = invFan / top.length
        for (const u of top) seed(u, share)
        seeded++
      }
    }

    if (!seeded) return rank

    let totalPrefer = 0
    for (const i of seedIdx) totalPrefer += prefer[i]
    if (!(totalPrefer > 0)) return rank
    for (const i of seedIdx) prefer[i] /= totalPrefer

    // Per-vertex weighted out-degree under the active view weights, from the precomputed view sums.
    const vw0 = Math.max(0, Number(viewWeights.entity) || 0)
    const vw1 = Math.max(0, Number(viewWeights.causal) || 0)
    const vw2 = Math.max(0, Number(viewWeights.temporal) || 0)
    const vw3 = Math.max(0, Number(viewWeights.semantic) || 0)
    const vw = [vw0, vw1, vw2, vw3]
    const vs0 = vsum[0], vs1 = vsum[1], vs2 = vsum[2], vs3 = vsum[3]

    for (const i of seedIdx) { mass[i] = prefer[i]; active.push(i) }
    const stay = 1 - alpha

    for (let step = 0; step < steps; step++) {
      touched = []
      for (const i of seedIdx) {
        const v = alpha * prefer[i]
        if (next[i] === 0 && v > 0) touched.push(i)
        next[i] += v
      }
      let dangling = 0
      for (let a = 0; a < active.length; a++) {
        const i = active[a]
        const m = mass[i]
        mass[i] = 0
        if (!(m > PPR_EPSILON)) continue
        const denom = vw0 * vs0[i] + vw1 * vs1[i] + vw2 * vs2[i] + vw3 * vs3[i]
        if (!(denom > 0)) { dangling += m; continue }
        const scale = (stay * m) / denom
        const links = out[i]
        for (let k = 0; k < links.length; k++) {
          const link = links[k]
          const w = vw[link.vi]
          if (w > 0) {
            const to = link.to
            if (next[to] === 0) touched.push(to)
            next[to] += scale * link.w * w
          }
        }
      }
      if (dangling > 0) {
        const dScale = stay * dangling
        for (const i of seedIdx) {
          const v = dScale * prefer[i]
          if (next[i] === 0 && v > 0) touched.push(i)
          next[i] += v
        }
      }
      const spent = mass
      mass = next
      next = spent
      active = touched
      touched = []
    }

    let peak = 0
    for (let a = 0; a < active.length; a++) {
      const i = active[a]
      if (i < nodeCount && mass[i] > peak) peak = mass[i]
    }
    if (!(peak > 0)) return rank
    const cutoff = peak * 1e-3
    for (let a = 0; a < active.length; a++) {
      const i = active[a]
      if (i < nodeCount && mass[i] >= cutoff) rank.set(nodes[i].id, mass[i] / peak)
    }
    return rank
  } finally {
    for (let k = 0; k < seedIdx.length; k++) prefer[seedIdx[k]] = 0
    for (let k = 0; k < active.length; k++) mass[active[k]] = 0
    for (let k = 0; k < touched.length; k++) next[touched[k]] = 0
  }
}

/**
 * FadeMem differential stretched-exponential decay parameters per memory kind.
 */
export const FADE_PARAMS = Object.freeze({
  constraint: Object.freeze({ lambda: 0.015, beta: 0.6 }),
  procedural: Object.freeze({ lambda: 0.015, beta: 0.6 }),
  strategy: Object.freeze({ lambda: 0.015, beta: 0.6 }),
  decision: Object.freeze({ lambda: 0.04, beta: 0.7 }),
  artifact: Object.freeze({ lambda: 0.08, beta: 0.8 }),
  reference: Object.freeze({ lambda: 0.08, beta: 0.8 }),
  progress: Object.freeze({ lambda: 0.18, beta: 0.85 }),
})

/**
 * FadeMem stretched-exponential availability in `(0, 1]`.
 *
 *   A(m, t) = exp(-(lambda_kind / (1 + 0.5 * helpful)) * (deltaDays ^ beta_kind))
 *
 * Pinned nodes (`pin = 1`) have `lambda = 0` and never decay (`1.0`).
 */
export function fadeAvailability(node, now = Date.now()) {
  if (!node) return 0
  if (node.pin) return 1
  const params = FADE_PARAMS[node.kind] ?? FADE_PARAMS.progress
  const created = Number(node.created) || 0
  const lastHelpful = node.last_helpful_at != null && Number.isFinite(Number(node.last_helpful_at))
    ? Number(node.last_helpful_at)
    : created
  const anchorTime = Math.max(created, lastHelpful)
  const deltaDays = Math.max(0, (Number(now) - anchorTime) / DAY)
  if (deltaDays === 0) return 1
  const helpful = Math.max(0, Number(node.helpful) || 0)
  const rate = params.lambda / (1 + 0.5 * helpful)
  return Math.exp(-rate * (deltaDays ** params.beta))
}

/**
 * MemRL composite retrieval reranker:
 *   rrfNorm * (0.5 + 0.5 * availability) * (0.35 + 0.65 * qValue) * penalty
 */
export function compositeScore({ rrfNorm = 0, availability: avail = 1, qValue = 0.5, contradicted = false, stale = false, superseded = false } = {}) {
  const base = Math.max(0, Number(rrfNorm) || 0)
  const a = Math.max(0, Math.min(1, Number.isFinite(Number(avail)) ? Number(avail) : 1))
  const q = Math.max(0.05, Math.min(1.0, Number.isFinite(Number(qValue)) ? Number(qValue) : 0.5))
  const penalty = (contradicted ? 0.35 : 1) * (stale ? 0.65 : 1) * (superseded ? 0.55 : 1)
  return base * (0.5 + 0.5 * a) * (0.35 + 0.65 * q) * penalty
}

/**
 * MemRL contextual-bandit EMA Q-value update, clamped to `[0.05, 1.0]`.
 */
export function updateQ(qOld, reward, alpha) {
  const current = Number.isFinite(Number(qOld)) ? Number(qOld) : 0.5
  const r = Math.max(-1, Math.min(1, Number(reward) || 0))
  // Punish faster than we reward: a harmful rule must fall below the demotion line in <= 4 turns.
  const a = Math.max(0, Math.min(1, Number(alpha ?? (r < 0 ? 0.30 : 0.25))))
  const next = (1 - a) * current + a * ((r + 1) / 2)
  return Math.max(0.05, Math.min(1.0, Math.round(next * 10000) / 10000))
}

/**
 * Automatic self-healing soft-retirement (0 LLM):
 *   1) Non-pinned node with `harmful >= 3 && q_value < 0.25` -> `state = 'retired'` (`q_self_demote`).
 *   2) Non-pinned node with `fadeAvailability(node, now) < 0.12 && age >= 14d && helpful === 0`
 *      -> `state = 'retired'` (`fademem_decay`), even if it has incidental edges!
 */
export function runSelfHealingGC(store, scope, now = store.now(), { limit = 100 } = {}) {
  if (!Number.isFinite(now)) throw new TypeError('now must be a finite timestamp')
  const rows = store.db.prepare(`SELECT * FROM node
    WHERE scope=? AND state='active' AND valid_to IS NULL AND pin=0
    ORDER BY seen ASC, created ASC, id ASC`).all(scope).map(row => store.parseNode(row))

  const retireStmt = store.db.prepare("UPDATE node SET state='retired', seen=? WHERE id=? AND scope=? AND state='active' AND valid_to IS NULL AND pin=0")
  const retired = []
  const qDemoted = []
  const fadeRetired = []

  store.tx(() => {
    for (const node of rows) {
      if (retired.length >= limit) break
      const harmful = Number(node.harmful) || 0
      const q = Number.isFinite(Number(node.q_value)) ? Number(node.q_value) : 0.5
      const helpful = Number(node.helpful) || 0
      const ageDays = Math.max(0, (now - Number(node.created || 0)) / DAY)

      let reason = null
      if (harmful >= 3 && q < 0.25) {
        reason = 'q_self_demote'
      } else if (helpful === 0 && ageDays >= 14 && fadeAvailability(node, now) < 0.12) {
        reason = 'fademem_decay'
      }
      if (!reason) continue

      const res = retireStmt.run(now, node.id, scope)
      if (res.changes) {
        retired.push({ id: node.id, reason })
        if (reason === 'q_self_demote') {
          qDemoted.push(node.id)
          store.log?.({ scope, action: 'q_self_demote', actor: 'memrl', detail: { node: node.id, q_value: q, harmful } })
        } else {
          fadeRetired.push(node.id)
        }
      }
    }
    if (retired.length && typeof store.graphEpoch === 'number') store.graphEpoch++
  })

  return { retired, ids: retired.map(r => r.id), qDemoted, fadeRetired }
}

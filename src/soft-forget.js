import { fadeAvailability, runSelfHealingGC } from './graph-memory.js'

const DAY = 86_400_000
const MIN_AGE_MS = 30 * DAY
const MIN_IDLE_MS = 30 * DAY
const BATCH_LIMIT = 25

/**
 * Retire cold notes in one project.
 *
 * - Default (`useFadeMem: false`): preserves v2.3 opt-in 30-day cold standalone `progress`
 *   retirement semantics for 100% backward compatibility.
 * - v3.0 (`useFadeMem: true`): delegates to unified FadeMem stretched-exponential decay +
 *   MemRL Q-value self-healing retirement (`runSelfHealingGC`), resolving the zero-edge deadlock
 *   so decayed unhelped notes retire even when they have incidental edges.
 */
export function softForget(store, scope, { now = store.now(), useFadeMem = false, limit = BATCH_LIMIT } = {}) {
  if (!Number.isFinite(now)) throw new TypeError('now must be a finite timestamp')

  if (useFadeMem) {
    return runSelfHealingGC(store, scope, now, { limit }).ids
  }

  return store.tx(() => {
    const candidates = store.db.prepare(`SELECT n.id FROM node n
      WHERE n.scope=? AND n.state='active' AND n.valid_to IS NULL
        AND n.kind='progress' AND n.pin=0 AND n.salience=0
        AND n.hits=0 AND n.created<=? AND n.seen<=?
        AND NOT EXISTS (SELECT 1 FROM activation a WHERE a.scope=n.scope AND a.node=n.id)
        AND NOT EXISTS (SELECT 1 FROM edge e WHERE e.scope=n.scope AND (e.src=n.id OR e.dst=n.id))
      ORDER BY n.seen ASC, n.created ASC, n.id ASC LIMIT ?`).all(
      scope, now - MIN_AGE_MS, now - MIN_IDLE_MS, limit,
    )
    if (!candidates.length) return []

    const retire = store.db.prepare(`UPDATE node SET state='retired', seen=?
      WHERE id=? AND scope=? AND state='active' AND valid_to IS NULL`)
    const retired = []
    for (const { id } of candidates) {
      if (retire.run(now, id, scope).changes) retired.push(id)
    }
    if (retired.length && typeof store.graphEpoch === 'number') store.graphEpoch++
    return retired
  })
}

/** Full FadeMem + MemRL self-healing GC bridge returning detailed reasons. */
export function fadeSoftForget(store, scope, { now = store.now(), limit = 100 } = {}) {
  return runSelfHealingGC(store, scope, now, { limit })
}

export { fadeAvailability, runSelfHealingGC }

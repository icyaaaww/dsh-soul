import { hash, redact, terms as termSet } from './util.js'
import { densestWindow, textOfEvent } from './session-search.js'

/**
 * The addressable span index.
 *
 * Three properties matter and each is a fix for a measured failure:
 *  - incremental: only new events are ingested, so a turn costs what it appended, not the
 *    whole history (measured: 300 ms per turn at 9k events when re-harvested in full);
 *  - de-duplicated by content hash: a session repeats the same output dozens of times and
 *    those copies crowded the top of every result;
 *  - complete: the index lives on disk, so the silent 12k-event scan cap is gone.
 */

export const MAX_INGEST_PER_CALL = 4000

const CJK = /[\u3400-\u9FFF\uF900-\uFAFF]/g

/**
 * Split CJK into single characters for the index.
 *
 * FTS5's tokenizer treats a run of Han characters as one token, so "反作弊为什么失效" is a
 * single opaque word and a two-character query can never match it. Indexing it as
 * " 反 作 弊 …" turns every character into a token, and phrase queries then behave like
 * substring search.
 */
export const segment = text => String(text ?? '')
  .replace(CJK, ch => ` ${ch} `)
  .replace(/\s+/g, ' ')
  .trim()

/** A term as an FTS phrase, so a Chinese bigram or noun phrase requires adjacent characters. */
const phrase = term => `"${String(term).replace(CJK, ch => ` ${ch} `).replaceAll('"', '').replace(/\s+/g, ' ').trim()}"`

const QUERY_STOP = new Set([
  '什么', '怎么', '为什么', '一下', '这个', '那个', '可以', '需要', '没有', '不是', '如何', '哪些',
  '多少', '时候', '地方', '问题', '应该', '因为', '所以', '如果', '但是', '然后', '或者', '以及',
  '进行', '使用', '我们', '你们', '他们', '请问', '麻烦', '帮我', '看看', '之前', '之后', '刚才',
  '现在', '已经', '还是', '就是', '时候', '一下', 'the', 'and', 'for', 'with', 'that', 'this',
  'from', 'what', 'when', 'where', 'why', 'how', 'can', 'could', 'would', 'should', 'have', 'has',
  'had', 'was', 'were', 'are', 'not', 'but',
])

const QUERY_PARTICLE_CHAR = /[的了在是把给和与就都也请帮从到对为以而被让使用改换将向于及或且着过呢吗吧啊呀哦嘛很太更最这那哪谁怎每各我你们他个]/u

export const MAX_QUERY_TERMS = 24

/** Pick up to `maxTerms` highest-IDF / most distinctive terms so long Chinese queries never truncate key nouns. */
export function selectQueryTerms(store, scope, query, maxTerms = MAX_QUERY_TERMS) {
  const all = termSet(query, 200)
  if (all.length <= maxTerms) return all
  const df = new Map()
  if (store?.db && scope) {
    try {
      const slots = all.map(() => '?').join(',')
      for (const row of store.db.prepare(`SELECT entity, COUNT(*) n FROM mention WHERE scope=? AND entity IN (${slots}) GROUP BY entity`).all(scope, ...all)) {
        df.set(row.entity, row.n)
      }
    } catch { /* fallback to pure structural scoring */ }
  }
  const scored = all.map((term, index) => {
    let base = 0.6
    if (QUERY_STOP.has(term)) base = 0.1
    else if (/[/.\\_-]|\d/.test(term)) base = 3.2
    else if (/^[\p{Script=Han}]{3,6}$/u.test(term)) base = 2.8
    else if (/^[a-z]{4,}$/.test(term)) base = 2.2
    else if (/^[\p{Script=Han}]{2}$/u.test(term)) base = QUERY_PARTICLE_CHAR.test(term) ? 0.25 : 1.6
    const idf = 1 / Math.log2(2 + (df.get(term) ?? 0))
    return { term, index, score: base * idf }
  })
  scored.sort((a, b) => b.score - a.score || a.index - b.index)
  return scored.slice(0, maxTerms).map(entry => entry.term)
}

/**
 * Bring the index up to date, catching up in batches until done or the time budget runs out.
 *
 * A single bounded batch left a 37k-event session ten calls behind, which is indistinguishable
 * from the old scan cap: the earliest history simply was not there. Looping under a deadline
 * keeps one search bounded in time without leaving a permanent gap.
 */
export function ingest(store, scope, session, { max = MAX_INGEST_PER_CALL, budgetMs = 25 } = {}) {
  const sessionId = String(session?.id ?? 'default')
  const total = Number(session?.seq ?? 0)
  if (!(total > 0)) return { added: 0, watermark: store.spanWatermark(scope, sessionId), total: 0, remaining: 0, session: sessionId }

  const started = performance.now()
  let added = 0
  let watermark = store.spanWatermark(scope, sessionId)
  let remaining = 0

  for (;;) {
    const from = Math.max(0, watermark + 1)
    if (from >= total) break
    const to = Math.min(total - 1, from + max - 1)
    const rows = []
    for (let seq = from; seq <= to; seq++) {
      const event = session.eventAt(seq)
      if (!event) continue
      // The runtime-context snapshot is the memory card itself; indexing it would make recall
      // find the card's own lines and present them as history.
      if (event.type === 'user/message' && (event.data?.source?.kind ?? event.data?.message?.source?.kind) === 'runtime-context') continue
      // Spans are raw tool output and user text: the one table that stores verbatim history
      // must pass the same denylist as every other write before it reaches disk.
      const text = redact(textOfEvent(event)).trim()
      if (!text) continue
      rows.push({ seq, kind: String(event.type ?? ''), text, indexText: segment(text), hash: hash(text) })
    }
    added += store.putSpans(scope, sessionId, rows)
    store.setSpanWatermark(scope, sessionId, to)
    watermark = to
    remaining = Math.max(0, total - 1 - to)
    if (!remaining || performance.now() - started >= budgetMs) break
  }
  return { added, watermark, total, remaining, session: sessionId }
}

/**
 * Search the index and return a bounded set of spans.
 *
 * FTS5 first (bm25 ranking), substring second for queries the tokenizer cannot express —
 * a Windows path is one "word" to FTS and a literal to LIKE.
 */
export function searchIndex(store, scope, query, { limit = 3, maxBytes = 4000, maxSpanBytes = 1200, sessionId = null, sourceFirst = false, maxSeq = null } = {}) {
  const coverage = store.spanCoverage(scope)
  const terms = selectQueryTerms(store, scope, query, MAX_QUERY_TERMS)
  if (!terms.length || !coverage.spans) return { spans: [], bytes: 0, coverage }

  const match = terms.map(phrase).join(' OR ')
  let rows = []
  try { rows = store.searchSpans(scope, match, limit * 4, sessionId, maxSeq) } catch { rows = [] }
  if (!rows.length) rows = store.findSpans(scope, String(query ?? '').trim(), limit * 2, { sourceFirst, sessionId, maxSeq })
  else if (sourceFirst) {
    const priority = kind => kind === 'tool/result' ? 0 : kind === 'user/message' ? 1 : 2
    rows.sort((a, b) => priority(a.kind) - priority(b.kind))
  }

  const needles = String(query ?? '').toLowerCase().split(/\s+/).filter(token => token.length >= 2)
  const spans = []
  let bytes = 0
  for (const row of rows) {
    if (spans.length >= limit || bytes >= maxBytes) break
    const text = densestWindow(String(row.text ?? ''), maxSpanBytes, needles)
    const price = Buffer.byteLength(text)
    if (bytes + price > maxBytes) continue
    spans.push({
      seq: row.seq,
      // A hit from an earlier session is labelled as such: the model must know it cannot
      // expand it, only read what is quoted here.
      session: row.session ?? null,
      current: sessionId === null ? true : row.session === sessionId,
      kind: row.kind ?? null,
      score: Math.round((Number(row.score) || 0) * 1000) / 1000,
      text,
    })
    bytes += price
  }
  return { spans, bytes, coverage }
}

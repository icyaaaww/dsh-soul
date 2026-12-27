import { bounded, clean, hash, redact, taskKey, terms, sameTask, textBlocks, human, day } from './util.js'

/**
 * Turn-level observation supplies diagnosis evidence. Adoption uses separate paired
 * replays; these online metrics are never treated as a matched baseline.
 */

/** B-layer metrics: deterministic, cheap, and comparable across turns. */
export const EMPTY_METRICS = Object.freeze({
  steps: 0, toolCalls: 0, toolErrors: 0, durationMs: 0,
  deliverable: false, complete: true, corrections: 0, reason: 'unknown',
})

/**
 * A turn in progress. Kept in memory only: a crash mid-turn costs one observation,
 * which is cheaper than a reconciliation pass over a half-written table.
 */
export class Recorder {
  constructor() {
    this.turns = new Map()
  }

  start(sessionId, { scope, turn, intent }) {
    const state = {
      session: sessionId, scope, turn, intent,
      taskKey: taskKey({ scope, text: intent }),
      // Terms make "the same kind of task" tolerant to wording changes. The hash is kept as
      // a fast exact path for old rows and short intents.
      terms: terms(intent),
      text: bounded(intent, 2000),
      steps: 0, toolCalls: 0, toolErrors: 0, started: Date.now(),
      calls: new Map(), tools: [], errors: [], deliverable: false,
      complete: true, finished: null, corrections: 0,
    }
    this.turns.set(sessionId, state)
    return state
  }

  get(sessionId) { return this.turns.get(sessionId) ?? null }

  end(sessionId) {
    const state = this.turns.get(sessionId)
    this.turns.delete(sessionId)
    if (!state) return null
    state.finished = Date.now()
    state.durationMs = state.finished - state.started
    // A turn that ended with an outstanding tool call is not a clean observation.
    if ([...state.calls.values()].some(c => !c.done)) state.complete = false
    return state
  }

  observe(sessionId, type, data = {}) {
    const state = this.get(sessionId)
    if (!state) return
    if (type === 'step/start') state.steps++
    if (type === 'tool/call' && typeof data.callId === 'string' && typeof data.name === 'string') {
      state.calls.set(data.callId, { name: clean(data.name, 120), done: false })
      if (!state.tools.includes(data.name)) state.tools.push(data.name)
    }
    if (type === 'tool/result') {
      const callId = data.message?.toolCallId
      const call = callId ? state.calls.get(callId) : null
      if (!call || call.done) return
      call.done = true
      // Harness-observation tools are not independent evidence of task success.
      if (['evolve_status', 'evolve_diagnose', 'evolve_request', 'evolve_tree'].includes(call.name)) return
      state.toolCalls++
      if (data.message?.isError) {
        state.toolErrors++
        const text = bounded(redact(textBlocks(data.message?.content) || ''), 600)
        if (text) state.errors.push({ tool: call.name, text })
      }
    }
    if (type === 'turn/end' && data.reason?.kind) {
      state.reason = String(data.reason.kind)
      if (!['completed', 'stop'].includes(state.reason)) state.complete = false
    }
  }

  /**
   * A user correction after the previous turn is the strongest signal available (Tier D).
   * Counting it on the *next* turn keeps the current turn's metrics immutable.
   */
  markCorrection(sessionId) {
    const state = this.get(sessionId)
    if (state) state.corrections++
  }
}

// "报错了/出错了" reports a failure, it does not say the agent was wrong.
// Bare retry requests ("重新", "再试试", "again", "redo") are normal iteration unless paired
// with an explicit fault/negation cue against the agent's approach.
export const CORRECTION = /不对|(?<![报出])错了|不是这个|不是这样|不要这样|违背|搞错|别这么|没改对|又错|还是不行|别这样|说过|之前提过|wrong(?:\s+approach)?|not what(?:\s+i\s+asked)?|still broken|that['’]?s not|instead of|don['’]?t\s+do/i

export function isCorrection(text) {
  return CORRECTION.test(String(text ?? ''))
}

/** Signals that a turn is worth turning into an episode at all. */
export function divergenceOf(state) {
  const signals = []
  if (state.toolErrors > 0) signals.push({ kind: 'tool_error', weight: 3, detail: state.errors.slice(0, 3) })
  if (state.corrections > 0) signals.push({ kind: 'user_correction', weight: 4, detail: bounded(state.text, 300) })
  if (!state.complete) signals.push({ kind: 'incomplete', weight: 2, detail: state.reason })
  if (state.reason === 'max-tokens') signals.push({ kind: 'truncated', weight: 2, detail: 'max-tokens' })
  // No online "deliverable" heuristic: this recorder cannot prove a concrete artifact exists,
  // and treating every completed tool-using turn as a divergence turned ordinary work into
  // paid evolution. Only declared checks can establish a deliverable; `no_deliverable` remains
  // a valid signal for callers that can actually observe it.
  if (!signals.length) return null
  // Strongest first: diagnosis takes the head as "the earliest divergence worth fixing", and
  // a caller should not have to re-sort to get that.
  const ordered = [...signals].sort((a, b) => b.weight - a.weight)
  return { signals: ordered, score: ordered.reduce((n, s) => n + s.weight, 0) }
}

/**
 * Repetition is the entry condition for evolution (design axiom: never evolve a one-off).
 * We count how many times the same task fingerprint showed a divergence in the window.
 */
export function repeatCount(rows, reference, windowMs = 7 * 86400000) {
  const cutoff = Date.now() - windowMs
  const ref = typeof reference === 'string' ? { taskKey: reference } : reference
  return rows.filter(r => r.created >= cutoff && r.state !== 'skipped' &&
    sameTask({ taskKey: r.task_key, terms: r.terms }, ref)).length
}

/** Serialise a trajectory for evidence; bounded so it cannot dominate a prompt. */
export function trajectoryText(state, { maxBytes = 10000 } = {}) {
  return bounded(JSON.stringify({
    intent: bounded(redact(String(state.text ?? '')), 600),
    steps: state.steps, toolCalls: state.toolCalls, toolErrors: state.toolErrors,
    complete: state.complete, reason: state.reason, durationMs: state.durationMs,
    tools: Array.isArray(state.tools) ? state.tools.slice(0, 24) : [],
    errors: Array.isArray(state.errors) ? state.errors.slice(0, 6).map(error => ({
      tool: String(error?.tool ?? ''),
      text: bounded(redact(String(error?.text ?? '')), 600),
    })) : [],
  }, null, 2), maxBytes)
}

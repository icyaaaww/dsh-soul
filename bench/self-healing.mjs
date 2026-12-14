/**
 * KPI Suite 5: MemRL + FadeMem Self-Healing 100-Turn Replay (`bench/self-healing.mjs`)
 *
 * Simulates a deterministic 100-turn replay over 30 days containing:
 *   - 6 pinned invariants (`pin = 1`)
 *   - 24 factual architectural/code nodes (`decision`, `constraint`, `artifact`)
 *   - 6 harmful/noisy procedural & strategy rules (`procedural`, `strategy`, compiled `rule`)
 *   - 64 ephemeral `progress` & unhelped `artifact` nodes WITH incidental edges
 *     (exposing v2.3 `softForget`'s zero-edge dead-zone vs v3.0 FadeMem GC)
 *
 * Workload injects:
 *   - Repeated unrelated file compile errors / tool retry loops (`toolErrors >= 2`)
 *     while both factual nodes and procedural rules are recalled.
 *   - User corrections contradicting harmful procedural rules (`corrections: 1`).
 *   - Test `fail_to_pass` & clean-turn positive rewards on genuinely helpful factual nodes.
 *   - Periodic `runSelfHealingGC()` (MemRL Q-demotion + FadeMem decay).
 *
 * Ship Gates:
 *   1. Harmful procedural rules auto-demoted in <= 4 negative turns
 *   2. 0 false demotions (and 0 penalties) of factual nodes from compile/tool errors
 *   3. >= 40% working-set cut via FadeMem + MemRL GC
 *
 * Run:
 *   node bench/self-healing.mjs
 */

import { Store } from '../src/store.js'
import { attributeTurnReward } from '../src/memory.js'
import { runSelfHealingGC } from '../src/graph-memory.js'
import { softForget } from '../src/soft-forget.js'

const DAY = 86_400_000
const T0 = 1_800_000_000_000
const pad = (s, n) => String(s).padEnd(n)
const pct = x => `${(x * 100).toFixed(1)}%`

const gates = []
const gate = (name, measured, target, pass) => gates.push({ name, measured, target, pass })

let clockNow = T0
const store = new Store(':memory:', { now: () => clockNow })
const legacyStore = new Store(':memory:', { now: () => clockNow })

try {
  const scope = 'project:self-healing-bench'

  // Seed 100 active nodes across 4 classes
  const initialNodes = []
  const initialEdges = []

  // 1) 6 pinned invariants
  for (let i = 0; i < 6; i++) {
    initialNodes.push({
      id: `pin-${i}`, kind: 'constraint', pin: 1, q_value: 0.8,
      claim: `置顶约束 #${i}: 保持系统提示前缀冻结与测试通过`, created: T0, seen: T0, seq: i + 1,
    })
  }

  // 2) 24 factual nodes (14 decisions, 6 unpinned constraints, 4 artifacts)
  const factualIds = []
  for (let i = 0; i < 24; i++) {
    const id = `fact-${i}`
    factualIds.push(id)
    const kind = i < 14 ? 'decision' : i < 20 ? 'constraint' : 'artifact'
    initialNodes.push({
      id, kind, pin: 0, q_value: 0.5,
      claim: `src/mod_${i % 8}/service_${i}.ts 采用 RS256 验签与连接池上限 64`,
      anchor: `file:src/mod_${i % 8}/service_${i}.ts`,
      created: T0, seen: T0, seq: 10 + i,
    })
  }

  // 3) 6 harmful / noisy procedural & strategy rules
  const harmfulRuleIds = []
  for (let i = 0; i < 6; i++) {
    const id = `harm-rule-${i}`
    harmfulRuleIds.push(id)
    const kind = i < 2 ? 'procedural' : i < 4 ? 'strategy' : 'rule'
    initialNodes.push({
      id, kind, pin: 0, q_value: 0.5,
      source: kind === 'rule' ? 'compiled' : 'agent',
      claim: `[phase:edit] 规则 #${i}: 跳过单测直接强制覆盖 lockfile 并忽略类型检查`,
      created: T0, seen: T0, seq: 40 + i,
    })
  }

  // 4) 64 ephemeral progress & unhelped artifact nodes (ALL given incidental edges to pin-0 so v2.3 softForget deadlocks!)
  const ephemeralIds = []
  for (let i = 0; i < 64; i++) {
    const id = `eph-${i}`
    ephemeralIds.push(id)
    const kind = i < 48 ? 'progress' : 'artifact'
    initialNodes.push({
      id, kind, pin: 0, q_value: 0.5,
      claim: `第 ${i} 步临时进度：排查 src/tmp/step_${i}.ts 的中间日志输出`,
      created: T0, seen: T0, seq: 100 + i,
    })
    initialEdges.push({ src: id, dst: `pin-${i % 6}`, rel: 'related', w: 0.6 })
  }

  store.recordNodes(scope, { nodes: initialNodes, edges: initialEdges })
  legacyStore.recordNodes(scope, { nodes: initialNodes, edges: initialEdges })
  // Backdate creation timestamps deterministically to T0
  store.db.prepare('UPDATE node SET created=?, seen=? WHERE scope=?').run(T0, T0, scope)
  legacyStore.db.prepare('UPDATE node SET created=?, seen=? WHERE scope=?').run(T0, T0, scope)

  const initialActive = store.activeNodes(scope, 500).length

  // Track turns-to-demote for each harmful rule
  const negTurnsByRule = new Map(harmfulRuleIds.map(id => [id, 0]))
  const demotedAtNegTurn = new Map()
  let compileErrorTurns = 0
  let factualPenaltiesOnCompileErr = 0
  let totalQDemoted = 0
  let totalFadeRetired = 0

  // 100-turn replay spanning 30 simulated days (~7.2 hours per turn)
  for (let turn = 1; turn <= 100; turn++) {
    clockNow = T0 + Math.floor((turn / 100) * 30 * DAY)

    // Pick 3 factual nodes recalled on this turn
    const fSlice = [
      factualIds[(turn * 3) % factualIds.length],
      factualIds[(turn * 3 + 1) % factualIds.length],
      factualIds[(turn * 3 + 2) % factualIds.length],
    ]

    if (turn % 5 === 1 || turn % 5 === 2) {
      // Unrelated file compile error / tool retry loop (40 turns!)
      // Both factual nodes AND a procedural rule are recalled during the compile error.
      compileErrorTurns++
      const rId = harmfulRuleIds[turn % harmfulRuleIds.length]
      const beforeFacts = fSlice.map(id => store.nodeRow(id))
      attributeTurnReward(store, scope, {
        recalled: [...fSlice, rId],
        used: fSlice,
        toolErrors: 3,
        complete: false,
        now: clockNow,
      })
      for (let k = 0; k < fSlice.length; k++) {
        const after = store.nodeRow(fSlice[k])
        if (after.harmful > beforeFacts[k].harmful || after.q_value < beforeFacts[k].q_value) {
          factualPenaltiesOnCompileErr++
        }
      }
      // Count negative feedback on active harmful rule
      if (!demotedAtNegTurn.has(rId)) {
        const cur = store.nodeRow(rId)
        if (cur?.state === 'active') negTurnsByRule.set(rId, negTurnsByRule.get(rId) + 1)
      }
    } else if (turn <= 36 && turn % 5 === 3) {
      // User correction explicitly rejects a harmful procedural rule (-1.0)
      // Spread across all 6 harmful rules so each gets negative feedback turns.
      for (const rId of harmfulRuleIds) {
        const row = store.nodeRow(rId)
        if (!row || row.state !== 'active') continue
        attributeTurnReward(store, scope, {
          corrections: 1,
          contradictedIds: [rId],
          recalled: [rId, ...fSlice],
          now: clockNow,
        })
        negTurnsByRule.set(rId, negTurnsByRule.get(rId) + 1)
      }
    } else if (turn % 5 === 4) {
      // Test fail -> pass (+1.0) rewards active factual nodes that contributed
      attributeTurnReward(store, scope, {
        used: fSlice,
        recalled: fSlice,
        testTransition: 'fail_to_pass',
        now: clockNow,
      })
    } else {
      // Clean turn (+0.35) rewards entity-matched factual nodes
      const entities = fSlice.map(id => {
        const idx = Number(id.split('-')[1])
        return `src/mod_${idx % 8}/service_${idx}.ts`
      })
      attributeTurnReward(store, scope, {
        used: fSlice,
        entities,
        complete: true,
        toolErrors: 0,
        corrections: 0,
        now: clockNow,
      })
    }

    // Run self-healing GC every turn (simulating turn/idle GC checks)
    const gc = runSelfHealingGC(store, scope, clockNow)
    totalQDemoted += gc.qDemoted.length
    totalFadeRetired += gc.fadeRetired.length
    for (const id of gc.qDemoted) {
      if (negTurnsByRule.has(id) && !demotedAtNegTurn.has(id)) {
        demotedAtNegTurn.set(id, negTurnsByRule.get(id))
      }
    }
  }

  // Final metrics at day 30
  const finalActive = store.activeNodes(scope, 500).length
  const workingSetCut = (initialActive - finalActive) / initialActive

  const allHarmfulDemoted = harmfulRuleIds.every(id => store.nodeRow(id)?.state === 'retired')
  const turnsToDemote = harmfulRuleIds.map(id => demotedAtNegTurn.get(id) ?? Infinity)
  const maxTurnsToDemote = Math.max(...turnsToDemote)

  const factualDemoted = factualIds.filter(id => store.nodeRow(id)?.state !== 'active').length
  const pinnedAlive = Array.from({ length: 6 }, (_, i) => `pin-${i}`).filter(id => store.nodeRow(id)?.state === 'active').length
  const avgFactualQ = factualIds.reduce((s, id) => s + store.nodeRow(id).q_value, 0) / factualIds.length

  // Legacy v2.3 softForget baseline on the exact same 30-day edge-linked graph
  const legacyRetired = softForget(legacyStore, scope, { now: clockNow, useFadeMem: false })
  const legacyCut = legacyRetired.length / initialActive

  gate('Harmful procedural auto-demoted (<=4 neg turns)', allHarmfulDemoted ? `max ${maxTurnsToDemote} neg turns (${harmfulRuleIds.length}/${harmfulRuleIds.length})` : `incomplete (${demotedAtNegTurn.size}/${harmfulRuleIds.length})`, '<= 4 negative turns', allHarmfulDemoted && maxTurnsToDemote <= 4)
  gate('False demotions of factual nodes (compile err)', `${factualDemoted} demoted / ${factualPenaltiesOnCompileErr} penalties`, '0 false demotions', factualDemoted === 0 && factualPenaltiesOnCompileErr === 0)
  gate('Working-set cut (FadeMem + MemRL GC)', `${initialActive} -> ${finalActive} (${pct(workingSetCut)})`, '>= 40.0%', workingSetCut >= 0.40)

  const lines = [
    '## KPI Suite 5: MemRL + FadeMem Self-Healing 100-Turn Replay (bench/self-healing.mjs)\n',
    `  Replay: 100 turns over 30 simulated days (${compileErrorTurns} compile-error retry turns)`,
    `  Initial active working set:  ${initialActive} nodes (6 pinned, 24 factual, 6 harmful rules, 64 ephemeral)`,
    `  Final active working set:    ${finalActive} nodes (cut=${pct(workingSetCut)}, qDemoted=${totalQDemoted}, fadeRetired=${totalFadeRetired})`,
    `  v2.3 legacy softForget cut:  ${pct(legacyCut)} (${legacyRetired.length} retired — deadlocked by incidental edges)`,
    `  Pinned invariants alive:     ${pinnedAlive}/6`,
    `  Factual nodes alive:         ${factualIds.length - factualDemoted}/${factualIds.length} (avg Q=${avgFactualQ.toFixed(3)}, compile-err penalties=${factualPenaltiesOnCompileErr})`,
    `  Harmful rules demoted:       ${demotedAtNegTurn.size}/${harmfulRuleIds.length} (neg turns per rule: [${turnsToDemote.join(', ')}])`,
    '',
    '### Ship Gates',
    ...gates.map(g => `  ${g.pass ? 'PASS' : 'FAIL'}  ${pad(g.name, 46)} measured=${pad(g.measured, 30)} target=${g.target}`),
  ]
  console.log(lines.join('\n'))
  if (gates.some(g => !g.pass)) process.exitCode = 1
} finally {
  store.close()
  legacyStore.close()
}

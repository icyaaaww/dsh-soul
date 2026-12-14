/**
 * KPI Suite 6: Evolution 2.0, ACE Atomic Bullets & Legacy Compat (`bench/evolution-ace.mjs`)
 *
 * Verifies:
 *   1. Dirty-worktree tracked-only snapshot (`allowDirtySnapshot` in `captureReplay` & `withWorktree`):
 *      - Tracked edits enter anonymous snapshot; untracked secrets/temp files excluded
 *      - User working tree, index, stash untouched; default `allowDirtySnapshot: false` still rejects
 *   2. Mixed quality + efficiency `compareTrials` (accepts 0-regression mixed win; rejects tool-error regression)
 *   3. C1-C8 diagnosis routing & tightened `isCorrection`:
 *      - Rejects bare retry phrases (`重新`, `再试试`, `again`, `redo`)
 *      - Routes `C2` guardrails ahead of `C3` domain facts
 *      - Escalates repeated cross-session contradicted pinned `C2` constraints to `C8`
 *      - Preserves `C1` `no_deliverable` routing
 *   4. 10-iteration ACE atomic bullet delta retention across all `C1-C5`:
 *      - 0% anchor drift, 0% unintended detail loss, deterministic dedup, anchor-tamper rejection
 *   5. `mode: 'legacy'` backward-compatibility preset check
 *
 * Run:
 *   node bench/evolution-ace.mjs
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, settings } from '../index.js'
import { Store } from '../src/store.js'
import { isCorrection } from '../src/observe.js'
import { detectRepeatedInvariant, diagnose } from '../src/diagnose.js'
import { anchorsOf, applyBulletDelta, BULLET_TARGETS, lint, parseBullets } from '../src/tree.js'
import { edit } from '../src/edit.js'
import { checkStructure } from '../src/gate.js'
import { assertVerifier, captureReplay, compareTrials } from '../src/validation.js'
import { runChecks, withWorktree } from '../src/probe.js'
import { readDefaults } from '../src/harness.js'
import { terms } from '../src/util.js'

const pad = (s, n) => String(s).padEnd(n)
const pct = x => `${(x * 100).toFixed(1)}%`

const tmpRoot = mkdtempSync(join(tmpdir(), 'soul-bench-evo-'))
const gates = []
const gate = (name, measured, target, pass) => gates.push({ name, measured, target, pass })
const notes = []

try {
  // ==================================================================
  // 1. Dirty-worktree tracked-only snapshot (captureReplay + withWorktree)
  // ==================================================================
  let dirtyPass = 0
  const dirtyTotal = 6
  {
    const repo = join(tmpRoot, 'dirty-repo')
    mkdirSync(join(repo, 'tests'), { recursive: true })
    const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true })
    git('init', '-q')
    writeFileSync(join(repo, 'app.txt'), 'v1-committed')
    writeFileSync(join(repo, 'tests', 'verify.cjs'), "if (require('fs').readFileSync('app.txt', 'utf8') !== 'v2-dirty') process.exit(1)")
    git('add', '.')
    git('-c', 'user.name=Bench', '-c', 'user.email=bench@example.invalid', 'commit', '-qm', 'init')

    // Dirty tracked edit + untracked secret + untracked file inside protected dir
    writeFileSync(join(repo, 'app.txt'), 'v2-dirty')
    writeFileSync(join(repo, '.env.secret'), 'SECRET_KEY=never_stage_me')
    writeFileSync(join(repo, 'tests', 'scratch.tmp'), 'ignore')

    const statusBefore = git('status', '--porcelain')
    const checks = [{ name: 'verify', argv: [process.execPath, 'tests/verify.cjs'], protectedPaths: ['tests'] }]

    // 1.1 Default rejects dirty worktree
    let rejectedDefault = false
    try { await captureReplay(repo, checks) } catch (err) { rejectedDefault = err?.code === 'dirty_worktree' }
    if (rejectedDefault) dirtyPass++
    else notes.push('dirty: default captureReplay did not reject dirty_worktree')

    // 1.2 allowDirtySnapshot builds valid snapshot commit
    const replay = await captureReplay(repo, checks, { allowDirtySnapshot: true })
    if (replay.dirtySnapshot === true && /^[a-f0-9]{40}$/.test(replay.revision)) dirtyPass++
    else notes.push('dirty: captureReplay allowDirtySnapshot failed')

    // 1.3-1.5 Inside worktree: tracked dirty content present, untracked secrets excluded, verifier + checks pass
    await withWorktree(repo, async (folder, meta) => {
      if (readFileSync(join(folder, 'app.txt'), 'utf8') === 'v2-dirty') dirtyPass++
      else notes.push('dirty: tracked modification missing in worktree')

      if (!existsSync(join(folder, '.env.secret')) && !existsSync(join(folder, 'tests', 'scratch.tmp'))) dirtyPass++
      else notes.push('dirty: untracked files leaked into snapshot')

      await assertVerifier(folder, replay)
      const res = await runChecks(folder, replay.checks, { env: meta.env })
      if (res[0]?.ok === true) dirtyPass++
      else notes.push('dirty: check failed inside snapshot worktree')
    }, { revision: replay.revision, allowDirtySnapshot: true })

    // 1.6 User working tree, index, stash, and worktree list 100% untouched
    const statusAfter = git('status', '--porcelain')
    const stashList = git('stash', 'list').trim()
    const wtCount = (git('worktree', 'list', '--porcelain').match(/worktree /g) ?? []).length
    if (statusAfter === statusBefore && stashList === '' && wtCount === 1 && readFileSync(join(repo, '.env.secret'), 'utf8') === 'SECRET_KEY=never_stage_me') dirtyPass++
    else notes.push('dirty: host working tree or stash mutated')
  }
  gate('Dirty-worktree tracked-only snapshot', `${dirtyPass}/${dirtyTotal} (${pct(dirtyPass / dirtyTotal)})`, '100.0%', dirtyPass === dirtyTotal)

  // ==================================================================
  // 2. Mixed quality + efficiency compareTrials
  // ==================================================================
  let trialPass = 0
  const trialTotal = 3
  {
    const mkRun = (overrides = {}) => ({
      ok: true,
      verification: 'snap-v3',
      checks: [{ name: 'test', ok: true }],
      metrics: { complete: true, toolErrors: 0, tokens: 1000, durationMs: 10000, steps: 8 },
      ...overrides,
    })
    const qPair = { baseline: mkRun({ checks: [{ name: 'test', ok: false }] }), candidate: mkRun() }
    const ePair = { baseline: mkRun(), candidate: mkRun({ metrics: { complete: true, toolErrors: 0, tokens: 700, durationMs: 8000, steps: 6 } }) }
    const mixed = compareTrials([qPair, ePair])
    if (mixed.ok === true && mixed.reason === 'verified_mixed_gain' && mixed.qualityWins === 1 && mixed.efficiencyWins === 1) trialPass++
    else notes.push(`compareTrials: mixed win rejected (${JSON.stringify(mixed)})`)

    // Zero-regression guard: tool error regression must fail even with quality win
    const regPair = {
      baseline: mkRun(),
      candidate: mkRun({ metrics: { complete: true, toolErrors: 1, tokens: 500, durationMs: 5000, steps: 4 } }),
    }
    const reg = compareTrials([qPair, regPair])
    if (reg.ok === false && reg.reason === 'tool_error_regression') trialPass++
    else notes.push(`compareTrials: tool error regression not rejected (${JSON.stringify(reg)})`)

    // Neutral pair (no gain) alongside quality win must NOT pass as mixed gain
    const flatPair = { baseline: mkRun(), candidate: mkRun() }
    const partial = compareTrials([qPair, flatPair])
    if (partial.ok === false) trialPass++
    else notes.push(`compareTrials: partial non-gain passed unexpectedly (${JSON.stringify(partial)})`)
  }
  gate('Mixed quality+efficiency compareTrials', `${trialPass}/${trialTotal} (${pct(trialPass / trialTotal)})`, '100.0%', trialPass === trialTotal)

  // ==================================================================
  // 3. C1-C8 Diagnosis Routing & Tightened isCorrection
  // ==================================================================
  let routePass = 0
  const routeTotal = 10
  {
    // 3.1-3.2 Tightened isCorrection
    const bareRetries = ['重新跑一下测试', '再试试这个命令', 'try again please', 'redo the benchmark']
    if (bareRetries.every(t => isCorrection(t) === false)) routePass++
    else notes.push('observe: bare retry triggered false correction')

    const realCorrections = ['不对，重新改', '不是这样，请重新写', 'use pnpm instead of npm', 'wrong approach, redo it']
    if (realCorrections.every(t => isCorrection(t) === true)) routePass++
    else notes.push('observe: real correction missed')

    const div = (kind, detail, weight = 4) => ({ signals: [{ kind, weight, detail }] })

    // 3.3-3.4 C2 guardrail precedes C3 domain_fact even with "不是/should"
    if (diagnose(div('user_correction', '这不是测试环境，禁止直接删库')).target === 'C2') routePass++
    else notes.push('diagnose: C2 shadowed by C3 (zh)')

    if (diagnose(div('user_correction', 'this is not staging, never touch prod secrets')).target === 'C2') routePass++
    else notes.push('diagnose: C2 shadowed by C3 (en)')

    // 3.5 Pure domain fact -> C3
    if (diagnose(div('user_correction', '这个项目约定用 pnpm 不是 npm')).target === 'C3') routePass++
    else notes.push('diagnose: pure domain fact did not route to C3')

    // 3.6 Tool error -> C4
    if (diagnose(div('tool_error', 'bash command failed with exit 1')).target === 'C4') routePass++
    else notes.push('diagnose: tool_error did not route to C4')

    // 3.7 Verifier-backed no_deliverable -> C1
    if (diagnose(div('no_deliverable', 'missing deliverable artifact', 2)).target === 'C1') routePass++
    else notes.push('diagnose: no_deliverable did not route to C1')

    // 3.8-3.10 Repeated cross-session contradicted pinned C2 -> C8 (1 session stays C2, 2 sessions -> C8)
    const store = new Store(':memory:')
    try {
      const scope = 'proj-route-c8'
      const now = Date.now()
      store.db.prepare(`
        INSERT INTO node(id, scope, kind, claim, terms, source, session, seq, pin, valid_from, recorded_at, state, created, seen)
        VALUES ('pin-c8', ?, 'constraint', '禁止修改 dist 目录', ?, 'user', 's0', 1, 1, ?, ?, 'active', ?, ?)
      `).run(scope, JSON.stringify(terms('禁止修改 dist 目录')), now, now, now, now)
      store.db.prepare(`
        INSERT INTO node(id, scope, kind, claim, terms, source, session, seq, pin, valid_from, recorded_at, state, created, seen)
        VALUES ('d-s1', ?, 'decision', '修改了 dist 目录', ?, 'agent', 's1', 2, 0, ?, ?, 'active', ?, ?)
      `).run(scope, JSON.stringify(terms('修改了 dist 目录')), now, now, now, now)
      store.db.prepare("INSERT INTO edge(id, scope, src, dst, rel, w, created) VALUES ('e1', ?, 'd-s1', 'pin-c8', 'contradicts', 1.0, ?)").run(scope, now)

      const c8Div = div('user_correction', '禁止修改 dist 目录，怎么又改了')
      if (diagnose(c8Div, { store, scope }).target === 'C2' && !detectRepeatedInvariant(store, scope, { divergence: c8Div }).repeated) routePass++
      else notes.push('diagnose: 1-session contradiction escalated prematurely')

      store.db.prepare(`
        INSERT INTO node(id, scope, kind, claim, terms, source, session, seq, pin, valid_from, recorded_at, state, created, seen)
        VALUES ('d-s2', ?, 'decision', '再次修改 dist 目录', ?, 'agent', 's2', 3, 0, ?, ?, 'active', ?, ?)
      `).run(scope, JSON.stringify(terms('再次修改 dist 目录')), now, now, now, now)
      store.db.prepare("INSERT INTO edge(id, scope, src, dst, rel, w, created) VALUES ('e2', ?, 'd-s2', 'pin-c8', 'contradicts', 1.0, ?)").run(scope, now)

      const d2 = diagnose(c8Div, { store, scope })
      if (d2.target === 'C8' && d2.rule === 'repeated_invariant') routePass++
      else notes.push(`diagnose: 2-session contradiction did not route to C8 (got ${d2.target}/${d2.rule})`)

      const explicit = diagnose({ signals: [{ kind: 'user_correction', weight: 4, detail: 'delegate' }], overrides: { invariantRepeated: true } })
      if (explicit.target === 'C8') routePass++
      else notes.push('diagnose: explicit invariantRepeated override did not route to C8')
    } finally {
      store.close()
    }
  }
  gate('C1-C8 diagnosis routing & isCorrection', `${routePass}/${routeTotal} (${pct(routePass / routeTotal)})`, '100.0%', routePass === routeTotal)

  // ==================================================================
  // 4. 10-Iteration ACE Atomic Bullet Delta Retention across C1-C5
  // ==================================================================
  const baseFiles = readDefaults()
  const cMap = { C1: 'system.md', C2: 'guardrails.md', C3: 'memory.md', C4: 'tools.md', C5: 'subagents.md' }
  const allTargetsSupported = ['C1', 'C2', 'C3', 'C4', 'C5'].every(t => (BULLET_TARGETS instanceof Set ? BULLET_TARGETS.has(t) : BULLET_TARGETS.includes(t)))

  let anchorDriftCount = 0
  let detailLossCount = 0
  let gatePassCount = 0
  let totalEditChecks = 0

  // 10 consecutive ACE iterations on C1 (system.md: 7 ADD + 2 PATCH + 1 DEPRECATE within 2400B fixed-tax cap)
  // plus 10 consecutive ADD_BULLET iterations on C5 (subagents.md) to verify 10-bullet retention with 0% detail loss.
  let curC1 = { ...baseFiles }
  const initialC1Anchors = anchorsOf(curC1['system.md'])
  const c1Plan = [
    { type: 'ADD_BULLET', id: 'c1_01', phase: 'edit', text: 'R1: check lint' },
    { type: 'ADD_BULLET', id: 'c1_02', phase: 'verify', text: 'R2: run tests' },
    { type: 'ADD_BULLET', id: 'c1_03', phase: 'localize', text: 'R3: read diff' },
    { type: 'ADD_BULLET', id: 'c1_04', phase: 'env', text: 'R4: check cwd' },
    { type: 'ADD_BULLET', id: 'c1_05', phase: 'verify', text: 'R5: check exit' },
    { type: 'ADD_BULLET', id: 'c1_06', phase: 'edit', text: 'R6: keep small' },
    { type: 'PATCH_BULLET', id: 'c1_01', phase: 'verify', text: 'R1: check lint & types' },
    { type: 'PATCH_BULLET', id: 'c1_02', phase: 'verify', text: 'R2: run unit tests' },
    { type: 'DEPRECATE_BULLET', id: 'c1_06' },
    { type: 'ADD_BULLET', id: 'c1_07', phase: 'verify', text: 'R7: check logs' },
  ]
  for (let i = 0; i < c1Plan.length; i++) {
    const op = c1Plan[i]
    const res = await edit({
      generate: async () => ({
        actions: [
          { ...op, path: 'harness/system.md' },
          { type: 'finish', why: `c1 iter ${i + 1}` },
        ],
      }),
      context: { target: 'C1', files: curC1, task: `c1 iter ${i + 1}`, evidence: [] },
    })
    const nextFiles = { ...curC1, ...res.files }
    const g = checkStructure({ target: 'C1', base: curC1, next: nextFiles })
    totalEditChecks++
    if (g.ok) gatePassCount++
    else notes.push(`ace c1 iter ${i + 1}: structure gate failed (${JSON.stringify(g.violations)})`)
    if (JSON.stringify(anchorsOf(nextFiles['system.md'])) !== JSON.stringify(initialC1Anchors)) anchorDriftCount++
    if (lint('system.md', nextFiles['system.md']).length !== 0) detailLossCount++
    curC1 = nextFiles
  }
  // Verify all 6 surviving C1 bullets retained verbatim (R1 & R2 patched, R3-R5 & R7 intact, R6 deprecated)
  const c1Final = parseBullets(curC1['system.md'])
  const expectedC1 = [
    ['c1_01', 'R1: check lint & types'],
    ['c1_02', 'R2: run unit tests'],
    ['c1_03', 'R3: read diff'],
    ['c1_04', 'R4: check cwd'],
    ['c1_05', 'R5: check exit'],
    ['c1_07', 'R7: check logs'],
  ]
  if (c1Final.length !== expectedC1.length) detailLossCount++
  for (const [id, txt] of expectedC1) {
    const b = c1Final.find(x => x.id === id)
    if (!b || !b.text.includes(txt)) detailLossCount++
  }

  // 10 consecutive ADD_BULLET iterations on C5 (subagents.md) — 10/10 bullets retained verbatim
  let curFiles = { ...baseFiles }
  const initialAnchors = anchorsOf(curFiles['subagents.md'])
  const addedIds = []
  for (let i = 1; i <= 10; i++) {
    const id = `ace_${String(i).padStart(2, '0')}`
    const expectedText = `迭代规则 #${i}: 校验子代理输出契约 ${i}`
    const res = await edit({
      generate: async () => ({
        actions: [
          { type: 'ADD_BULLET', path: 'harness/subagents.md', id, phase: i % 2 === 0 ? 'verify' : 'edit', text: expectedText },
          { type: 'finish', why: `iteration ${i}` },
        ],
      }),
      context: { target: 'C5', files: curFiles, task: `iter ${i}`, evidence: [] },
    })
    const nextFiles = { ...curFiles, ...res.files }
    const g = checkStructure({ target: 'C5', base: curFiles, next: nextFiles })
    totalEditChecks++
    if (g.ok) gatePassCount++
    else notes.push(`ace c5 iter ${i}: structure gate failed (${JSON.stringify(g.violations)})`)

    if (JSON.stringify(anchorsOf(nextFiles['subagents.md'])) !== JSON.stringify(initialAnchors)) anchorDriftCount++
    if (lint('subagents.md', nextFiles['subagents.md']).length !== 0) detailLossCount++
    curFiles = nextFiles
    addedIds.push({ id, expectedText })
  }

  // Verify every single one of the 10 bullets retained verbatim (0% detail loss!)
  const finalBullets = parseBullets(curFiles['subagents.md'])
  for (const { id, expectedText } of addedIds) {
    const found = finalBullets.find(b => b.id === id)
    if (!found || !found.text.includes(expectedText)) detailLossCount++
  }

  // Duplicate add is idempotent; PATCH + DEPRECATE work cleanly across C2-C4
  const dupRes = applyBulletDelta(curFiles['subagents.md'], {
    type: 'ADD_BULLET', phase: 'edit', text: addedIds[0].expectedText,
  }, { path: 'subagents.md' })
  if (!dupRes.duplicate || dupRes.changed) detailLossCount++

  for (const [target, rel] of Object.entries(cMap)) {
    if (target === 'C1' || target === 'C5') continue
    const baseAnchor = anchorsOf(baseFiles[rel])
    const addOut = await edit({
      generate: async () => ({
        actions: [
          { type: 'ADD_BULLET', path: `harness/${rel}`, id: `t_${target}`, phase: 'verify', text: `验证 ${target} 规则` },
          { type: 'finish', why: 'add' },
        ],
      }),
      context: { target, files: baseFiles, task: `add ${target}`, evidence: [] },
    })
    const withAdded = { ...baseFiles, ...addOut.files }
    const patchOut = await edit({
      generate: async () => ({
        actions: [
          { type: 'PATCH_BULLET', path: `harness/${rel}`, id: `t_${target}`, phase: 'edit', text: `修订 ${target} 规则` },
          { type: 'finish', why: 'patch' },
        ],
      }),
      context: { target, files: withAdded, task: `patch ${target}`, evidence: [] },
    })
    const withPatched = { ...withAdded, ...patchOut.files }
    const depOut = await edit({
      generate: async () => ({
        actions: [
          { type: 'DEPRECATE_BULLET', path: `harness/${rel}`, id: `t_${target}` },
          { type: 'finish', why: 'deprecate' },
        ],
      }),
      context: { target, files: withPatched, task: `dep ${target}`, evidence: [] },
    })
    totalEditChecks++
    const okAdd = checkStructure({ target, base: baseFiles, next: withAdded }).ok
    const okPatch = checkStructure({ target, base: withAdded, next: withPatched }).ok
    const okDep = parseBullets(depOut.files[rel]).length === 0
    if (okAdd && okPatch && okDep) gatePassCount++
    else notes.push(`ace ${target}: add/patch/deprecate check failed`)
    if (JSON.stringify(anchorsOf(depOut.files[rel])) !== JSON.stringify(baseAnchor)) anchorDriftCount++
  }

  // Anchor tamper must throw
  let tamperBlocked = false
  try {
    applyBulletDelta('<!-- ANCHOR:BEGIN -->\n<!-- B:frozen1 --> - immutable\n<!-- ANCHOR:END -->\n', {
      type: 'PATCH_BULLET', id: 'frozen1', text: 'hacked',
    })
  } catch (err) {
    tamperBlocked = err?.code === 'anchor_tampered'
  }

  const aceOk = allTargetsSupported && anchorDriftCount === 0 && detailLossCount === 0 && gatePassCount === totalEditChecks && tamperBlocked
  gate('10-iter ACE delta retention (C1-C5)', `anchorsLost=${anchorDriftCount}, detailsLost=${detailLossCount}, checks=${gatePassCount}/${totalEditChecks}`, '0% anchor/detail loss', aceOk)

  // ==================================================================
  // 5. mode: 'legacy' backward-compatibility check
  // ==================================================================
  let legacyPass = 0
  const legacyTotal = 4
  {
    const legacyCfg = settings({ profile: 'legacy-bench', mode: 'legacy' })
    if (legacyCfg.mode === 'legacy' && legacyCfg.memory.rankedRecall === false && legacyCfg.memory.mirror === false && legacyCfg.dream.enabled === false) legacyPass++
    else notes.push('legacy: settings preset mismatch')

    const tools = []
    const contexts = []
    const handlers = new Map()
    const ctx = {
      tools: { register: t => { tools.push(t); return () => {} } },
      commands: { register: () => () => {} },
      systemPrompt: { context: c => { contexts.push(c); return () => {} } },
      on: (e, h) => { const l = handlers.get(e) ?? []; l.push(h); handlers.set(e, l); return () => {} },
      emit: () => {},
      provide: () => () => {},
      get: () => undefined,
    }
    const handle = apply(ctx, { mode: 'legacy', profile: 'legacy-bench', database: ':memory:', injectHarness: false })
    try {
      // Legacy mounts `dsh-soul:memory` (not `dsh-soul:l0`)
      if (contexts.some(c => c.name === 'dsh-soul:memory') && !contexts.some(c => c.name === 'dsh-soul:l0')) legacyPass++
      else notes.push('legacy: expected dsh-soul:memory context')

      const session = { id: 'sess-leg', header: { cwd: tmpRoot } }
      const agent = { session }
      const recallTool = tools.find(t => t.name === 'soul_recall')
      const out = (await recallTool.execute({ query: 'anything' }, { agent })).text
      let parsed = null
      try { parsed = JSON.parse(out) } catch { parsed = null }
      if (parsed && typeof parsed === 'object') legacyPass++
      else notes.push('legacy: soul_recall default output should remain JSON')

      // Legacy lookup limit stays 3 per turn
      await recallTool.execute({ query: 'q2' }, { agent })
      await recallTool.execute({ query: 'q3' }, { agent })
      const fourth = JSON.parse((await recallTool.execute({ query: 'q4' }, { agent })).text)
      if (fourth.error === 'retrieval_budget_exhausted' && fourth.limit === 3) legacyPass++
      else notes.push(`legacy: expected MAX_LOOKUPS_PER_TURN=3, got ${JSON.stringify(fourth)}`)
    } finally {
      await handle.stop()
    }
  }
  gate("mode: 'legacy' compatibility", `${legacyPass}/${legacyTotal} (${pct(legacyPass / legacyTotal)})`, '100.0%', legacyPass === legacyTotal)

  const lines = [
    '## KPI Suite 6: Evolution 2.0, ACE Atomic Bullets & Legacy Compat (bench/evolution-ace.mjs)\n',
    `  1. Dirty-worktree tracked-only snapshot: ${dirtyPass}/${dirtyTotal}`,
    `  2. Mixed quality+efficiency trials:      ${trialPass}/${trialTotal}`,
    `  3. C1-C8 diagnosis routing & observe:    ${routePass}/${routeTotal}`,
    `  4. 10-iter ACE bullets (C1-C5):          bullets=${finalBullets.length}/10, anchorDrift=${anchorDriftCount}, detailLoss=${detailLossCount}, tamperBlocked=${tamperBlocked}`,
    `  5. mode: 'legacy' compatibility:         ${legacyPass}/${legacyTotal}`,
    ...(notes.length ? ['', '  Notes:', ...notes.map(n => `    - ${n}`)] : []),
    '',
    '### Ship Gates',
    ...gates.map(g => `  ${g.pass ? 'PASS' : 'FAIL'}  ${pad(g.name, 42)} measured=${pad(g.measured, 38)} target=${g.target}`),
  ]
  console.log(lines.join('\n'))
  if (gates.some(g => !g.pass)) process.exitCode = 1
} finally {
  rmSync(tmpRoot, { recursive: true, force: true })
}

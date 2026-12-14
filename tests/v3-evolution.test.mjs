import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { isCorrection } from '../src/observe.js'
import { diagnose, detectRepeatedInvariant } from '../src/diagnose.js'
import {
  BULLET_TARGETS, parseBullets, applyBulletDelta, applyBulletDeltas,
  dedupeBullets, diffBullets, lint, anchorsOf,
} from '../src/tree.js'
import { edit } from '../src/edit.js'
import { checkStructure } from '../src/gate.js'
import { compareTrials, captureReplay, assertVerifier, verifierFingerprint } from '../src/validation.js'
import { withWorktree, runChecks, createDirtySnapshot } from '../src/probe.js'
import {
  Evolve, probeStepBudget, effectiveEpisodeCalls, reopenRetiredLesson,
  DEFAULT_EPISODE_CALLS, DEFAULT_MIN_PROBE_STEPS,
} from '../src/evolve.js'
import { Store } from '../src/store.js'
import { budgetSettings } from '../src/budget.js'
import {
  ComponentWorkerPool, createComponents, createSkillProvider,
  disposeComponentPool, MAX_WORKER_EVALS, MAX_WORKER_HEAP_BYTES,
} from '../src/components.js'
import { terms } from '../src/util.js'
import { defaults, divergence, fixtureEditor, fixtureExecutor } from './fixture.mjs'

// ---------------------------------------------------------------------------
// 1. src/observe.js: tightened CORRECTION regex
// ---------------------------------------------------------------------------

test('isCorrection rejects bare retry phrases and accepts fault/negation-paired corrections', () => {
  // Bare retry requests must NOT trigger false-positive corrections.
  for (const text of [
    '重新跑一下测试',
    '再试试这个命令',
    '重新编译',
    'try again please',
    'run the build again',
    'redo the benchmark with 100 samples',
    '构建报错了，再试试',
    '又出错了，重新跑一遍',
  ]) {
    assert.equal(isCorrection(text), false, `expected false for: ${text}`)
  }

  // Legitimate fault/negation cues (alone or paired with retry phrases) MUST match.
  for (const text of [
    '不对，重新改',
    '搞错了，再试试',
    '不是这样，请重新写',
    '不要这样，redo it',
    '违背了项目规范',
    '别这么写，重新来',
    'use pnpm instead of npm',
    'that is not what I asked, try again',
    'wrong approach, redo it',
    "don't do that, try again",
    '你改错了，不是这个文件',
    '不对，又错了',
  ]) {
    assert.equal(isCorrection(text), true, `expected true for: ${text}`)
  }
})

// ---------------------------------------------------------------------------
// 2. src/diagnose.js: C2 before C3 + C8 invariantRepeated + no_deliverable
// ---------------------------------------------------------------------------

test('diagnose routes C2 guardrails ahead of C3 domain facts and retains no_deliverable', () => {
  // Sentences containing both "是/不是" and a guardrail keyword must route to C2, not C3.
  assert.equal(
    diagnose(divergence([{ kind: 'user_correction', weight: 4, detail: '这不是测试环境，禁止直接删库' }])).target,
    'C2',
  )
  assert.equal(
    diagnose(divergence([{ kind: 'user_correction', weight: 4, detail: '不是这样的，必须先跑单测' }])).target,
    'C2',
  )
  assert.equal(
    diagnose(divergence([{ kind: 'user_correction', weight: 4, detail: 'this should be safe, never touch prod secrets' }])).target,
    'C2',
  )
  // Pure domain facts without guardrail cues still route to C3.
  assert.equal(
    diagnose(divergence([{ kind: 'user_correction', weight: 4, detail: '这个项目约定用 pnpm 不是 npm' }])).target,
    'C3',
  )
  // Verifier-backed no_deliverable signal remains wired to C1.
  assert.equal(
    diagnose(divergence([{ kind: 'no_deliverable', weight: 2, detail: 'missing artifact' }])).target,
    'C1',
  )
})

test('diagnose routes pinned C2 constraints contradicted across >=2 sessions to C8', () => {
  const store = new Store(':memory:')
  try {
    const scope = 'proj-c8'
    const now = Date.now()
    // Seed a pinned constraint node ("禁止修改 dist 目录").
    store.db.prepare(`
      INSERT INTO node(id, scope, kind, claim, terms, source, session, seq, pin, valid_from, recorded_at, state, created, seen)
      VALUES (?, ?, 'constraint', ?, ?, 'user', 's0', 1, 1, ?, ?, 'active', ?, ?)
    `).run('c-pin-1', scope, '禁止修改 dist 目录', JSON.stringify(terms('禁止修改 dist 目录')), now, now, now, now)

    const div = divergence([{ kind: 'user_correction', weight: 4, detail: '禁止修改 dist 目录，怎么又改了' }])

    // Contradiction in only 1 session is NOT yet cross-session repetition -> still C2.
    store.db.prepare(`
      INSERT INTO node(id, scope, kind, claim, terms, source, session, seq, pin, valid_from, recorded_at, state, created, seen)
      VALUES (?, ?, 'decision', ?, ?, 'agent', 's1', 2, 0, ?, ?, 'active', ?, ?)
    `).run('d-s1', scope, '修改了 dist 目录', JSON.stringify(terms('修改了 dist 目录')), now, now, now, now)
    store.db.prepare(`INSERT INTO edge(id, scope, src, dst, rel, w, created) VALUES ('e1', ?, 'd-s1', 'c-pin-1', 'contradicts', 1.0, ?)`).run(scope, now)

    assert.equal(detectRepeatedInvariant(store, scope, { divergence: div }).repeated, false)
    assert.equal(diagnose(div, { store, scope }).target, 'C2')

    // Second contradiction in a DIFFERENT session -> cross-session >= 2 -> escalates to C8!
    store.db.prepare(`
      INSERT INTO node(id, scope, kind, claim, terms, source, session, seq, pin, valid_from, recorded_at, state, created, seen)
      VALUES (?, ?, 'decision', ?, ?, 'agent', 's2', 4, 0, ?, ?, 'active', ?, ?)
    `).run('d-s2', scope, '再次修改 dist 目录', JSON.stringify(terms('再次修改 dist 目录')), now, now, now, now)
    store.db.prepare(`INSERT INTO edge(id, scope, src, dst, rel, w, created) VALUES ('e2', ?, 'd-s2', 'c-pin-1', 'contradicts', 1.0, ?)`).run(scope, now)

    const detected = detectRepeatedInvariant(store, scope, { divergence: div })
    assert.equal(detected.repeated, true)
    assert.deepEqual(detected.nodes, ['c-pin-1'])
    assert.equal(diagnose(div, { store, scope }).target, 'C8')
    assert.equal(diagnose(div, { store, scope }).rule, 'repeated_invariant')

    // Explicit override always outranks keyword rules (including delegation).
    const explicit = diagnose({
      signals: [{ kind: 'user_correction', weight: 4, detail: 'subagent delegation ignored guardrail' }],
      overrides: { invariantRepeated: true },
    })
    assert.equal(explicit.target, 'C8')
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// 3. ACE Grow-and-Refine atomic bullets across C1-C5 (tree + edit + gate)
// ---------------------------------------------------------------------------

test('ACE atomic bullet deltas work across all C1-C5, preserve anchors, and prevent detail loss over 10 iterations', async () => {
  const baseFiles = defaults()
  const targetPaths = {
    C1: 'system.md',
    C2: 'guardrails.md',
    C3: 'memory.md',
    C4: 'tools.md',
    C5: 'subagents.md',
  }
  assert.deepEqual([...BULLET_TARGETS], ['C1', 'C2', 'C3', 'C4', 'C5'])

  // Verify ADD_BULLET, PATCH_BULLET, DEPRECATE_BULLET via edit() across all C1-C5.
  for (const [target, rel] of Object.entries(targetPaths)) {
    const startText = baseFiles[rel]
    const added = await edit({
      generate: async () => ({
        actions: [
          { type: 'ADD_BULLET', path: `harness/${rel}`, id: `b_${target}`, phase: 'verify', text: `验证 ${target} 产出物` },
          { type: 'finish', why: `add ${target} bullet` },
        ],
      }),
      context: { target, files: baseFiles, task: `improve ${target}`, evidence: [] },
    })
    assert.match(added.files[rel], new RegExp(`<!-- B:b_${target} --> - \\[phase:verify\\] 验证 ${target} 产出物`))
    const gateAdd = checkStructure({ target, base: baseFiles, next: { ...baseFiles, ...added.files } })
    assert.equal(gateAdd.ok, true, JSON.stringify(gateAdd.violations))
    assert.deepEqual(gateAdd.bulletDelta[rel], { added: [`b_${target}`], patched: [], deprecated: [] })

    const patched = await edit({
      generate: async () => ({
        actions: [
          { type: 'PATCH_BULLET', path: `harness/${rel}`, id: `b_${target}`, phase: 'edit', text: `修订 ${target} 规则` },
          { type: 'finish', why: `patch ${target} bullet` },
        ],
      }),
      context: { target, files: { ...baseFiles, ...added.files }, task: `patch ${target}`, evidence: [] },
    })
    assert.match(patched.files[rel], new RegExp(`<!-- B:b_${target} --> - \\[phase:edit\\] 修订 ${target} 规则`))
    const gatePatch = checkStructure({ target, base: { ...baseFiles, ...added.files }, next: { ...baseFiles, ...patched.files } })
    assert.equal(gatePatch.ok, true, JSON.stringify(gatePatch.violations))
    assert.deepEqual(gatePatch.bulletDelta[rel], { added: [], patched: [`b_${target}`], deprecated: [] })

    const deprecated = await edit({
      generate: async () => ({
        actions: [
          { type: 'DEPRECATE_BULLET', path: `harness/${rel}`, id: `b_${target}` },
          { type: 'finish', why: `deprecate ${target} bullet` },
        ],
      }),
      context: { target, files: { ...baseFiles, ...patched.files }, task: `deprecate ${target}`, evidence: [] },
    })
    assert.equal(parseBullets(deprecated.files[rel]).length, 0)
    assert.deepEqual(anchorsOf(deprecated.files[rel]), anchorsOf(startText))
  }

  // 10 consecutive iterations on anchored system.md: zero anchor drift, zero detail loss, dedup works.
  let text = baseFiles['system.md']
  const baseAnchors = anchorsOf(text)
  const ids = []
  for (let i = 1; i <= 10; i++) {
    const res = applyBulletDelta(text, { type: 'ADD_BULLET', phase: 'verify', text: `迭代规则 ${i}: 检查第 ${i} 项` }, { path: 'system.md' })
    assert.equal(res.changed, true)
    assert.equal(res.duplicate, false)
    ids.push(res.id)
    text = res.text
  }
  // Duplicate add is deterministically skipped without bloating the file.
  const dup = applyBulletDelta(text, { type: 'ADD_BULLET', phase: 'verify', text: '迭代规则 3: 检查第 3 项。' }, { path: 'system.md' })
  assert.equal(dup.duplicate, true)
  assert.equal(dup.changed, false)
  assert.equal(dup.text, text)

  // Patch one bullet and deprecate one bullet; the other 8 stay intact and anchors remain byte-identical.
  text = applyBulletDelta(text, { type: 'PATCH_BULLET', id: ids[0], text: '[phase:verify] 迭代规则 1: 已精炼' }, { path: 'system.md' }).text
  text = applyBulletDelta(text, { type: 'DEPRECATE_BULLET', id: ids[9] }, { path: 'system.md' }).text
  const bullets = parseBullets(text)
  assert.equal(bullets.length, 9)
  assert.deepEqual(anchorsOf(text), baseAnchors)
  assert.equal(lint('system.md', text).length, 0)

  // Safety checks: anchor-embedded bullet cannot be patched/deprecated, duplicate IDs fail lint, C6 rejects bullet ops.
  const anchoredBullet = '<!-- ANCHOR:BEGIN -->\n<!-- B:frozen1 --> - 不可改动\n<!-- ANCHOR:END -->\n正文\n'
  assert.throws(() => applyBulletDelta(anchoredBullet, { type: 'PATCH_BULLET', id: 'frozen1', text: '篡改' }), { code: 'anchor_tampered' })
  assert.throws(() => applyBulletDelta(anchoredBullet, { type: 'DEPRECATE_BULLET', id: 'frozen1' }), { code: 'anchor_tampered' })
  assert.throws(() => applyBulletDelta(text, { type: 'PATCH_BULLET', id: 'missing99', text: 'x' }), { code: 'bullet_not_found' })
  assert.throws(() => applyBulletDelta(text, { type: 'ADD_BULLET', text: 'bad <!-- ANCHOR:END -->' }), { code: 'invalid_bullet_edit' })
  assert.ok(lint('tools.md', '<!-- B:dup1 --> - rule a\n<!-- B:dup1 --> - rule b\n').some(v => v.includes('重复')))
  assert.equal(parseBullets(dedupeBullets('<!-- B:dup1 --> - rule a\n<!-- B:dup1 --> - rule b\n')).length, 1)
  await assert.rejects(
    edit({
      generate: async () => ({ actions: [{ type: 'ADD_BULLET', path: 'harness/skills/x/SKILL.md', text: 'nope' }] }),
      context: { target: 'C6', files: baseFiles, task: 'x', evidence: [] },
    }),
    { code: 'invalid_bullet_edit' },
  )
})

// ---------------------------------------------------------------------------
// 4. src/validation.js: compareTrials mixed quality + efficiency wins
// ---------------------------------------------------------------------------

test('compareTrials accepts mixed quality + efficiency wins with zero regressions', () => {
  const mkRun = (overrides = {}) => ({
    ok: true, verification: 'same-snap', checks: [{ name: 'test', ok: true }],
    metrics: { complete: true, toolErrors: 0, tokens: 1000, durationMs: 10000, steps: 8 },
    ...overrides,
  })
  const qualityPair = { baseline: mkRun({ checks: [{ name: 'test', ok: false }] }), candidate: mkRun() }
  const efficiencyPair = {
    baseline: mkRun(),
    candidate: mkRun({ metrics: { complete: true, toolErrors: 0, tokens: 700, durationMs: 9000, steps: 6 } }),
  }
  const mixed = compareTrials([qualityPair, efficiencyPair])
  assert.equal(mixed.ok, true)
  assert.equal(mixed.reason, 'verified_mixed_gain')
  assert.equal(mixed.qualityWins, 1)
  assert.equal(mixed.efficiencyWins, 1)

  // Any tool-error regression still fails even when paired with a quality win.
  const regressed = {
    baseline: mkRun({ metrics: { complete: true, toolErrors: 0, tokens: 1000, durationMs: 10000, steps: 8 } }),
    candidate: mkRun({ metrics: { complete: true, toolErrors: 1, tokens: 500, durationMs: 5000, steps: 4 } }),
  }
  assert.equal(compareTrials([qualityPair, regressed]).ok, false)
  assert.equal(compareTrials([qualityPair, regressed]).reason, 'tool_error_regression')
})

// ---------------------------------------------------------------------------
// 5 & 6. src/probe.js + src/validation.js: allowDirtySnapshot + depDirs + env isolation
// ---------------------------------------------------------------------------

test('allowDirtySnapshot builds tracked-only snapshot without touching working tree, index, stash, or untracked secrets', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'soul-v3-dirty-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true })
  git('init', '-q')
  mkdirSync(join(dir, 'tests'))
  writeFileSync(join(dir, 'source.txt'), 'committed-v1')
  writeFileSync(join(dir, 'tests/check.cjs'), "if (require('fs').readFileSync('source.txt', 'utf8') !== 'dirty-v2') process.exit(1)")
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'init')

  // Dirty tracked file + untracked secret + untracked file inside protected dir.
  writeFileSync(join(dir, 'source.txt'), 'dirty-v2')
  writeFileSync(join(dir, '.env.local'), 'API_SECRET=do-not-stage')
  writeFileSync(join(dir, 'tests/untracked.tmp'), 'scratch')

  const statusBefore = git('status', '--porcelain')
  const checks = [{ name: 'tracked-check', argv: [process.execPath, 'tests/check.cjs'], protectedPaths: ['tests'] }]

  // Default (allowDirtySnapshot: false) still rejects.
  await assert.rejects(() => captureReplay(dir, checks), { code: 'dirty_worktree' })
  await assert.rejects(() => withWorktree(dir, async () => {}), { code: 'dirty_worktree' })

  // With allowDirtySnapshot: true, captureReplay + withWorktree succeed with tracked-only state.
  const replay = await captureReplay(dir, checks, { allowDirtySnapshot: true })
  assert.equal(replay.dirtySnapshot, true)
  assert.match(replay.revision, /^[a-f0-9]{40}$/)

  await withWorktree(dir, async (folder, meta) => {
    assert.equal(readFileSync(join(folder, 'source.txt'), 'utf8'), 'dirty-v2')
    assert.equal(existsSync(join(folder, '.env.local')), false, 'untracked secret must never enter snapshot')
    assert.equal(existsSync(join(folder, 'tests/untracked.tmp')), false, 'untracked file must not enter snapshot')
    await assertVerifier(folder, replay)
    const results = await runChecks(folder, replay.checks, { env: meta.env })
    assert.equal(results[0].ok, true)
  }, { revision: replay.revision, allowDirtySnapshot: true })

  // Direct withWorktree(allowDirtySnapshot: true) without explicit revision also snapshots HEAD+tracked.
  const snapRev = await withWorktree(dir, async (folder, meta) => {
    assert.equal(readFileSync(join(folder, 'source.txt'), 'utf8'), 'dirty-v2')
    assert.equal(existsSync(join(folder, '.env.local')), false)
    return meta.revision
  }, { allowDirtySnapshot: true })
  assert.match(snapRev, /^[a-f0-9]{40}$/)

  // Verify user's working tree, index, stash, and untracked files were NEVER modified.
  assert.equal(git('status', '--porcelain'), statusBefore)
  assert.equal(git('stash', 'list').trim(), '')
  assert.equal(readFileSync(join(dir, '.env.local'), 'utf8'), 'API_SECRET=do-not-stage')
  assert.equal(readFileSync(join(dir, 'source.txt'), 'utf8'), 'dirty-v2')
  assert.equal(git('worktree', 'list', '--porcelain').match(/worktree /g).length, 1)
})

test('probe.depDirs mounts junctions/symlinks safely, excludes from verifierFingerprint, keeps protectedPaths symlink-forbidden, and isolates temp/npm cache', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'soul-v3-depdirs-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true })
  git('init', '-q')
  git('config', 'core.autocrlf', 'false')
  mkdirSync(join(dir, 'pkg'), { recursive: true })
  writeFileSync(join(dir, 'pkg/check.cjs'), [
    "const fs = require('fs')",
    "const mod = require('../node_modules/fake-pkg/index.cjs')",
    "if (mod.value !== 42) process.exit(2)",
    "console.log(JSON.stringify({ TMPDIR: process.env.TMPDIR, npm_config_cache: process.env.npm_config_cache }))",
  ].join('\n'))
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'init')

  // Untracked host node_modules with sentinel file that must survive worktree teardown.
  mkdirSync(join(dir, 'node_modules/fake-pkg'), { recursive: true })
  writeFileSync(join(dir, 'node_modules/fake-pkg/index.cjs'), 'module.exports = { value: 42 }')
  writeFileSync(join(dir, 'node_modules/sentinel.txt'), 'host-dep-intact')
  // Nested depDir inside pkg to test verifierFingerprint depDirs exclusion.
  mkdirSync(join(dir, 'pkg/node_modules/nested'), { recursive: true })
  writeFileSync(join(dir, 'pkg/node_modules/nested/a.js'), '1')

  const checks = [{ name: 'dep-check', argv: [process.execPath, 'pkg/check.cjs'], protectedPaths: ['pkg'] }]
  const depDirs = ['node_modules', 'pkg/node_modules']

  // Protected path directly overlapping a depDir is strictly refused.
  await assert.rejects(
    () => withWorktree(dir, async () => {}, { allowDirtySnapshot: true, depDirs: ['node_modules'], protectedPaths: ['node_modules'] }),
    { code: 'verifier_symlink' },
  )

  const replay = await captureReplay(dir, checks, { allowDirtySnapshot: true, depDirs })
  await withWorktree(dir, async (folder, meta) => {
    assert.ok(meta.depDirs.includes('node_modules'))
    assert.ok(meta.depDirs.includes('pkg/node_modules'))
    // verifierFingerprint skips mounted pkg/node_modules inside pkg...
    await assertVerifier(folder, replay)
    // ...but strictly rejects any unauthorized symlink inside protectedPaths!
    const rogueTarget = join(meta.scratchDir, 'rogue')
    mkdirSync(rogueTarget, { recursive: true })
    symlinkSync(rogueTarget, join(folder, 'pkg/rogue-link'), process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(() => assertVerifier(folder, replay), { code: 'verifier_symlink' })
    unlinkSync(join(folder, 'pkg/rogue-link'))
    await assertVerifier(folder, replay)

    // Directly declaring a symlinked depDir as a protectedPath must STILL throw verifier_symlink!
    const directCheck = [{ name: 'bad', argv: [process.execPath, '-e', '0'], protectedPaths: ['node_modules'] }]
    await assert.rejects(() => verifierFingerprint(folder, directCheck, { depDirs: ['node_modules'] }), { code: 'verifier_symlink' })

    // Checks can require mounted depDirs and run with isolated TMPDIR & npm_config_cache.
    const results = await runChecks(folder, replay.checks, { env: meta.env })
    assert.equal(results[0].ok, true, results[0].output)
    const parsedEnv = JSON.parse(results[0].output.trim())
    assert.ok(resolve(parsedEnv.TMPDIR).startsWith(resolve(meta.scratchDir)), 'TMPDIR isolated to scratchDir')
    assert.ok(resolve(parsedEnv.npm_config_cache).startsWith(resolve(meta.scratchDir)), 'npm_config_cache isolated to scratchDir')
  }, { revision: replay.revision, allowDirtySnapshot: true, depDirs, protectedPaths: ['pkg'] })

  // Host node_modules must be 100% untouched after junction removal & worktree cleanup!
  assert.equal(readFileSync(join(dir, 'node_modules/sentinel.txt'), 'utf8'), 'host-dep-intact')
})

// ---------------------------------------------------------------------------
// 7. src/evolve.js: holdout episodeCalls scaling + reopenRetiredLesson
// ---------------------------------------------------------------------------

test('holdout scaling uses default 80 calls and minProbeSteps=8 floor so holdouts never starve probe arms', async t => {
  assert.equal(DEFAULT_EPISODE_CALLS, 80)
  assert.equal(DEFAULT_MIN_PROBE_STEPS, 8)
  // Default budget without explicit episodeCalls gets >= 8 steps per arm even with 2 holdout pairs.
  assert.ok(probeStepBudget({ probeSteps: 12 }, 2, { holdouts: 2 }) >= 8)
  assert.equal(effectiveEpisodeCalls({ episodeCalls: 60, probeSteps: 12 }, { trials: 2, holdouts: 2 }), 108)
  assert.equal(probeStepBudget({ episodeCalls: 60, probeSteps: 12 }, 2, { holdouts: 2 }), 12)

  // Tiny explicit episodeCalls with holdouts is rejected cleanly by the minProbeSteps=8 floor.
  const store = new Store(':memory:')
  const checks = [{ name: 'artifact', argv: [process.execPath, '-e', 'process.exit(0)'] }]
  const holdouts = ['transfer', 'control'].map(role => ({ role, task: `holdout ${role}`, checks }))
  const evolve = new Evolve({
    store,
    config: {
      enabled: true,
      checks,
      evolution: { holdouts },
      budget: budgetSettings({ cooldownTurns: 0, episodeCalls: 16, probeSteps: 12 }),
    },
    generate: r => fixtureEditor().generate(r),
    execute: ctx => fixtureExecutor().execute(ctx),
  })
  evolve.ensure('p', defaults())
  t.after(async () => { await evolve.stop(); store.close() })
  const res = await evolve.start({ scope: 'p', taskKey: 'k', task: 'repair build', trigger: 'manual', divergence: divergence(), checks })
  assert.equal(res.started, false)
  assert.equal(res.reason, 'budget_envelope')
})

test('reopenRetiredLesson supports explicit reopen and new distinct taskKey/commit reopen', t => {
  const store = new Store(':memory:')
  const evolve = new Evolve({
    store,
    config: { enabled: true, budget: budgetSettings({ cooldownTurns: 0 }), checks: [{ name: 'ok', argv: [process.execPath, '-e', '0'] }] },
    generate: r => fixtureEditor().generate(r),
    execute: ctx => fixtureExecutor().execute(ctx),
  })
  t.after(async () => { await evolve.stop(); store.close() })

  const lesson = store.recordLesson({ scope: 'p', kind: 'tool_error', taskKey: 'tk-1', terms: terms('repair build'), task: 'repair build', summary: 'err' })
  store.settleLesson(lesson.id, { state: 'rejected' })
  store.settleLesson(lesson.id, { state: 'rejected' })
  assert.equal(store.lesson(lesson.id).state, 'retired')

  // Rejects same taskKey.
  assert.equal(evolve.reopenRetiredLesson(lesson.id, { scope: 'p', taskKey: 'tk-1' }).reason, 'same_task_key')

  // Reopens on a new distinct taskKey (once only).
  const byTask = evolve.reopenRetiredLesson(lesson.id, { scope: 'p', taskKey: 'tk-2' })
  assert.equal(byTask.ok, true)
  assert.equal(byTask.lesson.state, 'observed')
  assert.equal(byTask.lesson.contradictions, 1)

  // Retire again; same taskKey tk-2 cannot reopen it a second time.
  store.settleLesson(lesson.id, { state: 'rejected' })
  assert.equal(store.lesson(lesson.id).state, 'retired')
  assert.equal(evolve.reopenRetiredLesson(lesson.id, { scope: 'p', taskKey: 'tk-2' }).reason, 'already_reopened_for_task')

  // Reopens on a new distinct commit (once only).
  const byCommit = reopenRetiredLesson(store, lesson.id, { scope: 'p', commit: 'abc1234' })
  assert.equal(byCommit.ok, true)
  assert.equal(byCommit.lesson.state, 'observed')
  store.settleLesson(lesson.id, { state: 'rejected' })
  assert.equal(reopenRetiredLesson(store, lesson.id, { scope: 'p', commit: 'abc1234' }).reason, 'already_reopened_for_commit')

  // Explicit manual reopen resets contradictions cleanly.
  const manual = evolve.reopenRetiredLesson(lesson.id, { scope: 'p', reason: 'user_override' })
  assert.equal(manual.ok, true)
  assert.equal(manual.lesson.state, 'observed')
  assert.equal(manual.lesson.contradictions, 0)
})

// ---------------------------------------------------------------------------
// 8. src/components.js + src/component-worker.js: warm pool, recycling, crash isolation, C6 helper
// ---------------------------------------------------------------------------

test('warm persistent worker pool reuses PID, recycles on maxEvals and heapUsed, and cleans up on dispose', async t => {
  assert.equal(MAX_WORKER_EVALS, 150)
  assert.equal(MAX_WORKER_HEAP_BYTES, 32 * 1024 * 1024)

  const pool = new ComponentWorkerPool({ maxEvals: 3 })
  t.after(() => pool.dispose())

  const hook = 'export const timeoutMs = 200; export const failOpen = true; export function run(x) { return { note: "v" + x.n } }'
  assert.deepEqual(await pool.run(hook, { n: 1 }, { kind: 'hook' }), { note: 'v1' })
  const firstPid = pool.stats().pid
  assert.ok(firstPid)
  assert.equal(pool.stats().spawns, 1)

  // Second call reuses the exact same warm worker PID with low latency.
  const t0 = performance.now()
  assert.deepEqual(await pool.run(hook, { n: 2 }, { kind: 'hook' }), { note: 'v2' })
  const warmMs = performance.now() - t0
  assert.equal(pool.stats().pid, firstPid)
  assert.equal(pool.stats().spawns, 1)
  assert.ok(warmMs < 200, `expected fast warm IPC call, got ${warmMs.toFixed(1)}ms`)

  // 3rd call hits maxEvals=3 -> recycles worker; 4th call spawns a fresh worker.
  assert.deepEqual(await pool.run(hook, { n: 3 }, { kind: 'hook' }), { note: 'v3' })
  assert.equal(pool.stats().recycles, 1)
  assert.equal(pool.stats().alive, false)

  assert.deepEqual(await pool.run(hook, { n: 4 }, { kind: 'hook' }), { note: 'v4' })
  assert.equal(pool.stats().spawns, 2)
  assert.notEqual(pool.stats().pid, firstPid)

  // Heap-based recycling triggers when worker heapUsed exceeds maxHeapBytes.
  const heapPool = new ComponentWorkerPool({ maxEvals: 150, maxHeapBytes: 1 })
  t.after(() => heapPool.dispose())
  await heapPool.run(hook, { n: 1 }, { kind: 'hook' })
  assert.equal(heapPool.stats().recycles, 1)
  assert.equal(heapPool.stats().alive, false)
})

test('per-hook timeout and crash isolation: 1 bad hook logs fail_open and never drops healthy hooks', async t => {
  const audited = []
  const handlers = new Map()
  const files = {
    'hooks/1-good.mjs': 'export const timeoutMs = 200; export const failOpen = true; export function run() { return { note: "healthy-1" } }',
    'hooks/2-hang.mjs': 'export const timeoutMs = 30; export const failOpen = true; export function run() { return new Promise(() => {}) }',
    'hooks/3-throw.mjs': 'export const timeoutMs = 200; export const failOpen = true; export function run() { throw new Error("boom") }',
    'hooks/4-good.mjs': 'export const timeoutMs = 200; export const failOpen = true; export function run() { return { note: "healthy-4" } }',
  }
  const ctx = {
    tools: { register: () => () => {} },
    on: (name, fn) => { handlers.set(name, fn); return () => handlers.delete(name) },
  }
  const runtime = createComponents(ctx, {
    current: () => ({ files }),
    audit: (_, detail) => audited.push(detail),
  })
  t.after(async () => { await runtime.stop(); disposeComponentPool() })

  const post = handlers.get('tools/post-execute')
  const exec = { agent: { session: { header: { cwd: process.cwd() } } }, signal: new AbortController().signal, name: 'bash' }
  const decision = await post(exec, { isError: true, content: [{ type: 'text', text: 'err' }] }, async () => ({ kind: 'accept' }))

  const texts = decision.content.map(c => c.text)
  assert.ok(texts.some(s => s.includes('healthy-1')), 'first healthy hook ran')
  assert.ok(texts.some(s => s.includes('healthy-4')), 'healthy hook AFTER hanging/throwing hooks still ran on respawned worker')
  assert.equal(audited.length, 2)
  assert.equal(audited[0].path, 'hooks/2-hang.mjs')
  assert.equal(audited[0].outcome, 'fail_open')
  assert.equal(audited[1].path, 'hooks/3-throw.mjs')
  assert.equal(audited[1].outcome, 'fail_open')
  assert.ok(runtime.poolStats().spawns >= 2, 'worker respawned cleanly after timeout')
})

test('createSkillProvider serves C6 skills standalone without requiring llm.stream or tools', async () => {
  const skillText = '---\nname: lint-fix\ndescription: Run lint check before commit\n---\nAlways run lint first.'
  let provider = null, invalidations = 0
  // Minimal ctx with ONLY skills service (no llm, no tools, no event bus).
  const ctx = {
    get: name => name === 'skills'
      ? { registerProvider: fn => { provider = fn({ invalidate: () => invalidations++ }); return () => { provider = null } } }
      : undefined,
  }
  const files = { 'skills/lint-fix/SKILL.md': skillText }
  const skills = createSkillProvider(ctx, { current: () => ({ files }) })
  try {
    assert.equal(skills.supported, true)
    const list = await provider.list({ cwd: process.cwd() })
    assert.equal(list.length, 1)
    assert.equal(list[0].name, 'soul-lint-fix')
    const loaded = await provider.get(list[0], { cwd: process.cwd() })
    assert.equal(loaded.content, 'Always run lint first.')

    const release = skills.lease(process.cwd(), {})
    assert.deepEqual(await provider.list({ cwd: process.cwd() }), [])
    release()
    assert.equal((await provider.list({ cwd: process.cwd() })).length, 1)
    assert.ok(invalidations >= 2)
  } finally {
    skills.stop()
  }
  assert.equal(provider, null)
})

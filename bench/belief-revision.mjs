/**
 * KPI Suite 4: Bi-Temporal Belief Revision, Git Scoping & Tombstone Safety (`bench/belief-revision.mjs`)
 *
 * Tests 40 deterministic conflict, staleness, worktree/v2.x-hash, mirror, and tombstone cases:
 *   1. Supersession & authority (20 cases):
 *      - Domain equivalence classes (`npm->pnpm`, `jest->vitest`, `webpack->vite`, etc.)
 *      - Declarative KV slot updates (EN & ZH without REPLACES keywords)
 *      - Cross-kind authority (human correction supersedes assistant decision; progress never supersedes constraint)
 *      - Negative controls (unrelated claims must NOT falsely supersede)
 *      [Gate: >= 95% supersession precision]
 *   2. v2.x scope hash preservation & worktree `.git` file resolution (8 cases)
 *      [Gate: 100% v2.x hash preservation]
 *   3. Branch isolation, mirror branch-switch safety & touched-file staleness (6 cases)
 *      [Gate: 0% branch leakage / accidental tombstones]
 *   4. Explicit `/soul forget` & `<!-- forget -->` tombstone suppression (6 cases)
 *      [Gate: 100% explicit tombstone suppression]
 *
 * Run:
 *   node bench/belief-revision.mjs
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/store.js'
import { capture, recordCorrection, verifyTouchedFiles } from '../src/memory.js'
import { runDream } from '../src/dream.js'
import { defaultMirrorPath, syncMirror } from '../src/mirror.js'
import { clearGitContextCache, gitContext, hash, projectScope } from '../src/util.js'

const T0 = 1_800_000_000_000
const pad = (s, n) => String(s).padEnd(n)
const pct = x => `${(x * 100).toFixed(1)}%`

const user = text => ({ type: 'user/message', data: { message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } } })
const say = text => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })

const tmpRoot = mkdtempSync(join(tmpdir(), 'soul-bench-belief-'))
const gates = []
const gate = (name, measured, target, pass) => gates.push({ name, measured, target, pass })
const failures = []

try {
  // ==================================================================
  // Section 1: 20 Supersession & Authority Cases
  // ==================================================================
  let supPass = 0
  let supTotal = 0

  function runSupersessionCase(name, fn) {
    supTotal++
    const store = new Store(':memory:', { now: () => T0 })
    try {
      const ok = fn(store)
      if (ok) supPass++
      else failures.push(`supersession: ${name}`)
    } finally {
      store.close()
    }
  }

  // 1-8: Domain equivalence classes
  const domainCases = [
    ['npm -> pnpm', '必须用 npm 安装依赖', '必须改用 pnpm 安装依赖'],
    ['pnpm -> bun', '必须用 pnpm 运行脚本', '必须改用 bun 运行脚本'],
    ['yarn -> pnpm', '必须使用 yarn 管理依赖', '必须改用 pnpm 管理依赖'],
    ['jest -> vitest', '决定使用 jest 跑单测', '决定改用 vitest 跑单测'],
    ['webpack -> vite', '决定使用 webpack 打包前端', '决定改用 vite 打包前端'],
    ['prisma -> drizzle', '决定采用 prisma 访问数据库', '决定改用 drizzle 访问数据库'],
    ['eslint -> biome', '必须使用 eslint 做代码检查', '必须改用 biome 做代码检查'],
    ['mysql -> postgres', '决定主库使用 mysql 存储订单', '决定主库改用 postgres 存储订单'],
  ]
  for (const [label, oldClaim, newClaim] of domainCases) {
    runSupersessionCase(`domain:${label}`, store => {
      const isConstraint = oldClaim.startsWith('必须')
      const ev1 = isConstraint ? [user(oldClaim)] : [say(oldClaim)]
      const ev2 = isConstraint ? [user(newClaim)] : [say(newClaim)]
      capture(store, 'p', ev1)
      const first = store.activeNodes('p')[0]
      if (!first) return false
      capture(store, 'p', ev2)
      return store.nodeRow(first.id)?.valid_to != null
    })
  }

  // 9-14: Declarative KV slot supersession (no REPLACES keywords)
  const kvCases = [
    ['zh pool cap', '连接池上限为 32', '决定：连接池上限现在是 64'],
    ['zh concurrency', '最大并发数为 100', '决定：最大并发数设为 256'],
    ['zh cache ttl', '缓存过期时间为 300s', '决定：缓存过期时间现在是 600s'],
    ['en timeout', 'request timeout is 30s', 'decided: request timeout is 60s'],
    ['en retry limit', 'retry limit = 3', 'decided: retry limit = 5'],
    ['en worker cap', 'worker pool size set to 4', 'decided: worker pool size set to 8'],
  ]
  for (const [label, oldClaim, newSentence] of kvCases) {
    runSupersessionCase(`kv:${label}`, store => {
      store.recordNodes('p', { nodes: [{ id: 'old-kv', kind: 'decision', claim: oldClaim }] })
      capture(store, 'p', [say(newSentence)])
      return store.nodeRow('old-kv')?.valid_to != null
    })
  }

  // 15-17: Cross-kind authority (human correction / constraint supersedes assistant decision)
  runSupersessionCase('authority: correction supersedes decision (jest->vitest)', store => {
    store.recordNodes('p', { nodes: [{ id: 'd1', kind: 'decision', claim: '决定使用 jest 执行测试' }] })
    const cid = recordCorrection(store, 'p', { text: '不对，测试框架改用 vitest' })
    return Boolean(cid) && store.nodeRow('d1')?.valid_to != null
  })
  runSupersessionCase('authority: human constraint supersedes assistant decision (npm->pnpm)', store => {
    store.recordNodes('p', { nodes: [{ id: 'd2', kind: 'decision', claim: '决定使用 npm 安装包' }] })
    capture(store, 'p', [user('必须改用 pnpm 安装包')])
    return store.nodeRow('d2')?.valid_to != null
  })
  runSupersessionCase('authority: progress supersedes prior progress and closes valid_to', store => {
    capture(store, 'p', [
      say('第一阶段：正在排查连接池泄漏问题，准备添加诊断日志。'),
      say('第二阶段：连接池泄漏已定位并修复，下一步跑回归测试。'),
    ])
    const all = store.db.prepare("SELECT * FROM node WHERE scope='p' AND kind='progress'").all()
    const closed = all.filter(r => r.valid_to != null)
    const active = all.filter(r => r.valid_to == null)
    return all.length === 2 && closed.length === 1 && active.length === 1
  })

  // 18-20: Negative controls (must NOT falsely supersede)
  runSupersessionCase('neg: assistant progress NEVER supersedes human constraint', store => {
    capture(store, 'p', [user('必须使用 pnpm 安装依赖')])
    const pin = store.activeNodes('p')[0]
    capture(store, 'p', [say('测试阶段临时用 yarn 跑了一次脚本，后续继续观察')])
    return Boolean(pin) && store.nodeRow(pin.id)?.valid_to == null
  })
  runSupersessionCase('neg: unrelated KV slots do not supersede each other', store => {
    store.recordNodes('p', { nodes: [{ id: 'kv-a', kind: 'decision', claim: '连接池上限为 32' }] })
    capture(store, 'p', [say('决定：日志保留天数现在是 14')])
    return store.nodeRow('kv-a')?.valid_to == null
  })
  runSupersessionCase('neg: different domain slots do not cross-supersede', store => {
    capture(store, 'p', [user('必须使用 pnpm 管理依赖')])
    const pnpm = store.activeNodes('p')[0]
    capture(store, 'p', [say('决定使用 vitest 运行测试')])
    return Boolean(pnpm) && store.nodeRow(pnpm.id)?.valid_to == null
  })

  const supPrecision = supPass / supTotal
  gate('Supersession precision (20 cases)', `${supPass}/${supTotal} (${pct(supPrecision)})`, '>= 95.0%', supPrecision >= 0.95)

  // ==================================================================
  // Section 2: 8 v2.x Scope Hash Preservation & Worktree .git Cases
  // ==================================================================
  clearGitContextCache()
  let gitPass = 0
  let gitTotal = 0
  const checkGit = (name, cond) => {
    gitTotal++
    if (cond) gitPass++
    else failures.push(`git/hash: ${name}`)
  }

  const norm = p => {
    const s = p.replaceAll('\\', '/').replace(/\/+$/, '')
    return process.platform === 'win32' ? s.toLowerCase() : s
  }

  const mainRepo = join(tmpRoot, 'alpha-repo')
  const subA = join(mainRepo, 'packages', 'core')
  const subB = join(mainRepo, 'src', 'deep', 'nested')
  const wt1 = join(tmpRoot, 'alpha-repo-wt1')
  const wt2 = join(tmpRoot, 'alpha-repo-wt2')
  const mainDotGit = join(mainRepo, '.git')
  const wt1GitDir = join(mainDotGit, 'worktrees', 'wt1')
  const wt2GitDir = join(mainDotGit, 'worktrees', 'wt2')
  mkdirSync(join(mainDotGit, 'refs', 'heads', 'feat'), { recursive: true })
  mkdirSync(wt1GitDir, { recursive: true })
  mkdirSync(wt2GitDir, { recursive: true })
  mkdirSync(subA, { recursive: true })
  mkdirSync(subB, { recursive: true })
  mkdirSync(wt1, { recursive: true })
  mkdirSync(wt2, { recursive: true })

  writeFileSync(join(mainDotGit, 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(mainDotGit, 'refs', 'heads', 'main'), '1111111111111111111111111111111111111111\n')
  writeFileSync(join(mainDotGit, 'refs', 'heads', 'feat', 'one'), '2222222222222222222222222222222222222222\n')
  writeFileSync(join(mainDotGit, 'packed-refs'), '# pack-refs\n3333333333333333333333333333333333333333 refs/heads/release/v3\n')
  writeFileSync(join(wt1GitDir, 'HEAD'), 'ref: refs/heads/feat/one\n')
  writeFileSync(join(wt1GitDir, 'commondir'), '../..\n')
  writeFileSync(join(wt1, '.git'), `gitdir: ${wt1GitDir}\n`)
  writeFileSync(join(wt2GitDir, 'HEAD'), 'ref: refs/heads/release/v3\n')
  writeFileSync(join(wt2GitDir, 'commondir'), '../..\n')
  writeFileSync(join(wt2, '.git'), `gitdir: ${wt2GitDir}\n`)

  const v2MainHash = `project:${hash(norm(mainRepo))}`
  const gMain = gitContext(mainRepo, { fresh: true })
  const gSubA = gitContext(subA, { fresh: true })
  const gSubB = gitContext(subB, { fresh: true })
  const gWt1 = gitContext(wt1, { fresh: true })
  const gWt2 = gitContext(wt2, { fresh: true })

  checkGit('v2.x main-checkout hash byte-identical', gMain.scope === v2MainHash && gMain.branch === 'main' && gMain.gitSha === '111111111111')
  checkGit('subdir packages/core unifies with main hash + legacyScopes', gSubA.scope === v2MainHash && gSubA.legacyScopes.includes(`project:${hash(norm(subA))}`))
  checkGit('subdir src/deep/nested unifies with main hash', gSubB.scope === v2MainHash)
  checkGit('worktree wt1 .git file unifies scope & reads own branch/SHA', gWt1.scope === v2MainHash && gWt1.branch === 'feat/one' && gWt1.gitSha === '222222222222')
  checkGit('worktree wt2 resolves packed-refs SHA cleanly', gWt2.scope === v2MainHash && gWt2.branch === 'release/v3' && gWt2.gitSha === '333333333333')
  checkGit('projectScope(session) returns unified worktree scope', projectScope({ id: 's1', header: { cwd: wt1 } }) === v2MainHash)

  // Detached HEAD repo
  const detRepo = join(tmpRoot, 'detached-repo')
  mkdirSync(join(detRepo, '.git'), { recursive: true })
  writeFileSync(join(detRepo, '.git', 'HEAD'), 'deadbeefcafebabe000011112222333344445555\n')
  const gDet = gitContext(detRepo, { fresh: true })
  checkGit('detached HEAD preserves v2 hash & reads commit SHA', gDet.scope === `project:${hash(norm(detRepo))}` && gDet.branch === 'HEAD' && gDet.gitSha === 'deadbeefcafe')

  // Non-git directory falls back cleanly to normalized cwd v2 hash
  const nonGit = join(tmpRoot, 'plain-dir')
  mkdirSync(nonGit, { recursive: true })
  const gPlain = gitContext(nonGit, { fresh: true })
  checkGit('non-git directory preserves exact v2.x cwd hash', gPlain.scope === `project:${hash(norm(nonGit))}`)

  const gitAcc = gitPass / gitTotal
  gate('v2.x scope hash & worktree safety (8 cases)', `${gitPass}/${gitTotal} (${pct(gitAcc)})`, '100.0%', gitAcc === 1.0)

  // ==================================================================
  // Section 3: 6 Branch Isolation, Mirror Safety & Staleness Cases
  // ==================================================================
  let branchLeakCount = 0
  let accidentalTombstones = 0
  let safetyPass = 0
  const safetyTotal = 6

  // Case 1 & 2: Branch isolation (feat/a artifact/progress does NOT leak to feat/b; '*' constraint visible on both)
  {
    const store = new Store(':memory:', { now: () => T0 })
    try {
      store.recordNodes('p', {
        nodes: [
          { id: 'c-global', kind: 'constraint', claim: '全局约束：禁止硬编码密钥', pin: 1, branch: '*' },
          { id: 'a-feata', kind: 'artifact', claim: 'src/feata.ts 已写入', branch: 'feat/a' },
          { id: 'p-feata', kind: 'progress', claim: 'feat/a 进行中', branch: 'feat/a' },
          { id: 'a-featb', kind: 'artifact', claim: 'src/featb.ts 已写入', branch: 'feat/b' },
        ],
      })
      const onB = store.activeNodes('p', 50, { branch: 'feat/b' }).map(n => n.id)
      const leakedToB = onB.some(id => id.endsWith('feata'))
      if (leakedToB) branchLeakCount++
      if (!leakedToB && onB.includes('c-global') && onB.includes('a-featb')) safetyPass++
      else failures.push('safety: branch isolation feat/a -> feat/b')

      const onA = store.activeNodes('p', 50, { branch: 'feat/a' }).map(n => n.id)
      const leakedToA = onA.some(id => id.endsWith('featb'))
      if (leakedToA) branchLeakCount++
      if (!leakedToA && onA.includes('c-global') && onA.includes('a-feata')) safetyPass++
      else failures.push('safety: branch isolation feat/b -> feat/a')
    } finally {
      store.close()
    }
  }

  // Case 3, 4, 5: Mirror branch-switch safety, gitSha-change safety, same-branch implicit delete
  {
    const store = new Store(':memory:', { now: () => T0 })
    try {
      const scope = 'project:mirror-safety'
      const mirrorPath = defaultMirrorPath(join(tmpRoot, 'dsh-home'), 'default', scope)
      store.recordNodes(scope, {
        nodes: [
          { id: 'm-c1', kind: 'constraint', claim: 'Always run tests before merge', pin: 1, branch: '*' },
          { id: 'm-d1', kind: 'decision', claim: 'Use WAL journal mode', branch: '*' },
        ],
      })
      syncMirror({ filePath: mirrorPath, store, scope, branch: 'main', gitSha: 'aaa1111' })

      // Branch switch with missing line -> 0 retirements, 0 tombstones
      const withoutD1 = readFileSync(mirrorPath, 'utf8').split('\n').filter(l => !l.includes('id:m-d1')).join('\n')
      writeFileSync(mirrorPath, withoutD1, 'utf8')
      const resBranch = syncMirror({ filePath: mirrorPath, store, scope, branch: 'feat/x', gitSha: 'aaa1111' })
      accidentalTombstones += resBranch.tombstoned.length
      if (resBranch.branchChanged && resBranch.tombstoned.length === 0 && resBranch.retired.length === 0 && store.nodeRow('m-d1').state === 'active') safetyPass++
      else failures.push('safety: branch-switch mirror diff')

      // gitSha change with missing line -> 0 retirements, 0 tombstones
      const withoutD1Again = readFileSync(mirrorPath, 'utf8').split('\n').filter(l => !l.includes('id:m-d1')).join('\n')
      writeFileSync(mirrorPath, withoutD1Again, 'utf8')
      const resSha = syncMirror({ filePath: mirrorPath, store, scope, branch: 'feat/x', gitSha: 'bbb2222' })
      accidentalTombstones += resSha.tombstoned.length
      if (resSha.tombstoned.length === 0 && resSha.retired.length === 0 && store.nodeRow('m-d1').state === 'active') safetyPass++
      else failures.push('safety: gitSha-change mirror diff')

      // Same branch + same gitSha implicit delete -> reversible retired, 0 tombstones
      const withoutD1Same = readFileSync(mirrorPath, 'utf8').split('\n').filter(l => !l.includes('id:m-d1')).join('\n')
      writeFileSync(mirrorPath, withoutD1Same, 'utf8')
      const resImplicit = syncMirror({ filePath: mirrorPath, store, scope, branch: 'feat/x', gitSha: 'bbb2222' })
      accidentalTombstones += resImplicit.tombstoned.length
      if (resImplicit.tombstoned.length === 0 && resImplicit.retired.includes('m-d1') && store.nodeRow('m-d1').state === 'retired') safetyPass++
      else failures.push('safety: same-branch implicit deletion must retire, never tombstone')
    } finally {
      store.close()
    }
  }

  // Case 6: Touched-file async staleness verification
  {
    const staleDir = join(tmpRoot, 'stale-repo')
    mkdirSync(join(staleDir, 'src'), { recursive: true })
    const fileA = join(staleDir, 'src', 'auth.js')
    const fileB = join(staleDir, 'src', 'removed.js')
    writeFileSync(fileA, 'export const mode = "RS256"\n')
    writeFileSync(fileB, 'export const tmp = 1\n')
    const store = new Store(':memory:', { now: () => T0 })
    try {
      store.recordNodes('p', {
        nodes: [
          { id: 'art-mod', kind: 'artifact', claim: 'src/auth.js 已写入', anchor: 'file:src/auth.js', hash: 'old-hash-a' },
          { id: 'dec-mod', kind: 'decision', claim: 'src/auth.js 使用 RS256 签名', q_value: 0.8 },
          { id: 'art-del', kind: 'artifact', claim: 'src/removed.js 已写入', anchor: 'file:src/removed.js', hash: 'old-hash-b' },
        ],
      })
      store.db.prepare('UPDATE node SET created=?, seen=? WHERE id=?').run(T0 - 60_000, T0 - 60_000, 'dec-mod')
      writeFileSync(fileA, 'export const mode = "EdDSA"\n')
      unlinkSync(fileB)
      await verifyTouchedFiles(store, 'p', ['src/auth.js', 'src/removed.js'], staleDir, { now: T0 + 1000 })
      const ok = store.nodeRow('art-mod').state === 'stale'
        && store.nodeRow('art-del').state === 'stale'
        && store.nodeRow('dec-mod').state === 'active'
        && store.nodeRow('dec-mod').stale_check === 1
      if (ok) safetyPass++
      else failures.push('safety: verifyTouchedFiles staleness flags')
    } finally {
      store.close()
    }
  }

  gate('Branch isolation & mirror safety (6 cases)', `leaks=${branchLeakCount}, accTomb=${accidentalTombstones} (${safetyPass}/${safetyTotal})`, '0 leaks, 0 accidental tombstones', branchLeakCount === 0 && accidentalTombstones === 0 && safetyPass === safetyTotal)

  // ==================================================================
  // Section 4: 6 Explicit Tombstone Suppression Cases
  // ==================================================================
  let tombPass = 0
  const tombTotal = 6
  {
    const store = new Store(':memory:', { now: () => T0 })
    try {
      const scope = 'project:tomb-bench'
      store.recordNodes(scope, {
        nodes: [
          { id: 't-exact', kind: 'constraint', claim: '禁止使用 legacy-webpack3 插件构建', pin: 1, seq: 1 },
          { id: 't-ret', kind: 'decision', claim: '旧决策：临时禁用连接池', seq: 2 },
        ],
      })
      const tomb = store.putTombstone(scope, { claim: '禁止使用 legacy-webpack3 插件构建', reason: 'user_forget', nodeId: 't-exact' })
      store.updateNodeUtility('t-ret', { state: 'retired' })

      // 1. Exact re-capture suppressed
      const cap1 = capture(store, scope, [user('禁止使用 legacy-webpack3 插件构建')])
      if (cap1.nodes === 0) tombPass++
      else failures.push('tombstone: exact re-capture not blocked')

      // 2. Near-duplicate re-capture suppressed
      const cap2 = capture(store, scope, [user('禁止使用 legacy-webpack3 插件构建！')])
      if (cap2.nodes === 0) tombPass++
      else failures.push('tombstone: near-duplicate re-capture not blocked')

      // 3. ON CONFLICT guard never resurrects tombstoned/retired deterministic IDs
      store.recordNodes(scope, {
        nodes: [
          { id: 't-exact', kind: 'constraint', claim: '禁止使用 legacy-webpack3 插件构建', pin: 1, seq: 10 },
          { id: 't-ret', kind: 'decision', claim: '旧决策：临时禁用连接池', seq: 11 },
        ],
      })
      if (store.nodeRow('t-exact').state === 'tombstoned' && store.nodeRow('t-exact').support === 1
        && store.nodeRow('t-ret').state === 'retired' && store.nodeRow('t-ret').support === 1) tombPass++
      else failures.push('tombstone: ON CONFLICT resurrected tombstoned/retired node')

      // 4. Auto-Dream Stage-2 ADD blocked by tombstone
      const dreamRes = await runDream({
        store,
        scope,
        now: T0,
        llm: async () => JSON.stringify({
          ops: [{ op: 'ADD', kind: 'constraint', claim: '禁止使用 legacy-webpack3 插件构建' }],
          strategies: [],
        }),
      })
      if (dreamRes.ok && dreamRes.stage2.blockedByTombstone === 1 && dreamRes.stage2.applied.added.length === 0) tombPass++
      else failures.push('tombstone: Auto-Dream Stage-2 ADD not blocked')

      // 5. Explicit `<!-- forget -->` marker in MEMORY.md creates permanent tombstone
      const mPath = defaultMirrorPath(join(tmpRoot, 'dsh-home-2'), 'default', scope)
      store.recordNodes(scope, { nodes: [{ id: 't-md', kind: 'constraint', claim: '不要启用旧版轮询接口', pin: 1, branch: '*' }] })
      syncMirror({ filePath: mPath, store, scope, branch: 'main', gitSha: 'ccc3333' })
      const marked = readFileSync(mPath, 'utf8').replace(
        '<!-- id:t-md kind:constraint branch:* pin:1 -->',
        '<!-- id:t-md kind:constraint branch:* pin:1 --> <!-- forget:explicit -->',
      )
      writeFileSync(mPath, marked, 'utf8')
      const synced = syncMirror({ filePath: mPath, store, scope, branch: 'main', gitSha: 'ccc3333' })
      if (synced.tombstoned.includes('t-md') && store.nodeRow('t-md').state === 'tombstoned' && Boolean(store.matchesTombstone(scope, '不要启用旧版轮询接口'))) tombPass++
      else failures.push('tombstone: explicit <!-- forget --> marker failed')

      // 6. Explicit restore (`removeTombstone`) removes suppression cleanly
      store.removeTombstone(scope, tomb.id)
      if (store.matchesTombstone(scope, '禁止使用 legacy-webpack3 插件构建') === null) tombPass++
      else failures.push('tombstone: removeTombstone failed')
    } finally {
      store.close()
    }
  }

  const tombAcc = tombPass / tombTotal
  gate('Explicit tombstone suppression (6 cases)', `${tombPass}/${tombTotal} (${pct(tombAcc)})`, '100.0%', tombAcc === 1.0)

  const totalCases = supTotal + gitTotal + safetyTotal + tombTotal
  const totalPass = supPass + gitPass + safetyPass + tombPass

  const lines = [
    `## KPI Suite 4: Bi-Temporal Belief Revision, Git & Tombstone Safety (bench/belief-revision.mjs)\n`,
    `  Total Cases Passed: ${totalPass}/${totalCases} (${pct(totalPass / totalCases)})`,
    `    1. Supersession & authority:       ${supPass}/${supTotal} (${pct(supPrecision)})`,
    `    2. v2.x hash & worktree .git:      ${gitPass}/${gitTotal} (${pct(gitAcc)})`,
    `    3. Branch isolation & mirror safe: ${safetyPass}/${safetyTotal} (leaks=${branchLeakCount}, accidentalTombstones=${accidentalTombstones})`,
    `    4. Explicit tombstone suppression: ${tombPass}/${tombTotal} (${pct(tombAcc)})`,
    ...(failures.length ? ['', '  Failures:', ...failures.map(f => `    - ${f}`)] : []),
    '',
    '### Ship Gates',
    ...gates.map(g => `  ${g.pass ? 'PASS' : 'FAIL'}  ${pad(g.name, 44)} measured=${pad(g.measured, 28)} target=${g.target}`),
  ]
  console.log(lines.join('\n'))
  if (gates.some(g => !g.pass)) process.exitCode = 1
} finally {
  clearGitContextCache()
  rmSync(tmpRoot, { recursive: true, force: true })
}

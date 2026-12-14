import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  clearGitContextCache,
  entities,
  estTokens,
  gitContext,
  hash,
  isInstance,
  projectScope,
  terms,
} from '../src/util.js'
import { SCHEMA_VERSION, Store } from '../src/store.js'
import { ingest, searchIndex, selectQueryTerms } from '../src/span-index.js'
import { extract, normalize, project, sentencesWith } from '../src/skeleton.js'

function makeTmpDir(t, prefix = 'soul-v3-storage-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// ---------------------------------------------------------------------------
// 1. src/util.js
// ---------------------------------------------------------------------------

test('estTokens subtracts matched ASCII word lengths and prices CJK fairly', () => {
  assert.equal(estTokens(''), 0)
  assert.equal(estTokens(null), 0)
  // "hello world" -> 0 CJK, 2 words (10 ascii chars), 1 space (rest=1) -> ceil(2.6 + 0.35) = 3
  assert.equal(estTokens('hello world'), 3)
  // 5 CJK chars -> ceil(5 * 1.15) = 6
  assert.equal(estTokens('连接池上限'), 6)
  // Long ASCII identifier is 1 word, not penalized per-character as rest
  assert.equal(estTokens('getUserAuthToken'), 2)
  // Mixed CJK + code path
  const mixed = estTokens('修改 src/auth/jwt_helper.ts 的权限校验')
  assert.ok(mixed >= 10 && mixed <= 20, `expected reasonable token estimate, got ${mixed}`)
})

test('terms and entities split camelCase/snake_case/kebab-case and extract CJK domain nouns', () => {
  const t = terms('getUserAuthToken jwt_helper frozen-lockfile XMLHttpRequest 连接池上限现在是 64，权限校验和缓存穿透需要注意')
  for (const expected of [
    'getuserauthtoken', 'get', 'user', 'auth', 'token',
    'jwt_helper', 'jwt', 'helper',
    'frozen-lockfile', 'frozen', 'lockfile',
    'xmlhttprequest', 'xml', 'http', 'request',
    '连接池上限', '权限校验', '缓存穿透',
  ]) {
    assert.ok(t.includes(expected), `terms missing "${expected}": ${JSON.stringify(t)}`)
  }

  const e = entities('更新 src/auth/jwt_helper.ts 的 getUserAuthToken 解决连接池上限和权限校验问题')
  for (const expected of [
    'src/auth/jwt_helper.ts', 'jwt_helper.ts', 'auth', 'jwt_helper', 'jwt', 'helper',
    'getuserauthtoken', 'user', 'token', '连接池上限', '权限校验',
  ]) {
    assert.ok(e.includes(expected), `entities missing "${expected}": ${JSON.stringify(e)}`)
  }
  // Stopwords/particles and generic directory names must not pollute entities
  assert.equal(e.includes('src'), false)
  assert.equal(e.includes('问题'), false)
  assert.equal(e.includes('解决'), false)

  // Backward compatibility checks
  assert.deepEqual(terms('0.9.4'), [])
  assert.equal(terms('不要改 package.json').includes('package.json'), false)
})

test('isInstance excludes bare numbers while preserving paths, versions, flags, and suffixed tokens', () => {
  assert.equal(isInstance('32'), false)
  assert.equal(isInstance('2026'), false)
  assert.equal(isInstance('3.14'), false)
  assert.equal(isInstance('-42'), false)
  assert.equal(isInstance('连接池上限'), false)
  assert.equal(isInstance('pnpm'), false)

  assert.equal(isInstance('src/auth/jwt_helper.ts'), true)
  assert.equal(isInstance('package.json'), true)
  assert.equal(isInstance('0.9.4'), true)
  assert.equal(isInstance('v1.2.3'), true)
  assert.equal(isInstance('--frozen-lockfile'), true)
  assert.equal(isInstance('mod3'), true)
  assert.equal(isInstance('64ms'), true)
})

test('gitContext & projectScope preserve v2.3.0 main-checkout hash and unify subdirs and worktrees', t => {
  clearGitContextCache()
  const root = makeTmpDir(t)
  const mainRepo = join(root, 'my-repo')
  const subDir = join(mainRepo, 'packages', 'app')
  const wtRepo = join(root, 'my-repo-wt1')

  // Simulate main .git directory + branch ref + worktree metadata
  const mainDotGit = join(mainRepo, '.git')
  const wtGitDir = join(mainDotGit, 'worktrees', 'wt1')
  mkdirSync(join(mainDotGit, 'refs', 'heads', 'feat'), { recursive: true })
  mkdirSync(wtGitDir, { recursive: true })
  mkdirSync(subDir, { recursive: true })
  mkdirSync(wtRepo, { recursive: true })

  writeFileSync(join(mainDotGit, 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(mainDotGit, 'refs', 'heads', 'main'), 'abcdef1234567890abcdef1234567890abcdef12\n')
  writeFileSync(join(mainDotGit, 'refs', 'heads', 'feat', 'wt'), '11223344556677889900aabbccddeeff11223344\n')
  writeFileSync(join(wtGitDir, 'HEAD'), 'ref: refs/heads/feat/wt\n')
  writeFileSync(join(wtGitDir, 'commondir'), '../..\n')
  writeFileSync(join(wtRepo, '.git'), `gitdir: ${wtGitDir}\n`)

  const norm = p => {
    const s = p.replaceAll('\\', '/').replace(/\/+$/, '')
    return process.platform === 'win32' ? s.toLowerCase() : s
  }
  const expectedV2MainScope = `project:${hash(norm(mainRepo))}`

  const mainCtx = gitContext(mainRepo)
  assert.equal(mainCtx.scope, expectedV2MainScope, 'main checkout hash must stay byte-identical to v2.3.0')
  assert.equal(mainCtx.branch, 'main')
  assert.equal(mainCtx.gitSha, 'abcdef123456')
  assert.equal(norm(mainCtx.repoRoot), norm(mainRepo))
  assert.deepEqual(mainCtx.legacyScopes, [])

  // Subdir resolves to the exact same scope and exposes legacy subdir scope
  const subCtx = gitContext(subDir)
  assert.equal(subCtx.scope, expectedV2MainScope)
  assert.equal(subCtx.branch, 'main')
  assert.ok(subCtx.legacyScopes.includes(`project:${hash(norm(subDir))}`))

  // Worktree resolves to the exact same scope as main checkout and reads its own branch/SHA
  const wtCtx = gitContext(wtRepo)
  assert.equal(wtCtx.scope, expectedV2MainScope)
  assert.equal(wtCtx.branch, 'feat/wt')
  assert.equal(wtCtx.gitSha, '112233445566')
  assert.equal(norm(wtCtx.repoRoot), norm(wtRepo))
  assert.ok(wtCtx.legacyScopes.includes(`project:${hash(norm(wtRepo))}`))

  // projectScope accepts both session object and raw cwd string
  assert.equal(projectScope({ id: 's1', header: { cwd: wtRepo } }), expectedV2MainScope)
  assert.equal(projectScope(wtRepo), expectedV2MainScope)
  assert.equal(projectScope({ id: 's2', header: {} }), 'session:s2')

  // Detached HEAD + packed-refs coverage
  const packedRepo = join(root, 'packed-repo')
  mkdirSync(join(packedRepo, '.git'), { recursive: true })
  writeFileSync(join(packedRepo, '.git', 'HEAD'), 'ref: refs/heads/release\n')
  writeFileSync(join(packedRepo, '.git', 'packed-refs'), '# pack-refs\n99887766554433221100ffeeddccbbaa99887766 refs/heads/release\n')
  const packedCtx = gitContext(packedRepo, { fresh: true })
  assert.equal(packedCtx.branch, 'release')
  assert.equal(packedCtx.gitSha, '998877665544')

  writeFileSync(join(packedRepo, '.git', 'HEAD'), 'deadbeefcafebabe1234567890abcdef12345678\n')
  const detachedCtx = gitContext(packedRepo, { fresh: true })
  assert.equal(detachedCtx.branch, 'HEAD')
  assert.equal(detachedCtx.gitSha, 'deadbeefcafe')
})

// ---------------------------------------------------------------------------
// 2. src/store.js (Schema v10, readOnly, span_ref, node_fts, tombstones, vecs, batch helpers)
// ---------------------------------------------------------------------------

test('Store sets busy_timeout=5000, supports readOnly mode without migrations', t => {
  const dir = makeTmpDir(t)
  const dbPath = join(dir, 'ro.sqlite')
  const rw = new Store(dbPath)
  try {
    assert.equal(SCHEMA_VERSION, 10)
    assert.equal(rw.db.prepare('PRAGMA user_version').get().user_version, 10)
    assert.equal(rw.db.prepare('PRAGMA busy_timeout').get().timeout, 5000)
    rw.recordNodes('p', { nodes: [{ id: 'n1', kind: 'decision', claim: '决定使用 SQLite WAL 模式' }] })
  } finally { rw.close() }

  const ro = new Store(dbPath, { readOnly: true })
  try {
    assert.equal(ro.readOnly, true)
    assert.equal(ro.nodeRow('n1')?.claim, '决定使用 SQLite WAL 模式')
    assert.throws(() => ro.recordNodes('p', { nodes: [{ id: 'n2', kind: 'decision', claim: 'write blocked' }] }))
  } finally { ro.close() }
})

test('lossless Schema v9 -> v10 migration drops node_terms_fts, backfills span_ref & node_fts', t => {
  const dir = makeTmpDir(t)
  const dbPath = join(dir, 'v9.sqlite')

  // Build a genuine v9-shaped database with legacy node_terms_fts + triggers
  const raw = new DatabaseSync(dbPath)
  try {
    raw.exec(`
      CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('epoch','3');
      CREATE TABLE blob(hash TEXT PRIMARY KEY, body TEXT NOT NULL, bytes INTEGER NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE rev(id TEXT PRIMARY KEY, scope TEXT NOT NULL, parent TEXT, tree TEXT NOT NULL, state TEXT NOT NULL, taxes INTEGER NOT NULL, created INTEGER NOT NULL, reason TEXT);
      CREATE TABLE episode(id TEXT PRIMARY KEY, scope TEXT NOT NULL, task_key TEXT NOT NULL, trigger TEXT NOT NULL, from_rev TEXT NOT NULL, to_rev TEXT, divergence TEXT, target TEXT, lesson TEXT, cost TEXT, state TEXT NOT NULL, reason TEXT, created INTEGER NOT NULL, finished INTEGER);
      CREATE TABLE evidence(id TEXT PRIMARY KEY, episode TEXT NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL, bytes INTEGER NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE lesson(id TEXT PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL, terms TEXT NOT NULL, task_key TEXT NOT NULL, task TEXT, summary TEXT NOT NULL, detail TEXT, success TEXT, divergence TEXT, trajectory TEXT, support INTEGER NOT NULL DEFAULT 1, contradictions INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'observed', episode TEXT, rev TEXT, last_reason TEXT, last_attempt INTEGER, created INTEGER NOT NULL, seen INTEGER NOT NULL);
      CREATE TABLE lesson_task_evidence(lesson TEXT NOT NULL, session_key TEXT NOT NULL, task_key TEXT NOT NULL, rework INTEGER NOT NULL, PRIMARY KEY(lesson,session_key,task_key));
      CREATE TABLE watch(rev TEXT PRIMARY KEY, scope TEXT NOT NULL, task_key TEXT NOT NULL, remaining INTEGER NOT NULL, baseline TEXT NOT NULL, verdict TEXT, decided INTEGER, created INTEGER NOT NULL);
      CREATE TABLE ledger(id TEXT PRIMARY KEY, rev TEXT, scope TEXT NOT NULL, action TEXT NOT NULL, actor TEXT NOT NULL, gate TEXT, detail TEXT, created INTEGER NOT NULL);
      CREATE TABLE budget(key TEXT PRIMARY KEY, day TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0, reserved INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE call(id TEXT PRIMARY KEY, episode TEXT, phase TEXT NOT NULL, day TEXT NOT NULL, input_bytes INTEGER NOT NULL, outcome TEXT NOT NULL, usage TEXT, created INTEGER NOT NULL);
      CREATE TABLE node(id TEXT PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL, claim TEXT NOT NULL, terms TEXT NOT NULL, anchor TEXT, hash TEXT, source TEXT, seq INTEGER NOT NULL DEFAULT 0, pin INTEGER NOT NULL DEFAULT 0, valid_from INTEGER NOT NULL, valid_to INTEGER, recorded_at INTEGER NOT NULL, weight REAL NOT NULL DEFAULT 1.0, support INTEGER NOT NULL DEFAULT 1, hits INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'active', created INTEGER NOT NULL, seen INTEGER NOT NULL, session TEXT, salience REAL NOT NULL DEFAULT 0, turn INTEGER);
      CREATE TABLE edge(id TEXT PRIMARY KEY, scope TEXT NOT NULL, src TEXT NOT NULL, dst TEXT NOT NULL, rel TEXT NOT NULL, w REAL NOT NULL DEFAULT 1.0, created INTEGER NOT NULL);
      CREATE TABLE span(id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, session TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT '', hash TEXT NOT NULL, text TEXT NOT NULL, bytes INTEGER NOT NULL);
      CREATE UNIQUE INDEX span_hash ON span(scope, hash);
      CREATE TABLE span_meta(scope TEXT NOT NULL, session TEXT NOT NULL, watermark INTEGER NOT NULL DEFAULT -1, PRIMARY KEY(scope, session));
      CREATE VIRTUAL TABLE span_fts USING fts5(text, scope UNINDEXED, session UNINDEXED, seq UNINDEXED);
      CREATE TABLE activation(id TEXT PRIMARY KEY, scope TEXT NOT NULL, node TEXT NOT NULL, query TEXT, at INTEGER NOT NULL, source TEXT, turn INTEGER);
      CREATE TABLE mention(scope TEXT NOT NULL, node TEXT NOT NULL, entity TEXT NOT NULL, PRIMARY KEY(scope, node, entity));
      CREATE VIRTUAL TABLE node_terms_fts USING fts5(terms, content='node', content_rowid='rowid');
      CREATE TRIGGER node_terms_ai AFTER INSERT ON node BEGIN INSERT INTO node_terms_fts(rowid,terms) VALUES(new.rowid,new.terms); END;
      CREATE TRIGGER node_terms_ad AFTER DELETE ON node BEGIN INSERT INTO node_terms_fts(node_terms_fts,rowid,terms) VALUES('delete',old.rowid,old.terms); END;
      CREATE TRIGGER node_terms_au AFTER UPDATE OF terms ON node WHEN old.terms IS NOT new.terms BEGIN INSERT INTO node_terms_fts(node_terms_fts,rowid,terms) VALUES('delete',old.rowid,old.terms); INSERT INTO node_terms_fts(rowid,terms) VALUES(new.rowid,new.terms); END;

      INSERT INTO node(id,scope,kind,claim,terms,anchor,seq,pin,valid_from,recorded_at,created,seen,session)
        VALUES ('old1','p','decision','决定升级 getUserAuthToken 的连接池上限','["getuserauthtoken"]','seq:4',4,0,1000,1000,1000,1000,'s0');
      INSERT INTO span(scope,session,seq,kind,hash,text,bytes)
        VALUES ('p','s0',4,'user/message','h4','连接池上限设为 64',24);
      INSERT INTO span_fts(rowid,text,scope,session,seq) VALUES (1,'连 接 池 上 限 设 为 64','p','s0',4);
      PRAGMA user_version=9;
    `)
  } finally { raw.close() }

  const store = new Store(dbPath)
  try {
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 10)
    // Legacy node_terms_fts & triggers are dropped
    const legacy = store.db.prepare("SELECT name FROM sqlite_master WHERE name IN ('node_terms_fts','node_terms_ai','node_terms_ad','node_terms_au')").all()
    assert.deepEqual(legacy, [])

    // v10 columns and backfills exist
    const migrated = store.nodeRow('old1')
    assert.equal(migrated.event_time, 1000)
    assert.equal(migrated.branch, '*')
    assert.equal(migrated.q_value, 0.5)
    assert.equal(migrated.stale_check, 0)
    assert.ok(migrated.context_text.includes('kind:decision'))

    // node_fts is backfilled & queryable via both searchNodeTerms and searchNodes (including split tokens & CJK nouns)
    const ftsBySplit = store.searchNodeTerms('p', 'auth token')
    assert.equal(ftsBySplit.length, 1)
    assert.equal(ftsBySplit[0].id, 'old1')
    const ftsByCjk = store.searchNodes('p', ['连接池上限'])
    assert.equal(ftsByCjk.length, 1)
    assert.equal(ftsByCjk[0].id, 'old1')

    // span_ref is backfilled so spanAt works seamlessly
    const sp = store.spanAt('p', 's0', 4)
    assert.deepEqual(sp, { seq: 4, session: 's0', text: '连接池上限设为 64' })
  } finally { store.close() }
})

test('span_ref preserves duplicate-span provenance across sessions, prefers current session, and GCs safely', () => {
  const store = new Store(':memory:')
  try {
    const body = '重复构建日志：ENOENT missing build artifact'
    const h = hash(body)
    assert.equal(store.putSpans('p', 'sess-a', [{ seq: 2, kind: 'tool/result', hash: h, text: body, indexText: body }]), 1)
    // Duplicate hash in sess-b adds 0 new span rows, but writes span_ref for (sess-b, 9)
    assert.equal(store.putSpans('p', 'sess-b', [{ seq: 9, kind: 'tool/result', hash: h, text: body, indexText: body }]), 0)

    assert.deepEqual(store.spanAt('p', 'sess-a', 2), { seq: 2, session: 'sess-a', text: body })
    assert.deepEqual(store.spanAt('p', 'sess-b', 9), { seq: 9, session: 'sess-b', text: body })

    // searchSpans prefers requested sessionId, else newest span_ref.id
    const forB = store.searchSpans('p', '"ENOENT"', 5, 'sess-b')
    assert.equal(forB[0].session, 'sess-b')
    assert.equal(forB[0].seq, 9)
    const forA = store.searchSpans('p', 'ENOENT', 5, 'sess-a')
    assert.equal(forA[0].session, 'sess-a')
    assert.equal(forA[0].seq, 2)
    const forC = store.searchSpans('p', 'ENOENT', 5, 'sess-c')
    assert.equal(forC[0].session, 'sess-b')
    assert.equal(forC[0].seq, 9)

    // findSpans orders newest-first
    store.putSpans('p', 'sess-b', [{ seq: 10, kind: 'user/message', hash: hash('ENOENT second'), text: 'ENOENT second', indexText: 'ENOENT second' }])
    const found = store.findSpans('p', 'ENOENT', 5)
    assert.equal(found[0].seq, 10)
    assert.equal(found[1].seq, 9)

    // pruneSpans prunes oldest span_ref (sess-a, 2) but keeps the shared span body because (sess-b, 9) still references it!
    store.pruneSpans('p', 2)
    assert.equal(store.spanAt('p', 'sess-a', 2), null)
    assert.deepEqual(store.spanAt('p', 'sess-b', 9), { seq: 9, session: 'sess-b', text: body })
    assert.equal(store.spanCoverage('p').spans, 2)
  } finally { store.close() }
})

test('tombstones block re-learning and recordNodes ON CONFLICT guard never resurrects tombstoned/retired rows', () => {
  const store = new Store(':memory:')
  try {
    store.recordNodes('p', { nodes: [
      { id: 'n-tomb', kind: 'constraint', claim: '必须使用过时的 webpack3 配置', pin: 1, seq: 1 },
      { id: 'n-ret', kind: 'decision', claim: '旧决策：临时关闭缓存', seq: 2 },
    ] })
    const tomb = store.putTombstone('p', {
      claim: '必须使用过时的 webpack3 配置',
      reason: 'user_forget',
      nodeId: 'n-tomb',
    })
    assert.ok(tomb.id)
    assert.equal(store.nodeRow('n-tomb').state, 'tombstoned')
    assert.equal(store.nodeRow('n-tomb').pin, 0)
    assert.equal(store.listTombstones('p').length, 1)

    // Exact match & near-duplicate Jaccard match
    assert.ok(store.matchesTombstone('p', '必须使用过时的 webpack3 配置'))
    assert.ok(store.matchesTombstone('p', '必须使用过时的 webpack3 配置！'))
    assert.equal(store.matchesTombstone('p', '决定迁移到 SQLite WAL 模式'), null)

    // Mark n-ret retired
    store.updateNodeUtility('n-ret', { state: 'retired' })

    // Re-recording the same deterministic IDs must NOT resurrect or bump support
    store.recordNodes('p', { nodes: [
      { id: 'n-tomb', kind: 'constraint', claim: '必须使用过时的 webpack3 配置', pin: 1, seq: 10 },
      { id: 'n-ret', kind: 'decision', claim: '旧决策：临时关闭缓存', seq: 11 },
    ] })
    assert.equal(store.nodeRow('n-tomb').state, 'tombstoned')
    assert.equal(store.nodeRow('n-tomb').support, 1)
    assert.equal(store.nodeRow('n-ret').state, 'retired')
    assert.equal(store.nodeRow('n-ret').support, 1)

    assert.equal(store.removeTombstone('p', tomb.id), 1)
    assert.equal(store.matchesTombstone('p', '必须使用过时的 webpack3 配置'), null)
  } finally { store.close() }
})

test('node_vec, batch helpers, utility updates, reopenLesson, and graphEpoch work cleanly', () => {
  const store = new Store(':memory:')
  try {
    const e0 = store.graphEpoch
    store.recordNodes('p', {
      nodes: [
        { id: 'a', kind: 'decision', claim: '决定用 pnpm 管理依赖', branch: 'feat/x', paths_glob: 'package.json', git_sha: 'abc1234', seq: 1 },
        { id: 'b', kind: 'constraint', claim: '不要改 lockfile', pin: 1, seq: 2 },
        { id: 'c', kind: 'decision', claim: '纠正：不能用 npm', seq: 3 },
      ],
      edges: [{ src: 'c', dst: 'a', rel: 'contradicts', w: 1 }],
    })
    assert.ok(store.graphEpoch > e0)

    // Batch helpers
    const batch = store.nodesByIds(['b', 'a', 'missing', 'b'])
    assert.deepEqual(batch.map(n => n.id), ['b', 'a'])
    assert.equal(batch[1].branch, 'feat/x')
    assert.equal(batch[1].paths_glob, 'package.json')
    assert.equal(batch[1].git_sha, 'abc1234')

    const contras = store.contradictionsFor('p', ['a', 'b'])
    assert.deepEqual(contras.get('a'), ['c'])
    assert.equal(contras.has('b'), false)

    assert.equal(store.edgesForScope('p').length, 1)
    assert.ok(store.mentionsForScope('p').some(r => r.node === 'a' && r.entity === 'pnpm'))

    // Branch filtering on activeNodes
    assert.deepEqual(store.activeNodes('p', 50, { branch: 'main' }).map(n => n.id).sort(), ['b', 'c'])
    assert.deepEqual(store.activeNodes('p', 50, { branch: 'feat/x' }).map(n => n.id).sort(), ['a', 'b', 'c'])

    // Utility + stale_check + graphEpoch
    const e1 = store.graphEpoch
    const updated = store.updateNodeUtility('a', { q_value: 0.85, helpfulDelta: 2, harmfulDelta: 1, last_helpful_at: 123456 })
    assert.equal(updated.q_value, 0.85)
    assert.equal(updated.helpful, 2)
    assert.equal(updated.harmful, 1)
    assert.equal(updated.last_helpful_at, 123456)
    assert.ok(store.graphEpoch > e1)

    // Clamp q_value bounds
    assert.equal(store.updateNodeUtility('a', { q_value: 5.0 }).q_value, 1.0)
    assert.equal(store.updateNodeUtility('a', { q_value: -1.0 }).q_value, 0.05)

    assert.equal(store.setNodeStaleCheck('a', true), 1)
    assert.equal(store.nodeRow('a').stale_check, 1)

    // node_vec roundtrip
    store.putNodeVec('a', new Float32Array([0.25, -0.5, 0.75, 1.0]))
    const vecs = store.listNodeVecs('p')
    assert.equal(vecs.length, 1)
    assert.equal(vecs[0].node_id, 'a')
    assert.equal(vecs[0].dim, 4)
    assert.deepEqual([...vecs[0].vec], [0.25, -0.5, 0.75, 1.0])

    // reopenLesson
    const lesson = store.recordLesson({ scope: 'p', kind: 'tool_error', taskKey: 'tk1', task: 'fix build', summary: 'err' })
    store.settleLesson(lesson.id, { state: 'rejected' })
    store.settleLesson(lesson.id, { state: 'rejected' })
    assert.equal(store.lesson(lesson.id).state, 'retired')
    const reopened = store.reopenLesson(lesson.id, 'new_commit')
    assert.equal(reopened.state, 'observed')
    assert.equal(reopened.contradictions, 0)
    assert.equal(reopened.last_reason, 'new_commit')
  } finally { store.close() }
})

// ---------------------------------------------------------------------------
// 3. src/span-index.js
// ---------------------------------------------------------------------------

test('span-index preserves long Chinese queries >14 chars via top-24 IDF terms and passes sessionId', () => {
  const store = new Store(':memory:')
  try {
    const user = text => ({ type: 'user/message', data: { content: [{ type: 'text', text }] } })
    const sessA = {
      id: 'sess-a', seq: 2,
      eventAt: s => [
        user('重复的错误：缓存穿透导致超时'),
        user('其他普通日志信息'),
      ][s],
    }
    const sessB = {
      id: 'sess-b', seq: 2,
      eventAt: s => [
        user('重复的错误：缓存穿透导致超时'),
        user('最终结论：数据库连接池上限已经调整为六十四，冷启动预热正常'),
      ][s],
    }
    ingest(store, 'p', sessA)
    ingest(store, 'p', sessB)

    // Long Chinese query (>35 chars) whose key domain nouns sit past the old 12-term cutoff
    const longQuery = '请帮我查一下我们昨天在做架构重构的时候提到的那个关于数据库连接池上限和冷启动预热的具体数值是多少'
    const selected = selectQueryTerms(store, 'p', longQuery)
    assert.ok(selected.length <= 24)
    assert.ok(selected.includes('冷启动预热') && selected.includes('连接') && selected.includes('上限'), `selected=${JSON.stringify(selected)}`)

    const res = searchIndex(store, 'p', longQuery, { sessionId: 'sess-b' })
    assert.ok(res.spans.length >= 1)
    assert.match(res.spans[0].text, /连接池上限/)

    // Duplicate span across sess-a & sess-b reports current=true when searched from sess-b
    const dup = searchIndex(store, 'p', '缓存穿透', { sessionId: 'sess-b' })
    assert.equal(dup.spans[0].session, 'sess-b')
    assert.equal(dup.spans[0].current, true)
    assert.equal(dup.spans[0].seq, 0)
  } finally { store.close() }
})

test('ingest defaults to hot 25ms budgetMs slice and honors explicit budgetMs override', () => {
  const store = new Store(':memory:')
  try {
    let calls = 0
    // Tiny max=1 per batch with slow eventAt so default 25ms slice stops before consuming all 100 events
    const session = {
      id: 'slow-sess',
      seq: 50,
      eventAt: seq => {
        calls++
        const end = performance.now() + 8
        while (performance.now() < end) { /* simulate slow read */ }
        return { type: 'user/message', data: { content: [{ type: 'text', text: `event-${seq}` }] } }
      },
    }
    const hot = ingest(store, 'p', session, { max: 1 })
    assert.ok(hot.remaining > 0, `expected hot 25ms cap to leave remaining events, got remaining=${hot.remaining}`)
    assert.ok(calls < 15, `expected bounded hot slice, got calls=${calls}`)

    // Explicit caller override budgetMs=120 processes more batches
    const beforeCalls = calls
    const bigger = ingest(store, 'p', session, { max: 1, budgetMs: 80 })
    assert.ok(calls - beforeCalls > 5, 'explicit budgetMs override should process a larger slice')
    assert.ok(bigger.watermark > hot.watermark)
  } finally { store.close() }
})

// ---------------------------------------------------------------------------
// 4. src/skeleton.js
// ---------------------------------------------------------------------------

test('skeleton parses JSON-string tool arguments, expanded WRITE_TOOL, apply_patch headers, and callId pairing', () => {
  const events = [
    {
      seq: 0, type: 'assistant/message',
      data: {
        message: {
          content: [
            { type: 'tool-call', callId: 'c1', name: 'write_file', arguments: JSON.stringify({ file_path: 'src/alpha.ts', content: 'a' }) },
            { type: 'tool-call', callId: 'c2', name: 'replace_file_content', arguments: JSON.stringify({ TargetFile: 'src/beta.ts' }) },
            { type: 'tool-call', callId: 'c3', name: 'apply_patch', arguments: JSON.stringify({ patch: '*** Begin Patch\n*** Update File: src/gamma.ts\n*** Add File: src/delta.ts\n*** End Patch' }) },
            { type: 'tool-call', callId: 'c4', name: 'edit_file', arguments: '{not valid json' },
          ],
        },
      },
    },
    // Out-of-order results paired by callId / toolCallId
    { seq: 1, type: 'tool/result', data: { toolCallId: 'c2', content: [{ type: 'text', text: 'failed beta' }], isError: true } },
    { seq: 2, type: 'tool/result', data: { callId: 'c1', content: [{ type: 'text', text: 'ok alpha' }], isError: false } },
  ]
  const blocks = normalize(events)
  const calls = blocks.filter(b => b.kind === 'tool-call')
  assert.equal(calls[0].path, 'src/alpha.ts')
  assert.equal(calls[1].path, 'src/beta.ts')
  assert.equal(calls[2].path, 'src/gamma.ts')
  assert.deepEqual(calls[2].paths, ['src/gamma.ts', 'src/delta.ts'])
  assert.deepEqual(calls[3].input, {}, 'malformed JSON arguments must fail-open to {}')

  const results = blocks.filter(b => b.kind === 'tool-result')
  assert.equal(results[0].tool, 'replace_file_content')
  assert.equal(results[0].path, 'src/beta.ts')
  assert.equal(results[0].ok, false)
  assert.equal(results[1].tool, 'write_file')
  assert.equal(results[1].path, 'src/alpha.ts')
  assert.equal(results[1].ok, true)

  const { nodes } = extract(blocks)
  const artifactPaths = nodes.filter(n => n.kind === 'artifact').map(n => n.anchor)
  assert.deepEqual(artifactPaths, ['file:src/alpha.ts', 'file:src/beta.ts', 'file:src/gamma.ts', 'file:src/delta.ts'])
})

test('sentencesWith extracts up to 3 distinct sentences, progress supersedes closes valid_to, project filters contradictedIds', () => {
  const multiConstraint = '不要修改 package.json 锁文件。部署前必须运行完整的端到端测试。禁止把密钥提交到代码仓库。务必保持向后兼容第四条。'
  const picked = sentencesWith(multiConstraint, /(?:不要|必须|禁止|务必)/, 3)
  assert.equal(picked.length, 3)

  const events = [
    { seq: 0, type: 'user/message', data: { message: { source: { kind: 'user' }, content: [{ type: 'text', text: multiConstraint }] } } },
    { seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '第一阶段：正在排查连接池泄漏问题，准备添加诊断日志。' }] } } },
    { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '第二阶段：连接池泄漏已定位并修复，下一步跑回归测试。' }] } } },
  ]
  const { nodes, edges } = extract(normalize(events))
  assert.equal(nodes.filter(n => n.kind === 'constraint').length, 3)

  const progressNodes = nodes.filter(n => n.kind === 'progress')
  assert.equal(progressNodes.length, 2)
  assert.ok(progressNodes[0].valid_to != null, 'superseded progress node must close valid_to')
  assert.equal(progressNodes[0].superseded_by, progressNodes[1].id)
  assert.equal(progressNodes[1].valid_to, undefined)
  assert.ok(edges.some(e => e.rel === 'supersedes' && e.src === progressNodes[1].id && e.dst === progressNodes[0].id))

  // Persisted to Store: only latest progress stays active (valid_to IS NULL)
  const store = new Store(':memory:')
  try {
    store.recordNodes('p', { nodes, edges })
    const liveProgress = store.activeNodes('p').filter(n => n.kind === 'progress')
    assert.equal(liveProgress.length, 1)
    assert.match(liveProgress[0].claim, /第二阶段/)
  } finally { store.close() }

  // project() filters contradicted non-pinned nodes and demotes contradicted pinned nodes
  const card = project([
    { id: 'c1', kind: 'constraint', claim: '被反驳的约束', pin: 1, seq: 10 },
    { id: 'c2', kind: 'constraint', claim: '正常的约束', pin: 1, seq: 1 },
    { id: 'd1', kind: 'decision', claim: '被反驳的决策', pin: 0, seq: 9 },
    { id: 'd2', kind: 'decision', claim: '正常的决策', pin: 0, seq: 2 },
    { id: 'p-old', kind: 'progress', claim: '已过期的进度', pin: 0, seq: 1, valid_to: 12345 },
  ], { budget: 600, contradictedIds: new Set(['c1', 'd1']) })

  assert.equal(card.includes('被反驳的决策'), false, 'contradicted non-pinned node must be filtered')
  assert.equal(card.includes('已过期的进度'), false, 'superseded node must be filtered')
  assert.ok(card.includes('正常的约束'))
  assert.ok(card.includes('正常的决策'))
  assert.ok(card.indexOf('正常的决策') < card.indexOf('被反驳的约束'), 'contradicted pinned node must be demoted')
})

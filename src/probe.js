import { mkdtemp, rm, mkdir, writeFile, lstat, rename, copyFile, unlink, rmdir } from 'node:fs/promises'
import { mkdirSync, symlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, dirname, resolve, sep, isAbsolute } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { bounded, fail, redact } from './util.js'
import { emptyMetrics } from './gate.js'
import { safePath } from './tree.js'

const run = promisify(execFile)

/**
 * Validate and normalize opt-in probe dependency directories (e.g. ['node_modules']).
 * Rejects path traversal, absolute paths, and harness/git control directories.
 */
export function normalizeDepDirs(depDirs) {
  if (depDirs === undefined || depDirs === null) return []
  if (!Array.isArray(depDirs)) throw fail('invalid_dep_dirs', 'probe.depDirs 必须是路径数组')
  const seen = new Set()
  for (const raw of depDirs) {
    if (typeof raw !== 'string') throw fail('invalid_dep_dirs', 'probe.depDirs 项必须为字符串')
    const rel = raw.trim().replace(/\/+$/, '')
    if (!rel || isAbsolute(rel) || /[:\\\0]/.test(rel)) throw fail('invalid_dep_dirs', `非法依赖目录: ${raw}`)
    const parts = rel.split('/')
    if (parts.some(p => !p || p === '.' || p === '..')) throw fail('invalid_dep_dirs', `非法依赖目录: ${raw}`)
    if (parts[0] === '.git' || parts[0] === '.dsh-soul') throw fail('invalid_dep_dirs', `禁止挂载受保护目录: ${raw}`)
    seen.add(rel)
  }
  return [...seen].sort()
}

/** Build an isolated temp/cache environment rooted inside the probe scratch directory. */
export function probeEnv(scratchDir, baseEnv = process.env) {
  const tmp = join(scratchDir, 'tmp')
  const npmCache = join(scratchDir, 'npm-cache')
  mkdirSync(tmp, { recursive: true })
  mkdirSync(npmCache, { recursive: true })
  return {
    ...baseEnv,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    npm_config_cache: npmCache,
  }
}

/**
 * Build a non-destructive tracked-only snapshot commit from a dirty working tree using a
 * temporary GIT_INDEX_FILE + `git write-tree` + `git commit-tree`.
 * Never modifies the user's working tree, real git index, stash, or stages untracked files.
 */
export async function createDirtySnapshot(repo) {
  const snapDir = await mkdtemp(join(tmpdir(), 'dsh-soul-snap-'))
  const tempIndex = join(snapDir, 'index')
  try {
    const { stdout: headOut } = await run('git', ['-C', repo, 'rev-parse', 'HEAD'], { timeout: 8000, windowsHide: true })
    const headSha = headOut.trim()
    const { stdout: headTreeOut } = await run('git', ['-C', repo, 'rev-parse', 'HEAD^{tree}'], { timeout: 8000, windowsHide: true })
    const headTree = headTreeOut.trim()
    const env = {
      ...process.env,
      GIT_INDEX_FILE: tempIndex,
      GIT_AUTHOR_NAME: 'dsh-soul',
      GIT_AUTHOR_EMAIL: 'dsh-soul@local',
      GIT_COMMITTER_NAME: 'dsh-soul',
      GIT_COMMITTER_EMAIL: 'dsh-soul@local',
    }
    let copied = false
    try {
      const { stdout: indexPathOut } = await run('git', ['-C', repo, 'rev-parse', '--git-path', 'index'], { timeout: 8000, windowsHide: true })
      const indexPath = resolve(repo, indexPathOut.trim())
      await copyFile(indexPath, tempIndex)
      copied = true
    } catch { copied = false }
    if (!copied) {
      await run('git', ['-C', repo, 'read-tree', headSha], { env, timeout: 15000, windowsHide: true })
    }
    // `add -u` updates ONLY already-tracked entries in tempIndex from the working tree;
    // untracked files (secrets, .env, build outputs) are strictly excluded.
    await run('git', ['-C', repo, 'add', '-u'], { env, timeout: 30000, windowsHide: true })
    const { stdout: treeOut } = await run('git', ['-C', repo, 'write-tree'], { env, timeout: 15000, windowsHide: true })
    const treeSha = treeOut.trim()
    if (treeSha === headTree) return headSha
    const { stdout: commitOut } = await run(
      'git',
      ['-C', repo, '-c', 'commit.gpgsign=false', '-c', 'user.name=dsh-soul', '-c', 'user.email=dsh-soul@local',
        'commit-tree', treeSha, '-p', headSha, '-m', 'dsh-soul tracked snapshot'],
      { env, timeout: 15000, windowsHide: true },
    )
    return commitOut.trim()
  } finally {
    await rm(snapDir, { recursive: true, force: true })
  }
}

async function removeLinkOnly(linkPath) {
  try {
    await unlink(linkPath)
    return
  } catch (error) {
    if (error.code === 'ENOENT') return
    // On some Windows/Node configurations directory junctions require rmdir.
    if (process.platform === 'win32') {
      await rmdir(linkPath).catch(e => { if (e.code !== 'ENOENT') throw e })
      return
    }
    throw error
  }
}

/**
 * Candidate execution.
 *
 * Baseline and candidate are replayed from the same pinned commit and verifier.
 * The orchestrator owns repeated trials and their shared budget.
 *
 * Execution uses a separate git checkout. Host tool permissions remain in force:
 * a worktree is not a filesystem or network security sandbox.
 */

/** Locate the repository root of a project scope, or null when it is not a git repo. */
export async function repoOf(cwd) {
  try {
    const { stdout } = await run('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { timeout: 8000 })
    return stdout.trim() || null
  } catch { return null }
}

/** Git resolves directory aliases itself; OS-relative paths can escape across junctions. */
export async function prefixOf(cwd) {
  const { stdout } = await run('git', ['-C', cwd, 'rev-parse', '--show-prefix'], { timeout: 8000 })
  const prefix = stdout.trim().replace(/\/$/, '')
  if (prefix && (isAbsolute(prefix) || /[:\\\0]/.test(prefix) || prefix.split('/').some(p => !p || p === '..' || p === '.'))) throw fail('invalid_project_prefix')
  return prefix
}

/** True when the working tree has no uncommitted changes (required for a truthful replay). */
export async function isClean(root) {
  try {
    const { stdout } = await run('git', ['-C', root, 'status', '--porcelain'], { timeout: 8000 })
    return !stdout.trim()
  } catch { return false }
}

/**
 * Create a throwaway worktree pinned at HEAD (or a tracked-only snapshot commit when
 * `allowDirtySnapshot` is enabled). Supports opt-in `depDirs` mounting (Windows junctions /
 * POSIX directory symlinks) and isolates temp/npm caches in a throwaway scratch directory.
 */
export async function withWorktree(root, fn, { revision = 'HEAD', allowDirtySnapshot = false, depDirs = [], protectedPaths = [] } = {}) {
  const clean = await isClean(root)
  if (!clean && !allowDirtySnapshot) throw fail('dirty_worktree', '工作区有未提交改动，回放会产生噪声；已跳过离线探测')
  const normalizedDepDirs = normalizeDepDirs(depDirs)
  const protectedList = (protectedPaths ?? []).map(p => String(p).trim().replace(/\/+$/, '')).filter(Boolean)
  for (const rel of normalizedDepDirs) {
    if (protectedList.some(p => p === rel || p.startsWith(`${rel}/`))) {
      throw fail('verifier_symlink', `protectedPaths 禁止挂载为依赖符号链接: ${rel}`)
    }
  }
  if (revision !== 'HEAD' && !/^[a-f0-9]{40,64}$/.test(revision)) throw fail('invalid_revision')
  const targetRevision = (!clean && allowDirtySnapshot && revision === 'HEAD')
    ? await createDirtySnapshot(root)
    : revision
  const folder = await mkdtemp(join(tmpdir(), 'dsh-soul-harness-probe-'))
  const scratchDir = await mkdtemp(join(tmpdir(), 'dsh-soul-probe-scratch-'))
  const mounted = []
  let added = false, primary
  try {
    await run('git', ['-C', root, 'worktree', 'add', '--detach', folder, targetRevision], { timeout: 30000, windowsHide: true })
    added = true
    const resolvedRoot = resolve(root)
    const resolvedFolder = resolve(folder)
    for (const rel of normalizedDepDirs) {
      const src = resolve(resolvedRoot, ...rel.split('/'))
      if (!src.startsWith(resolvedRoot + sep)) throw fail('invalid_dep_dirs')
      const srcInfo = await lstat(src).catch(e => { if (e.code === 'ENOENT') return null; throw e })
      if (!srcInfo || (!srcInfo.isDirectory() && !srcInfo.isSymbolicLink())) continue
      const dst = resolve(resolvedFolder, ...rel.split('/'))
      if (!dst.startsWith(resolvedFolder + sep)) throw fail('invalid_dep_dirs')
      const dstExists = await lstat(dst).catch(e => { if (e.code === 'ENOENT') return null; throw e })
      if (dstExists) continue
      await mkdir(dirname(dst), { recursive: true })
      symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir')
      mounted.push({ rel, dst })
    }
    const env = probeEnv(scratchDir)
    return await fn(folder, { scratchDir, env, revision: targetRevision, depDirs: mounted.map(m => m.rel) })
  } catch (error) {
    primary = error; throw error
  } finally {
    let cleanup
    // Unlink mounted junctions/symlinks BEFORE removing the worktree so host depDirs are never touched.
    for (const item of mounted.reverse()) {
      try { await removeLinkOnly(item.dst) } catch (error) { cleanup ??= error }
    }
    if (added) {
      try { await run('git', ['-C', root, 'worktree', 'remove', '--force', folder], { timeout: 30000, windowsHide: true }) }
      catch (error) { cleanup ??= error }
    }
    try { await rm(folder, { recursive: true, force: true }) } catch (error) { cleanup ??= error }
    try { await rm(scratchDir, { recursive: true, force: true }) } catch (error) { cleanup ??= error }
    if (cleanup) {
      if (primary) primary.cleanup = 'worktree_cleanup_failed'
      else throw fail('worktree_cleanup_failed', '临时 worktree 清理失败，请检查 git worktree list')
    }
  }
}

/**
 * Materialise a harness tree into a project so it can be loaded by the probe agent.
 * Only the managed component paths are written; nothing else in the project is touched.
 */
export async function installTree(root, files, { folder = '.dsh-soul/harness' } = {}) {
  if (typeof folder !== 'string' || isAbsolute(folder) || /[:\0]/.test(folder) || folder.split(/[\\/]/).some(p => !p || p === '..' || p === '.')) throw fail('invalid_path')
  const base = join(root, ...folder.split('/'))
  if (!resolve(base).startsWith(resolve(root) + sep)) throw fail('escape')
  const noLinks = async target => {
    let cursor = resolve(target)
    for (;;) {
      const info = await lstat(cursor).catch(error => { if (error.code !== 'ENOENT') throw error; return null })
      if (info?.isSymbolicLink()) throw fail('symlink', '拒绝经过符号链接写入 harness')
      if (cursor === resolve(root)) break
      const parent = dirname(cursor)
      if (cursor === parent) throw fail('escape')
      cursor = parent
    }
  }
  for (const path of Object.keys(files)) { safePath(path); await noLinks(join(base, ...path.split('/'))) }
  for (const [path, text] of Object.entries(files)) {
    const target = join(base, ...path.split('/'))
    await mkdir(dirname(target), { recursive: true })
    const temporary = join(dirname(target), `.evolve-${randomUUID()}.tmp`)
    try {
      await writeFile(temporary, text, { encoding: 'utf8', flag: 'wx' })
      await rename(temporary, target)
    } finally { await rm(temporary, { force: true }) }
  }
  return base
}

/**
 * A layer: deterministic project checks declared by the user.
 * User-declared commands run without a shell, with timeout and bounded output.
 * They have normal process privileges; host-probe verifies declared test dependencies
 * against the pinned snapshot before and after running these checks.
 */
export async function runChecks(root, checks, { timeoutMs = 120000, signal, env, scratchDir } = {}) {
  const results = []
  let ephemeralScratch = null
  try {
    let checkEnv = env
    if (!checkEnv) {
      if (scratchDir) {
        checkEnv = probeEnv(scratchDir)
      } else {
        ephemeralScratch = await mkdtemp(join(tmpdir(), 'dsh-soul-check-scratch-'))
        checkEnv = probeEnv(ephemeralScratch)
      }
    }
    for (const check of checks) {
      signal?.throwIfAborted()
      const started = Date.now()
      try {
        const [cmd, ...args] = check.argv
        const { stdout, stderr } = await run(cmd, args, { cwd: root, env: checkEnv, timeout: timeoutMs, maxBuffer: 1 << 20, signal, windowsHide: true })
        results.push({ name: check.name, ok: true, ms: Date.now() - started, output: bounded(redact(`${stdout}${stderr}`), 1200) })
      } catch (error) {
        signal?.throwIfAborted()
        results.push({
          name: check.name, ok: false, ms: Date.now() - started,
          output: bounded(redact(`${error.stdout ?? ''}${error.stderr ?? ''}${error.message ?? ''}`), 1200),
        })
      }
    }
    return results
  } finally {
    if (ephemeralScratch) await rm(ephemeralScratch, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Execute one probe: hand the candidate tree and the task to an injected executor.
 * The executor is injected so the orchestrator, not this module, decides whether the real
 * DSH subagent session or a deterministic fixture performs the work.
 *
 * @param {(ctx: object) => Promise<{metrics: object, transcript: string}>} execute
 */
export async function probe({ execute, files, task, harnessFolder, signal, timeoutMs = 480000, maxSteps, root = null, parent, reserve, checks, replay, arm }) {
  if (typeof execute !== 'function') throw fail('no_executor', '未配置探测执行器')
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(fail('probe_timeout')), timeoutMs)
  const merged = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  try {
    const result = await execute({ files, task, harnessFolder, root, signal: merged, maxSteps, parent, reserve, checks, replay, arm })
    merged.throwIfAborted()
    if (!result?.metrics || !['steps','toolCalls','toolErrors','durationMs'].every(k => Number.isFinite(result.metrics[k]) && result.metrics[k] >= 0) || typeof result.metrics.complete !== 'boolean') throw fail('invalid_probe_metrics')
    const metrics = { ...emptyMetrics(), ...(result?.metrics ?? {}) }
    metrics.durationMs = metrics.durationMs || Date.now() - started
    return { ok: true, metrics, checks: result.checks ?? null, verification: result.verification ?? null, transcript: bounded(redact(result?.transcript ?? ''), 12000) }
  } catch (error) {
    if (merged.aborted) {
      const reason = merged.reason?.code ?? 'probe_timeout'
      return { ok: false, metrics: { ...emptyMetrics(), complete: false }, transcript: '', reason }
    }
    return { ok: false, metrics: { ...emptyMetrics(), complete: false }, transcript: bounded(redact(error.message), 1200), reason: error.code ?? 'probe_failed' }
  } finally {
    clearTimeout(timer)
  }
}

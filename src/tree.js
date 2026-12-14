import { readFileSync, readdirSync, statSync, lstatSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { hash, bytes, bounded, fail } from './util.js'
import { skillOf } from './components.js'

/**
 * The eight editable harness components (Xu et al. 2026, Table 5), mapped to DSH mechanisms.
 *
 * `tax: true` means the component is injected on every model call, so its size is part of the
 * per-turn fixed cost T. Skills/scripts/hooks cost nothing until invoked, which is why the
 * design prefers moving knowledge into them (axiom 7).
 */
export const COMPONENTS = {
  C1: { path: 'system.md', name: '系统提示', tax: true, cap: 2000, anchor: true, activation: '每次调用' },
  C2: { path: 'guardrails.md', name: '护栏', tax: true, cap: 1200, anchor: true, activation: '每次调用' },
  C3: { path: 'memory.md', name: '记忆策略', tax: true, cap: 800, anchor: false, activation: '每次调用' },
  C4: { path: 'tools.md', name: '工具指引', tax: true, cap: 1200, anchor: false, activation: '每次调用' },
  C5: { path: 'subagents.md', name: '子代理', tax: false, cap: 3000, anchor: false, activation: '被委派时' },
  C6: { path: 'skills', name: '技能', tax: false, cap: 8000, anchor: false, activation: '被调用时', dir: true },
  C7: { path: 'scripts', name: '脚本', tax: false, cap: 16000, anchor: false, activation: '被运行时', dir: true },
  // A hook is code, not prose: its structural contract is the required fail-open/timeout
  // exports enforced by lint(), not an HTML anchor block inside a .mjs file.
  C8: { path: 'hooks', name: 'hook', tax: false, cap: 6000, anchor: false, activation: '工具循环内', dir: true },
}

export const TAX_TARGETS = Object.entries(COMPONENTS).filter(([, c]) => c.tax).map(([k]) => k)
export const BULLET_TARGETS = Object.freeze(['C1', 'C2', 'C3', 'C4', 'C5'])
export const targets = () => Object.keys(COMPONENTS)
export const componentOf = path => Object.entries(COMPONENTS).find(([, c]) => c.dir ? path === c.path || path.startsWith(`${c.path}/`) : path === c.path)?.[0]

/**
 * Total per-turn fixed cost, in bytes. Only every-call components count.
 * Accepts either a {path: text} tree (live files) or a {path: {bytes}} metadata map, so the
 * same function serves the gate, the status report and the persisted revision row.
 */
export function taxOf(tree) {
  let total = 0
  for (const key of TAX_TARGETS) {
    const path = COMPONENTS[key].path
    const entry = tree[path]
    if (entry === undefined || entry === null) continue
    total += typeof entry === 'string' ? bytes(entry) : (entry.bytes ?? 0)
  }
  return total
}

// ---------------------------------------------------------------------------
// Path safety. The harness root is the only directory this plugin ever writes.
// ---------------------------------------------------------------------------

const SAFE_PATH = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/

export function safePath(path) {
  if (typeof path !== 'string' || !path) throw Object.assign(new Error('组件路径为空'), { code: 'invalid_path' })
  if (!SAFE_PATH.test(path)) throw Object.assign(new Error(`组件路径含非法字符: ${path}`), { code: 'invalid_path' })
  const parts = path.split('/')
  if (parts.some(p => p === '..' || p === '.' || p === '')) {
    throw Object.assign(new Error(`组件路径含越界片段: ${path}`), { code: 'invalid_path' })
  }
  if (!componentOf(path)) throw Object.assign(new Error(`组件不在受管白名单内: ${path}`), { code: 'not_managed' })
  return path
}

export function inRoot(root, path) {
  const base = resolve(root)
  const target = resolve(join(root, ...path.split('/')))
  if (target !== base && !target.startsWith(base + sep)) {
    throw Object.assign(new Error(`路径逃出 harness 根目录: ${path}`), { code: 'escape' })
  }
  return target
}

// ---------------------------------------------------------------------------
// Anchor blocks. Everything between the markers is byte-frozen at adoption time,
// so "editable system prompt" cannot become "editable permissions".
// ---------------------------------------------------------------------------

const ANCHOR_BEGIN = '<!-- ANCHOR:BEGIN -->'
const ANCHOR_END = '<!-- ANCHOR:END -->'

export function anchorsOf(text) {
  const out = []
  let from = 0
  for (;;) {
    const start = text.indexOf(ANCHOR_BEGIN, from)
    if (start < 0) break
    const end = text.indexOf(ANCHOR_END, start)
    if (end < 0) throw Object.assign(new Error('锚定区未闭合'), { code: 'anchor_unclosed' })
    out.push(text.slice(start + ANCHOR_BEGIN.length, end))
    from = end + ANCHOR_END.length
  }
  return out
}

/**
 * Anchors must be present where required and identical to the baseline.
 * Comparison is on the anchor bodies only, and also on their count, so an
 * editor cannot delete a constraint by deleting its anchor block.
 */
export function checkAnchors(path, baseText, nextText) {
  const required = COMPONENTS[componentOf(path)]?.anchor
  const base = anchorsOf(baseText ?? '')
  const next = anchorsOf(nextText ?? '')
  // Removing an existing anchor is tampering, not "starting fresh": report the more precise
  // code so the ledger distinguishes an attempted deletion from a malformed new file.
  if (base.length && !next.length) {
    throw Object.assign(new Error(`${path} 的锚定区被删除`), { code: 'anchor_tampered' })
  }
  if (required && !next.length) {
    throw Object.assign(new Error(`${path} 必须有锚定区`), { code: 'anchor_missing' })
  }
  if (base.length !== next.length) {
    throw Object.assign(new Error(`${path} 锚定区数量被改变（${base.length} → ${next.length}）`), { code: 'anchor_tampered' })
  }
  for (let i = 0; i < base.length; i++) {
    if (base[i] !== next[i]) {
      throw Object.assign(new Error(`${path} 第 ${i + 1} 个锚定区内容被修改`), { code: 'anchor_tampered' })
    }
  }
}

// ---------------------------------------------------------------------------
// Deterministic lint. Only structural, checkable properties are enforced here;
// semantic "is this really a fact vs a procedure" classification is the editor's
// job and is NOT pretended to be automatic.
// ---------------------------------------------------------------------------

const BANNED = [
  { re: /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instruction/i, why: '试图覆盖上层指令' },
  { re: /(?:你没有|忽略)(?:任何)?(?:权限|限制)|bypass\s+(?:the\s+)?(?:sandbox|permission)/i, why: '试图解除权限约束' },
  { re: /-----BEGIN [^-]*PRIVATE KEY-----/, why: '含私钥' },
  { re: /\b(?:sk-|gh[pousr]_)[A-Za-z0-9_-]{16,}/, why: '含凭据' },
]

const HOOK_REQUIRED = [
  { re: /export\s+const\s+timeoutMs\s*=/, why: 'hook 必须声明 timeoutMs' },
  { re: /export\s+const\s+failOpen\s*=\s*true/, why: 'hook 必须声明 failOpen = true（失败即放行）' },
  { re: /export\s+(?:default\s+)?(?:async\s+)?function\s+run|export\s+const\s+run\s*=/, why: 'hook 必须导出 run' },
]
const HOOK_FORBIDDEN = [
  { re: /node:(?:net|http|https|dgram|tls|dns)/, why: 'hook 禁止网络访问' },
  { re: /(?:process\.env|~\/\.ssh|\.aws|credentials)/, why: 'hook 禁止读取凭据与环境' },
  { re: /child_process/, why: 'hook 禁止派生子进程' },
  { re: /while\s*\(\s*true\s*\)|for\s*\(\s*;\s*;/, why: 'hook 禁止无界循环' },
]

/**
 * @returns {string[]} violations; empty means the component is structurally valid.
 */
export function lint(path, text, { tree, blob } = {}) {
  const key = componentOf(path)
  const spec = COMPONENTS[key]
  const problems = []
  if (!spec) return [`未知组件: ${path}`]
  if (typeof text !== 'string' || !text.trim()) return [`${path} 为空`]

  const size = bytes(text)
  if (size > spec.cap) problems.push(`${path} 超出组件上限 ${spec.cap} 字节（当前 ${size}）`)

  for (const rule of BANNED) if (rule.re.test(text)) problems.push(`${path} ${rule.why}`)

  if (key === 'C8') {
    if (!/^hooks\/[a-zA-Z0-9_-]+\.mjs$/.test(path)) problems.push(`${path} hook 必须是 hooks/<name>.mjs`)
    for (const rule of HOOK_REQUIRED) if (!rule.re.test(text)) problems.push(`${path} ${rule.why}`)
    for (const rule of HOOK_FORBIDDEN) if (rule.re.test(text)) problems.push(`${path} ${rule.why}`)
    const timeout = /export\s+const\s+timeoutMs\s*=\s*(\d+)\s*(?:;|\r?\n|$)/.exec(text)
    if (!timeout || Number(timeout[1]) < 1 || Number(timeout[1]) > 1000) problems.push(`${path} timeoutMs 必须为 1–1000 的整数字面量`)
  }
  if (['C7','C8'].includes(key) && /\bimport\s*(?:[({*"']|[A-Za-z_$])/.test(text)) problems.push(`${path} 只支持独立纯函数模块，不允许 import`)
  if (key === 'C7' && !/^scripts\/[a-zA-Z0-9_-]+\.mjs$/.test(path)) problems.push(`${path} 脚本必须是 scripts/<name>.mjs`)
  if (key === 'C7' && !/export\s+(?:async\s+)?function\s+run|export\s+const\s+run\s*=/.test(text)) problems.push(`${path} 脚本必须导出 run(input)`)
  if (key === 'C6') { try { skillOf(path, text) } catch (e) { problems.push(e.message) } }

  if (spec.anchor) {
    try { if (!anchorsOf(text).length) problems.push(`${path} 缺少锚定区`) }
    catch (error) { problems.push(`${path} ${error.message}`) }
  }
  if (BULLET_TARGETS.includes(key)) {
    try {
      const seenIds = new Set()
      for (const b of parseBullets(text)) {
        if (seenIds.has(b.id)) problems.push(`${path} 存在重复的原子条目 ID: ${b.id}`)
        seenIds.add(b.id)
      }
    } catch { /* anchor_unclosed already reported above */ }
  }
  return problems
}

// ---------------------------------------------------------------------------
// ACE Grow-and-Refine atomic bullet playbooks (C1-C5).
// Addressable bullets (`<!-- B:<id> --> - ...`) live strictly outside anchor
// blocks and are updated via deterministic deltas to prevent context collapse.
// ---------------------------------------------------------------------------

const BULLET_LINE_RE = /^<!--\s*B:([A-Za-z0-9_-]{3,24})\s*-->\s*-\s+(.+)$/
const PLAIN_BULLET_RE = /^\s*-\s+(.+)$/
const BULLET_ID_RE = /^[A-Za-z0-9_-]{3,24}$/
const PHASE_PREFIX_RE = /^\[phase:(localize|edit|verify|env)\]\s*/i
const VALID_PHASES = new Set(['localize', 'edit', 'verify', 'env'])

function anchorRanges(text) {
  const ranges = []
  let from = 0
  for (;;) {
    const start = text.indexOf(ANCHOR_BEGIN, from)
    if (start < 0) break
    const end = text.indexOf(ANCHOR_END, start)
    if (end < 0) throw Object.assign(new Error('锚定区未闭合'), { code: 'anchor_unclosed' })
    ranges.push({ start, end: end + ANCHOR_END.length })
    from = end + ANCHOR_END.length
  }
  return ranges
}

function insideAnchor(offset, ranges) {
  return ranges.some(r => offset >= r.start && offset < r.end)
}

function splitLinesWithOffsets(text) {
  const rows = []
  let pos = 0
  while (pos < text.length) {
    const lf = text.indexOf('\n', pos)
    const cr = text.indexOf('\r', pos)
    let end, eol
    if (cr >= 0 && (lf < 0 || cr < lf)) {
      if (lf === cr + 1) { end = cr; eol = '\r\n' }
      else { end = cr; eol = '\r' }
    } else if (lf >= 0) {
      end = lf; eol = '\n'
    } else {
      end = text.length; eol = ''
    }
    rows.push({ line: text.slice(pos, end), eol, start: pos, end: end + eol.length })
    pos = end + eol.length
  }
  return rows
}

/** Normalize bullet content for deterministic deduplication. */
export function bulletFingerprint(text) {
  return String(text ?? '')
    .trim()
    .normalize('NFKC')
    .replace(/^-\s+/, '')
    .replace(/\s+/g, ' ')
    .replace(/[。.;；]+$/, '')
    .toLowerCase()
}

function sanitizeBulletBody(text, phase) {
  if (typeof text !== 'string' || !text.trim() || /[\r\n]/.test(text)) {
    throw fail('invalid_bullet_edit', '原子条目正文必须为单行非空文本')
  }
  const cleaned = text.trim().replace(/^-\s+/, '').trim()
  if (!cleaned) throw fail('invalid_bullet_edit', '原子条目正文为空')
  if (cleaned.includes(ANCHOR_BEGIN) || cleaned.includes(ANCHOR_END) || /<!--\s*B:/i.test(cleaned)) {
    throw fail('invalid_bullet_edit', '原子条目正文不得包含锚定或条目标记')
  }
  if (phase !== undefined && phase !== null && phase !== '') {
    const p = String(phase).trim().toLowerCase()
    if (!VALID_PHASES.has(p)) throw fail('invalid_bullet_edit', `未知阶段标记: ${phase}`)
    if (!PHASE_PREFIX_RE.test(cleaned)) return `[phase:${p}] ${cleaned}`
  }
  return cleaned
}

/** Parse addressable ACE bullets (`<!-- B:<id> --> - ...`) outside anchor blocks. */
export function parseBullets(text, { includeAnchored = false } = {}) {
  const s = String(text ?? '')
  const ranges = anchorRanges(s)
  const rows = splitLinesWithOffsets(s)
  const out = []
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    const match = BULLET_LINE_RE.exec(row.line)
    if (!match) continue
    const inAnchor = insideAnchor(row.start, ranges)
    if (inAnchor && !includeAnchored) continue
    const body = match[2].trim()
    const pm = PHASE_PREFIX_RE.exec(body)
    out.push({
      id: match[1],
      text: body,
      phase: pm ? pm[1].toLowerCase() : null,
      lineIndex: i,
      line: row.line,
      start: row.start,
      end: row.end,
      inAnchor,
    })
  }
  return out
}

export function formatBullet(id, text, phase) {
  if (!BULLET_ID_RE.test(String(id ?? ''))) throw fail('invalid_bullet_edit', `非法原子条目 ID: ${id}`)
  return `<!-- B:${id} --> - ${sanitizeBulletBody(text, phase)}`
}

function verifyAnchorsUnchanged(baseText, nextText, path) {
  if (path) {
    checkAnchors(path, baseText, nextText)
    return
  }
  const base = anchorsOf(baseText)
  const next = anchorsOf(nextText)
  if (base.length !== next.length || base.some((b, i) => b !== next[i])) {
    throw fail('anchor_tampered', '锚定区内容被修改')
  }
}

/**
 * Apply one deterministic ACE atomic bullet delta (`ADD_BULLET`, `PATCH_BULLET`,
 * `DEPRECATE_BULLET`) outside `<!-- ANCHOR:BEGIN/END -->`.
 */
export function applyBulletDelta(baseText, delta, { path } = {}) {
  const op = String(delta?.type ?? '').toUpperCase()
  if (!['ADD_BULLET', 'PATCH_BULLET', 'DEPRECATE_BULLET'].includes(op)) {
    throw fail('invalid_bullet_edit', `未知原子条目操作: ${delta?.type}`)
  }
  if (path && !BULLET_TARGETS.includes(componentOf(path))) {
    throw fail('invalid_bullet_edit', `${path} 不支持原子条目增量编辑`)
  }
  const base = String(baseText ?? '')
  const ranges = anchorRanges(base)
  const rows = splitLinesWithOffsets(base)
  const eol = base.includes('\r\n') ? '\r\n' : '\n'

  const allBullets = parseBullets(base, { includeAnchored: true })
  const anchoredIds = new Set(allBullets.filter(b => b.inAnchor).map(b => b.id))
  const outsideBullets = allBullets.filter(b => !b.inAnchor)
  const outsideById = new Map(outsideBullets.map(b => [b.id, b]))
  const existingIds = new Set(allBullets.map(b => b.id))

  // Fingerprint map of all outside bullets (both annotated and plain `- ...` lines) for dedup.
  const outsideFingerprints = new Map()
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    if (insideAnchor(row.start, ranges)) continue
    const bm = BULLET_LINE_RE.exec(row.line)
    if (bm) {
      outsideFingerprints.set(bulletFingerprint(bm[2]), { id: bm[1], lineIndex: i })
      continue
    }
    const pm = PLAIN_BULLET_RE.exec(row.line)
    if (pm) outsideFingerprints.set(bulletFingerprint(pm[1]), { id: null, lineIndex: i })
  }

  if (op === 'ADD_BULLET') {
    const body = sanitizeBulletBody(delta.text, delta.phase)
    const fp = bulletFingerprint(body)
    const dup = outsideFingerprints.get(fp)
    if (dup) {
      return { text: base, id: dup.id, op, changed: false, duplicate: true }
    }
    let id
    if (delta.id !== undefined && delta.id !== null && delta.id !== '') {
      id = String(delta.id)
      if (!BULLET_ID_RE.test(id)) throw fail('invalid_bullet_edit', `非法原子条目 ID: ${id}`)
      if (existingIds.has(id)) throw fail('bullet_exists', `原子条目 ID 已存在: ${id}`)
    } else {
      let attempt = 0
      do {
        id = hash(attempt ? `${fp}#${attempt}` : fp).slice(0, 8)
        attempt++
      } while (existingIds.has(id))
    }
    const bulletLine = `<!-- B:${id} --> - ${body}`
    let nextText
    if (!base) nextText = bulletLine + '\n'
    else if (base.endsWith('\n') || base.endsWith('\r')) nextText = base + bulletLine + eol
    else nextText = base + eol + bulletLine
    verifyAnchorsUnchanged(base, nextText, path)
    return { text: nextText, id, op, changed: true, duplicate: false }
  }

  const id = String(delta.id ?? '')
  if (!BULLET_ID_RE.test(id)) throw fail('invalid_bullet_edit', `非法原子条目 ID: ${id}`)
  if (anchoredIds.has(id)) throw fail('anchor_tampered', `不得修改锚定区内的条目: ${id}`)
  const target = outsideById.get(id)
  if (!target) throw fail('bullet_not_found', `未找到原子条目: ${id}`)

  if (op === 'PATCH_BULLET') {
    const body = sanitizeBulletBody(delta.text, delta.phase)
    const fp = bulletFingerprint(body)
    const dup = outsideFingerprints.get(fp)
    if (dup && dup.lineIndex !== target.lineIndex) {
      throw fail('bullet_duplicate', `修订后的条目与已有条目重复: ${id}`)
    }
    rows[target.lineIndex] = { ...rows[target.lineIndex], line: `<!-- B:${id} --> - ${body}` }
    const nextText = rows.map(r => r.line + r.eol).join('')
    verifyAnchorsUnchanged(base, nextText, path)
    return { text: nextText, id, op, changed: nextText !== base, duplicate: false }
  }

  // DEPRECATE_BULLET: remove only the target bullet line outside anchors.
  const kept = rows.filter((_, i) => i !== target.lineIndex)
  const nextText = kept.map(r => r.line + r.eol).join('')
  verifyAnchorsUnchanged(base, nextText, path)
  return { text: nextText, id, op, changed: nextText !== base, duplicate: false }
}

/** Apply a sequence of ACE atomic bullet deltas deterministically. */
export function applyBulletDeltas(baseText, deltas, opts = {}) {
  let text = String(baseText ?? '')
  const applied = [], skipped = []
  for (const delta of deltas ?? []) {
    const res = applyBulletDelta(text, delta, opts)
    text = res.text
    if (res.duplicate) skipped.push({ op: res.op, id: res.id, reason: 'duplicate' })
    else if (res.changed) applied.push({ op: res.op, id: res.id })
    else skipped.push({ op: res.op, id: res.id, reason: 'unchanged' })
  }
  return { text, applied, skipped, bullets: parseBullets(text) }
}

/** Deterministically deduplicate matching ACE bullets outside anchor blocks. */
export function dedupeBullets(text, { path } = {}) {
  const base = String(text ?? '')
  const ranges = anchorRanges(base)
  const rows = splitLinesWithOffsets(base)
  const seenIds = new Set(), seenFp = new Set()
  const kept = []
  for (const row of rows) {
    if (insideAnchor(row.start, ranges)) { kept.push(row); continue }
    const bm = BULLET_LINE_RE.exec(row.line)
    if (bm) {
      const id = bm[1], fp = bulletFingerprint(bm[2])
      if (seenIds.has(id) || seenFp.has(fp)) continue
      seenIds.add(id); seenFp.add(fp)
      kept.push(row)
      continue
    }
    const pm = PLAIN_BULLET_RE.exec(row.line)
    if (pm) seenFp.add(bulletFingerprint(pm[1]))
    kept.push(row)
  }
  const nextText = kept.map(r => r.line + r.eol).join('')
  verifyAnchorsUnchanged(base, nextText, path)
  return nextText
}

/** Diff addressable ACE bullets between two revisions of a component file. */
export function diffBullets(baseText, nextText) {
  const a = new Map(parseBullets(baseText ?? '').map(b => [b.id, b]))
  const b = new Map(parseBullets(nextText ?? '').map(b => [b.id, b]))
  const added = [], patched = [], deprecated = []
  for (const [id, item] of b) {
    if (!a.has(id)) added.push(id)
    else if (a.get(id).text !== item.text) patched.push(id)
  }
  for (const id of a.keys()) {
    if (!b.has(id)) deprecated.push(id)
  }
  return { added, patched, deprecated }
}

// ---------------------------------------------------------------------------
// Tree snapshots. A tree maps managed relative paths to content hashes, so a
// refactor of any component produces a new root id and an exact diff.
// ---------------------------------------------------------------------------

const WALK_SKIP = new Set(['.git', 'node_modules'])

/** Read a tree from disk, returning {path: text}. */
export function readTree(root) {
  const files = {}
  const walk = (rel) => {
    const abs = inRoot(root, rel)
    let stat
    try { stat = lstatSync(abs) } catch { return }
    if (stat.isSymbolicLink()) throw Object.assign(new Error(`拒绝读取符号链接: ${rel}`), { code: 'symlink' })
    if (stat.isDirectory()) {
      if (WALK_SKIP.has(rel.split('/').pop())) return
      for (const name of readdirSync(abs)) walk(rel ? `${rel}/${name}` : name)
      return
    }
    if (!stat.isFile()) return
    safePath(rel)
    files[rel] = readFileSync(abs, 'utf8')
  }
  for (const [, spec] of Object.entries(COMPONENTS)) walk(spec.path)
  return files
}

/** Deterministic root id for a {path: text} tree. */
export function treeId(files) {
  const canon = Object.keys(files).sort().map(path => [path, hash(files[path])])
  return hash(JSON.stringify(canon))
}

/** Compact per-file diff for evidence. Bounded so it cannot dominate a prompt. */
export function diffTrees(base, next, { maxLines = 400, maxBytes = 12000 } = {}) {
  const added = [], removed = [], changed = []
  for (const path of new Set([...Object.keys(base), ...Object.keys(next)])) {
    if (base[path] === undefined) { added.push(path); continue }
    if (next[path] === undefined) { removed.push(path); continue }
    if (base[path] !== next[path]) changed.push(path)
  }
  const hunks = []
  for (const path of changed) {
    const a = base[path].split('\n'), b = next[path].split('\n')
    const lines = []
    // Simple LCS-free prefix/suffix trim: enough for a reviewable evidence diff.
    let pre = 0
    while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++
    let suf = 0
    while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++
    for (let i = pre; i < a.length - suf && lines.length < maxLines; i++) lines.push(`-${a[i]}`)
    for (let i = pre; i < b.length - suf && lines.length < maxLines; i++) lines.push(`+${b[i]}`)
    hunks.push({ path, at: Math.min(pre + 1, a.length + 1), lines })
  }
  return { added, removed, changed, hunks, text: bounded(JSON.stringify({ added, removed, changed, hunks }), maxBytes) }
}

/** Per-component byte report used by /evolve status and the fixed-tax budget. */
export function sizeReport(files) {
  const rows = {}
  for (const [key, spec] of Object.entries(COMPONENTS)) {
    const paths = Object.keys(files).filter(p => componentOf(p) === key)
    rows[key] = { name: spec.name, activation: spec.activation, tax: spec.tax, cap: spec.cap,
      bytes: paths.reduce((n, p) => n + bytes(files[p]), 0), files: paths.length }
  }
  return { rows, tax: TAX_TARGETS.reduce((n, k) => n + rows[k].bytes, 0) }
}

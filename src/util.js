import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'

export const hash = value => createHash('sha256').update(String(value)).digest('hex')
export const id = () => randomUUID()
export const now = () => Date.now()

/** Byte-bound a string without splitting a surrogate pair. */
export function bounded(text, bytes = 4000) {
  const buf = Buffer.from(String(text ?? ''))
  if (buf.length <= bytes) return buf.toString()
  return buf.subarray(0, bytes).toString().replace(/�$/u, '')
}

export const bytes = text => Buffer.byteLength(String(text ?? ''))

/**
 * CJK-fair token estimator. Subtracts exact matched ASCII word character lengths so code paths
 * and Chinese prose receive equal real token capacity instead of UTF-8's 3x CJK penalty.
 */
export function estTokens(text) {
  const s = String(text ?? '')
  const cjk = (s.match(/[\u3400-\u9FFF\uF900-\uFAFF]/g) ?? []).length
  const words = s.match(/[A-Za-z0-9_]+/g) ?? []
  const asciiChars = words.reduce((n, w) => n + w.length, 0)
  const rest = Math.max(0, s.length - cjk - asciiChars)
  return Math.ceil(cjk * 1.15 + words.length * 1.3 + rest * 0.35)
}

/**
 * Collapse text to a single display line.
 *
 * Claims are rendered as one card line and the card is injected as a system prompt, so a
 * newline or a bidi control character inside a claim can forge a second line that looks
 * exactly like a pinned constraint. Writes go through `recordNodes`, which applies this to
 * every claim; renderers apply it again for rows written before that rule existed.
 * Preserve ordinary spacing: directory and file names can contain significant spaces.
 */
export function oneLine(text) {
  return String(text ?? '')
    .replace(/[\r\n\u0085\u2028\u2029]+/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, '')
}

/**
 * Strip credential-shaped substrings before anything reaches disk or a model prompt.
 * This is a denylist, not a guarantee: callers must still avoid putting secrets in evidence.
 */
export function redact(text) {
  return String(text ?? '')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[REDACTED KEY]')
    .replace(/\b(?:sk-|gh[pousr]_|xox[baprs]-|AKIA)[A-Za-z0-9_\-]{12,}/g, '[REDACTED TOKEN]')
    .replace(/((?:api[_-]?key|access[_-]?token|password|passwd|secret|sessdata|authorization|cookie)\s*[=:]\s*)([^\r\n]+)/gi, '$1[REDACTED]')
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, '$1[REDACTED]')
    .replace(/((?:【(?:会话令牌|访问令牌|会话密钥|密码|密钥)】|(?:会话令牌|访问令牌|会话密钥|密码|密钥)\s*[:：=])\s*)[^\r\n]+/g, '$1[REDACTED]')
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/g, '$1[REDACTED]@')
}

/** Preserve JSON structure while redacting string values and credential fields. */
export function redactData(value) {
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.map(redactData)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key, /^(?:api[_-]?key|access[_-]?token|password|passwd|secret|sessdata|authorization|cookie|会话令牌|访问令牌|会话密钥|密码|密钥)$/i.test(key)
      ? '[REDACTED]' : redactData(item),
  ]))
  return value
}

export function redactText(text) {
  try { return JSON.stringify(redactData(JSON.parse(text))) }
  catch { return redact(text) }
}

export function clean(text, limit = 4000) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('需要非空文字')
  return bounded(redact(text.trim()), limit)
}

/** Validate an integer setting with an explicit range instead of silently clamping. */
export function integer(value, fallback, min, max, name) {
  const n = value ?? fallback
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name ?? '配置值'} 必须是 ${min}–${max} 的整数`)
  }
  return n
}

export function boolean(value, fallback, name) {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw new Error(`${name} 必须是布尔值`)
  return value
}

/** UTC day key; budgets are calendar-day scoped so a restart cannot reset them. */
export const day = time => new Date(time).toISOString().slice(0, 10)

/**
 * Task fingerprint: the identity of "the same kind of work".
 * Deliberately coarse -- two tasks match when they share a project, a tool
 * sequence shape and the leading intent words. Coarse matching is what makes
 * "this keeps happening" observable at all; it is not a semantic classifier.
 */
export function taskKey({ scope, text, tools = [] }) {
  const intent = leadingIntent(text)
  return hash([scope, intent, tools.join('>')].join('\u0000'))
}

const STOP = new Set(['的', '了', '是', '在', '我', '你', '把', '给', '和', '与', '就', '都', '也', '请', '帮', '一下',
  'the', 'a', 'an', 'to', 'for', 'of', 'and', 'in', 'on', 'is', 'it', 'this', 'that', 'please', 'can', 'you'])

/** Reduce a user request to a coarse action+object signature. */
export function leadingIntent(text) {
  const s = String(text ?? '').normalize('NFKC').toLowerCase()
  const words = []
  for (const word of s.match(/[a-z0-9_]{2,}/g) ?? []) if (!STOP.has(word)) words.push(word)
  for (const span of s.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    for (let i = 0; i < span.length - 1 && words.length < 40; i++) {
      const pair = span.slice(i, i + 2)
      if (!STOP.has(pair)) words.push(pair)
    }
  }
  return [...new Set(words)].slice(0, 6).join(',')
}

/** Split camelCase, PascalCase, acronyms, snake_case, and kebab-case identifiers into parts. */
function splitIdentifier(raw) {
  const parts = []
  for (const seg of raw.split(/[_-]+/)) {
    if (!seg) continue
    const pieces = seg
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .split(' ')
    for (const piece of pieces) {
      const lo = piece.toLowerCase()
      if (lo.length >= 2) parts.push(lo)
    }
  }
  return parts
}

const CJK_SPLIT_PHRASES = /(?:不要|不能|禁止|必须|只能|只准|不许|务必|记得|决定|因为|所以|因此|以后|今后|一律|不再|不用|改成|改用|改为|换成|换用|不是|没有|现在|已经|可以|需要|应该|如果|虽然|但是|然后|或者|以及|关于|针对|通过|进行|使用|采用|为什么|什么|怎么|如何|哪些|多少|一下|一点|一些|已写入|之前|之后|以前|还是|而且|并且|不过|其实|可能|大概|认为|以为|发现|看到|知道|明白|记住|确定|确认|确保|避免|防止|检查|查看|看看|排查|解决|修复|处理|调整|修改|继续|开始|完成|结束|正在|还没|目前|当前|暂时|刚才|刚刚|一直|始终|这里|那里|这个|那个|这些|那些|我们|你们|他们|自己|大家|今天|昨天|明天|上次|下次|本次|这次|那次|问题|情况|方式|方法|东西|内容|部分|结果|原因|过程|时候|地方|整理|变成|成为|设为|定为|标成|导致|引起|造成|超过|低于|大于|小于|等于|提到|查一|帮我)/gu
const CJK_PARTICLES = /[的了在是把给和与就都也请帮从到对为以而被让使用改换将向于及或且着过呢吗吧啊呀哦嘛很太更最这那哪谁怎每各又再还却但若如做]/gu

const CJK_ENTITY_STOP = new Set([
  '不要', '不能', '禁止', '必须', '只能', '只准', '不许', '务必', '记得', '决定', '因为', '所以',
  '因此', '以后', '今后', '一律', '不再', '不用', '改成', '改用', '改为', '换成', '换用', '不是',
  '没有', '现在', '已经', '可以', '需要', '应该', '如果', '虽然', '但是', '然后', '或者', '以及',
  '关于', '针对', '通过', '进行', '使用', '采用', '什么', '怎么', '如何', '哪些', '多少', '一下',
  '一点', '一些', '写入', '之前', '之后', '以前', '还是', '而且', '并且', '不过', '其实', '可能',
  '大概', '认为', '以为', '发现', '看到', '知道', '明白', '记住', '确定', '确认', '确保', '避免',
  '防止', '检查', '查看', '看看', '排查', '解决', '修复', '处理', '调整', '修改', '更新', '删除',
  '添加', '新增', '创建', '读取', '运行', '执行', '测试', '验证', '提交', '合并', '部署', '重启',
  '停止', '启动', '继续', '开始', '完成', '结束', '正在', '还没', '目前', '当前', '暂时', '刚才',
  '刚刚', '一直', '始终', '这里', '那里', '这个', '那个', '这些', '那些', '我们', '你们', '他们',
  '自己', '大家', '今天', '昨天', '明天', '上次', '下次', '本次', '这次', '那次', '问题', '情况',
  '方式', '方法', '东西', '内容', '部分', '结果', '原因', '过程', '时候', '地方', '整理', '变成',
  '成为', '设为', '定为', '标成', '导致', '引起', '造成', '超过', '低于', '大于', '小于', '等于',
  '原样', '一步', '报错', '失败', '成功', '错误', '异常', '文件', '代码', '目录', '路径', '函数',
  '变量', '日志', '输出', '输入', '参数', '配置', '项目', '系统', '服务', '接口', '数据', '信息',
  '记录', '状态', '版本', '时间', '数量', '次数', '大小', '长度', '范围', '位置', '名称', '类型',
  '格式', '模式', '默认', '其他', '其它', '所有', '全部', '任何', '相关', '对应', '具体', '详细',
  '简单', '复杂', '重要', '主要', '基本', '正常', '正确', '不对', '错了', '纠正', '常用', '检索',
  '进度', '决策', '约束', '产物', '索引', '原文', '片段', '会话', '摘要', '骨架', '历史', '保留',
  '直接', '自动', '手动', '本地', '远程', '全局', '临时', '永久', '最新', '旧的', '新的', '唯一',
  '重复', '独立', '并行', '串行', '异步', '同步', '已读', '已写', '步骤', '方案', '标识',
])

/**
 * Extract 2-6 char CJK domain noun phrases by splitting contiguous Han runs on Chinese
 * grammatical particles and filtering common function words.
 */
export function cjkNouns(text, limit = 24) {
  const out = new Set()
  for (const run of String(text ?? '').match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    const pieces = run
      .replace(CJK_SPLIT_PHRASES, ' ')
      .replace(CJK_PARTICLES, ' ')
      .split(/\s+/)
    for (const piece of pieces) {
      if (piece.length < 2 || piece.length > 6) continue
      if (CJK_ENTITY_STOP.has(piece)) continue
      out.add(piece)
      if (out.size >= limit) return [...out]
    }
  }
  return [...out]
}

export function terms(text, limit = 80) {
  const cleaned = redact(String(text ?? '')).replace(/\[REDACTED(?: KEY| TOKEN)?\]/g, '').normalize('NFKC')
  const words = []
  for (const raw of cleaned.match(/[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*/g) ?? []) {
    const lower = raw.toLowerCase()
    if (lower.length >= 2) words.push(lower)
    if (/[_-]|[a-z0-9][A-Z]|[A-Z]{2}[a-z]/.test(raw)) {
      for (const part of splitIdentifier(raw)) words.push(part)
    }
  }
  for (const noun of cjkNouns(cleaned, limit)) words.push(noun)
  const lower = cleaned.toLowerCase()
  for (const span of lower.match(/[\p{Script=Han}]+/gu) ?? []) {
    if (span.length === 1) words.push(span)
    else for (let i = 0; i < span.length - 1; i++) words.push(span.slice(i, i + 2))
  }
  return [...new Set(words)].slice(0, limit)
}

/**
 * Node claims are short but bigram-dense: 400 bytes of Chinese is ~130 bigrams, and the old
 * cap of 80 meant the second half of a claim could never be found.
 */
export const NODE_TERMS = 200

const ENTITY_STOP = new Set(['the', 'and', 'for', 'with', 'not', 'but', 'from', 'this', 'that', 'then', 'than',
  'use', 'used', 'using', 'run', 'add', 'set', 'get', 'new', 'old', 'all', 'any', 'one', 'two', 'can', 'should',
  'must', 'never', 'always', 'only', 'don', 'does', 'instead', 'because', 'switch', 'switched', 'replace',
  'longer', 'into', 'out', 'are', 'was', 'were', 'has', 'have', 'had', 'will', 'just', 'also', 'when', 'what',
  'why', 'how', 'its', 'your', 'you', 'our', 'ok', 'yes', 'no', 'file', 'files', 'line', 'step', 'todo', 'fix',
  'test', 'tests', 'code', 'error', 'redacted', 'src', 'lib', 'dist', 'build', 'bin', 'pkg', 'app', 'apps',
  'packages', 'docs', 'doc', 'tmp', 'temp', 'var', 'etc', 'usr', 'opt', 'index', 'main', 'mod', 'utils', 'util',
  'common', 'shared', 'core', 'internal', 'types', 'config'])
const PATHLIKE = /[A-Za-z]:\\[^\s"'`,;)\]，。；]+|(?:[\w.@-]+\/)+[\w.@-]+|--[a-z0-9][a-z0-9-]*|\bv?\d+(?:\.\d+){1,3}\b|[\w-]+\.(?:[a-z][a-z0-9]{0,7})\b/gi

/**
 * The things a claim is *about*: paths, file names, flags, versions, package/symbol names,
 * split code identifiers, and 2-6 char CJK domain noun phrases.
 */
export function entities(text, limit = 24) {
  const source = redact(String(text ?? '')).replace(/\[REDACTED(?: KEY| TOKEN)?\]/g, '').normalize('NFKC')
  const out = new Set()
  const addSplit = raw => {
    for (const part of splitIdentifier(raw)) {
      if (ENTITY_STOP.has(part)) continue
      if (part.length < 3 && !/\d/.test(part)) continue
      out.add(part)
    }
  }
  const rest = source.replace(PATHLIKE, match => {
    const entity = match.toLowerCase().replaceAll('\\', '/').replace(/[.,;:]+$/, '')
    if (entity.length >= 2) out.add(entity)
    // A path is also findable by its file name and meaningful directory/identifier segments.
    const base = entity.includes('/') ? entity.slice(entity.lastIndexOf('/') + 1) : ''
    if (base && base.includes('.')) out.add(base)
    if (entity.includes('/')) {
      for (const seg of entity.split('/')) {
        if (!seg || seg.startsWith('.')) continue
        const stem = seg.includes('.') ? seg.slice(0, seg.lastIndexOf('.')) : seg
        if (stem && !ENTITY_STOP.has(stem) && (stem.length >= 3 || /\d/.test(stem))) out.add(stem)
        if (/[_-]/.test(stem)) addSplit(stem)
      }
    } else if (base === '' && entity.startsWith('--')) {
      addSplit(entity.slice(2))
    }
    return ' '
  })
  for (const word of rest.match(/[A-Za-z_][A-Za-z0-9_-]*/g) ?? []) {
    const lower = word.toLowerCase()
    if (!ENTITY_STOP.has(lower) && (lower.length >= 3 || /\d/.test(lower))) out.add(lower)
    if (/[_-]|[a-z0-9][A-Z]|[A-Z]{2}[a-z]/.test(word)) addSplit(word)
  }
  for (const noun of cjkNouns(rest, limit)) out.add(noun)
  return [...out].slice(0, limit)
}

const BARE_NUMBER = /^[+-]?\d+(?:\.\d+)?$/

/** An entity that names one instance (a path, a version, a CLI flag, `mod3`) rather than a kind or bare number. */
export const isInstance = entity => {
  const s = String(entity ?? '')
  if (!s || BARE_NUMBER.test(s)) return false
  return /[\d/.\\]/.test(s) || /^--[a-z0-9]/i.test(s)
}

const TASK_SIMILARITY = 0.5

function overlap(a = [], b = []) {
  const x = new Set(a), y = new Set(b)
  let shared = 0
  for (const term of x) if (y.has(term)) shared++
  return { shared, union: x.size + y.size - shared }
}

/** Jaccard similarity over two term sets; 0 when either side is empty. */
export function similarity(a, b) {
  const { shared, union } = overlap(a, b)
  return union ? shared / union : 0
}

/**
 * "Same kind of task" for repetition counting and shadow windows. The exact hash is the
 * fast path; two wording variants of the same intent fall back to term overlap so a single
 * filler word ("一下", "帮我") does not reset the count. At least two shared terms are
 * required, which keeps a common word such as "修复" from matching unrelated work.
 */
export function sameTask(a, b) {
  if (!a || !b) return false
  if (typeof a === 'string') a = { taskKey: a }
  if (typeof b === 'string') b = { taskKey: b }
  if (a.taskKey && b.taskKey && a.taskKey === b.taskKey) return true
  const { shared, union } = overlap(a.terms, b.terms)
  return shared >= 2 && union > 0 && shared / union >= TASK_SIMILARITY
}

const GIT_CACHE_TTL_MS = 60_000
const GIT_CACHE_MAX = 128
const gitCache = new Map()

export function clearGitContextCache() {
  gitCache.clear()
}

function readGitHead(gitDir, commonDir) {
  let head = ''
  try { head = readFileSync(resolve(gitDir, 'HEAD'), 'utf8').trim() } catch { return { branch: '*', gitSha: null } }
  if (!head) return { branch: '*', gitSha: null }
  if (head.startsWith('ref:')) {
    const ref = head.slice(4).trim()
    const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : (ref || '*')
    let sha = null
    for (const base of [gitDir, commonDir]) {
      if (!base) continue
      try {
        const raw = readFileSync(resolve(base, ref), 'utf8').trim()
        if (/^[0-9a-f]{7,40}$/i.test(raw)) { sha = raw.slice(0, 12); break }
      } catch { /* try next */ }
    }
    if (!sha && commonDir) {
      try {
        const packed = readFileSync(resolve(commonDir, 'packed-refs'), 'utf8')
        for (const line of packed.split(/\r?\n/)) {
          if (!line || line.startsWith('#') || line.startsWith('^')) continue
          const sp = line.indexOf(' ')
          if (sp > 0 && line.slice(sp + 1).trim() === ref) {
            const candidate = line.slice(0, sp).trim()
            if (/^[0-9a-f]{7,40}$/i.test(candidate)) { sha = candidate.slice(0, 12); break }
          }
        }
      } catch { /* no packed-refs */ }
    }
    return { branch, gitSha: sha }
  }
  if (/^[0-9a-f]{7,40}$/i.test(head)) return { branch: 'HEAD', gitSha: head.slice(0, 12) }
  return { branch: '*', gitSha: null }
}

/**
 * Pure node:fs git & scope resolution (zero subprocesses, 60s cache, worktree-safe).
 * Preserves v2.3.0 main-checkout scope hashes byte-identically by hashing dirname(commonDir)
 * whenever basename(commonDir) === '.git'.
 */
export function gitContext(input, { fresh = false } = {}) {
  const cwd = typeof input === 'string' ? input : (input?.header?.cwd ?? input?.cwd)
  if (!cwd || !isAbsolutePath(cwd)) {
    const sid = typeof input === 'object' && input ? (input?.id ?? 'unknown') : 'unknown'
    return { scope: `session:${sid}`, legacyScopes: [], branch: '*', gitSha: null, repoRoot: null }
  }
  const cacheKey = normalizePath(cwd)
  const ts = Date.now()
  if (!fresh) {
    const cached = gitCache.get(cacheKey)
    if (cached && cached.expiresAt > ts) return cached.value
  }

  let canonical = cwd
  try { canonical = realpathSync.native(cwd) } catch { canonical = cwd }

  let dir = canonical
  let gitDir = null
  let commonDir = null
  let repoRoot = null
  for (;;) {
    const dotGit = resolve(dir, '.git')
    let st = null
    try { st = statSync(dotGit) } catch { st = null }
    if (st) {
      if (st.isDirectory()) {
        gitDir = dotGit
        commonDir = dotGit
        repoRoot = dir
      } else if (st.isFile()) {
        try {
          const text = readFileSync(dotGit, 'utf8')
          const match = text.match(/^\s*gitdir:\s*(.+?)\s*$/m)
          if (match) {
            let resolvedGitDir = resolve(dir, match[1])
            try { resolvedGitDir = realpathSync.native(resolvedGitDir) } catch { /* keep */ }
            gitDir = resolvedGitDir
            repoRoot = dir
            let resolvedCommon = resolvedGitDir
            try {
              const rel = readFileSync(resolve(resolvedGitDir, 'commondir'), 'utf8').trim()
              if (rel) resolvedCommon = resolve(resolvedGitDir, rel)
            } catch { /* no commondir */ }
            try { resolvedCommon = realpathSync.native(resolvedCommon) } catch { /* keep */ }
            commonDir = resolvedCommon
          }
        } catch { /* unreadable .git file */ }
      }
      break
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  let scope
  if (commonDir) {
    // CRITICAL: when basename(commonDir) === '.git', hash normalizePath(dirname(commonDir))
    // so main-checkout scope hashes remain byte-identical to v2.3.0.
    const target = basename(commonDir).toLowerCase() === '.git' ? dirname(commonDir) : commonDir
    scope = `project:${hash(normalizePath(target))}`
  } else {
    scope = `project:${hash(normalizePath(canonical))}`
  }

  const legacySet = new Set()
  const rawScope = `project:${hash(normalizePath(cwd))}`
  const canonScope = `project:${hash(normalizePath(canonical))}`
  if (rawScope !== scope) legacySet.add(rawScope)
  if (canonScope !== scope) legacySet.add(canonScope)

  const { branch, gitSha } = gitDir ? readGitHead(gitDir, commonDir) : { branch: '*', gitSha: null }
  const value = {
    scope,
    legacyScopes: [...legacySet],
    branch,
    gitSha,
    repoRoot,
  }
  if (gitCache.size >= GIT_CACHE_MAX) gitCache.clear()
  gitCache.set(cacheKey, { expiresAt: ts + GIT_CACHE_TTL_MS, value })
  return value
}

/** Project scope: one harness tree per project, unified across subdirs and git worktrees. */
export function projectScope(session) {
  return gitContext(session).scope
}

function isAbsolutePath(p) {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('/') || p.startsWith('\\\\')
}

function normalizePath(p) {
  const s = p.replaceAll('\\', '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? s.toLowerCase() : s
}

export const human = message => message?.source?.kind === 'user'

export function textBlocks(content) {
  if (!Array.isArray(content)) return ''
  return bounded(content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n'), 6000)
}

/** Structured failure with a machine-readable code. */
export const fail = (code, message = code) => Object.assign(new Error(message), { code })

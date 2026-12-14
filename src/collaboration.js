import { hash } from './util.js'

// Prompt text comes exclusively from this closed vocabulary, never from stored user text.
const styles = new Map([
  ['brief', ['length', '简短回答']],
  ['detailed', ['length', '展开说明']],
  ['conclusion', ['order', '先给结论，再讲依据']],
  ['evidence', ['order', '先列证据，再给结论']],
  ['options', ['approach', '列出可行选项与取舍']],
  ['recommend', ['approach', '给出一个明确建议并说明取舍']],
  ['ask_first', ['execution', '先确认再动手改动']],
  ['direct_act', ['execution', '直接执行改动并汇报结果']],
  ['plan_first', ['execution', '先给计划再动手']],
  ['lang_zh', ['language', '使用中文回答']],
  ['lang_en', ['language', 'Reply in English']],
  ['diff_only', ['output', '只展示差异或最小变更']],
  ['full_code', ['output', '需要时给出完整代码片段']],
])

export const COLLAB_STYLES = Object.freeze([...styles.keys()])

const roles = new Map([
  ['any', ''],
  ['review', '评审：区分证据、取舍和未知。'],
  ['build', '实现：报告实际改动与验证结果。'],
])

const roleOf = text => {
  const s = String(text ?? '')
  if (/评审|架构|比较方案|\b(?:review|architect(?:ure)?|compare(?:\s+options)?|audit|design\s+review)\b/i.test(s)) return 'review'
  if (/实现|改代码|修复|写测试|落地|\b(?:implement|build|fix|refactor|write\s+tests?|develop|patch)\b/i.test(s)) return 'build'
  return 'any'
}

const zhFeedback = new Map([
  ['太长了', 'brief'],
  ['太啰嗦了', 'brief'],
  ['太简略了', 'detailed'],
  ['细节不够', 'detailed'],
  ['请直接说结论', 'conclusion'],
  ['直接说结论', 'conclusion'],
  ['先给计划', 'plan_first'],
  ['先问我', 'ask_first'],
  ['只给diff', 'diff_only'],
  ['只看diff', 'diff_only'],
  ['用中文', 'lang_zh'],
  ['用英文', 'lang_en'],
])

const zhPhrases = new Map([
  ['brief', /^(?:简短(?:一点|点|回答)?|简单(?:一点|点)|一句话(?:回答)?|精简(?:一点|点|回答)?)$/],
  ['detailed', /^(?:详细(?:一点|点|说明|回答)?|展开(?:讲|说明)?)$/],
  ['conclusion', /^先给(?:我)?(?:最终)?(?:结论|建议)(?:再(?:讲|说|给)(?:依据|证据|数据))?$/],
  ['evidence', /^先(?:讲|列|给)证据(?:再给结论)?$/],
  ['options', /^列出(?:多个)?(?:选项|方案)$/],
  ['recommend', /^给(?:我)?一个明确建议$/],
  ['ask_first', /^(?:先(?:问我|确认|征求确认)(?:再(?:改|动手|执行))?|改前先确认)$/],
  ['direct_act', /^(?:直接(?:改|动手|执行|做)(?:不用先问)?|别先问直接做)$/],
  ['plan_first', /^(?:先(?:给|出|写)?计划(?:再(?:改|动手|执行))?|先规划再(?:改|动手|执行))$/],
  ['lang_zh', /^(?:(?:用|使用|改用)?中文(?:回答|回复)?)$/],
  ['lang_en', /^(?:(?:用|使用|改用)?(?:英文|英语)(?:回答|回复)?)$/],
  ['diff_only', /^(?:只(?:给|看|输出|展示)(?:diff|差异|改动)|仅(?:输出)?(?:diff|差异))$/i],
  ['full_code', /^(?:给(?:出)?完整代码|输出完整代码)$/],
])

const enFeedback = new Map([
  ['too long', 'brief'],
  ['too verbose', 'brief'],
  ['be brief', 'brief'],
  ['be concise', 'brief'],
  ['shorter please', 'brief'],
  ['too brief', 'detailed'],
  ['more detail', 'detailed'],
  ['more details', 'detailed'],
  ['be more detailed', 'detailed'],
  ['elaborate', 'detailed'],
  ['conclusion first', 'conclusion'],
  ['tldr first', 'conclusion'],
  ['tl;dr first', 'conclusion'],
  ['bottom line first', 'conclusion'],
  ['evidence first', 'evidence'],
  ['ask first', 'ask_first'],
  ['ask before editing', 'ask_first'],
  ['confirm before editing', 'ask_first'],
  ['just do it', 'direct_act'],
  ['act directly', 'direct_act'],
  ['edit directly', 'direct_act'],
  ['plan first', 'plan_first'],
  ['show plan first', 'plan_first'],
  ['diff only', 'diff_only'],
  ['only show diff', 'diff_only'],
  ['show diff only', 'diff_only'],
  ['reply in english', 'lang_en'],
  ['answer in english', 'lang_en'],
  ['use english', 'lang_en'],
  ['reply in chinese', 'lang_zh'],
  ['answer in chinese', 'lang_zh'],
  ['use chinese', 'lang_zh'],
])

const enPhrases = new Map([
  ['brief', /^(?:(?:be|being|keep\s+it|stay|give|write|answer|respond|reply)\s+)?(?:brief|concise|short|terse)(?:\s+(?:answers?|responses?|replies?))?$/],
  ['detailed', /^(?:(?:be|being|give|provide|write)\s+)?(?:detailed|thorough|in-depth|comprehensive)(?:\s+(?:answers?|explanations?|responses?))?$|^explain\s+in\s+detail$/],
  ['conclusion', /^(?:(?:give|put|state)\s+)?(?:the\s+)?(?:conclusion|recommendation|bottom\s+line|summary|tl;?dr)\s+first(?:\s+then\s+(?:evidence|details|reasoning))?$|^lead\s+with\s+(?:the\s+)?conclusion$/],
  ['evidence', /^(?:(?:give|put|list|show)\s+)?(?:the\s+)?evidence\s+first(?:\s+then\s+(?:the\s+)?conclusion)?$/],
  ['options', /^(?:list|show|give|present)\s+(?:multiple\s+|viable\s+)?(?:options|alternatives)(?:\s+and\s+trade-?offs)?$/],
  ['recommend', /^(?:give|make|provide)\s+(?:a\s+)?(?:clear\s+|single\s+)?recommendation(?:\s+with\s+trade-?offs)?$/],
  ['ask_first', /^(?:ask|confirm|check)(?:\s+with\s+me)?\s+(?:first|before\s+(?:editing|changing|acting|making\s+changes))$/],
  ['direct_act', /^(?:act|edit|implement|make\s+changes)\s+directly(?:\s+without\s+asking)?$|^just\s+(?:do\s+it|make\s+the\s+changes|edit\s+directly)$/],
  ['plan_first', /^(?:(?:show|give|present|make|write)\s+(?:a\s+)?)?plan\s+first(?:\s+before\s+(?:editing|acting|coding|implementing))?$|^propose\s+a\s+plan\s+first$/],
  ['lang_zh', /^(?:(?:reply|respond|answer|write|speak|use)\s+(?:in\s+)?)?chinese$/],
  ['lang_en', /^(?:(?:reply|respond|answer|write|speak|use)\s+(?:in\s+)?)?english$/],
  ['diff_only', /^(?:(?:show|output|return|give)\s+)?(?:only\s+(?:the\s+)?diffs?|diffs?\s+only|minimal\s+diffs?\s+only)$/],
  ['full_code', /^(?:(?:show|output|provide|give)\s+)?(?:full|complete)\s+code(?:\s+snippets?)?$/],
])

function matchEnglishPreference(raw) {
  const cleaned = raw.trim().replace(/[.!]+$/g, '').replace(/\s+/g, ' ').toLowerCase()
  if (!cleaned) return null
  const fb = enFeedback.get(cleaned)
  if (fb) return { range: 'turn', role: 'any', value: fb, revoke: false, feedback: true }

  let rest = cleaned
  let range = null
  const prefixMatch = /^(for\s+this\s+turn|this\s+turn|this\s+time|globally|across\s+all\s+projects|for\s+all\s+projects|in\s+all\s+projects|from\s+now\s+on|always|going\s+forward|in\s+this\s+project|for\s+this\s+project|in\s+this\s+repo|for\s+this\s+repo)(?:[\s,:]+|$)/i.exec(rest)
  if (!prefixMatch) return null
  const head = prefixMatch[1]
  rest = rest.slice(prefixMatch[0].length).trim()
  if (/^(?:for\s+this\s+turn|this\s+turn|this\s+time)$/.test(head)) range = 'turn'
  else if (/^(?:globally|across\s+all\s+projects|for\s+all\s+projects|in\s+all\s+projects)$/.test(head)) range = 'global'
  else range = 'project'

  // Optional secondary scope qualifier (e.g., "from now on in all projects ...").
  const scopeLead = /^(across\s+all\s+projects|for\s+all\s+projects|in\s+all\s+projects|globally|in\s+this\s+project|for\s+this\s+project|in\s+this\s+repo|for\s+this\s+repo)(?:[\s,:]+|$)/i.exec(rest)
  if (scopeLead) {
    if (/all\s+projects|globally/.test(scopeLead[1])) range = 'global'
    else if (range !== 'turn') range = 'project'
    rest = rest.slice(scopeLead[0].length).trim()
  }

  // Optional trailing scope qualifier (e.g., "always be concise across all projects").
  const scopeTrail = /[\s,]+(across\s+all\s+projects|for\s+all\s+projects|in\s+all\s+projects|globally|in\s+this\s+project|for\s+this\s+project|in\s+this\s+repo|for\s+this\s+repo)$/i.exec(rest)
  if (scopeTrail) {
    if (/all\s+projects|globally/.test(scopeTrail[1])) range = 'global'
    else if (range !== 'turn') range = 'project'
    rest = rest.slice(0, scopeTrail.index).trim()
  }

  let role = 'any'
  const roleLead = /^(?:(?:for|during|when|in)\s+)?((?:code\s+|architecture\s+)?(?:reviews?|reviewing)|(?:build(?:ing)?|implement(?:ation|ing)|coding|development))(?:[\s,:]+|$)/i.exec(rest)
  if (roleLead) {
    role = /review|architect/i.test(roleLead[1]) ? 'review' : 'build'
    rest = rest.slice(roleLead[0].length).trim()
  } else {
    const roleTrail = /[\s,]+(?:for|during|when|in)\s+((?:code\s+|architecture\s+)?(?:reviews?|reviewing)|(?:build(?:ing)?|implement(?:ation|ing)|coding|development))$/i.exec(rest)
    if (roleTrail) {
      role = /review|architect/i.test(roleTrail[1]) ? 'review' : 'build'
      rest = rest.slice(0, roleTrail.index).trim()
    }
  }

  // Strip benign filler "please" or "always" after scope/role.
  rest = rest.replace(/^(?:please|always)[\s,]+/i, '').trim()

  let revoke = false
  const revMatch = /^(?:stop|no\s+longer|don'?t|do\s+not|cancel|revoke)\s+(.+)$/i.exec(rest)
  if (revMatch) {
    revoke = true
    rest = revMatch[1].trim()
  }

  for (const [value, re] of enPhrases) {
    if (re.test(rest)) return { range, role, value, revoke }
  }
  return null
}

export function preferenceOf(text) {
  const raw = String(text ?? '').trim()
  // Anti-injection guard: reject questions, quoted/reported speech, newlines, or long paragraphs.
  if (!raw || raw.length > 140 || /[?？\r\n"“”‘’]/.test(raw)) return null
  if (/^[']/.test(raw) || /[']$/.test(raw)) return null

  const input = raw.replace(/[，、,。！!\s]/gu, '')
  const feedback = zhFeedback.get(input)
  if (feedback) return { range: 'turn', role: 'any', value: feedback, revoke: false, feedback: true }
  const m = /^(这次|本轮|以后|今后)(所有项目|跨项目|这个项目|本项目)?(?:(?:在|讨论)?(架构评审|架构|评审|实现|开发)(?:时)?)?(?:都)?(.+)$/.exec(input)
  if (m) {
    const revoke = /^(?:取消|不再|别再)(.+)$/.exec(m[4])
    const phrase = revoke?.[1] ?? m[4]
    for (const [value, re] of zhPhrases) {
      if (re.test(phrase)) {
        return {
          range: ['这次', '本轮'].includes(m[1]) ? 'turn' : /所有项目|跨项目/.test(m[2] ?? '') ? 'global' : 'project',
          role: m[3] ? roleOf(m[3] === '开发' ? '实现' : m[3]) : 'any',
          value,
          revoke: !!revoke,
        }
      }
    }
    return null
  }
  return matchEnglishPreference(raw)
}

export class Collaboration {
  constructor(store,profile) {
    this.store=store; this.db=store.db; this.profile=profile; this.sessions=new Map()
    this.db.exec(`CREATE TABLE IF NOT EXISTS collab_rule(
      profile TEXT, scope TEXT, role TEXT, dimension TEXT, value TEXT, active INTEGER, source TEXT, via TEXT, updated INTEGER,
      PRIMARY KEY(profile,scope,role,dimension));
      CREATE TABLE IF NOT EXISTS collab_signal(profile TEXT,scope TEXT,role TEXT,value TEXT,session_key TEXT,
        source TEXT, PRIMARY KEY(profile,scope,role,value,session_key));
      CREATE TABLE IF NOT EXISTS collab_event(profile TEXT,scope TEXT,role TEXT,dimension TEXT,value TEXT,action TEXT,source TEXT,at INTEGER,
        PRIMARY KEY(profile,scope,source,role,dimension));
      CREATE TABLE IF NOT EXISTS collab_basis(profile TEXT,scope TEXT,decision TEXT,observation TEXT,
        PRIMARY KEY(profile,scope,decision,observation));`)
  }
  session(sid,scope) {
    if(this.sessions.get(sid)?.scope!==scope) this.sessions.set(sid,{scope,role:'any',temp:new Map(),seen:new Set()})
    return this.sessions.get(sid)
  }
  end(sid) { this.sessions.delete(sid) }
  applyRule(scope,role,value,revoke,source,via) {
    const [dim]=styles.get(value); const at=this.store.now()
    return this.store.tx(()=>{
      const prior=this.db.prepare('SELECT value,active FROM collab_rule WHERE profile=? AND scope=? AND role=? AND dimension=?').get(this.profile,scope,role,dim)
      if(revoke && prior?.active && prior.value!==value) throw Error('当前规则不同；请用 /mem style 查看后撤销。')
      const event=this.db.prepare('INSERT OR IGNORE INTO collab_event VALUES(?,?,?,?,?,?,?,?)').run(this.profile,scope,role,dim,value,revoke?'revoke':'set',source,at)
      if(!event.changes) return
      if(via==='confirmed_pattern') this.db.prepare(`INSERT OR IGNORE INTO collab_basis SELECT profile,scope,?,source FROM collab_signal
        WHERE profile=? AND scope=? AND role=? AND value=?`).run(source,this.profile,scope,role,value)
      this.db.prepare('INSERT OR REPLACE INTO collab_rule VALUES(?,?,?,?,?,?,?,?,?)').run(this.profile,scope,role,dim,value,revoke?0:1,source,via,at)
      this.db.prepare('DELETE FROM collab_signal WHERE profile=? AND scope=? AND role=? AND value=?').run(this.profile,scope,role,value)
    })
  }
  observe(scope,sid,text,source) {
    const state=this.session(sid,scope), rule=preferenceOf(text)
    if(!rule){const task=roleOf(text); if(task!=='any')state.role=task;return false}
    if(state.seen.has(source))return true
    state.seen.add(source)
    if(rule.role!=='any')state.role=rule.role
    const dim=styles.get(rule.value)[0]
    if(rule.range==='turn') {
      const role=rule.role==='any'?state.role:rule.role
      state.temp.set(dim,{value:rule.value,source,role,active:!rule.revoke,via:'this_turn'})
      if(!rule.revoke)this.db.prepare('INSERT OR IGNORE INTO collab_signal VALUES(?,?,?,?,?,?)').run(this.profile,scope,role,rule.value,hash(sid),source)
    } else this.applyRule(rule.range==='global'?'*':scope,rule.role,rule.value,rule.revoke,source,'explicit')
    return true
  }
  suggestions(scope) {
    const rows=this.db.prepare(`SELECT s.role,s.value,count(*) independentSessions FROM collab_signal s
      WHERE profile=? AND scope=? AND NOT EXISTS (SELECT 1 FROM collab_rule r WHERE r.profile=s.profile AND r.scope=s.scope AND r.role=s.role AND r.value=s.value)
      GROUP BY role,value ORDER BY role,value`).all(this.profile,scope)
    return rows.filter(r=>r.independentSessions>=3 && !rows.some(other=>other.role===r.role && other.value!==r.value &&
      styles.get(other.value)[0]===styles.get(r.value)[0] && other.independentSessions>=r.independentSessions))
  }
  explain(scope,sid) {
    const state=this.session(sid,scope), effective=new Map()
    const saved=this.db.prepare(`SELECT scope,role,dimension,value,active,source,via,updated FROM collab_rule WHERE profile=? AND scope IN ('*',?) ORDER BY (scope='*') DESC,(role='any') DESC,role,dimension`).all(this.profile,scope)
    for(const r of saved)if(r.active && (r.role==='any'||r.role===state.role))effective.set(r.dimension,r)
    for(const [dim,r] of state.temp)if(r.role==='any'||r.role===state.role){if(r.active)effective.set(dim,r);else effective.delete(dim)}
    return {role:state.role, effective:[...effective.values()],saved}
  }
  render(scope,sid) {
    const {role,effective}=this.explain(scope,sid)
    const lines=[roles.get(role),...effective.map(r=>styles.get(r.value)[1])].filter(Boolean)
    return lines.length?'[协作方式，仅在本轮未另行要求时采用] '+lines.join('；')+'。证据不足就说明未知；不改变权限或预算。':''
  }
  command(scope,sid,args,source) {
    if(!args.length||args[0]==='show') return {...this.explain(scope,sid),suggested:this.suggestions(scope)}
    if(args[0]==='history')return this.db.prepare(`SELECT e.scope,e.role,e.dimension,e.value,e.action,e.source,e.at,
      (SELECT count(*) FROM collab_basis b WHERE b.profile=e.profile AND b.scope=e.scope AND b.decision=e.source) AS priorObservations
      FROM collab_event e WHERE profile=? AND scope IN ('*',?) ORDER BY at DESC,rowid DESC LIMIT 20`).all(this.profile,scope)
    const global=args[0]==='global'; if(global)args=args.slice(1)
    const [op,role,value]=args
    if(args.length!==3||!['set','accept','revoke'].includes(op)||!roles.has(role)||!styles.has(value))throw Error(`用法：/mem style set|accept|revoke any|review|build ${COLLAB_STYLES.join('|')}`)
    if(op==='accept'&&(global||!this.suggestions(scope).some(r=>r.role===role&&r.value===value)))throw Error('没有对应的已归纳候选')
    this.applyRule(global?'*':scope,role,value,op==='revoke',source,op==='accept'?'confirmed_pattern':'explicit')
    return this.explain(scope,sid)
  }
}

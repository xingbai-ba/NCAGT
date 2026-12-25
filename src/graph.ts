import { z } from 'zod'
import fixedPrompts from './role-prompts.json' with { type: 'json' }
z.config({ jitless: true })
export const roles = {
  command: '指挥',
  architecture: '架构设计',
  front: '前端',
  back: '后端',
  code: '通用编码',
  merge: '代码整合',
  test: '测试',
  review: '验收',
  pack: '文件整理',
  custom: '自定义',
}
export type Role = keyof typeof roles
export const defaultTimeout: Record<Role, number> = {
  command: 300,
  architecture: 900,
  front: 900,
  back: 900,
  code: 900,
  merge: 900,
  test: 600,
  review: 600,
  pack: 300,
  custom: 90,
}
// Version 1 used 90s for every role. Preserve explicit edits, including new 90s overrides.
export function upgradeTimeout<T extends { role: Role; timeout: number; timeoutVersion?: 2 }>(node: T) {
  return {
    ...node,
    timeout:
      node.timeoutVersion === undefined && node.timeout === 90
        ? defaultTimeout[node.role]
        : node.timeout,
    timeoutVersion: 2 as const,
  }
}
export function rolePrompt(role: Role, custom = '') {
  return role === 'custom' ? custom : fixedPrompts[role]
}
export const localProviders = ['CodexLocal', 'ClaudeLocal', 'AgLocal', 'DshLocal'] as const
export type LocalProvider = (typeof localProviders)[number]
export const clientNames = {
  CodexLocal: 'Codex',
  ClaudeLocal: 'Claude Desktop',
  AgLocal: 'Antigravity',
  DshLocal: 'DeepSeek Harness',
}
export const isLocal = (p: string): p is LocalProvider => localProviders.some((v) => v === p)
export const providers = [
  'Mock',
  'OpenAI',
  'Gemini',
  'DeepSeek',
  'Compat',
  'Ollama',
  ...localProviders,
] as const
export const tools = ['read', 'write', 'check'] as const
export const id = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/)
  .refine((x) => !(x in Object.prototype) && !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(x))
const label = z.string().trim().min(1).max(96)
const note = z.string().max(16000)
const access = z.array(z.enum(tools)).max(3)
export const agentSchema = z
  .object({
    id,
    name: label,
    provider: z.enum(providers),
    model: label,
    credential: z.string().regex(/^[A-Z][A-Z0-9_]{0,31}$/),
    system: note,
    temperature: z.number().min(0).max(2),
    tools: access,
  })
  .strict()
const point = z.object({ x: z.number(), y: z.number() })
const jobSchema = z
  .object({
    id,
    name: label,
    role: z.enum(Object.keys(roles) as [Role, ...Role[]]),
    position: point,
    agentId: z.union([id, z.literal('')]),
    task: note,
    prompt: note.default(''),
    destination: z
      .strictObject({ id: z.string().uuid(), path: z.string().min(1).max(32767) })
      .optional(),
    context: note,
    tools: access,
    timeout: z.int().min(1).max(900),
    timeoutVersion: z.literal(2).optional(),
    retries: z.int().min(0).max(5),
  })
  .strict()
  .refine((n) => !n.destination || n.role === 'pack', '只有文件整理节点可指定目标文件夹')
  .transform((n) => ({ ...upgradeTimeout(n), prompt: rolePrompt(n.role, n.prompt) }))
const linkSchema = z.object({ source: id, target: id }).strict()
const flowShape = z
  .object({
    id,
    name: label,
    nodes: z.array(jobSchema).max(100),
    edges: z.array(linkSchema).max(600),
    viewport: point.extend({ zoom: z.number().min(0.08).max(4) }),
    limit: z.int().min(0).max(10),
    demo: z.enum(['normal', 'once', 'always']),
    reworkVersion: z.literal(1).optional(),
  })
  .strict()
export const flowSchema = flowShape.transform((flow) =>
  flow.reworkVersion ? flow : addRepairLinks(flow),
)
export const stateSchema = z
  .object({
    agents: z.array(agentSchema).max(100),
    flows: z.array(flowSchema).min(1).max(80),
    active: id,
  })
  .strict()
export type Flow = z.infer<typeof flowShape>
export type State = z.infer<typeof stateSchema>
export type Agent = z.infer<typeof agentSchema>
export type Job = z.infer<typeof jobSchema>
export type Link = z.infer<typeof linkSchema>
export const edgeKey = (e: Link) => e.source + '>' + e.target
export const uid = () => 'n' + crypto.randomUUID().slice(0, 12)
export function empty(name = '新工作流'): Flow {
  return {
    id: uid(),
    name,
    nodes: [],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
    limit: 3,
    demo: 'normal',
  }
}
export function makeJob(role: Role, agentId: string, x: number, y: number): Job {
  return {
    id: uid(),
    role,
    name: roles[role],
    agentId,
    position: { x, y },
    task: '',
    prompt: rolePrompt(role),
    context: '',
    timeout: defaultTimeout[role],
    timeoutVersion: 2,
    retries: 1,
    tools:
      role === 'command' || role === 'review'
        ? ['read']
        : role === 'test'
          ? ['read', 'check']
          : ['read', 'write'],
  }
}
export const development = (role: Role) => ['front', 'back', 'code'].includes(role)
// Direct command-to-developer links alongside an architect are repair routes only.
export function isRepairLink(f: Pick<Flow, 'nodes'>, e: Link) {
  return (
    f.nodes.some((n) => n.role === 'architecture') &&
    f.nodes.some((n) => n.id === e.source && n.role === 'command') &&
    f.nodes.some((n) => n.id === e.target && development(n.role))
  )
}
export function addRepairLinks(f: Flow): Flow {
  const lead = f.nodes.find((n) => n.role === 'command'),
    architect = f.nodes.find((n) => n.role === 'architecture')
  if (!lead || !architect) return f
  const edges = [...f.edges]
  for (const e of f.edges)
    if (e.source === architect.id && !edges.some((x) => x.source === lead.id && x.target === e.target))
      edges.push({ source: lead.id, target: e.target })
  return { ...f, edges, reworkVersion: 1 }
}
// Insert before existing parallel branches as a single undoable canvas change.
export function insertArchitecture(flow: Flow, node: Job): Flow {
  const lead = flow.nodes.find((n) => n.role === 'command')
  const nodes = [...flow.nodes, node]
  if (!lead || node.role !== 'architecture') return { ...flow, nodes }
  const targets = new Set(flow.nodes.filter((n) => development(n.role)).map((n) => n.id))
  const edges = flow.edges.map((e) =>
    e.source === lead.id && targets.has(e.target) ? { source: node.id, target: e.target } : e,
  )
  return addRepairLinks({ ...flow, nodes, edges: [{ source: lead.id, target: node.id }, ...edges] })
}
export function walk(start: string, edges: Link[], reverse = false) {
  const seen = new Set([start])
  for (const at of seen)
    for (const { source, target } of edges)
      if ((reverse ? target : source) === at) seen.add(reverse ? source : target)
  return seen
}
// The two endpoint roles unambiguously identify a feedback link, including on JSON import.
export function isReviewReturn(f: Pick<Flow, 'nodes'>, e: Link) {
  return (
    f.nodes.some((n) => n.id === e.source && n.role === 'review') &&
    f.nodes.some((n) => n.id === e.target && n.role === 'command')
  )
}
export const reviewTarget = (role: Role) => development(role) || role === 'merge'
export function isReviewDispatch(f: Pick<Flow, 'nodes'>, e: Link) {
  return (
    f.nodes.some((n) => n.id === e.source && n.role === 'review') &&
    f.nodes.some((n) => n.id === e.target && reviewTarget(n.role))
  )
}
export function setReviewDispatch(f: Flow, enabled: boolean): Link[] {
  const review = f.nodes.find((n) => n.role === 'review')
  const edges = f.edges.filter((e) => !isReviewDispatch(f, e))
  if (enabled && review)
    for (const job of f.nodes.filter((n) => reviewTarget(n.role)))
      edges.push({ source: review.id, target: job.id })
  return edges
}
export function forwardEdges(f: Pick<Flow, 'nodes' | 'edges'>) {
  return f.edges.filter((e) => !isReviewReturn(f, e) && !isRepairLink(f, e) && !isReviewDispatch(f, e))
}
// Apply only to previously saved drafts or snapshots, never to a new connection.
export function migrateReturn(f: Flow): Flow {
  const command = f.nodes.find((n) => n.role === 'command'),
    review = f.nodes.find((n) => n.role === 'review')
  if (!command || !review) return f
  const legacy = (e: Link) =>
    e.target === command.id && f.nodes.some((n) => n.id === e.source && n.role === 'test')
  if (!f.edges.some(legacy)) return f
  let linked = f.edges.some((e) => isReviewReturn(f, e))
  const edges: Link[] = []
  for (const e of f.edges) {
    if (!legacy(e)) edges.push(e)
    else if (!linked) {
      edges.push({ source: review.id, target: command.id })
      linked = true
    }
  }
  return { ...f, edges }
}
export function structural(f: Flow) {
  const forward = forwardEdges(f)
  const nodes = new Map(f.nodes.map((n) => [n.id, n]))
  if (new Set(f.nodes.map((n) => n.id.toLowerCase())).size !== f.nodes.length) return '节点 ID 重复'
  for (const r of ['command', 'architecture', 'review', 'pack'])
    if (f.nodes.filter((n) => n.role === r).length > 1) return '只允许一个' + roles[r as Role] + '节点'
  const architect = f.nodes.find((n) => n.role === 'architecture')
  const used = new Set()
  for (const e of f.edges) {
    const a = nodes.get(e.source),
      b = nodes.get(e.target)
    if (!a || !b) return '连线引用不存在的节点 ' + edgeKey(e)
    const pair = a.name + ' → ' + b.name + '：'
    if (a === b) return pair + '不能自环'
    if (used.has(edgeKey(e))) return pair + '重复连线'
    used.add(edgeKey(e))
    if (a.role === 'review' && (b.role === 'command' || reviewTarget(b.role))) continue
    if (b.role === 'command') return pair + '只有验收节点可以退回指挥'
    if (a.role === 'pack') return pair + '整理不能输出'
    if (b.role === 'architecture' && a.role !== 'command') return pair + '架构设计只接收指挥任务'
    if (a.role === 'architecture' && !development(b.role))
      return pair + '架构设计只向前端、后端、通用编码分发基线'
    if (architect && development(b.role) && a !== architect && a.role !== 'command')
      return pair + '开发节点须从架构设计接收统一基线'
    if ((b.role === 'pack') !== (a.role === 'review'))
      return pair + '验收仅可交付整理或退回指挥，交付不得绕过验收'
  }
  for (const e of forward) {
    if (walk(e.target, forward).has(e.source))
      return (
        nodes.get(e.source)!.name + ' → ' + nodes.get(e.target)!.name + '：会形成回路，禁止反向回复'
      )
  }
  return ''
}
export function issues(f: Flow, agents: Agent[]) {
  const err = structural(f)
  if (err) return [err]
  const problems: string[] = []
  const key = (role: Role) => {
    const n = f.nodes.find((n) => n.role === role)
    if (!n) problems.push('缺少' + roles[role] + '节点')
    return n?.id || ''
  }
  const start = key('command'),
    end = key('pack')
  key('review')
  if (!f.nodes.some((n) => !['command', 'review', 'pack'].includes(n.role)))
    problems.push('至少添加一个工作岗位')
  const forward = forwardEdges(f)
  const architect = f.nodes.find((n) => n.role === 'architecture')
  if (architect)
    for (const n of f.nodes.filter((n) => development(n.role))) {
      if (!forward.some((e) => e.source === architect.id && e.target === n.id))
        problems.push(n.name + ' 首轮必须由架构设计下发基线')
    }
  const from = walk(start, forward),
    to = walk(end, forward, true)
  for (const n of f.nodes) {
    const a = agents.find((a) => a.id === n.agentId)
    if (!a) problems.push(n.name + ' 未绑定 Agent')
    else {
      const permissions = n.tools.filter((t) => a.tools.includes(t))
      if (
        (['architecture', 'review', 'pack'].includes(n.role) ||
          (development(n.role) && f.nodes.some((x) => x.role === 'architecture'))) &&
        !permissions.includes('read')
      )
        problems.push(n.name + ' 需要读取权限')
      if (['architecture', 'pack'].includes(n.role) && !permissions.includes('write'))
        problems.push(n.name + ' 需要写入权限')
    }
    if (!from.has(n.id) || !to.has(n.id)) problems.push(n.name + ' 未接通指挥至交付路径')
  }
  return problems
}
export const demoGoal = '做一个能添加、完成、删除待办事项并持久化的网页'

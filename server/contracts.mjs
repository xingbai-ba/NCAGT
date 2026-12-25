import { z } from 'zod'
import { id, edgeKey, walk, stateSchema, structural, issues } from '../src/graph.ts'
import { detectDependencyCycles } from '../group-chat-storage.mjs'
import { noSecrets } from './models.mjs'
import { projectFile } from './files.mjs'
const str = z.string().max(16000),
  required = str.trim().min(1)
const work = z.strictObject({
  completed: required,
  writes: z.array(z.strictObject({ name: required, content: z.string().max(500000) })).max(80),
  tests: str,
  issues: str,
  next: str,
})
const architecture = work.extend({
  document: required,
  assignments: z
    .array(
      z.strictObject({
        id,
        paths: z.array(required).min(1).max(100),
        guidance: required,
      }),
    )
    .min(1)
    .max(100),
})
const pathKey = (path) => path.normalize('NFC').toLowerCase()
function covers(scope, name) {
  return scope.endsWith('/') ? name.startsWith(scope) : scope === name
}
function validateAssignments(result, c) {
  projectFile(result.document)
  const doc =
    result.writes.find((f) => f.name === result.document) ||
    c.files.find((f) => f.name === result.document)
  check(
    doc?.content?.trim() && Buffer.byteLength(doc.content) <= 96000,
    '请提供可读的架构文档，单文件不超过 96 KB',
  )
  const pending = new Set(c.branches.map((n) => n.id))
  const scopes = []
  for (const a of result.assignments) {
    check(pending.delete(a.id), '架构分工重复或包含未启用节点 ' + a.id)
    for (const path of a.paths) {
      projectFile(path.replace(/\/$/, ''))
      const key = pathKey(path)
      check(!covers(key, pathKey(result.document)), '架构文档必须只读，请缩小分支可写范围')
      const root = key.replace(/\/$/, '')
      check(
        !scopes.some(
          (s) =>
            s.owner !== a.id &&
            (root === s.root || root.startsWith(s.root + '/') || s.root.startsWith(root + '/')),
        ),
        '分支可写路径冲突：' + path,
      )
      scopes.push({ root, owner: a.id })
    }
  }
  check(!pending.size, '架构分工缺少已启用分支 ' + [...pending].join('、'))
}
const assignments = z.array(z.strictObject({ id, task: required, expected: required }))
const schemas = {
  architecture: z.union([architecture, z.strictObject({ blocked: required })]),
  command: z.strictObject({
    goal: required,
    criteria: required,
    edges: z.array(required),
    tasks: assignments,
  }),
  review: z.strictObject({
    approved: z.boolean(),
    issues: z.array(required),
    evidence: required,
    affected: z.array(id),
    repairs: assignments.optional(),
    changes: str,
  }),
  pack: z.strictObject({ summary: required, readme: required }),
}
export function check(cond, msg) {
  if (!cond) throw Error(msg)
}
export function parse(schema, v) {
  const result = schema.safeParse(noSecrets(v))
  if (!result.success)
    throw Error(
      '格式错误：' +
        result.error.issues
          .map((e) => e.path.join('.') + ' ' + e.code)
          .slice(0, 5)
          .join('，'),
    )
  return result.data
}
export function validateState(v) {
  const state = parse(stateSchema, v)
  for (const group of [state.agents, state.flows])
    check(new Set(group.map((a) => a.id)).size === group.length, '重复 ID')
  check(
    state.flows.some((f) => f.id === state.active),
    '未找到当前工作流',
  )
  for (const f of state.flows) {
    const msg = structural(f)
    check(!msg, msg)
  }
  return state
}
export function order(nodes, edges) {
  const result = detectDependencyCycles(
    nodes.map((n) => ({
      taskId: n.id,
      dependsOn: edges.filter((e) => e.target === n.id).map((e) => e.source),
    })),
  )
  check(!result.hasCycle, '连线成环')
  return result.order
}
export function checkAssignedPaths(baseline, files) {
  for (const file of files) {
    projectFile(file.name)
    check(
      baseline.paths.some((p) => covers(pathKey(p), pathKey(file.name))),
      '超出架构分配的可写路径：' + file.name,
    )
  }
}
export function validateOutput(role, raw, c, agents) {
  // A revision only edits the tasks named by acceptance. Keep the full verified DAG
  // so every unchanged branch remains present at integration and delivery.
  if (role === 'command' && c.report && c.previousPlan) {
    const previous = c.previousPlan
    const affected = new Set(c.report.affected)
    const partial = Object.hasOwn(raw ?? {}, 'repairs')
    const tasks = partial
      ? parse(z.strictObject({ repairs: schemas.command.shape.tasks }), raw).repairs
      : parse(schemas.command, raw).tasks.filter((t) => affected.has(t.id))
    const updates = new Map(tasks.map((t) => [t.id, t]))
    check(
      updates.size === tasks.length &&
        updates.size === affected.size &&
        [...affected].every((id) => updates.has(id) && previous.tasks.some((t) => t.id === id)),
      '返工任务必须逐一对应验收报告中的责任岗位',
    )
    raw = {
      ...previous,
      edges: previous.edges.map(edgeKey),
      tasks: previous.tasks.map((t) => updates.get(t.id) ?? t),
    }
  }
  const r = parse(schemas[role] || work, raw)
  if (role === 'architecture') {
    if ('blocked' in r)
      throw Object.assign(Error('架构阻塞：' + r.blocked.slice(0, 500)), {
        retryable: false,
        code: 'ARCH_BLOCKED',
      })
    validateAssignments(r, c)
  }
  if (c.baseline && r.writes) checkAssignedPaths(c.baseline, r.writes)
  if (role === 'command') {
    const graph = c.graph
    const edges = r.edges.map((k) => {
      const e = graph.edges.find((e) => edgeKey(e) === k)
      check(e, '指挥选择了未授权连线 ' + k)
      return e
    })
    const enabled = walk(c.id, edges)
    const nodes = graph.nodes.filter((n) => enabled.has(n.id))
    check(
      edges.every((e) => enabled.has(e.source)),
      '存在与指挥断开的边',
    )
    const errors = issues({ nodes, edges }, agents)
    check(!errors.length, errors.join('；'))
    const targets = new Set(r.tasks.map((t) => t.id))
    check(
      !targets.has(c.id) &&
        targets.size === r.tasks.length &&
        targets.size === enabled.size - 1 &&
        r.tasks.every((t) => enabled.has(t.id)),
      '指挥分配了未连接岗位、重复任务或遗漏任务',
    )
    check(!c.report || c.report.affected.every((x) => targets.has(x)), '返工计划遗漏受影响节点')
    return { ...r, edges }
  }
  if (role === 'review') {
    if (r.approved)
      check(
        !r.issues.length && !r.affected.length && !r.repairs?.length && !c.syntaxFailures?.length,
        '验收结论矛盾或仍有未解决的语法错误',
      )
    else
      check(
        r.issues.length &&
          r.changes.trim() &&
          r.affected.length &&
          new Set(r.affected).size === r.affected.length &&
          r.affected.every((id) => c.team.some((n) => n.id === id)),
        '返工缺少问题、修改要求或受影响岗位无效',
      )
    if (!r.approved && r.affected.every((id) => c.directTargets?.includes(id))) {
      // One recipient can safely receive the complete change request. Multiple
      // recipients each need their own instructions and regression criteria.
      if (r.affected.length === 1 && !r.repairs?.length)
        r.repairs = [{ id: r.affected[0], task: r.changes, expected: c.criteria || '按原验收标准复测' }]
      check(
        r.repairs?.length === r.affected.length &&
          r.affected.every((id) => r.repairs.some((t) => t.id === id)),
        '验收直派需要为每个责任岗位分别提供一项修复任务和回归标准',
      )
    } else check(!r.repairs?.length, '非直派任务不能指定直派清单')
  }
  return r
}

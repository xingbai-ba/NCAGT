import { check, validateOutput } from './contracts.mjs'
import { hash, projectFile } from './files.mjs'
import { edgeKey, walk, migrateReturn } from '../src/graph.ts'
import { isDeepStrictEqual } from 'node:util'

// Only reuse server-owned successes upstream of a failed review. Never take a verdict from the browser.
export async function reviewRecovery(disk, run, state, requested) {
  const first = run.rounds[0]
  const flow = structuredClone(migrateReturn(run.flow))
  const review = flow.nodes.find((n) => n.role === 'review')
  check(
    run.status === '失败' &&
      run.rounds.length === 1 &&
      first.plan &&
      !first.report &&
      review &&
      first.nodes[review.id]?.status === '失败',
    '当前记录没有可继续的首轮验收',
  )
  const current = state.flows
    .find((f) => f.id === flow.id)
    ?.nodes.find((n) => n.id === review.id && n.role === 'review')
  const selected = state.agents.find((a) => a.id === current?.agentId)
  check(selected && isDeepStrictEqual(selected, requested), '验收 Agent 已变更，请等画布保存后再试')
  const others = flow.nodes.filter((n) => n !== review)
  const agents = run.agents.filter((a) => others.some((n) => n.agentId === a.id))
  const same = agents.find((a) => a.id === selected.id)
  check(
    !same || isDeepStrictEqual(same, selected),
    '此 Agent 在原流程中使用了不同配置，请另选验收 Agent',
  )
  if (!same) agents.push(selected)
  review.agentId = selected.id
  const command = others.find((n) => n.role === 'command')
  const plan = first.plan
  const enabled = walk(command.id, plan.edges)
  const verified = new Map()
  const checked = new Set()
  for (const job of others) {
    if (!enabled.has(job.id) || job.role === 'pack' || job.role === 'command') continue
    const s = first.nodes[job.id]
    check(s?.status === '已完成' && s.handoff && Array.isArray(s.files), job.name + ' 没有完整交接结果')
    for (const file of s.files) {
      const key = file.ref + ':' + file.version
      if (checked.has(key)) continue
      await disk.verify(file)
      checked.add(key)
    }
    verified.set(job.id, {
      status: '已完成',
      recovered: true,
      files: s.files,
      handoff: s.handoff,
      syntaxFailures: s.syntaxFailures,
    })
  }
  const answers = new Map([[command.id, { ...plan, edges: plan.edges.map(edgeKey) }]])
  return {
    state: { active: flow.id, flows: [flow], agents },
    recovery: { source: run.id, answers, verified },
  }
}

// Only local, verified first-round outputs can seed a fresh run. Never import a
// verdict, a downstream result, an arbitrary browser path or a client-supplied plan.
export async function loadRecovery(disk, run) {
  const base = run.id + '/recovery'
  const data = await disk.json(base + '/index.json')
  if (!data) return
  const first = run.rounds[0],
    plan = first?.plan
  check(
    plan && data.source === run.id && data.planVersion === hash(JSON.stringify(plan)),
    '计划与恢复记录不一致',
  )
  const command = run.flow.nodes.find((n) => n.role === 'command')
  check(first.nodes[command.id].status === '已完成', '指挥未完成')
  const answers = new Map([[command.id, { ...plan, edges: plan.edges.map(edgeKey) }]])
  const seen = new Set()
  for (const worker of data.workers) {
    const node = run.flow.nodes.find((n) => n.id === worker.nodeId)
    check(
      node && ['front', 'back', 'code'].includes(node.role) && !answers.has(node.id),
      '不可恢复该岗位',
    )
    const parents = plan.edges.filter((e) => e.target === node.id)
    check(
      parents.length === 1 && parents[0].source === command.id,
      '仅支持恢复直接接收指挥任务的编码节点',
    )
    check(
      first.nodes[node.id].sessions?.some((s) => s.sessionId === worker.sessionId),
      '会话与恢复记录不一致',
    )
    const writes = []
    for (const f of worker.files) {
      check(
        f.ref === base + '/draft/' + projectFile(f.name) && !seen.has(f.name.toLowerCase()),
        '恢复文件路径或名称异常',
      )
      seen.add(f.name.toLowerCase())
      writes.push({ name: f.name, content: (await disk.verify(f)).toString('utf8') })
    }
    answers.set(node.id, validateOutput(node.role, { ...worker.summary, writes }, {}, run.agents))
  }
  check(seen.size > 0, '没有可复用的文件')
  return { source: run.id, count: seen.size, answers }
}

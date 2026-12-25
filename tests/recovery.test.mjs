import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { Disk, hash } from '../server/files.mjs'
import { loadRecovery } from '../server/recovery.mjs'
import { parseModelJSON } from '../server/model-json.mjs'
import { quotaError } from '../server/quota.mjs'
import { Scheduler } from '../server/engine.mjs'
import { local } from '../server/main.mjs'
import { mock } from '../server/demo.mjs'
import { flowSchema, edgeKey, forwardEdges } from '../src/graph.ts'
import todo from '../examples/todo-legacy.json' with { type: 'json' }

test('只恢复 JSON 字符串中未转义的换行和制表符，保留原有转义并拒绝损坏结构', () => {
  const content = 'q'.repeat(150000) + ' "escaped" \\n \\\\ \r\nline\nnext\tend'
  const serialized = JSON.stringify({ content })
  assert.deepEqual(parseModelJSON(serialized), { content })
  const broken = serialized.replace('\\r\\nline\\nnext\\tend', '\r\nline\nnext\tend')
  assert.deepEqual(parseModelJSON('\x60\x60\x60json\n' + broken + '\n\x60\x60\x60'), { content })
  for (const bad of [
    '{"a":"b\nc"',
    '{"a":"b\nc",}',
    '{"a":"\\x"}',
    '{"a":1} {"b":2}',
    '{"a":"b\u0000c"}',
  ])
    assert.throws(() => parseModelJSON(bad))
  assert.equal(
    quotaError('HTTP 400: User location is not supported for the API use.').code,
    'MODEL_REGION',
  )
  assert.equal(quotaError('HTTP 400: Invalid syntax'), undefined)
})
test('首轮恢复校验版本、会话和上游，不跳过整合测试验收，生成独立交付', async (t) => {
  await fs.mkdir('.work', { recursive: true })
  const root = await fs.mkdtemp('.work/recover-test-')
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const disk = new Disk(root),
    flow = flowSchema.parse(todo)
  flow.demo = 'normal'
  const plan = {
    goal: 'test',
    criteria: 'verify',
    edges: forwardEdges(flow),
    tasks: flow.nodes
      .filter((n) => n.role !== 'command')
      .map((n) => ({ id: n.id, task: 'task', expected: 'result' })),
  }
  const r = {
    id: 'source',
    flow,
    agents: [local],
    rounds: [{ plan, nodes: { command: { status: '已完成' } } }],
  }
  const data = { source: r.id, workers: [], planVersion: hash(JSON.stringify(plan)) }
  for (const id of ['front', 'back']) {
    r.rounds[0].nodes[id] = { sessions: [{ sessionId: id }] }
    const { writes, ...summary } = await mock({ id, role: id, team: flow.nodes, files: [], demo: 'normal' })
    const files = []
    for (const f of writes) files.push(await disk.write('source/recovery/draft', f.name, f.content))
    data.workers.push({ nodeId: id, sessionId: id, files, summary })
  }
  await disk.save('source/recovery/index.json', data)
  const recovery = await loadRecovery(disk, r)
  const called = []
  const engine = new Scheduler(disk, async (ctx, { signal }) => {
    called.push(ctx.role)
    return mock(ctx, signal)
  })
  const run = await engine.start(
    { flows: [flow], agents: [local], active: flow.id },
    { files: [], requestId: crypto.randomUUID(), requirement: 'test' },
    recovery,
  )
  await engine.active.get(run.id).done
  assert.equal(run.status, '已交付', run.error)
  assert.deepEqual(called, ['merge', 'test', 'review', 'pack'])
  assert.ok(run.output.every((f) => f.ref.startsWith(run.id + '/output/')))
  assert.equal(run.recoveredFrom, r.id)
  data.workers[0].sessionId = 'other'
  await disk.save('source/recovery/index.json', data)
  await assert.rejects(loadRecovery(disk, r), /会话/)
  data.workers[0].sessionId = 'front'
  data.workers[0].files[0].version = 'bad'
  await disk.save('source/recovery/index.json', data)
  await assert.rejects(loadRecovery(disk, r), /文件版本/)
})



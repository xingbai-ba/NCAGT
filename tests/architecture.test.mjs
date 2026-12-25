import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { Disk } from '../server/files.mjs'
import { Scheduler } from '../server/engine.mjs'
import { validateOutput } from '../server/contracts.mjs'
import { mock } from '../server/demo.mjs'
import { local } from '../server/main.mjs'
import {
  flowSchema,
  makeJob,
  insertArchitecture,
  structural,
  forwardEdges,
  isRepairLink,
  isReviewDispatch,
  setReviewDispatch,
  isReviewReturn,
  issues,
  edgeKey,
} from '../src/graph.ts'
import todo from '../examples/todo.json' with { type: 'json' }
import old from '../examples/todo-legacy.json' with { type: 'json' }

async function scenario(t, edit = () => {}, requirement = '示例需求 123', configure = () => {}) {
  const dir = await fs.mkdtemp('.work/arch-')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const flow = flowSchema.parse(todo),
    disk = new Disk(dir)
  configure(flow)
  const calls = []
  const engine = new Scheduler(disk, async (c, { signal }) => {
    calls.push(c)
    const output = await mock(c, signal)
    edit(c, output)
    return output
  })
  const run = await engine.start(
    { flows: [flow], active: flow.id, agents: [local] },
    {
      requestId: crypto.randomUUID(),
      requirement,
      files: [{ name: 'existing.md', content: 'old' }],
    },
  )
  await engine.active.get(run.id).done
  return { run, calls, disk }
}
test('插入架构节点自动改线，拒绝绕过基线和第二个架构节点，可保留旧工作流', () => {
  const legacy = flowSchema.parse(old)
  assert.equal(structural(legacy), '')
  const arch = makeJob('architecture', 'local', 10, 20)
  const f = insertArchitecture(legacy, arch)
  assert.equal(structural(f), '')
  assert.equal(f.edges.filter((e) => e.source === arch.id).length, 2)
  assert.ok(f.edges.some((e) => e.source === 'review' && e.target === 'command'))
  assert.equal(f.edges.filter((e) => isRepairLink(f, e)).length, 2)
  assert.ok(!forwardEdges(f).some((e) => e.source === 'command' && e.target === 'front'))
  assert.ok(
    issues({ ...f, edges: f.edges.filter((e) => e.source !== arch.id || e.target !== 'front') }, [
      local,
    ]).some((s) => s.includes('基线')),
  )
  assert.match(
    structural({ ...f, nodes: [...f.nodes, makeJob('architecture', 'local', 40, 20)] }),
    /只允许一个/,
  )
  assert.equal(legacy.nodes.length, 7)
})
test('架构文档和分工表必须完整、范围互斥、锁定只读文档', () => {
  const c = { branches: [{ id: 'a' }, { id: 'b' }], files: [] }
  const plan = {
    completed: 'ok',
    tests: '',
    issues: '',
    next: '',
    document: 'docs/architecture.md',
    writes: [{ name: 'docs/architecture.md', content: 'v1' }],
    assignments: [
      { id: 'a', paths: ['frontend/'], guidance: 'A' },
      { id: 'b', paths: ['backend/'], guidance: 'B' },
    ],
  }
  const validate = (o) => validateOutput('architecture', o, c, [])
  assert.doesNotThrow(() => validate(plan))
  for (const path of [
    'Frontend/src/',
    'frontend/a.ts',
    'docs/',
    '../x/',
    '*',
    'frontend',
    '/',
    'backend//',
  ]) {
    const bad = structuredClone(plan)
    bad.assignments[1].paths = [path]
    assert.throws(() => validate(bad), path)
  }
  assert.throws(() => validate({ ...plan, writes: [] }), /架构文档/)
  assert.throws(() => validate({ ...plan, assignments: plan.assignments.slice(1) }), /缺少/)
  assert.throws(() => validate({ blocked: '缺少必要接口' }), /架构阻塞/)
})
test('三分支获得同版文档和独立授权，局部返工复用架构与未受影响分支', async (t) => {
  const { run: r, calls, disk } = await scenario(t)
  assert.equal(r.status, '已交付', r.error)
  const [a, b] = r.rounds
  const arch = calls.filter((c) => c.role === 'architecture')
  assert.equal(arch.length, 1)
  assert.equal(arch[0].requirement, r.requirement)
  assert.equal(arch[0].branches.length, 3)
  const files = a.nodes.architecture.handoff.baseline
  const branches = calls.filter((c) => ['code', 'front', 'back'].includes(c.role) && c.round === 1)
  assert.equal(branches.length, 3)
  for (const c of branches) {
    assert.equal(c.baseline.version, files.version)
    assert.equal(c.baseline.id, c.id)
    assert.equal(c.upstream[0].baseline.assignments, undefined)
    assert.ok(c.files.some((f) => f.name === files.document && f.content.includes('清单接口')))
    assert.ok(c.files.some((f) => f.name === 'existing.md'))
    assert.ok(!c.requirement)
    assert.ok(a.nodes[c.id].start >= a.nodes.architecture.end)
  }
  assert.ok(
    Math.max(...branches.map((c) => a.nodes[c.id].start)) <
      Math.min(...branches.map((c) => a.nodes[c.id].end)),
  )
  assert.deepEqual(b.direct, [{ source: 'command', target: 'front' }])
  assert.deepEqual(b.repairs, ['front'])
  assert.equal(calls.find((c) => c.role === 'front' && c.round === 2).upstream[0].id, 'command')
  assert.equal(b.nodes.architecture.reused, 1)
  assert.equal(b.nodes.code.reused, 1)
  assert.equal(b.nodes.back.reused, 1)
  assert.equal(calls.find((c) => c.role === 'front' && c.round === 2).baseline.version, files.version)
  assert.equal(r.output.filter((f) => f.name === files.document).length, 1)
  assert.equal((await disk.json(r.id + '/round-1/architecture/baseline.json')).version, files.version)
})
test('架构变更后下游重新接收新版基线，未选分支不分发', async (t) => {
  const { run: r, calls } = await scenario(
    t,
    (ctx, out) => {
      if (ctx.role === 'review' && ctx.round === 1) out.affected.push('architecture')
      if (ctx.role === 'architecture' && ctx.round === 2) out.writes[0].content += '\n版本2'
    },
    '仅修改页面样式',
  )
  assert.equal(r.status, '已交付', r.error)
  assert.ok(!calls.some((c) => c.role === 'back'))
  const architects = calls.filter((c) => c.role === 'architecture')
  assert.equal(architects.length, 2)
  assert.equal(architects[0].branches.length, 2)
  assert.ok(architects[1].report.affected.includes('architecture'))
  const cores = calls.filter((c) => c.role === 'code')
  assert.equal(cores.length, 1)
  assert.equal(r.rounds[1].nodes.code.reused, 1)
  assert.equal(
    r.rounds[1].nodes.code.handoff.baselineVersion,
    r.rounds[1].nodes.architecture.handoff.baseline.version,
  )
  assert.notEqual(cores[0].baseline.version, r.rounds[1].nodes.code.handoff.baselineVersion)
  assert.deepEqual(r.rounds[1].direct, [])
  assert.equal(r.output.filter((f) => f.name === 'docs/architecture.md').length, 1)
})
test('直派线只用于返工，旧画布自动补线，手工断开可保存，指挥不能绕过首轮架构', async () => {
  const flow = flowSchema.parse(todo)
  const targets = flow.edges.filter((e) => isRepairLink(flow, e))
  assert.equal(targets.length, 3)
  const changed = flowSchema.parse({ ...flow, edges: flow.edges.filter((e) => e !== targets[0]) })
  assert.equal(changed.edges.filter((e) => isRepairLink(changed, e)).length, 2)
  const graph = { nodes: flow.nodes, edges: forwardEdges(flow) }
  const ctx = { id: 'command', role: 'command', graph }
  const plan = await mock(ctx)
  assert.throws(
    () =>
      validateOutput('command', { ...plan, edges: [...plan.edges, edgeKey(targets[0])] }, ctx, [local]),
    /未授权/,
  )
  const previousPlan = validateOutput('command', plan, ctx, [local])
  const rev = { ...ctx, previousPlan, report: { affected: ['back'] } }
  assert.throws(
    () =>
      validateOutput('command', { repairs: [plan.tasks.find((t) => t.id === 'front')] }, rev, [local]),
    /责任岗位/,
  )
  const revised = validateOutput(
    'command',
    { ...plan, goal: '措辞变化', tasks: plan.tasks.map((t) => ({ ...t, task: '改写' })) },
    rev,
    [local],
  )
  assert.deepEqual(
    revised.tasks.filter((t) => t.id !== 'back'),
    previousPlan.tasks.filter((t) => t.id !== 'back'),
  )
  assert.equal(revised.goal, previousPlan.goal)
})
test('局部修复仅返回改动文件，保留同分支其余文件和整合新增文件', async (t) => {
  const { run, calls } = await scenario(t, (ctx, out) => {
    if (ctx.role === 'front' && ctx.round === 2)
      out.writes = out.writes.filter((f) => f.name === 'app.js')
    if (ctx.role === 'merge' && ctx.round === 1)
      out.writes.push({ name: 'entry.txt', content: 'integration' })
  })
  assert.equal(run.status, '已交付', run.error)
  for (const name of ['entry.txt', 'index.html', 'style.css', 'app.js', 'store.js', 'core.js'])
    assert.equal(run.output.filter((f) => f.name === name).length, 1, name)
  assert.deepEqual(
    calls.filter((c) => c.round === 2).map((c) => c.role),
    ['command', 'front', 'merge', 'test', 'review', 'pack'],
  )
})
for (const role of ['back', 'code', 'architecture', 'test']) {
  test('仅点名 ' + role + ' 时不唤醒其他开发岗位，验收收到完整项目', async (t) => {
    const { run, calls } = await scenario(t, (ctx, out) => {
      if (ctx.role === 'review' && ctx.round === 1) out.affected = [role]
      if (ctx.role === 'architecture' && ctx.round === 2) out.writes[0].content += '\\n新基线'
      if (ctx.role === 'review' && ctx.round === 2)
        Object.assign(out, { approved: true, issues: [], affected: [], changes: '' })
    })
    assert.equal(run.status, '已交付', run.error)
    const second = calls.filter((c) => c.round === 2)
    assert.deepEqual(
      second.map((c) => c.role),
      ['command', ...(['test'].includes(role) ? [] : [role, 'merge']), 'test', 'review', 'pack'],
    )
    const files = second.find((c) => c.role === 'review').files
    for (const name of ['index.html', 'style.css', 'app.js', 'store.js', 'core.js'])
      assert.ok(files.some((f) => f.name === name))
    if (role === 'architecture')
      assert.match(files.find((f) => f.name === 'docs/architecture.md').content, /新基线/)
  })
}
test('多次返工切换责任岗位，复用上一版修复内容，不产生无关会话', async (t) => {
  const { run, calls } = await scenario(t, (c, out) => {
    if (c.role === 'review' && c.round === 2)
      Object.assign(out, {
        approved: false,
        issues: ['后端需要补充'],
        changes: '补充后端',
        affected: ['back'],
      })
  })
  assert.equal(run.status, '已交付', run.error)
  assert.deepEqual(
    calls.filter((c) => c.round === 3).map((c) => c.role),
    ['command', 'back', 'merge', 'test', 'review', 'pack'],
  )
  const final = run.rounds[2]
  assert.deepEqual(final.direct, [{ source: 'command', target: 'back' }])
  assert.equal(final.nodes.front.reused, 2)
  assert.equal(final.nodes.front.attempt, undefined)
  assert.equal(final.nodes.architecture.reused, 1)
  assert.equal(final.nodes.code.reused, 1)
  assert.match(
    calls.find((c) => c.role === 'review' && c.round === 3).files.find((f) => f.name === 'app.js')
      .content,
    /items.splice/,
  )
})
test('验收双主控直派多岗，指挥不入队、职责隔离、整合只执行一次', async (t) => {
  const { run, calls } = await scenario(
    t,
    (c, out) => {
      if (c.role === 'review' && c.round === 1) {
        out.affected = ['front', 'back', 'merge']
        out.repairs = out.affected.map((id) => ({
          id,
          task: id + '-only',
          expected: id + '-regression',
        }))
      }
    },
    undefined,
    (flow) => {
      flow.edges = setReviewDispatch(flow, true).filter((e) => !isReviewReturn(flow, e))
    },
  )
  assert.equal(run.status, '已交付', run.error)
  assert.equal(run.rounds[0].report.dispatch, 'review')
  assert.equal(run.rounds[1].nodes.command.reused, 1)
  assert.equal(run.rounds[1].nodes.command.attempt, undefined)
  assert.equal(calls.filter((c) => c.role === 'command').length, 1)
  assert.equal(run.flow.edges.filter((e) => isReviewDispatch(run.flow, e)).length, 4)
  assert.deepEqual(forwardEdges(run.flow), run.rounds[0].plan.edges)
  const second = calls.filter((c) => c.round === 2)
  assert.deepEqual(
    second.map((c) => c.role).sort(),
    ['front', 'back', 'merge', 'test', 'review', 'pack'].sort(),
  )
  for (const id of ['front', 'back', 'merge']) {
    const worker = second.find((c) => c.role === id)
    assert.equal(worker.task, id + '-only')
    assert.equal(worker.regression, id + '-regression')
    assert.equal(worker.upstream[0].id, 'review')
    assert.deepEqual(worker.repairSource, { role: 'review', id: 'review', round: 1 })
    assert.equal(worker.revision, id + '-only')
  }
  assert.ok(!JSON.stringify(second.find((c) => c.role === 'front')).includes('back-only'))
  assert.ok(!run.events.some((e) => e.round === 2 && e.nodeId === 'command'))
  assert.equal(run.rounds[1].nodes.code.reused, 1)
})
test('先直派整合再直派前端与通用编码，常规整合不沿用旧返工单', async (t) => {
  const { run, calls } = await scenario(
    t,
    (c, out) => {
      if (c.role !== 'review' || c.round > 2) return
      out.affected = c.round === 1 ? ['merge'] : ['front', 'code']
      out.repairs = out.affected.map((id) => ({ id, task: id + '-fix', expected: id + '-verify' }))
    },
    undefined,
    (f) => {
      f.edges = setReviewDispatch(f, true)
    },
  )
  assert.equal(run.status, '已交付', run.error)
  const merges = calls.filter((c) => c.role === 'merge')
  assert.equal(merges.length, 3)
  assert.equal(merges[1].revision, 'merge-fix')
  assert.equal(merges[2].task, merges[0].task)
  assert.equal(merges[2].revision, undefined)
  assert.equal(merges[2].repairSource, undefined)
  const core = calls.find((c) => c.round === 3 && c.role === 'code')
  assert.deepEqual(core.repairSource, { role: 'review', id: 'review', round: 2 })
  assert.equal(core.revision, 'code-fix')
  assert.equal(core.regression, 'code-verify')
  assert.ok(!JSON.stringify(core).includes('front-fix'))
  assert.equal(calls.filter((c) => c.role === 'command').length, 1)
})
test('验收仅点名整合，不调用指挥、架构和开发分支；未通过不得整理', async (t) => {
  const { run, calls } = await scenario(
    t,
    (c, out) => {
      if (c.role === 'review') out.affected = ['merge']
    },
    undefined,
    (flow) => {
      flow.edges = setReviewDispatch(flow, true)
      flow.limit = 1
    },
  )
  assert.equal(run.status, '待修改', run.error)
  assert.deepEqual(
    calls.filter((c) => c.round === 2).map((c) => c.role),
    ['merge', 'test', 'review'],
  )
  assert.equal(run.rounds[1].report.returned, false)
  assert.equal(run.rounds[1].nodes.pack.status, '阻塞')
})
test('双主控遇到架构改动走指挥，缺少回退连线时暂停', async (t) => {
  for (const fallback of [true, false]) {
    const { run, calls } = await scenario(
      t,
      (c, out) => {
        if (c.role === 'review' && c.round === 1) out.affected.push('architecture')
      },
      undefined,
      (flow) => {
        flow.edges = setReviewDispatch(flow, true).filter((e) => fallback || !isReviewReturn(flow, e))
      },
    )
    assert.equal(run.status, fallback ? '已交付' : '待修改', run.error)
    assert.equal(calls.filter((c) => c.role === 'command').length, fallback ? 2 : 1)
    assert.equal(run.rounds[0].report.dispatch, fallback ? 'command' : undefined)
  }
})
test('验收不能越权建立直派线、漏派或冒名派发', () => {
  const flow = flowSchema.parse(todo)
  for (const target of ['test', 'architecture'])
    assert.ok(structural({ ...flow, edges: [...flow.edges, { source: 'review', target }] }))
  const ctx = { team: [{ id: 'front' }, { id: 'back' }], directTargets: ['front', 'back'] }
  const bad = {
    approved: false,
    affected: ['front', 'back'],
    issues: ['x'],
    changes: 'y',
    evidence: 'z',
  }
  const task = { id: 'front', task: 'x', expected: 'y' }
  for (const repairs of [[], [task], [task, task], [task, { ...task, id: 'test' }]])
    assert.throws(() => validateOutput('review', { ...bad, repairs }, ctx), /验收直派/)
})
test('前端越权写入核心文件被拒绝，不进入交付', async (t) => {
  const { run, calls } = await scenario(t, (ctx, out) => {
    if (ctx.role === 'front') out.writes.push({ name: 'core.js', content: 'override' })
  })
  assert.match(run.error, /超出架构/)
  assert.equal(run.rounds[0].nodes.merge.status, '阻塞')
  assert.ok(!calls.some((c) => c.role === 'pack'))
})

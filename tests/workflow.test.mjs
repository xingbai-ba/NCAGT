import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { registerFolder, checkFolder, deliver } from '../server/delivery.mjs'
import { invoke } from '../server/models.mjs'
import { makeJob } from '../src/graph.ts'
import { setTimeout as sleep } from 'node:timers/promises'
import { Scheduler } from '../server/engine.mjs'
import { Disk, filename } from '../server/files.mjs'
import { mock } from '../server/demo.mjs'
import { local } from '../server/main.mjs'
import { validateState } from '../server/contracts.mjs'
import { demoGoal, flowSchema, roles, rolePrompt } from '../src/graph.ts'
import todo from '../examples/todo-legacy.json' with { type: 'json' }
import { unzipSync } from 'fflate'
async function fixture(t, custom = mock) {
  const dir = await fs.mkdtemp('.work/run-')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const disk = new Disk(dir)
  const contexts = []
  const engine = new Scheduler(disk, async (c, options) => {
    contexts.push(c)
    return custom(c, options.signal, options)
  })
  const state = { flows: [flowSchema.parse(todo)], agents: [structuredClone(local)], active: 'todo' }
  const flow = state.flows[0]
  const input = { requestId: crypto.randomUUID(), requirement: demoGoal, files: [] }
  const run = async () => {
    const r = await engine.start(state, input)
    await engine.active.get(r.id).done
    return r
  }
  return { run, state, engine, flow, input, contexts, disk }
}
await fs.mkdir('.work', { recursive: true })
test('标准岗位固定，导入或直接调用不能替换；自定义岗位仍可编辑', async (t) => {
  const { flow, state } = await fixture(t)
  for (const role of Object.keys(roles)) {
    const node = makeJob(role, 'local', 1, 1)
    const expected = role === 'custom' ? '节点覆盖内容' : rolePrompt(role)
    if (role !== 'custom') {
      assert.ok(node.prompt.length > 400)
      assert.equal(node.prompt, expected)
    }
    node.prompt = '节点覆盖内容'
    const copy = flowSchema.parse({ ...flow, nodes: [node] })
    assert.equal(copy.nodes[0].prompt, expected)
    let sent = ''
    await invoke(node, {
      member: { ...local, provider: 'CodexLocal' },
      localClients: {
        ask: async (_, req) => {
          sent = req.prompt
          return '{}'
        },
      },
    })
    assert.equal(sent.split(expected).length, 2)
    if (role !== 'custom') assert.ok(!sent.includes('节点覆盖内容'))
  }
  flow.nodes[0].destination = { id: crypto.randomUUID(), path: 'X' }
  assert.throws(() => validateState(state))
})
test('双主控岗位提示与实际调用一致，首轮、直派、回退与暂停分开说明', async () => {
  async function capture(role, context) {
    let sent
    await invoke(
      { ...makeJob(role, 'local', 0, 0), ...context },
      {
        member: { ...local, provider: 'CodexLocal' },
        localClients: {
          ask: async (_, request) => {
            sent = request.prompt
            return '{}'
          },
        },
      },
    )
    assert.ok(sent.includes(rolePrompt(role)))
    return sent
  }
  for (const [role, example] of [
    ['front', '页面、操作步骤'],
    ['back', '事务边界'],
    ['code', '最小复现'],
    ['merge', '装配文件'],
  ]) {
    const ordinary = await capture(role, {})
    assert.match(ordinary, /第二主控/)
    assert.ok(ordinary.includes(example))
    assert.ok(!ordinary.includes('本轮为验收直派'))
    const fromReview = await capture(role, {
      repairSource: { id: 'check', role: 'review', round: 2 },
      revision: '修改本岗问题',
      regression: '回归检查',
    })
    assert.match(fromReview, /本轮为验收直派/)
    assert.match(fromReview, /"revision":"修改本岗问题"/)
    assert.match(fromReview, /"regression":"回归检查"/)
    const fromCommand = await capture(role, {
      repairSource: { id: 'lead', role: 'command', round: 3 },
      revision: '指挥反馈',
    })
    assert.ok(!fromCommand.includes('本轮为验收直派'))
    assert.match(fromCommand, /本轮为指挥派发的整改/)
  }
  const graph = { nodes: [{ role: 'architecture' }], reviewTargets: ['front', 'merge'] }
  const initial = await capture('command', { graph })
  assert.match(initial, /本次启用双主控/)
  assert.match(initial, /首轮只提交规划/)
  assert.doesNotMatch(initial, /局部实现问题按验收报告直接派给责任分支/)
  const fallback = await capture('command', { graph, report: { affected: ['architecture'] } })
  assert.match(fallback, /验收没有同时直派/)
  assert.doesNotMatch(fallback, /本次启用双主控。首轮只提交规划/)
  const direct = await capture('review', {
    directTargets: ['front', 'merge'],
    canReturnToCommand: true,
  })
  assert.match(direct, /本轮可直派/)
  assert.match(direct, /不得同时直派和退回指挥/)
  assert.match(direct, /超出范围的整份报告交回指挥/)
  const paused = await capture('review', { directTargets: [], canReturnToCommand: false })
  assert.match(paused, /本轮没有启用直派岗位/)
  assert.match(paused, /未连接指挥返工线，超出范围时暂停/)
})
test('交付到所选中文路径，隔离目标信息并校验内容，不覆盖同名项目', async (t) => {
  const { run, disk, flow, contexts } = await fixture(t)
  const dir = path.resolve(disk.root, '交付 目录')
  await fs.mkdir(dir)
  const selected = await registerFolder(disk, dir)
  flow.nodes.find((n) => n.role === 'pack').destination = selected
  flow.name = '../路径:测试'
  const result = await run()
  assert.equal(result.status, '已交付', result.error)
  assert.equal(path.dirname(result.deliveryPath), dir)
  assert.ok(!JSON.stringify(contexts).includes('交付 目录'))
  for (const file of result.output)
    assert.deepEqual(
      await fs.readFile(path.join(result.deliveryPath, file.name)),
      await disk.verify(file),
    )
  const signal = new AbortController().signal
  await assert.rejects(deliver(disk, result, result.output, selected, signal), /已存在/)
  await assert.rejects(
    deliver(disk, result, [{ ...result.output[0], version: 'bad' }], selected, signal),
    /已变化/,
  )
  assert.deepEqual(await fs.readdir(dir), [path.basename(result.deliveryPath)])
})
test('拒绝未选择或被替换的目录，验收未通过不写目标', async (t) => {
  const { disk, run, flow, engine, state, input } = await fixture(t)
  const dir = path.resolve(disk.root, '目标')
  await fs.mkdir(dir)
  const target = await registerFolder(disk, dir)
  const pack = flow.nodes.find((n) => n.role === 'pack')
  pack.destination = { ...target, path: disk.root }
  await assert.rejects(engine.start(state, { ...input, requestId: crypto.randomUUID() }), /目标文件夹/)
  pack.destination = target
  flow.limit = 0
  assert.equal((await run()).status, '待修改')
  assert.deepEqual(await fs.readdir(dir), [])
  await fs.rename(dir, dir + '-旧')
  await fs.mkdir(dir)
  await assert.rejects(checkFolder(disk, target), /目标文件夹/)
})
test('并行汇合、独立上下文、退回、版本复用、存档与恢复', async (t) => {
  const { run, state, contexts, disk } = await fixture(t)
  const r = await run()
  assert.equal(r.status, '已交付', r.error)
  const [a, b] = r.rounds
  assert.equal(a.report.approved, false)
  assert.equal(a.nodes.pack.status, '阻塞')
  assert.equal(b.nodes.back.reused, 1)
  assert.equal(b.report.approved, true)
  assert.ok(a.nodes.front.start < a.nodes.back.end && a.nodes.back.start < a.nodes.front.end)
  assert.equal(contexts.filter((c) => c.role === 'merge').length, 2)
  assert.equal(contexts.filter((c) => c.role === 'pack').length, 1)
  assert.equal(contexts.filter((c) => c.role === 'back').length, 1)
  assert.ok(
    contexts
      .filter((c) => !['command', 'review'].includes(c.role))
      .every((c) => !JSON.stringify(c).includes(demoGoal)),
  )
  assert.ok(contexts.find((c) => c.role === 'command' && c.round === 2).report.issues.length)
  assert.equal(contexts.find((c) => c.role === 'front' && c.round === 2).previousEdits.length, 3)
  const zip = unzipSync(await disk.archive(r.output))
  assert.match(Buffer.from(zip['app.js']).toString(), /items.splice/)
  const copy = new Scheduler(disk)
  await copy.load()
  assert.deepEqual(copy.runs.get(r.id).flow, state.flows[0])
  assert.equal(copy.runs.get(r.id).status, '已交付')
})
test('仅样式跳过后端，不等待未启用分支', async (t) => {
  const { run, input, flow, contexts } = await fixture(t)
  flow.demo = 'normal'
  input.requirement = '仅修改页面样式'
  const r = await run()
  assert.equal(r.status, '已交付', r.error)
  assert.equal(r.rounds[0].nodes.back.status, '已跳过')
  assert.equal(contexts.find((c) => c.role === 'merge').upstream.length, 1)
})
test('拒绝反向、绕过验收、重复、自环和未知连线', async (t) => {
  const { state, flow } = await fixture(t)
  for (const [source, target] of [
    ['test', 'front'],
    ['test', 'pack'],
    ['front', 'merge'],
    ['front', 'front'],
    ['nothing', 'merge'],
  ]) {
    flow.edges.push({ source, target })
    assert.throws(() => validateState(state))
    flow.edges.pop()
  }
  flow.nodes[0].apiKey = 'secret'
  assert.throws(() => validateState(state))
})
test('模型越权，纠正重试耗尽，阻塞下游', async (t) => {
  const { run, contexts } = await fixture(t, async (c, s) => ({
    ...(await mock(c, s)),
    edges: ['command>test'],
  }))
  const r = await run()
  assert.match(r.error, /未授权连线/)
  assert.equal(contexts.length, 2)
  assert.match(contexts[1].correction, /未授权/)
  assert.equal(r.rounds[0].nodes.front.status, '阻塞')
})
test('持续退回达上限暂停', async (t) => {
  const { run, flow } = await fixture(t)
  flow.demo = 'always'
  flow.limit = 1
  const r = await run()
  assert.equal(r.rounds.length, 2)
  assert.equal(r.status, '待修改')
  assert.deepEqual(r.output, [])
})
test('迟到结果和重复提交不触发下游，运行快照隔离', async (t) => {
  const { engine, state, input, flow, contexts } = await fixture(t, (c) => mock(c))
  const [r, dup] = await Promise.all([engine.start(state, input), engine.start(state, input)])
  flow.nodes.length = 0
  assert.equal(r, dup)
  assert.equal(r.flow.nodes.length, 7)
  await sleep(70)
  await engine.stop(r.id)
  await sleep(410)
  assert.equal(r.status, '已取消')
  assert.equal(contexts.length, 1)
  assert.equal(r.rounds[0].nodes.front.status, '已取消')
})
test('旧版默认时限按角色迁移，保留快照原文、独立设置和新版手动 90 秒', () => {
  const defaults = {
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
  for (const [role, value] of Object.entries(defaults)) {
    const job = makeJob(role, 'local', 0, 0)
    assert.equal(job.timeout, value)
    const read = (j) => flowSchema.parse({ ...todo, nodes: [j] }).nodes[0]
    const old = { ...job, timeout: 90 }
    delete old.timeoutVersion
    const next = read(old)
    assert.equal(next.timeout, value)
    assert.equal(old.timeout, 90)
    assert.equal(read({ ...old, timeout: 77 }).timeout, 77)
    assert.equal(read({ ...next, timeout: 90 }).timeout, 90)
  }
})
test('本机有效进度持续刷新时限，生成时间可超过设置值', async (t) => {
  const { run, flow } = await fixture(t, async (c, signal, { onActivity }) => {
    if (c.role === 'command') {
      for (let i = 0; i < 3; i++) {
        await sleep(420, undefined, { signal })
        onActivity()
      }
    }
    return mock(c, signal)
  })
  flow.demo = 'normal'
  Object.assign(flow.nodes[0], { timeout: 1, retries: 0 })
  const r = await run()
  assert.equal(r.status, '已交付', r.error)
  const s = r.rounds[0].nodes.command
  assert.ok(s.lastActivity - s.start >= 1000)
  assert.equal(s.attempt, 1)
})
test('会话创建后静默仍超时，指挥失败不误报下游超时', async (t) => {
  const { run, state, flow } = await fixture(t, async (c, signal, { onSession }) => {
    await onSession('timeout-session')
    await sleep(3000, undefined, { signal })
  })
  state.agents[0].provider = 'CodexLocal'
  Object.assign(flow.nodes[0], { timeout: 1, retries: 0 })
  const r = await run()
  assert.match(r.error, /连续 1 秒未收到有效进度/)
  assert.equal(r.rounds[0].nodes.command.sessions[0].sessionId, 'timeout-session')
  assert.match(r.rounds[0].nodes.front.error, /指挥节点失败/)
})
test('前后端并行遇到配额错误，各自只调用一次，阻塞整合', async (t) => {
  const { run, contexts, flow } = await fixture(t, async (c, s) => {
    if (['front', 'back'].includes(c.role))
      return invoke(c, {
        signal: s,
        member: { ...local, provider: 'AgLocal' },
        localClients: { ask: async () => 'Error 429, RESOURCE_EXHAUSTED' },
      })
    return mock(c, s)
  })
  for (const n of flow.nodes) n.retries = 3
  const result = await run()
  assert.equal(result.status, '失败')
  for (const id of ['front', 'back']) {
    assert.equal(contexts.filter((c) => c.role === id).length, 1)
    assert.equal(result.rounds[0].nodes[id].errorCode, 'MODEL_LIMIT')
  }
  assert.equal(result.rounds[0].nodes.merge.status, '阻塞')
})
test('超时后重试，即使适配器忽略取消', async (t) => {
  const { run, flow } = await fixture(t, async (c) => {
    if (!c.correction) await sleep(1200)
    throw Error(c.correction || 'late')
  })
  flow.nodes[0].timeout = 1
  const r = await run()
  assert.match(r.error, /超时/)
  assert.equal(r.rounds[0].nodes.command.attempt, 2)
})
test('验收格式错误不得通过', async (t) => {
  const { run, contexts } = await fixture(t, (c, s) =>
    c.role === 'review' ? { approved: true } : mock(c, s),
  )
  const r = await run()
  assert.equal(r.status, '失败')
  assert.ok(!contexts.some((c) => c.role === 'pack'))
})
test('文件越界与链接拒绝', async (t) => {
  const { disk } = await fixture(t)
  for (const x of ['/file', '../a', 'abc/../../d', 'D:/x', '\\foo', 'CON', 'x:stream', 'a.', 'a/./c'])
    assert.throws(() => filename(x))
  await fs.mkdir(disk.root + '/safe')
  await fs.symlink(process.cwd() + '/' + disk.root + '/safe', disk.root + '/link', 'junction')
  await assert.rejects(disk.write('link', 'x', 'oops'), /符号链接/)
})
test('同名异版必须显式整合，两支暂存独立', async (t) => {
  const { run, contexts, disk } = await fixture(t, async (c, s) => {
    const v = await mock(c, s)
    if (['front', 'back'].includes(c.role)) v.writes.push({ name: 'shared.txt', content: c.role })
    return v
  })
  const r = await run()
  assert.match(r.error, /冲突/)
  const files = contexts.find((c) => c.role === 'merge').files.filter((f) => f.name === 'shared.txt')
  assert.equal(files.length, 2)
  assert.notEqual(files[0].version, files[1].version)
  for (const f of files) await disk.verify(f)
})
test('拒绝交付已被替换的文件版本', async (t) => {
  const { disk, run } = await fixture(t, async (c, s) => {
    if (c.role === 'pack') await fs.writeFile(await disk.locate(c.files[0].ref), 'changed')
    return mock(c, s)
  })
  const r = await run()
  assert.equal(r.status, '失败')
  assert.match(r.error, /版本/)
  assert.equal(r.output.length, 0)
})
test('交付写入失败，不能标记成功', async (t) => {
  const { disk, flow, run } = await fixture(t)
  flow.demo = 'normal'
  const write = disk.write.bind(disk)
  disk.write = async (prefix, ...args) => {
    if (prefix.endsWith('/pending-output')) throw Error('磁盘写入失败')
    return write(prefix, ...args)
  }
  const r = await run()
  assert.equal(r.status, '失败')
  assert.match(r.error, /磁盘写入失败/)
  assert.deepEqual(r.output, [])
})
test('只读 Agent 无法写入，@ 不触发跨分支', async (t) => {
  const { state, flow, contexts, run } = await fixture(t, async (c, s) => {
    const v = await mock(c, s)
    if (c.role === 'front') v.completed = '@pack'
    return v
  })
  state.agents.push({ ...local, id: 'observer', tools: ['read'] })
  flow.nodes.find((n) => n.role === 'front').agentId = 'observer'
  const r = await run()
  assert.match(r.error, /未授权写入/)
  assert.ok(!contexts.some((c) => c.role === 'pack'))
})
test('项目目录祖先版本不造成假冲突，输入保留原版', async (t) => {
  const { input, flow, run, disk } = await fixture(t)
  flow.demo = 'normal'
  input.files = [{ name: 'style.css', content: '/* original */' }]
  const r = await run()
  assert.equal(r.status, '已交付', r.error)
  assert.equal((await disk.verify(r.inputs[0])).toString(), '/* original */')
  assert.notEqual(r.output.find((f) => f.name === 'style.css').version, r.inputs[0].version)
})

const instruction = (requirement, files = []) => ({
  requestId: crypto.randomUUID(),
  requirement,
  files,
})
test(
  '指挥按提交顺序接收，不等下游结束；取消中间项、重复事件与附件隔离',
  { timeout: 12000 },
  async (t) => {
    const gate = Promise.withResolvers(),
      workers = Promise.withResolvers(),
      next = Promise.withResolvers()
    const started = []
    let count = 0
    const { state, flow, engine, contexts } = await fixture(t, async (c, s) => {
      if (c.role === 'command') {
        assert.equal(++count, 1)
        started.push(c.requirement)
        try {
          if (c.requirement === '一') await gate.promise
          if (c.requirement === '三') next.resolve()
          return await mock(c, s)
        } finally {
          count--
        }
      }
      if (c.role === 'front') await workers.promise
      return mock(c, s)
    })
    flow.demo = 'normal'
    const in1 = instruction('一', [{ name: 'only-first.txt', content: '限定第一条' }])
    const in3 = instruction('三')
    const [a, b, c, d, duplicate] = await Promise.all(
      [in1, instruction('二'), in3, instruction('四'), in3].map((i) => engine.start(state, i)),
    )
    const all = Promise.all([...engine.active.values()].map((h) => h.done))
    assert.equal(duplicate, c)
    assert.equal(c.status, '等待指挥')
    await engine.stop(b.id)
    assert.equal(b.status, '已取消')
    gate.resolve()
    await next.promise
    assert.equal(a.status, '运行中')
    assert.equal(d.status, '等待指挥')
    workers.resolve()
    await all
    assert.deepEqual(started, ['一', '三', '四'])
    assert.equal(contexts.find((c) => c.requirement === '三').files.length, 0)
    assert.ok([a, c, d].every((r) => r.status === '已交付'))
    assert.ok(!a.events.some((e) => e.type === 'queued'))
    assert.equal(engine.commands.lanes.size, 0)
  },
)
test('返工和新指令共享指挥队列，不同指挥并行；失败释放后原任务继续', { timeout: 15000 }, async (t) => {
  const firstWork = Promise.withResolvers(),
    waiting = Promise.withResolvers(),
    release = Promise.withResolvers()
  const calls = []
  const { engine, state } = await fixture(t, async (c, s) => {
    if (c.role === 'command') {
      calls.push([c.requirement, c.round])
      if (c.requirement === '新指令') {
        await release.promise
        throw Error('规划失败')
      }
    } else if (c.role === 'front') firstWork.resolve()
    return mock(c, s)
  })
  engine.notify = (r) => {
    if (r.status === '等待指挥' && r.requirement === '原指令' && r.rounds.length === 2)
      waiting.resolve()
  }
  const a = await engine.start(state, instruction('原指令'))
  const doneA = engine.active.get(a.id).done
  await firstWork.promise
  const b = await engine.start(state, instruction('新指令'))
  const doneB = engine.active.get(b.id).done
  const other = structuredClone(state)
  other.agents.push({ ...local, id: 'other' })
  other.flows[0].nodes.find((n) => n.role === 'command').agentId = 'other'
  other.flows[0].demo = 'normal'
  const c = await engine.start(other, instruction('另一指挥'))
  await engine.active.get(c.id).done
  await waiting.promise
  assert.equal(c.status, '已交付')
  assert.equal(a.status, '等待指挥')
  release.resolve()
  await Promise.all([doneA, doneB])
  assert.equal(b.status, '失败')
  assert.equal(a.status, '已交付')
  assert.equal(a.rounds[1].nodes.back.reused, 1)
  assert.deepEqual(
    calls.filter(([name]) => name !== '另一指挥'),
    [
      ['原指令', 1],
      ['新指令', 1],
      ['新指令', 1],
      ['原指令', 2],
    ],
  )
})

test('测试证据传到验收，只有验收退回指挥，修复后复测且后端复用', async (t) => {
  const { run, contexts, disk } = await fixture(t)
  const r = await run()
  assert.equal(r.status, '已交付', r.error)
  const [a, b] = r.rounds
  assert.equal(a.report.origin, 'review')
  assert.equal(a.report.returned, true)
  assert.equal(a.nodes.test.status, '已完成')
  assert.equal(a.nodes.review.status, '待修改')
  assert.equal(a.nodes.pack.status, '阻塞')
  assert.equal(contexts.filter((c) => c.role === 'pack' && c.round === 1).length, 0)
  assert.equal(contexts.filter((c) => c.role === 'test').length, 2)
  assert.match(contexts.find((c) => c.role === 'review').upstream[0].issues, /删除/)
  assert.equal(contexts.find((c) => c.role === 'command' && c.round === 2).report.source, 'review')
  assert.deepEqual(
    r.events.filter((e) => e.type === 'revision').map((e) => e.nodeId),
    ['review'],
  )
  assert.ok(!a.plan.edges.some((e) => e.target === 'command'))
  assert.equal(b.nodes.back.reused, 1)
  assert.equal(b.report.approved, true)
  assert.equal((await disk.json(r.id + '/round-1/review/report.json')).approved, false)
})
test('断开验收返工线后不合格只暂停，不进入下一轮或交付', async (t) => {
  const { run, flow, contexts } = await fixture(t)
  flow.edges = flow.edges.filter((e) => e.target !== 'command')
  const r = await run()
  assert.equal(r.status, '待修改', r.error)
  assert.match(r.pauseReason, /未连接/)
  assert.equal(r.rounds.length, 1)
  assert.equal(r.rounds[0].report.returned, false)
  assert.ok(!contexts.some((c) => c.role === 'pack'))
  assert.ok(!r.events.some((e) => e.type === 'revision'))
})
test('禁止测试直接返工、伪造报告、重复反馈、将反馈纳入计划，旧快照只迁移副本', async (t) => {
  const { flow, state } = await fixture(t)
  const bad = { approved: false, issues: ['x'], affected: ['front'], evidence: 'x', changes: 'y' }
  const work = { completed: 'x', issues: 'x', tests: 'x', writes: [], next: 'x', verdict: bad }
  const { validateOutput } = await import('../server/contracts.mjs')
  const { forwardEdges, migrateReturn } = await import('../src/graph.ts')
  assert.throws(() => validateOutput('test', work, {}))
  const legacy = structuredClone(flow)
  legacy.edges.find((e) => e.target === 'command').source = 'test'
  assert.deepEqual(migrateReturn(legacy), flow)
  assert.equal(legacy.edges.find((e) => e.target === 'command').source, 'test')
  for (const source of ['test', 'front', 'review']) {
    flow.edges.push({ source, target: 'command' })
    assert.throws(() => validateState(state))
    flow.edges.pop()
  }
  const ctx = {
    role: 'command',
    id: 'command',
    graph: { nodes: flow.nodes, edges: forwardEdges(flow) },
    requirement: '验证',
  }
  const plan = await mock(ctx)
  assert.throws(
    () =>
      validateOutput(
        'command',
        { ...plan, edges: [...plan.edges, 'review>command'] },
        ctx,
        state.agents,
      ),
    /未授权/,
  )
})
test('JS 语法错误由测试上报、验收退回，指挥收到验收报告', async (t) => {
  const { run, flow, contexts } = await fixture(t, async (c, s) => {
    const out = await mock(c, s)
    if (c.role === 'front' && c.round === 1)
      out.writes.find((f) => f.name === 'app.js').content += '\nconst broken = ;'
    return out
  })
  flow.demo = 'normal'
  const r = await run()
  assert.equal(r.status, '已交付', r.error)
  assert.equal(r.rounds[0].report.origin, 'review')
  assert.equal(contexts.find((c) => c.role === 'review').syntaxFailures[0].author, 'front')
  assert.match(r.rounds[0].report.changes, /语法/)
})

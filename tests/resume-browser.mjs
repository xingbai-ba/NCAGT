import assert from 'node:assert/strict'
import { Disk, hash } from '../server/files.mjs'
import { mock } from '../server/demo.mjs'
import { local, serve } from '../server/main.mjs'
import { flowSchema, forwardEdges } from '../src/graph.ts'
import todo from '../examples/todo.json' with { type: 'json' }

export async function verifyResume(browser, root) {
  const disk = new Disk(root)
  const current = flowSchema.parse(todo)
  const flow = structuredClone(current)
  const replacement = { ...local, id: 'replacement', name: '新验收员' }
  current.nodes.find((n) => n.role === 'review').agentId = replacement.id
  await disk.save('state.json', { active: current.id, flows: [current], agents: [local, replacement] })
  flow.demo = 'normal'
  flow.edges = flow.edges.filter((e) => e.source !== 'command' || e.target === 'architecture')
  flow.nodes = flow.nodes.filter((n) => n.role !== 'architecture')
  flow.edges = flow.edges
    .filter((e) => e.target !== 'architecture')
    .map((e) => ({ ...e, source: e.source === 'architecture' ? 'command' : e.source }))
  const plan = {
    goal: 'test',
    criteria: 'verify',
    edges: forwardEdges(flow),
    tasks: flow.nodes
      .filter((n) => n.role !== 'command')
      .map((n) => ({ id: n.id, task: 'task', expected: 'result' })),
  }
  const nodes = { command: { status: '已完成' } }
  const source = {
    id: 'source',
    created: Date.now(),
    requestId: crypto.randomUUID(),
    flow,
    agents: [local],
    inputs: [],
    output: [],
    status: '失败',
    requirement: '续跑定位测试',
    events: [],
    rounds: [{ index: 1, plan, nodes }],
  }
  const recovery = { source: source.id, workers: [], planVersion: hash(JSON.stringify(plan)) }
  for (const id of ['front', 'back', 'code']) {
    nodes[id] = {
      status: id === 'code' ? '已完成' : '失败',
      error: id === 'code' ? undefined : '返回格式错误',
      sessions: [{ sessionId: id, provider: 'Mock', attempt: 1 }],
    }
    const { writes, ...summary } = await mock({
      id,
      role: id,
      team: flow.nodes,
      files: [],
      demo: 'normal',
    })
    const files = []
    for (const f of writes) files.push(await disk.write('source/recovery/draft', f.name, f.content))
    recovery.workers.push({ nodeId: id, sessionId: id, files, summary })
  }
  await disk.save('source/recovery/index.json', recovery)
  await disk.save('source/run.json', source)
  await disk.save('index.json', [source.id])
  const review = Promise.withResolvers()
  const calls = []
  const server = await serve(
    0,
    root,
    async (c, { signal, member }) => {
      calls.push(c.role)
      if (c.role === 'review' && member.id === local.id) {
        await review.promise
        throw Error('模拟验收错误')
      }
      return mock(c, signal)
    },
    false,
  )
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.setDefaultTimeout(8500)
  const node = (id) => page.locator('.react-flow__node[data-id="' + id + '"]')
  const locate = page.locator('.activity button').filter({ hasText: '验收' })
  try {
    await page.goto('http://127.0.0.1:' + server.address().port)
    await page.getByText('从代码整合继续', { exact: true }).waitFor()
    assert.equal(await page.locator('.activity button').count(), 2)
    page.once('dialog', (d) => d.accept())
    await page.getByText('从代码整合继续', { exact: true }).click()
    await locate.getByText('运行中').waitFor()
    await page.reload()
    await locate.getByText('运行中').waitFor()
    await node('review').locator('.running').waitFor()
    await node('architecture').getByText('本次未参与').waitFor()
    for (const id of ['command', 'front', 'back', 'code']) await node(id).getByText('已复用').waitFor()
    for (const id of ['test', 'merge']) await node(id).getByText('已完成').waitFor()
    const savedViews = []
    page.on('request', (req) => {
      if (req.method() === 'PUT' && req.url().endsWith('/api/state'))
        savedViews.push(req.postDataJSON())
    })
    await page.getByTitle('收起属性').click()
    await locate.click()
    await page.locator('.nodeProgress').getByText('运行中').waitFor()
    await page.locator('aside.right').evaluate((el) => (el.scrollTop = el.scrollHeight))
    review.resolve()
    await locate.getByText('失败').waitFor()
    await node('review').locator('.failed').waitFor()
    await node('pack').getByText('阻塞').waitFor()
    await locate.click()
    await page.locator('.nodeProgress').getByText('模拟验收错误').waitFor()
    await page.waitForFunction(() => document.querySelector('aside.right')?.scrollTop === 0)
    await page.waitForFunction(() => {
      const canvas = document.querySelector('.canvas').getBoundingClientRect()
      const review = document.querySelector('.node.failed').getBoundingClientRect()
      return Math.abs(review.x + review.width / 2 - canvas.x - canvas.width / 2) < 2
    })
    assert.match(await page.locator('.nodeProgress').innerText(), /第 2 次尝试/)
    await page.reload()
    await locate.getByText('失败').waitFor()
    assert.equal(await page.locator('.node.failed').count(), 1)
    assert.equal(savedViews.length, 0, '定位不应修改保存的画布视图')
    assert.deepEqual(calls, ['merge', 'test', 'review', 'review'])
    await node('review')
      .getByText(/本次绑定 · 本地演示/)
      .waitFor()
    await page
      .locator('.resumeReview')
      .getByText(/新验收员/)
      .waitFor()
    page.once('dialog', (d) => d.accept())
    await page.getByRole('button', { name: '从验收继续' }).click()
    await node('pack').getByText('已交付').waitFor()
    await node('test').getByText('已复用').waitFor()
    assert.deepEqual(calls, ['merge', 'test', 'review', 'review', 'review', 'pack'])
    console.log('旧快照续跑、并行失败、刷新定位、按当前 Agent 继续验收与交付通过')
  } finally {
    review.resolve()
    await page.close()
    server.closeAllConnections()
    server.close()
  }
}

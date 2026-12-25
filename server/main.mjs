import express from 'express'
import { Connections, addLocalAgents } from './connections.mjs'
import { invoke } from './models.mjs'
import { explainLegacyFailures } from './quota.mjs'
import { loadRecovery, reviewRecovery } from './recovery.mjs'
import { pathToFileURL } from 'node:url'
import { Scheduler } from './engine.mjs'
import { Disk } from './files.mjs'
import { pickFolder, registerFolder } from './delivery.mjs'
import { check, validateState } from './contracts.mjs'
import { empty, tools, migrateReturn } from '../src/graph.ts'
export const local = {
  id: 'local',
  name: '本地演示',
  provider: 'Mock',
  credential: 'DEFAULT',
  model: 'Mock · Todo',
  temperature: 0.3,
  system: '',
  tools: [...tools],
}
export async function serve(
  port = 4317,
  root = '.ncagt',
  adapter,
  enableClients = root === '.ncagt',
  selectFolder = pickFolder,
) {
  const disk = new Disk(root)
  const streams = new Set()
  const send = (s, r) => s.write('data: ' + JSON.stringify(r) + '\n\n')
  const sendClients = (s, rows) => s.write('event: clients\ndata: ' + JSON.stringify(rows) + '\n\n')
  const clients = new Connections(disk, (rows) => {
    for (const s of streams) sendClients(s, rows)
  })
  const engine = new Scheduler(
    disk,
    adapter ??
      ((ctx, opt) => invoke(ctx, { ...opt, localClients: enableClients ? clients : undefined })),
    (r) => {
      for (const s of streams) send(s, r)
    },
  )
  await engine.load()
  for (const run of engine.runs.values()) {
    if (!['失败', '已取消'].includes(run.status)) continue
    try {
      const recovery = await loadRecovery(disk, run)
      if (recovery) run.recoveryFiles = recovery.count
    } catch {
      run.recoveryIssue = '恢复文件校验失败，无法复用'
    }
  }
  if (enableClients) for (const r of engine.runs.values()) await explainLegacyFailures(r)
  for (const r of engine.runs.values())
    for (const round of r.rounds)
      for (const n of Object.values(round.nodes))
        for (const { provider, sessionId } of n.sessions || [])
          clients.used.add(provider + ':' + sessionId)
  const app = express()
  app.disable('x-powered-by')
  app.use((req, res, next) => {
    const host = req.headers.host
    if (
      !['127.0.0.1', 'localhost'].some((h) => host === h + ':' + req.socket.localPort) ||
      (req.headers.origin && req.headers.origin !== 'http://' + host) ||
      req.headers['sec-fetch-site'] === 'cross-site'
    )
      return res.sendStatus(403)
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy':
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
      'Cache-Control': 'no-store',
    })
    if (['POST', 'PUT'].includes(req.method) && !req.is('application/json')) return res.sendStatus(415)
    next()
  })
  app.use(express.json({ limit: '12mb' }))
  const flow = empty('工作流 01')
  let state = validateState(
    await disk.json('state.json', { flows: [flow], agents: [local], active: flow.id }),
  )
  state = addLocalAgents(state)
  let pending = Promise.resolve()
  app.get('/api/clients', (req, res) => res.json(clients.rows))
  app.post('/api/clients/refresh', async (req, res) => {
    if (enableClients) await clients.refresh(true)
    res.json(clients.rows)
  })
  let picking = false
  app.post('/api/destination', async (req, res) => {
    check(!picking, '请先完成当前的文件夹选择')
    picking = true
    try {
      const folder = await selectFolder()
      res.json(folder ? await registerFolder(disk, folder) : null)
    } finally {
      picking = false
    }
  })
  app.get('/api/state', (req, res) => res.json(state))
  app.put('/api/state', async (req, res) => {
    const updated = validateState(req.body)
    pending = pending
      .catch(() => {})
      .then(async () => {
        for (const r of engine.runs.values()) {
          if (['运行中', '等待指挥'].includes(r.status) && state.flows.some((f) => f.id === r.flow.id))
            check(
              updated.flows.some((f) => f.id === r.flow.id),
              '运行或排队中的工作流无法删除',
            )
        }
        await disk.save('state.json', updated)
        state = updated
      })
    await pending
    res.json({ ok: true })
  })
  app.get('/api/events', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', Connection: 'keep-alive' })
    res.flushHeaders()
    streams.add(res)
    sendClients(res, clients.rows)
    for (const r of engine.runs.values()) send(res, r)
    const timer = setInterval(() => res.write(': ping\n\n'), 15000)
    res.on('close', () => {
      clearInterval(timer)
      streams.delete(res)
    })
  })
  app.post('/api/runs', async (req, res) => {
    const r = await engine.start(req.body.state, req.body.input)
    res.json(r)
  })
  app.param('id', (req, res, next, id) => {
    const r = engine.runs.get(id)
    if (!r) return res.status(404).json({ error: '找不到运行' })
    res.locals.r = r
    next()
  })
  app.post('/api/runs/:id/stop', async (req, res) => {
    await engine.stop(req.params.id)
    res.json(res.locals.r)
  })
  app.post('/api/runs/:id/retry', async (req, res) => {
    const r = res.locals.r
    check(['失败', '已取消', '待修改'].includes(r.status), '此状态不可重试')
    const review = req.body.reviewAgent
      ? await reviewRecovery(disk, r, state, req.body.reviewAgent)
      : undefined
    const recovery =
      review?.recovery ?? (req.body.recover === true ? await loadRecovery(disk, r) : undefined)
    if (req.body.recover === true) check(r.recoveryFiles && recovery, '没有可恢复的首轮成果')
    const files = await Promise.all(
      r.inputs.map(async (f) => ({ name: f.name, content: (await disk.verify(f)).toString() })),
    )
    res.json(
      await engine.start(
        review?.state ?? { active: r.flow.id, flows: [migrateReturn(r.flow)], agents: r.agents },
        { requestId: req.body.requestId, requirement: r.requirement, files },
        recovery,
      ),
    )
  })
  app.get('/api/runs/:id/file', async (req, res) => {
    const r = res.locals.r
    check(r.status === '已交付', '尚未交付')
    const file = r.output.find((f) => f.name === req.query.name)
    check(file, '没有对应的交付文件')
    const bytes = await disk.verify(file)
    if (req.query.preview === '1') return res.type('text/plain').send(bytes.toString('utf8'))
    res.set(
      'Content-Disposition',
      "attachment; filename*=UTF-8''" + encodeURIComponent(file.name.split('/').at(-1)),
    )
    res.type('application/octet-stream').send(bytes)
  })
  app.get('/api/runs/:id/zip', async (req, res) => {
    const r = res.locals.r
    check(r.status === '已交付', '尚未交付')
    res.attachment('NCAGT-' + r.id + '.zip').send(await disk.archive(r.output))
  })
  app.use(express.static('dist', { dotfiles: 'deny' }))
  app.use((err, req, res, next) =>
    res.status(400).json({ error: err instanceof SyntaxError ? '无效 JSON' : err.message }),
  )
  return new Promise((resolve, reject) => {
    const server = app.listen(port, '127.0.0.1', () => {
      if (enableClients) clients.start()
      resolve(server)
    })
    server.on('close', () => clients.close())
    server.on('error', reject)
  })
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = await serve(Number(process.env.PORT || 4317))
  console.log('NCAGT v0.1.0  http://127.0.0.1:' + server.address().port)
}

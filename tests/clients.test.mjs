import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import { Connections, addLocalAgents } from '../server/connections.mjs'
import { Disk } from '../server/files.mjs'
import { localProviders } from '../src/graph.ts'
import { invoke } from '../server/models.mjs'
import { agyFailure, explainLegacyFailures } from '../server/quota.mjs'
import { setTimeout as sleep } from 'node:timers/promises'
await fs.mkdir('.work', { recursive: true })
async function setup(t) {
  const dir = await fs.mkdtemp('.work/clients-')
  const bins = Object.fromEntries(
    localProviders.map((p) => [
      p,
      { exe: process.execPath, args: [path.resolve('tests/fixture-client.mjs'), p] },
    ]),
  )
  const conn = new Connections(
    new Disk(dir),
    () => {},
    () => bins,
    async () => ({ AgLocal: [11500, 11501, 11500], ClaudeLocal: [] }),
  )
  t.after(async () => {
    conn.close()
    await sleep(200)
    await fs.rm(dir, { recursive: true, force: true })
  })
  await conn.refresh()
  return conn
}
test('四个本机适配器：桌面进程与协议状态分离，新会话并发隔离，忽略异会话消息', async (t) => {
  const conn = await setup(t)
  assert.equal(conn.rows.AgLocal.running, true)
  assert.equal(conn.rows.DshLocal.running, false)
  assert.deepEqual(conn.rows.AgLocal.ports, [11500, 11501])
  const seen = new Set()
  for (const p of localProviders) {
    assert.equal(conn.rows[p].ready, true, conn.rows[p].detail)
    let activity = 0
    const values = await Promise.all(
      ['alpha', 'beta'].map((prompt) =>
        conn.ask(p, {
          prompt,
          onActivity: () => activity++,
          model: 'auto',
          signal: AbortSignal.timeout(5000),
          workspace: prompt + '/workspace',
          onSession: async (id) => {
            assert.ok(!seen.has(id))
            seen.add(id)
          },
        }),
      ),
    )
    assert.deepEqual(values, ['alpha', 'beta'])
    assert.equal(activity, 2, p)
  }
  assert.equal(seen.size, 8)
})
test('Claude Code 鉴权失败保留明确分类，禁用重试且不泄漏原始内容', async (t) => {
  const conn = await setup(t)
  await assert.rejects(
    conn.ask('ClaudeLocal', {
      prompt: 'auth-fail',
      model: 'auto',
      signal: AbortSignal.timeout(5000),
      workspace: 'auth/workspace',
      onSession: async () => {},
    }),
    (e) =>
      e.code === 'MODEL_AUTH' &&
      e.retryable === false &&
      e.message.includes('Claude Code 未登录') &&
      !e.message.includes('secret-text'),
  )
  assert.equal(conn.rows.ClaudeLocal.ready, false)
  await conn.refresh(true)
  assert.equal(conn.rows.ClaudeLocal.ready, true)
})
test('Codex 在完成前报告独立会话，取消时无需等待客户端退出', async (t) => {
  const conn = await setup(t)
  const ac = new AbortController()
  let started = false
  await assert.rejects(
    conn.ask('CodexLocal', {
      prompt: 'hold',
      workspace: 'hold/workspace',
      model: 'auto',
      signal: AbortSignal.any([ac.signal, AbortSignal.timeout(2500)]),
      onSession: async () => {
        started = true
        ac.abort()
      },
    }),
  )
  assert.ok(started)
})
test('断开重连，取消会话不影响后续，重复会话 ID 直接拒绝', async (t) => {
  const c = await setup(t)
  const p = 'AgLocal'
  c.idle.get(p).close()
  assert.equal(c.rows[p].ready, false)
  await c.refresh(true)
  assert.equal(c.rows[p].ready, true)
  const opts = {
    model: 'auto',
    signal: AbortSignal.timeout(5000),
    workspace: 'task/workspace',
    onSession: async () => {},
  }
  const ac = new AbortController()
  await assert.rejects(
    c.ask(p, { ...opts, prompt: 'cancel', signal: ac.signal, onSession: async () => ac.abort() }),
  )
  assert.equal(await c.ask(p, { ...opts, prompt: 'new' }), 'new')
  c.used.has = () => true
  await assert.rejects(c.ask(p, { ...opts, prompt: 'duplicate' }), /复用/)
})
test('Antigravity 的配额错误不误报 JSON，状态在后续成功后恢复', async (t) => {
  const conn = await setup(t)
  const options = {
    model: 'auto',
    signal: AbortSignal.timeout(5000),
    workspace: 'quota/workspace',
    onSession: async () => {},
  }
  const msg =
    'Error 429, RESOURCE_EXHAUSTED. Quota exceeded for metric: demo, limit: 0, model: gemini-3.1-pro, secret-text'
  await assert.rejects(
    conn.ask('AgLocal', { ...options, prompt: msg }),
    (e) =>
      e.retryable === false &&
      e.code === 'MODEL_LIMIT' &&
      e.message.includes('配额上限为 0') &&
      !e.message.includes('secret-text'),
  )
  assert.equal(conn.rows.AgLocal.limitedModel, 'auto')
  const output = JSON.stringify({ completed: '测试 Error 429 与 RESOURCE_EXHAUSTED 的处理' })
  assert.equal(await conn.ask('AgLocal', { ...options, prompt: output }), output)
  assert.equal(conn.rows.AgLocal.limitedModel, undefined)
})
test('agy 日志需匹配会话、进程或历史时间，错误信息脱敏', async (t) => {
  const dir = await fs.mkdtemp('.work/agy-log-')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const sessionId = crypto.randomUUID()
  await fs.writeFile(
    path.join(dir, 'acp-server-20240101_000000-12345.log'),
    [
      'I0101 ChainedAuth: authenticated via gemini_api_key',
      'I0101 Created conversation ' + sessionId + ' (backend=example)',
      'E0101 errorreport.go:282] agent executor error: Error 429, Message: confidential',
      '* Quota exceeded for metric: requests, limit: 0, model: gemini-3.1-pro, description: test',
    ].join('\n'),
  )
  const err = await agyFailure({ sessionId, pid: 12345 }, dir)
  assert.match(err.message, /配额上限为 0.*Gemini API Key.*gemini-3.1-pro/)
  assert.ok(!err.message.includes('confidential'))
  assert.equal(await agyFailure({ sessionId, pid: 33333 }, dir), undefined)
  assert.equal(await agyFailure({ sessionId: crypto.randomUUID(), pid: 12345 }, dir), undefined)
  assert.equal(await agyFailure({ sessionId, ended: 1 }, dir), undefined)
  const node = {
    sessions: [{ provider: 'AgLocal', sessionId }],
    end: Date.now(),
    error: '本机 Agent 未返回有效 JSON',
  }
  await explainLegacyFailures({ rounds: [{ nodes: { front: node } }] }, dir)
  assert.equal(node.diagnosis, err.message)
  assert.equal(node.error, '本机 Agent 未返回有效 JSON')
})
test('本机适配引用不会覆盖已有配置，缺失通道时不回落', async () => {
  const prev = { id: 'local', provider: 'OpenAI' }
  const state = addLocalAgents({ agents: [prev] })
  assert.equal(state.agents.length, 5)
  assert.equal(state.agents[0], prev)
  assert.equal(addLocalAgents(state).agents.length, 5)
  await assert.rejects(invoke({ role: 'front' }, { member: state.agents[1] }), /连接服务未启动/)
})

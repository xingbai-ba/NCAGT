import test from 'node:test'
import assert from 'node:assert/strict'
import { invoke, noSecrets } from '../server/models.mjs'
import { local } from '../server/main.mjs'
import { serve } from '../server/main.mjs'
import fs from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
const context = { role: 'test', goal: '验证', files: [], tools: [] }
test('五类适配器的请求结构、隔离与返回解析（拦截 fetch，不联网）', async (t) => {
  const key = randomUUID()
  const suffix = 'ADAPTER_TEST'
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    calls.push({ url, opts })
    assert.ok(!opts.body.includes(key) && !url.includes(key))
    const content = '{"note":"ok"}'
    return Response.json(
      url.includes('googleapis')
        ? { candidates: [{ content: { parts: [{ text: content }] } }] }
        : url.includes('api/chat')
          ? { message: { content } }
          : { choices: [{ message: { content } }] },
    )
  })
  for (const provider of ['OpenAI', 'Gemini', 'DeepSeek', 'Compat', 'Ollama']) {
    const prefix = provider.toUpperCase()
    const member = { ...local, provider, credential: suffix, system: provider + ' 专属系统消息' }
    if (provider !== 'Ollama') process.env[prefix + '_KEY_' + suffix] = key
    if (provider === 'Compat') process.env['COMPAT_URL_' + suffix] = 'http://localhost:1234/v1'
    const result = await invoke(context, { member })
    assert.equal(result.note, 'ok')
    const { opts } = calls.at(-1)
    assert.match(opts.body, new RegExp(member.system))
    if (provider !== 'Ollama') assert.ok(Object.values(opts.headers).some((s) => s.includes(key)))
  }
  assert.equal(calls.length, 5)
  assert.throws(() => noSecrets({ system: key }), /凭据/)
})
test('凭据缺失和接口失败不回落 Mock', async (t) => {
  const member = { ...local, provider: 'OpenAI', credential: 'NCAGT_MISSING_TEST' }
  await assert.rejects(invoke(context, { member }), /未配置/)
  process.env.OPENAI_KEY_NCAGT_MISSING_TEST = randomUUID()
  t.mock.method(globalThis, 'fetch', async () => new Response('private error', { status: 429 }))
  await assert.rejects(invoke(context, { member }), /HTTP 429$/)
})
test('本机 API 阻断跨站、伪造密钥配置和非法下载', async (t) => {
  await fs.mkdir('.work', { recursive: true })
  const dir = await fs.mkdtemp('.work/http-')
  const server = await serve(0, dir)
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await fs.rm(dir, { recursive: true, force: true })
  })
  const base = 'http://127.0.0.1:' + server.address().port + '/api/'
  const state = await (await fetch(base + 'state')).json()
  const options = {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(state),
  }
  assert.equal(
    (
      await fetch(base + 'state', {
        ...options,
        headers: { ...options.headers, origin: 'https://example.invalid' },
      })
    ).status,
    403,
  )
  state.agents[0].apiKey = 'private'
  assert.equal((await fetch(base + 'state', { ...options, body: JSON.stringify(state) })).status, 400)
  assert.equal((await fetch(base + 'runs/bad/file?name=../a')).status, 404)
})

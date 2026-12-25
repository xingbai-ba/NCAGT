// Local transport double. No external model calls or real account access.
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
const [p, ...args] = process.argv.slice(2)
const emit = (data) => console.log(JSON.stringify(data))
const input = createInterface({ input: process.stdin })
const reply = (id, result) => emit({ jsonrpc: '2.0', id, result })
const sessionId = randomUUID()
assert.ok(!process.env.COMPAT_KEY_DEFAULT && !process.env.CODEX_THREAD_ID)
assert.ok(!args.some((x) => ['--resume', '--continue', 'resume', '--conversation'].includes(x)))
if (args[0] === 'login') {
  console.error('Logged in using ChatGPT')
  process.exit(0)
}
if (args.includes('auth')) {
  assert.deepEqual(args, ['--safe-mode', '--setting-sources', 'user', 'auth', 'status', '--json'])
  emit({ loggedIn: true })
  process.exit(0)
}
if (args[0] === 'exec' || args[0] === '--print') {
  let content = ''
  for await (const line of input) content += line
  if (p === 'ClaudeLocal') {
    assert.equal(args[args.indexOf('--tools') + 1], '')
    const id = args[args.indexOf('--session-id') + 1]
    assert.ok(args.includes('--safe-mode'))
    assert.equal(args[args.indexOf('--setting-sources') + 1], 'user')
    if (content === 'auth-fail') {
      emit({
        type: 'assistant',
        session_id: id,
        error: 'authentication_failed',
        message: { content: 'secret-text' },
      })
      process.exitCode = 1
    }
    assert.ok(
      args.includes('stream-json') &&
        args.includes('--include-partial-messages') &&
        args.includes('--verbose'),
    )
    for (const sid of ['unrelated', id])
      emit({
        type: 'stream_event',
        session_id: sid,
        event: { type: 'content_block_delta', delta: { text: 'partial' } },
      })
    emit({ type: 'result', session_id: id, result: content })
  } else {
    assert.ok(args.includes('read-only'))
    emit({ type: 'thread.started', thread_id: sessionId })
    if (content === 'hold') await new Promise((r) => setTimeout(r, 4000))
    emit({ type: 'item.completed', item: { type: 'agent_message', text: content } })
    emit({ type: 'turn.completed' })
  }
} else {
  for await (const line of input) {
    const { id, method, params, result } = JSON.parse(line)
    if (method === 'initialize') reply(id, { protocolVersion: 1 })
    else if (method === 'session/new') {
      assert.ok(params.cwd.endsWith('workspace'))
      reply(id, { sessionId })
    } else if (method === 'session/prompt') {
      assert.equal(params.sessionId, sessionId)
      const text = params.prompt[0].text
      if (text === 'cancel') continue
      for (const sid of ['another-session', sessionId]) {
        emit({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: sid === sessionId ? text : '不应收到的内容' },
            },
          },
        })
      }
      emit({ jsonrpc: '2.0', method: 'session/request_permission', id: 'approval' })
      reply(id, { stopReason: 'end_turn' })
    } else if (id === 'approval') assert.equal(result.outcome.outcome, 'cancelled')
    else if (method === 'session/cancel') break
    else throw Error('unexpected method')
  }
}

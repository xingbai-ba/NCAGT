import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { existsSync } from 'node:fs'
import { agyFailure, quotaError, claudeLoginMessage, claudeAuthFailure } from './quota.mjs'

// Use the same login sources for probing and running. Ignore project settings and custom hooks.
export const claudeProfile = ['--safe-mode', '--setting-sources', 'user']

// Only machine-local configuration can choose an executable. Never resolve from the run directory.
export function binaries(env = process.env) {
  const home = env.USERPROFILE || env.HOME,
    local = env.LOCALAPPDATA,
    roaming = env.APPDATA
  const find = (envKey, paths, args = []) => {
    const exe = [env[envKey], ...paths].find((x) => x && path.isAbsolute(x) && existsSync(x))
    return exe ? { exe, args } : null
  }
  const npm = roaming + '/npm/node_modules'
  const dsh =
    local + '/Programs/DeepSeek Harness/resources/app/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'
  const ds = env.NCAGT_DSH_ENTRY || dsh
  return {
    CodexLocal: find('NCAGT_CODEX_EXE', [
      npm +
        '/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe',
      home + '/.local/bin/codex.exe',
      home + '/.local/bin/codex',
      '/usr/local/bin/codex',
    ]),
    ClaudeLocal: find('NCAGT_CLAUDE_EXE', [
      home + '/.local/bin/claude.exe',
      npm + '/@anthropic-ai/claude-code/bin/claude.exe',
      home + '/.local/bin/claude',
      '/usr/local/bin/claude',
    ]),
    AgLocal: find('NCAGT_AGY_EXE', [
      home + '/.gemini/bin/agy.exe',
      home + '/.local/bin/agy.exe',
      home + '/.gemini/bin/agy',
      home + '/.local/bin/agy',
    ]),
    DshLocal: path.isAbsolute(ds) && existsSync(ds) ? { exe: process.execPath, args: [ds] } : null,
  }
}
export function clientEnv(provider) {
  const env = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (
      /^(systemroot|windir|comspec|pathext|path|temp|tmp|home|userprofile|homedrive|homepath|username|appdata|localappdata|programdata|programfiles(\(x86\))?|processor_architecture|lang|term|https?_proxy|all_proxy|no_proxy|node_extra_ca_certs|ssl_cert_file)$/i.test(
        k,
      )
    )
      env[k] = v
  }
  const allowed =
    {
      CodexLocal: ['CODEX_HOME', 'OPENAI_API_KEY'],
      ClaudeLocal: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR'],
      DshLocal: ['DSH_HOME', 'DEEPSEEK_API_KEY'],
      AgLocal: ['GEMINI_API_KEY'],
    }[provider] || []
  for (const key of allowed) if (process.env[key]) env[key] = process.env[key]
  return { ...env, NO_COLOR: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }
}
function start(bin, args, provider, cwd) {
  const p = spawn(bin.exe, [...bin.args, ...args], {
    cwd,
    windowsHide: true,
    shell: false,
    env: clientEnv(provider),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  p.stdin.on('error', () => {})
  p.stderr.resume()
  return p
}
export function runOnce(bin, args, provider, cwd, signal, input = '', includeStderr = false, onRecord) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const p = start(bin, args, provider, cwd)
    let data = '',
      end = false
    const abort = () => finish(Error('本机调用已取消或超时'))
    const finish = (err) => {
      if (end) return
      end = true
      signal.removeEventListener('abort', abort)
      if (err) {
        p.kill()
        reject(err)
      } else resolve(data)
    }
    const collect = (chunk) => {
      data += chunk
      if (data.length > 12000000) finish(Error('本机响应过大'))
    }
    if (onRecord) {
      // Process JSONL as it arrives. Never persist model deltas, verbose tracing or stderr.
      let size = 0
      let pending = Promise.resolve()
      const stream = createInterface({ input: p.stdout, crlfDelay: Infinity })
      p.stdout.on('data', (chunk) => {
        size += chunk.length
        if (size > 32000000) finish(Error('本机响应过大'))
      })
      stream.on('line', (line) => {
        if (end || !line.trim()) return
        let record
        try {
          record = JSON.parse(line)
        } catch {
          return
        }
        if (!record || typeof record !== 'object') return
        try {
          const result = onRecord(record)
          if (result?.then) pending = Promise.all([pending, result]).catch(finish)
        } catch (err) {
          finish(err)
        }
      })
      p.on('close', (code) => pending.then(() => complete(code)))
    } else {
      p.stdout.setEncoding('utf8').on('data', collect)
      p.on('close', (code) => complete(code))
    }
    if (includeStderr) p.stderr.setEncoding('utf8').on('data', collect)
    signal.addEventListener('abort', abort, { once: true })
    p.on('error', () => finish(Error('本机程序启动失败')))
    function complete(code) {
      const name = provider === 'ClaudeLocal' ? 'Claude Code' : 'Codex CLI'
      finish(code === 0 ? null : Error(name + ' 退出码 ' + code + '，未收到明确错误原因'))
    }
    p.stdin.end(input)
  })
}

// A single ACP process is leased to exactly one invocation. Only session/new is allowed.
export class Acp {
  constructor(bin, provider, cwd, onClose = () => {}) {
    this.pending = new Map()
    this.seq = 0
    this.provider = provider
    this.onClose = onClose
    const args =
      provider === 'AgLocal'
        ? [
            'acp',
            '--stdio',
            '--sandbox',
            '--disable-telemetry',
            '--include-default-customizations=false',
          ]
        : ['--profile', 'acp']
    this.p = start(bin, args, provider, cwd)
    this.p.once('error', () => this.close())
    this.p.once('exit', () => this.close())
    const lines = createInterface({ input: this.p.stdout, crlfDelay: Infinity })
    lines.on('line', (line) => {
      let m
      try {
        m = JSON.parse(line)
      } catch {
        return
      }
      if (!m || m.jsonrpc !== '2.0') return
      if (m.method && m.id != null) {
        // No permission escalation, terminal, MCP, or client filesystem capabilities.
        if (m.method === 'session/request_permission')
          this.send({ id: m.id, result: { outcome: { outcome: 'cancelled' } } })
        else this.send({ id: m.id, error: { code: -32601, message: 'Unsupported client request' } })
      } else if (m.method === 'session/update') {
        if (this.session && m.params?.sessionId === this.session) {
          const u = m.params.update
          if (
            ['agent_message_chunk', 'agent_thought_chunk'].includes(u?.sessionUpdate) &&
            u.content?.type === 'text' &&
            typeof u.content.text === 'string' &&
            u.content.text.length > 0
          ) {
            this.onActivity?.()
            if (u.sessionUpdate !== 'agent_message_chunk') return
            this.text += u.content.text
            if (this.text.length > 6000000) this.close()
          }
        }
      } else if (!m.method && this.pending.has(m.id)) {
        const waiter = this.pending.get(m.id)
        this.pending.delete(m.id)
        if (m.error)
          waiter.reject(
            quotaError('code ' + Number(m.error.code) + ' ' + String(m.error.message || '')) ??
              Error(waiter.method + ' 失败（' + String(Number(m.error.code)) + '），请检查授权或模型'),
          )
        else waiter.resolve(m.result)
      }
    })
  }
  send(msg) {
    if (!this.closed) this.p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
  }
  async call(method, params, signal) {
    signal.throwIfAborted()
    if (this.closed) throw Error('ACP 已断开')
    const id = ++this.seq
    const abort = () => this.close()
    signal.addEventListener('abort', abort, { once: true })
    try {
      return await new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject, method })
        this.send({ id, method, params })
      })
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }
  async init(signal) {
    const info = await this.call(
      'initialize',
      { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'NCAGT', version: '0.1.0' } },
      signal,
    )
    if (info?.protocolVersion !== 1) throw Error('不支持的 ACP 版本')
    return this
  }
  async ask({ cwd, signal, prompt, model, onSession, onActivity }) {
    if (this.used) throw Error('禁止复用会话')
    this.used = true
    const result = await this.call('session/new', { cwd, mcpServers: [] }, signal)
    const sessionId = result?.sessionId
    await onSession(sessionId)
    this.session = sessionId
    this.onActivity = onActivity
    this.text = ''
    if (model !== 'auto') {
      const option = result.configOptions?.find((o) => o.category === 'model' || o.id === 'model')
      if (option)
        await this.call(
          'session/set_config_option',
          { sessionId, configId: option.id, value: model },
          signal,
        )
      else if (result.models?.availableModels?.some((m) => m.modelId === model))
        await this.call('session/set_model', { sessionId, modelId: model }, signal)
      else throw Error('此通道不支持指定模型，请选 auto')
    }
    let done
    try {
      done = await this.call(
        'session/prompt',
        { sessionId, prompt: [{ type: 'text', text: prompt }] },
        signal,
      )
    } catch (err) {
      signal.throwIfAborted()
      if (this.provider === 'AgLocal') {
        const cause = await agyFailure({ sessionId, pid: this.p.pid })
        if (cause) throw cause
      }
      throw err
    }
    // A valid work product can itself describe rate limits. Only diagnose non-JSON replies.
    if (!/^\s*(?:\{(?!\s*"error"\s*:)|\x60{3})/.test(this.text) || done?.stopReason !== 'end_turn') {
      const cause =
        (this.provider === 'AgLocal' && (await agyFailure({ sessionId, pid: this.p.pid }))) ||
        quotaError(this.text)
      if (cause) throw cause
    }
    if (done?.stopReason !== 'end_turn' || !this.text.trim())
      throw Error('ACP 未返回完整回答，请检查授权、额度或模型')
    this.finished = true
    return this.text
  }
  close() {
    if (this.closed) return
    this.closed = true
    for (const { reject } of this.pending.values()) reject(Error('ACP 连接已断开或调用超时'))
    this.pending.clear()
    if (this.session && !this.finished)
      this.p.stdin.end(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/cancel',
          params: { sessionId: this.session },
        }) + '\n',
      )
    else this.p.stdin.end()
    const timer = setTimeout(() => {
      if (this.p.exitCode === null) this.p.kill()
    }, 1800)
    timer.unref()
    this.onClose()
  }
}

export async function cliTask(bin, provider, { cwd, signal, prompt, model, onSession, onActivity }) {
  const custom = model === 'auto' ? [] : ['--model', model]
  if (provider === 'ClaudeLocal') {
    const id = randomUUID()
    await onSession(id)
    let data
    await runOnce(
      bin,
      [
        '--print',
        '--session-id',
        id,
        '--output-format',
        'stream-json',
        '--verbose',
        '--include-partial-messages',
        '--tools',
        '',
        '--strict-mcp-config',
        ...claudeProfile,
        '--permission-mode',
        'dontAsk',
        '--disable-slash-commands',
        ...custom,
      ],
      provider,
      cwd,
      signal,
      prompt,
      false,
      (event) => {
        if (event.session_id !== id) return
        if (['assistant', 'result'].includes(event.type) && claudeAuthFailure(event))
          throw Object.assign(Error(claudeLoginMessage), { code: 'MODEL_AUTH', retryable: false })
        if (event.type === 'result' && event.is_error) {
          const limit = quotaError(event.result)
          if (limit) throw limit
        }
        if (event.type === 'result') data = event
        else if (event.type === 'assistant' && event.message?.content?.length) onActivity?.()
        else if (event.type === 'stream_event' && event.event?.type === 'content_block_delta') {
          const delta = event.event.delta
          if (delta?.text || delta?.thinking || delta?.partial_json) onActivity?.()
        }
      },
    )
    if (!data || data.is_error || typeof data.result !== 'string')
      throw Error('Claude 未在指定新会话中返回结果')
    return data.result
  }
  if (provider !== 'CodexLocal') throw Error('未知本机提供商')
  let answer,
    completed = false,
    started = false
  await runOnce(
    bin,
    [
      'exec',
      '--json',
      '--ignore-user-config',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      '-c',
      'features.shell_tool=false',
      '-c',
      'features.multi_agent=false',
      ...custom,
      '-',
    ],
    provider,
    cwd,
    signal,
    prompt,
    false,
    (e) => {
      if (e.type === 'thread.started') {
        if (started) throw Error('Codex 返回多个线程')
        started = true
        return onSession(e.thread_id)
      }
      if (e.type === 'turn.failed') throw Error('Codex 调用失败')
      if (!started) return
      if (
        e.type === 'turn.started' ||
        (['item.started', 'item.updated', 'item.completed'].includes(e.type) && e.item?.type)
      )
        onActivity?.()
      if (e.type === 'item.completed' && e.item?.type === 'agent_message') answer = e.item.text
      if (e.type === 'turn.completed') completed = true
    },
  )
  if (!started || !completed || !answer) throw Error('Codex 新线程未返回完整结果')
  return answer
}

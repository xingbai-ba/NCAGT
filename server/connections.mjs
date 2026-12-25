import path from 'node:path'
import { localProviders, clientNames, isLocal, tools } from '../src/graph.ts'
import { claudeLoginMessage } from './quota.mjs'
import { Acp, binaries, cliTask, runOnce, claudeProfile } from './local-transport.mjs'

const acp = (p) => p === 'AgLocal' || p === 'DshLocal'
const channels = {
  CodexLocal: 'Codex CLI',
  ClaudeLocal: 'Claude Code',
  AgLocal: 'agy CLI · ACP',
  DshLocal: 'dsh · ACP',
}
export function addLocalAgents(state) {
  const agents = [...state.agents]
  for (const provider of localProviders) {
    const id = 'desktop-' + provider
    if (agents.length >= 100 || agents.some((a) => a.id === id || a.provider === provider)) continue
    agents.push({
      id,
      name: clientNames[provider],
      provider,
      model: 'auto',
      credential: 'DEFAULT',
      system: '',
      temperature: 0.3,
      tools: [...tools],
    })
  }
  return { ...state, agents }
}

// Inventory only listeners owned by these applications. Never send prompts or
// authentication material to a private Electron/debugging/host-bridge port.
const inventory = String.raw`
$ErrorActionPreference='Stop'
$list = @(Get-Process -Name Codex,Claude,Antigravity,language_server,'DeepSeek Harness' -ErrorAction SilentlyContinue)
$apps=@{}
foreach($p in $list){
 $exe=$p.Path
 if(!$exe){continue}
 $k=switch($p.ProcessName){
 'Codex' { if($exe -match '\\app\\(?:resources\\)?Codex\.exe$|\\Programs\\Codex\\Codex.exe$'){'CodexLocal'} }
 'Claude' { if($exe -notmatch 'claude-code|node_modules|\\.local\\bin'){'ClaudeLocal'} }
 'Antigravity' {'AgLocal'}
 'language_server' { if($exe -match '\\antigravity\\'){'AgLocal'} }
 'DeepSeek Harness' {'DshLocal'}
 }
 if($k){$apps[$p.Id]=$k}
}
$ports = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $apps.ContainsKey([int]$_.OwningProcess) -and $_.LocalAddress -in @('127.0.0.1','::1','0.0.0.0','::') })
$result=@{}
foreach($k in $apps.Values){
 $result[$k]=@(foreach($p in $ports){if($apps[[int]$p.OwningProcess] -eq $k){[int]$p.LocalPort}})
}
ConvertTo-Json -InputObject $result -Compress
`
export async function windowsInventory() {
  if (process.platform !== 'win32') return null
  const exe = path.join(
    process.env.SystemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  )
  const json = await runOnce(
    { exe, args: [] },
    ['-NoLogo', '-NonInteractive', '-NoProfile', '-Command', inventory],
    null,
    process.cwd(),
    AbortSignal.timeout(12000),
  )
  return JSON.parse(json)
}

export class Connections {
  constructor(disk, notify, discover = binaries, inventoryFn = windowsInventory) {
    this.disk = disk
    this.notify = notify
    this.discover = discover
    this.inventoryFn = inventoryFn
    this.clients = new Map()
    this.idle = new Map()
    this.inUse = new Set()
    this.used = new Set()
    this.lifetime = new AbortController()
    this.rows = Object.fromEntries(
      localProviders.map((p) => [
        p,
        {
          name: clientNames[p],
          channel: channels[p],
          running: null,
          ports: [],
          ready: false,
          detail: '检测中',
          active: 0,
          checked: 0,
        },
      ]),
    )
  }
  update(provider, change) {
    if (this.closed) return
    Object.assign(this.rows[provider], change)
    this.notify(this.rows)
  }
  start() {
    this.refresh()
    this.timer = setInterval(() => this.refresh(), 7000)
    this.timer.unref()
  }
  async inventory() {
    try {
      const data = await this.inventoryFn()
      for (const p of localProviders) {
        const ports = [...new Set(data?.[p] || [])].filter(Number.isInteger).sort((a, b) => a - b)
        this.rows[p].ports = ports
        this.rows[p].running = data === null ? null : Object.hasOwn(data, p)
      }
    } catch {
      for (const row of Object.values(this.rows)) {
        row.running = null
        row.ports = []
      }
    }
    if (!this.closed) this.notify(this.rows)
  }
  refresh(force = false) {
    if (this.scanning) return this.scanning
    this.scanning = Promise.allSettled([
      this.inventory(),
      ...localProviders.map((p) => this.probe(p, force)),
    ]).finally(() => {
      this.scanning = null
    })
    return this.scanning
  }
  async connect(p, bin, signal) {
    const cwd = path.dirname(await this.disk.locate('connections/' + p + '/cwd', true))
    signal.throwIfAborted()
    const rpc = new Acp(bin, p, cwd, () => {
      if (this.idle.get(p) === rpc) {
        this.idle.delete(p)
        this.update(p, { ready: false, detail: '通道断开，等待重连' })
      }
    })
    try {
      return await rpc.init(signal)
    } catch (e) {
      rpc.close()
      throw e
    }
  }
  async probe(p, force = false) {
    const bin = this.discover()[p]
    const row = this.rows[p]
    if (!bin) {
      this.idle.get(p)?.close()
      this.clients.delete(p)
      return this.update(p, { ready: false, detail: '未找到本机程序', checked: Date.now() })
    }
    if (
      !force &&
      row.ready &&
      Date.now() - row.checked < 45000 &&
      (!acp(p) || this.idle.has(p) || row.active)
    )
      return
    if (!force && !row.ready && Date.now() - row.checked < 12000) return
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(25000)])
    try {
      if (acp(p)) {
        if (force) this.idle.get(p)?.close()
        if (!this.idle.has(p)) {
          const rpc = await this.connect(p, bin, signal)
          if (this.closed || rpc.closed) {
            rpc.close()
            return
          }
          this.idle.set(p, rpc)
        }
      } else {
        const result = await runOnce(
          bin,
          p === 'CodexLocal' ? ['login', 'status'] : [...claudeProfile, 'auth', 'status', '--json'],
          p,
          process.cwd(),
          signal,
          '',
          p === 'CodexLocal',
        )
        const ok =
          p === 'CodexLocal' ? /logged in using/i.test(result) : JSON.parse(result).loggedIn === true
        if (!ok) throw Error('未登录')
      }
      this.clients.set(p, bin)
      this.update(p, {
        ready: true,
        detail: acp(p) ? '已连接 · 模型授权待验证' : '已登录 · 按任务启动',
        checked: Date.now(),
      })
    } catch {
      this.clients.delete(p)
      this.update(p, {
        ready: false,
        detail: acp(p) ? '握手失败，请检查客户端' : '登录检查失败，请检查 CLI',
        checked: Date.now(),
      })
    }
  }
  async ask(p, options) {
    if (!isLocal(p)) throw Error('未知客户端')
    if (!this.clients.has(p)) await this.refresh(true)
    const bin = this.clients.get(p)
    if (!bin)
      throw Object.assign(Error(clientNames[p] + ' · ' + this.rows[p].detail), { retryable: false })
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,95}$/.test(options.model))
      throw Error('请填入有效模型标识或 auto')
    const signal = AbortSignal.any([this.lifetime.signal, options.signal])
    signal.throwIfAborted()
    const cwd = path.dirname(await this.disk.locate(options.workspace + '/cwd', true))
    const onSession = async (id) => {
      signal.throwIfAborted()
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(id) || this.used.has(p + ':' + id))
        throw Error('缺少新会话 ID 或检测到会话复用')
      this.used.add(p + ':' + id)
      await options.onSession(id)
    }
    const request = { ...options, cwd, signal, onSession }
    let rpc
    this.update(p, { active: this.rows[p].active + 1 })
    try {
      let response
      if (acp(p)) {
        rpc = this.idle.get(p)
        this.idle.delete(p)
        rpc ??= await this.connect(p, bin, signal)
        this.inUse.add(rpc)
        response = await rpc.ask(request)
      } else response = await cliTask(bin, p, request)
      this.update(p, {
        lastResult: '上次会话已返回',
        ...(this.rows[p].limitedModel === options.model ? { limitedModel: undefined } : {}),
      })
      return response
    } catch (e) {
      if (e.code === 'MODEL_AUTH' && !signal.aborted) {
        this.clients.delete(p)
        this.update(p, {
          ready: false,
          detail: claudeLoginMessage,
          lastResult: '上次会话授权失败',
          checked: Date.now(),
        })
      } else if (['MODEL_LIMIT', 'MODEL_REGION'].includes(e.code) && !signal.aborted)
        this.update(p, { lastResult: e.message, limitedModel: options.model })
      else
        this.update(p, { lastResult: signal.aborted ? '上次调用中止' : '上次调用失败，查看节点日志' })
      throw e
    } finally {
      rpc?.close()
      this.inUse.delete(rpc)
      this.update(p, { active: this.rows[p].active - 1 })
      if (!this.closed && acp(p) && !this.rows[p].active) {
        this.update(p, { ready: false, detail: '正在准备下一会话', checked: 0 })
        this.refresh()
      }
    }
  }
  close() {
    this.closed = true
    clearInterval(this.timer)
    this.lifetime.abort()
    for (const rpc of [...this.idle.values(), ...this.inUse]) rpc.close()
  }
}

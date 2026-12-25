import {
  createContext,
  useContext,
  useState,
  useLayoutEffect,
  type ReactNode,
  type CSSProperties,
} from 'react'
import { Handle, Position, BaseEdge, useUpdateNodeInternals, type EdgeProps } from '@xyflow/react'
import {
  Waypoints,
  Network,
  PanelsTopLeft,
  Database,
  Code2,
  GitMerge,
  FlaskConical,
  ShieldCheck,
  Package,
  FolderOpen,
  Copy,
  Blocks,
  Download,
  FileText,
  Plus,
  Trash2,
  AlertCircle,
  LocateFixed,
} from 'lucide-react'
import {
  roles,
  reviewTarget,
  isLocal,
  clientNames,
  localProviders,
  type LocalProvider,
  providers,
  tools,
  uid,
  type Role,
  type Job,
  type Agent,
  type Flow,
  type Link,
} from './graph'
export type FileInfo = { name: string; size: number; version: string; ref: string }
type Handoff = {
  baseline?: {
    version: string
    document: string
    assignments: { id: string; paths: string[]; guidance: string }[]
  }
  baselineVersion?: string
  assignedPaths?: string[]
  goal: string
  task: string
  completed: string
  changed: FileInfo[]
  artifacts: FileInfo[]
  tests: string[]
  issues: string
  next: string
}
export type ClientState = {
  channel: string
  running: boolean | null
  ports: number[]
  detail: string
  ready: boolean
  lastResult?: string
  limitedModel?: string
  active: number
  checked: number
}
export type ClientMap = Partial<Record<LocalProvider, ClientState>>
export const ClientContext = createContext<ClientMap>({})
function connectionText(item?: ClientState, model?: string) {
  if (item?.ready && item.limitedModel && (!model || model === item.limitedModel)) return '上次受限'
  return item?.ready ? '已连接' : item?.detail === '检测中' || !item ? '检测中' : '未就绪'
}
export function ConnectionsPanel({
  refresh,
  scanning,
  close,
}: {
  refresh: () => void
  scanning: boolean
  close: () => void
}) {
  const clients = useContext(ClientContext)
  return (
    <section className="connections floating">
      <div className="row">
        <b>本机 Agent 连接</b>
        <button disabled={scanning} onClick={refresh}>
          {scanning ? '检测中…' : '重新检测'}
        </button>
        <button className="bare" aria-label="关闭连接面板" onClick={close}>
          ×
        </button>
      </div>
      {localProviders.map((p) => {
        const info = clients[p]
        return (
          <div className="clientrow" key={p}>
            <div className="row">
              <b>{clientNames[p]}</b>
              <Status value={info?.active ? '执行中' : connectionText(info)} />
            </div>
            <p>
              {info?.channel} · {info?.detail || '检测中'}
            </p>
            <small>
              桌面{info?.running == null ? '状态未知' : info.running ? '运行中' : '未运行'} ·{' '}
              {info?.ports.length ? '监听 ' + info.ports.join(' / ') : '未发现监听端口'}
            </small>
            {info?.lastResult && <small> · {info.lastResult}</small>}
          </div>
        )
      })}
      <p>
        监听端口仅作识别。任务通过本机 CLI 或 ACP
        新建会话，不会续接桌面聊天。已连接只代表通道就绪，模型额度以实际调用为准。
      </p>
    </section>
  )
}
type Result = {
  testReport?: { approved: boolean; evidence: string; issues: string[]; changes: string }
  sessions?: { provider: string; sessionId: string; attempt: number }[]
  status: string
  start?: number
  end?: number
  files?: FileInfo[]
  handoff?: Handoff
  error?: string
  diagnosis?: string
  errorCode?: string
  attempt?: number
  lastActivity?: number
  recovered?: boolean
  reused?: number
}
export type Round = {
  index: number
  repairs?: string[]
  dispatcher?: 'review' | 'command'
  direct?: Link[]
  nodes: Record<string, Result>
  plan?: {
    goal: string
    criteria: string
    edges: Link[]
    tasks: { id: string; task: string; expected: string }[]
  }
  report?: {
    origin?: 'review' | 'test'
    source?: string
    returned?: boolean
    dispatch?: 'review' | 'command'
    repairs?: { id: string; task: string; expected: string }[]
    approved: boolean
    issues: string[]
    changes: string
    evidence: string
    affected: string[]
  }
}
export type Run = {
  id: string
  created: number
  commandOrder: number
  pauseReason?: string
  requirement: string
  status: string
  flow: Flow
  agents: Agent[]
  rounds: Round[]
  output: FileInfo[]
  deliveryPath?: string
  recoveryFiles?: number
  recoveryIssue?: string
  recoveredFrom?: string
  resumeAt?: 'review'
  error?: string
  events: { seq: number; round: number; at: number; text: string; nodeId?: string; type: string }[]
}
export const icons = {
  command: Waypoints,
  architecture: Network,
  front: PanelsTopLeft,
  back: Database,
  code: Code2,
  merge: GitMerge,
  test: FlaskConical,
  review: ShieldCheck,
  pack: Package,
  custom: Blocks,
}
export const colors = {
  command: '#609fff',
  architecture: '#46d3e1',
  front: '#ab93fc',
  back: '#40c6c5',
  code: '#7aadff',
  merge: '#e6a665',
  test: '#ed88bc',
  review: '#51c998',
  pack: '#6eb4ff',
  custom: '#adbacb',
}
export const roleList = Object.keys(roles) as Role[]
export const tint = (role: Role) => ({ '--accent': colors[role] }) as CSSProperties
export function Field({ name, children }: { name: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{name}</span>
      {children}
    </label>
  )
}
export function ToolList({ value, set }: { value: Agent['tools']; set: (v: Agent['tools']) => void }) {
  return (
    <div className="tools">
      {tools.map((t) => (
        <label key={t}>
          <input
            type="checkbox"
            checked={value.includes(t)}
            onChange={(e) => set(e.target.checked ? [...value, t] : value.filter((v) => v !== t))}
          />
          {{ read: '读取', write: '写入', check: '语法检查' }[t]}
        </label>
      ))}
    </div>
  )
}
export function Bind({
  agents,
  n,
  change,
}: {
  agents: Agent[]
  n: Job
  change: (v: Partial<Job>) => void
}) {
  const clients = useContext(ClientContext)
  return (
    <select
      aria-label={n.name + '负责 Agent'}
      className="nodrag nowheel"
      value={n.agentId}
      onChange={(e) => change({ agentId: e.target.value })}
    >
      <option value="">未绑定</option>
      {agents.map((a) => (
        <option value={a.id} key={a.id}>
          {a.name}
          {isLocal(a.provider) ? ' · ' + connectionText(clients[a.provider], a.model) : ''}
        </option>
      ))}
    </select>
  )
}
export function Status({ value }: { value: string }) {
  return (
    <span className="status" data-status={value}>
      <i />
      {value}
    </span>
  )
}
export function FeedbackEdge({
  id,
  sourceX: sx,
  sourceY: sy,
  targetX: tx,
  targetY: ty,
  data,
  markerEnd,
  style,
  interactionWidth,
}: EdgeProps) {
  const y = Math.min(sy, ty, Number(data?.top ?? Infinity)) - 49
  const side = Math.sign(tx - sx) || 1
  const bend = Math.min(23, Math.abs(tx - sx) / 2)
  const path =
    Math.abs(tx - sx) > 50
      ? `M${sx},${sy} V${y + bend} Q${sx},${y} ${sx + side * bend},${y} H${tx - side * bend} Q${tx},${y} ${tx},${y + bend} V${ty}`
      : `M${sx},${sy} C${sx},${sy - 60} ${sx + 154},${sy - 40} ${sx + 154},${(ty + sy) / 2} S${tx},${ty - 65} ${tx},${ty}`
  return (
    <BaseEdge
      id={id}
      path={path}
      style={style}
      markerEnd={markerEnd}
      interactionWidth={interactionWidth}
      label={data?.triggered ? '已退回指挥' : data?.fallback ? '超出范围交指挥' : '验收返工'}
      labelX={Math.abs(tx - sx) > 50 ? (sx + tx) / 2 : sx + 154}
      labelY={Math.abs(tx - sx) > 50 ? y : (ty + sy) / 2}
      labelStyle={{ fill: '#ffc488', fontSize: 14, fontWeight: 600 }}
      labelBgStyle={{ fill: '#34291f', stroke: '#805b36' }}
      labelBgPadding={[9, 5]}
      labelBgBorderRadius={6}
    />
  )
}
export function ReviewDispatchEdge({
  id,
  sourceX: sx,
  sourceY: sy,
  targetX: tx,
  targetY: ty,
  data,
  markerEnd,
  style,
  interactionWidth,
}: EdgeProps) {
  const y = Number(data?.lane)
  const x = tx + 31
  const path =
    'M' +
    sx +
    ',' +
    sy +
    ' V' +
    (y + 14) +
    ' Q' +
    sx +
    ',' +
    y +
    ' ' +
    (sx - 14) +
    ',' +
    y +
    ' H' +
    x +
    ' V' +
    ty +
    ' H' +
    tx
  return (
    <BaseEdge
      {...{ id, path, markerEnd, style, interactionWidth }}
      label={data?.caption ? '验收直派' : undefined}
      labelX={sx - 122}
      labelY={y}
      labelStyle={{ fill: '#82eed2', fontSize: 14, fontWeight: 600 }}
      labelBgStyle={{ fill: '#14332f', stroke: '#357d70' }}
      labelBgPadding={[9, 5]}
      labelBgBorderRadius={6}
    />
  )
}
// Route around the architect, leaving its first-round edges visible.
export function RepairEdge({
  id,
  sourceX: sx,
  sourceY: sy,
  targetX: tx,
  targetY: ty,
  data,
  style,
  markerEnd,
  interactionWidth,
}: EdgeProps) {
  const lane = Number(data?.lane)
  const offset = Number(data?.offset)
  const left = sx + offset,
    right = tx - offset
  const path =
    tx - sx > offset * 2
      ? 'M' + sx + ',' + sy + ' H' + left + ' V' + lane + ' H' + right + ' V' + ty + ' H' + tx
      : 'M' +
        sx +
        ',' +
        sy +
        ' C' +
        (sx + 80) +
        ',' +
        lane +
        ' ' +
        (tx - 80) +
        ',' +
        lane +
        ' ' +
        tx +
        ',' +
        ty
  return (
    <BaseEdge
      {...{ id, path, style, markerEnd, interactionWidth }}
      label={data?.label ? '按需直派' : undefined}
      labelX={(sx + tx) / 2}
      labelY={lane}
      labelStyle={{ fill: '#c9b8ff', fontSize: 14, fontWeight: 600 }}
      labelBgStyle={{ fill: '#29243d', stroke: '#685899' }}
      labelBgPadding={[9, 5]}
      labelBgBorderRadius={6}
    />
  )
}
function resultLabel(s: Result) {
  return s.status === '已完成' && (s.recovered || s.reused) ? '已复用' : s.status
}

export function RunActivity({
  run,
  round,
  locate,
}: {
  run: Run
  round: Round
  locate: (job: Job) => void
}) {
  const jobs = run.flow.nodes.filter((job) => ['失败', '运行中'].includes(round.nodes[job.id]?.status))
  if (!jobs.length && (run.status !== '失败' || round !== run.rounds.at(-1))) return null
  return (
    <div className="activity floating" aria-label="本轮节点动态" aria-live="polite">
      {jobs.map((job) => {
        const s = round.nodes[job.id]
        const reason = s.diagnosis || s.error
        const agent = run.agents.find((a) => a.id === job.agentId)
        return (
          <button key={job.id} title={reason || '查看节点详情'} onClick={() => locate(job)}>
            <Status value={s.status} />
            <b>
              {job.name}
              {agent && jobs.length === 1 ? ' · ' + agent.name : ''}
            </b>
            {jobs.length === 1 && reason && <span className="activityReason">{reason}</span>}
            <LocateFixed size={15} />
          </button>
        )
      })}
      {!jobs.length && (
        <span className="danger">{run.error || run.events.at(-1)?.text || '运行失败'}</span>
      )}
    </div>
  )
}

export function NodeProgress({ run, round, job }: { run: Run; round: Round; job: Job }) {
  const s = round.nodes[job.id]
  if (!s) return null
  const agent = run.agents.find((a) => a.id === job.agentId)
  return (
    <section className="nodeProgress">
      <div className="row">
        <b>
          {job.name} · 第 {round.index} 轮
        </b>
        <Status value={resultLabel(s)} />
      </div>
      <small>
        本次绑定 · {agent?.name}
        {s.attempt && !s.recovered && !s.reused ? ' · 第 ' + s.attempt + ' 次尝试' : ''}
      </small>
      {s.reused && <small>沿用第 {s.reused} 轮成果，本轮未调用模型</small>}
      {round.direct?.some((e) => e.target === job.id) && (
        <small>
          {round.dispatcher === 'review' ? '验收直派 · 跳过指挥' : '指挥直派 · 沿用已核验的架构基线'}
        </small>
      )}
      {(s.diagnosis || s.error) && (
        <p className={s.status === '失败' ? 'danger' : 'warn'}>{s.diagnosis || s.error}</p>
      )}
    </section>
  )
}

type CardData = {
  n: Job
  agents: Agent[]
  result?: Result
  outside: boolean
  dual?: boolean
  usedAgent?: Agent
  change: (v: Partial<Job>) => void
}
export function Card({ data, selected }: { data: CardData; selected: boolean }) {
  const clients = useContext(ClientContext)
  const { n, agents, result: r, outside, change, usedAgent } = data
  const updatePorts = useUpdateNodeInternals()
  useLayoutEffect(() => {
    if (reviewTarget(n.role)) updatePorts(n.id)
  }, [data.dual, n.id, n.role, updatePorts])
  const Icon = icons[n.role],
    a = agents.find((a) => a.id === n.agentId)
  return (
    <div
      className={
        'node ' +
        (selected ? 'selected ' : '') +
        (r?.status === '运行中' ? 'running' : r?.status === '失败' ? 'failed' : '')
      }
      style={tint(n.role)}
    >
      {n.role !== 'command' && <Handle type="target" position={Position.Left} />}
      {data.dual && reviewTarget(n.role) && (
        <Handle
          id="reviewFix"
          type="target"
          position={Position.Right}
          className="fixPort"
          style={{ top: '15%' }}
          isConnectableStart={false}
          title="接收验收直派任务"
        />
      )}
      {n.role === 'command' && (
        <Handle
          className="feedback"
          id="return"
          type="target"
          position={Position.Top}
          title="接收验收返工"
          isConnectableStart={false}
        />
      )}

      {['review', 'command'].includes(n.role) && (
        <span className="returnHint">{n.role === 'review' ? '返工 ↗' : '整改 ↙'}</span>
      )}
      <header>
        <Icon size={18} />
        <b>{n.name}</b>
        {n.role === 'command' || n.role === 'review' ? (
          <small
            className="controllerBadge"
            title={
              n.role === 'command'
                ? '指挥 · 首轮规划与超出直派范围的返工'
                : data.dual
                  ? '验收 · 独立判定与按需直派'
                  : '验收 · 独立判定，当前未启用验收直派'
            }
          >
            {n.role === 'command' ? '第一主控' : '第二主控'}
          </small>
        ) : (
          <small>{roles[n.role]}</small>
        )}
      </header>
      <section>
        <Bind {...{ agents, n, change }} />
        <div className="model">
          {usedAgent &&
          (usedAgent.id !== a?.id ||
            usedAgent.model !== a?.model ||
            usedAgent.provider !== a?.provider) ? (
            <span className="warn" title="下拉框用于下一次运行">
              本次绑定 · {usedAgent.name} · {usedAgent.model === 'auto' ? '默认模型' : usedAgent.model}
            </span>
          ) : a && isLocal(a.provider) ? (
            <span className={clients[a.provider]?.ready ? 'clientgood' : 'warn'}>
              {clients[a.provider]?.channel || clientNames[a.provider]} ·{' '}
              {a.model === 'auto' ? '默认模型' : a.model}
            </span>
          ) : (
            a?.model || '请选择 Agent'
          )}
        </div>
        <div className="row">
          <Status value={outside ? '本次未参与' : r ? resultLabel(r) : '等待'} />
          <small>
            {r?.reused
              ? '复用 R' + r.reused
              : r?.start
                ? (((r.end || Date.now()) - r.start) / 1000).toFixed(1) + ' s'
                : '— s'}
          </small>
        </div>
        <div className="snippet" title={r?.diagnosis || r?.error}>
          {outside
            ? '原快照中没有此节点'
            : r?.diagnosis ||
              r?.error ||
              r?.handoff?.completed ||
              (r?.status === '运行中'
                ? r.recovered
                  ? '正在校验首轮成果'
                  : r.attempt
                    ? '第 ' + r.attempt + ' 次尝试'
                    : '正在执行'
                : n.task || '暂无输出')}
        </div>
      </section>
      {n.role !== 'pack' && <Handle type="source" position={Position.Right} />}
      {n.role === 'review' && (
        <Handle
          className="feedback"
          id="return"
          type="source"
          position={Position.Top}
          title="可退回指挥，或直派给开发岗位与代码整合"
          isConnectableEnd={false}
        />
      )}
    </div>
  )
}
export function AgentEditor({ agents, save }: { agents: Agent[]; save: (a: Agent[]) => void }) {
  const clients = useContext(ClientContext)
  const [id, setId] = useState(agents[0]?.id)
  const a = agents.find((a) => a.id === id) || agents[0]
  function update(v: Partial<Agent>) {
    save(agents.map((item) => (item === a ? { ...a, ...v } : item)))
  }
  const add = () => {
    const agent: Agent = {
      id: uid(),
      name: '新 Agent',
      model: 'Mock · Todo',
      system: '',
      credential: 'DEFAULT',
      provider: 'Mock',
      temperature: 0.3,
      tools: [...tools],
    }
    save([...agents, agent])
    setId(agent.id)
  }
  return (
    <>
      <div className="row">
        <b>Agent 管理</b>
        <button onClick={add}>
          <Plus />
          新增
        </button>
      </div>
      {a && (
        <>
          <Field name="配置">
            <select value={a.id} onChange={(e) => setId(e.target.value)}>
              {agents.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </Field>
          <Field name="名称">
            <input value={a.name} onChange={(e) => update({ name: e.target.value })} />
          </Field>
          <Field name="提供商">
            <select
              value={a.provider}
              onChange={(e) =>
                update({
                  provider: e.target.value as Agent['provider'],
                  model:
                    e.target.value === 'Mock'
                      ? 'Mock · Todo'
                      : isLocal(e.target.value)
                        ? 'auto'
                        : '填写模型名称',
                })
              }
            >
              {providers.map((p) => (
                <option key={p} value={p}>
                  {isLocal(p) ? clientNames[p] + ' · 本机' : p === 'Compat' ? 'OpenAI 兼容' : p}
                </option>
              ))}
            </select>
          </Field>
          <Field name="模型">
            <input value={a.model} onChange={(e) => update({ model: e.target.value })} />
          </Field>
          {isLocal(a.provider) && (
            <div className="clientrow">
              <Status value={connectionText(clients[a.provider], a.model)} />
              <p>
                {clients[a.provider]?.channel} · {clients[a.provider]?.detail}
              </p>
              {a.provider === 'AgLocal' && (
                <p>
                  Antigravity 通过 agy 命令行调用。模型和登录方式取决于 agy 配置，可能与桌面端不同。
                </p>
              )}
              <p>auto 沿用客户端默认模型。每次调用独立新建会话，输入会发给该客户端的模型服务。</p>
            </div>
          )}
          {a.provider !== 'Mock' && !isLocal(a.provider) && (
            <>
              <Field name="服务端凭据引用 · 禁填密钥">
                <input
                  maxLength={32}
                  value={a.credential}
                  onChange={(e) =>
                    update({ credential: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '') })
                  }
                />
              </Field>
              <p className="warn">真实接口未验证，需配置服务端 .env。输入文件可能发送至所选提供商。</p>
            </>
          )}
          <Field name="独立系统提示词">
            <textarea rows={5} value={a.system} onChange={(e) => update({ system: e.target.value })} />
          </Field>
          {!isLocal(a.provider) && (
            <Field name={'温度 · ' + a.temperature}>
              <input
                type="range"
                min="0"
                max="2"
                step=".1"
                value={a.temperature}
                onChange={(e) => update({ temperature: +e.target.value })}
              />
            </Field>
          )}
          <ToolList value={a.tools} set={(tools) => update({ tools })} />
          <p>节点工具权限取双方交集。</p>
          <button
            className="danger"
            onClick={() => {
              if (confirm('删除该配置并解除所有绑定？')) save(agents.filter((b) => a !== b))
            }}
          >
            <Trash2 />
            删除配置
          </button>
        </>
      )}
    </>
  )
}
export function JobForm({
  n,
  change,
  agents,
  remove,
  browse,
  picking,
}: {
  n: Job
  change: (v: Partial<Job>) => void
  agents: Agent[]
  remove: () => void
  browse: () => void
  picking: boolean
}) {
  const Icon = icons[n.role]
  const bound = agents.find((a) => a.id === n.agentId)
  const tracksActivity = bound && isLocal(bound.provider)
  return (
    <>
      <div className="row" style={tint(n.role)}>
        <b className="flex">
          <Icon color={colors[n.role]} />
          {roles[n.role]} · 节点设置
        </b>
        <button title="删除节点" onClick={remove}>
          <Trash2 />
        </button>
      </div>
      <Field name="节点名称">
        <input value={n.name} onChange={(e) => change({ name: e.target.value })} />
      </Field>
      <Field name="负责 Agent">
        <Bind {...{ n, agents, change }} />
      </Field>
      {n.role === 'architecture' && (
        <p>先确定接口、项目骨架与可写目录。只有基线校验通过，已启用的开发分支才会并行启动。</p>
      )}
      {n.role === 'pack' && (
        <div className="target">
          <div className="row">
            <b>目标文件夹</b>
            {n.destination && (
              <button
                className="bare"
                disabled={picking}
                onClick={() => change({ destination: undefined })}
              >
                恢复默认
              </button>
            )}
          </div>
          <p className="targetPath">{n.destination?.path || '默认保存到本次运行的 output 文件夹'}</p>
          <button onClick={browse} disabled={picking}>
            <FolderOpen />
            {picking ? '正在选择…' : n.destination ? '更换文件夹' : '选择文件夹'}
          </button>
          <small>
            {n.destination ? '验收通过后，新建独立项目子文件夹。' : '可另选本机文件夹保存项目。'}
          </small>
        </div>
      )}
      <Field name="任务说明">
        <textarea rows={2} value={n.task} onChange={(e) => change({ task: e.target.value })} />
      </Field>
      {n.role === 'custom' ? (
        <Field name="岗位提示词">
          <textarea rows={4} value={n.prompt} onChange={(e) => change({ prompt: e.target.value })} />
        </Field>
      ) : (
        <Field name="岗位提示词 · 固定">
          <textarea className="fixedPrompt" readOnly rows={5} value={n.prompt} />
        </Field>
      )}
      <Field name="独立上下文">
        <textarea rows={2} value={n.context} onChange={(e) => change({ context: e.target.value })} />
      </Field>
      <div className="row">
        {(['timeout', 'retries'] as const).map((k, i) => (
          <Field key={k} name={i ? '重试次数' : tracksActivity ? '无进度超时（秒）' : '超时（秒）'}>
            <input
              type="number"
              min={i ? 0 : 1}
              max={i ? 5 : 900}
              value={n[k]}
              onChange={(e) => change({ [k]: +e.target.value })}
            />
          </Field>
        ))}
      </div>
      {tracksActivity && <p>收到会话或生成进度后重新计时。客户端静默时仍会计时。</p>}
      <Field name="允许使用的工具">
        <ToolList value={n.tools} set={(tools) => change({ tools })} />
      </Field>
    </>
  )
}
export function Settings({ flow, edit }: { flow: Flow; edit: (v: Partial<Flow>) => void }) {
  return (
    <>
      <Field name="返工上限（0 – 10）">
        <input
          type="number"
          min={0}
          max={10}
          value={flow.limit}
          onChange={(e) => edit({ limit: +e.target.value })}
        />
      </Field>
      <Field name="Mock 演示策略">
        <select value={flow.demo} onChange={(e) => edit({ demo: e.target.value as Flow['demo'] })}>
          <option value="normal">正常验收</option>
          <option value="once">首轮遗漏删除功能</option>
          <option value="always">持续遗漏，验证暂停</option>
        </select>
      </Field>
      <p>Mock 仅生成待办清单示例。真实模型需在 Agent 管理中单独绑定。</p>
    </>
  )
}
export const endpoint = (r: Run) => '/api/runs/' + r.id
function DeliveryPath({ path }: { path: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="target">
      <div className="row">
        <b>项目保存位置</b>
        <button
          className="bare"
          onClick={async (e) => {
            const text = e.currentTarget.parentElement?.nextElementSibling
            try {
              await navigator.clipboard.writeText(path)
              setCopied(true)
              setTimeout(() => setCopied(false), 2000)
            } catch {
              if (text) window.getSelection()?.selectAllChildren(text)
            }
          }}
        >
          <Copy />
          {copied ? '已复制' : '复制路径'}
        </button>
      </div>
      <p className="targetPath">{path}</p>
    </div>
  )
}
export function Inspector({
  run: r,
  round,
  n,
  selectRound,
  preview,
  retry,
  resume,
  restore,
}: {
  run: Run
  round?: Round
  n?: Job
  selectRound: (i: number) => void
  preview: (url: string) => void
  retry: () => void
  resume: () => void
  restore: () => void
}) {
  const s = n && round?.nodes[n.id],
    p = round?.plan,
    report = round?.report
  const url = endpoint(r)
  const upstream = [...(round?.direct ?? []), ...(p?.edges ?? [])]
    .filter((e) => e.target === n?.id)
    .map((e) =>
      round?.dispatcher === 'review' && round.direct?.includes(e)
        ? r.rounds[round.index - 2]?.report?.repairs?.find((t) => t.id === n?.id)
        : round?.nodes[e.source]?.handoff,
    )
  const task = p?.tasks.find((t) => t.id === n?.id)
  const logs = r.events.filter((e) => (!n || e.nodeId === n.id) && e.round === round?.index)
  const done = Object.values(round?.nodes || {}).filter((s) =>
    ['已完成', '已跳过', '已交付'].includes(s.status),
  ).length
  return (
    <section className="run">
      <div className="row">
        <b>运行记录</b>
        <Status value={r.status} />
      </div>
      <p className="mono">{r.id}</p>
      {r.status === '等待指挥' && (
        <p className="warn">指挥正在处理其他指令，空闲后会按提交顺序自动接收。</p>
      )}
      <div className="row">
        <select
          aria-label="运行轮次"
          value={round?.index || 1}
          onChange={(e) => selectRound(+e.target.value)}
        >
          {r.rounds.map((o) => (
            <option key={o.index} value={o.index}>
              第 {o.index} 轮{' '}
              {o.report
                ? o.report.approved
                  ? '· 通过'
                  : o.report.origin === 'test'
                    ? '· 测试退回'
                    : o.report.returned === false
                      ? '· 待修改'
                      : '· 验收退回'
                : ''}
            </option>
          ))}
        </select>
        <span>
          {done} / {r.flow.nodes.length}
        </span>
      </div>
      <progress value={done} max={r.flow.nodes.length} />
      {round?.repairs && (
        <div className="target repairSummary">
          <b>本轮整改</b>
          <p>
            {r.flow.nodes
              .filter((job) => round.repairs?.includes(job.id))
              .map((job) => job.name)
              .join('、')}
          </p>
          {round.direct?.length ? (
            <p>
              {round.dispatcher === 'review' ? '验收直派' : '指挥直派'} ·{' '}
              {round.direct
                .map((edge) => r.flow.nodes.find((job) => job.id === edge.target)?.name)
                .join('、')}
            </p>
          ) : null}
          {r.flow.nodes.some((job) => round.nodes[job.id]?.reused) && (
            <small>
              已复用 ·{' '}
              {r.flow.nodes
                .filter((job) => round.nodes[job.id]?.reused)
                .map((job) => job.name)
                .join('、')}
            </small>
          )}
        </div>
      )}
      {r.error && <p className="warn">{r.error}</p>}
      <details open={!n && !r.recoveryFiles}>
        <summary>原始需求</summary>
        <p>{r.requirement}</p>
      </details>
      {!n &&
        round &&
        r.flow.nodes.map((job) => {
          const entry = round.nodes[job.id]
          const reason =
            entry?.diagnosis ||
            (entry?.errorCode &&
              ['MODEL_LIMIT', 'MODEL_REGION'].includes(entry.errorCode) &&
              entry.error)
          return reason ? (
            <p className="warn" key={job.id}>
              {job.name} · {reason}
            </p>
          ) : null
        })}
      {r.recoveryIssue && <p className="warn">{r.recoveryIssue}</p>}
      {r.recoveredFrom && (
        <p>
          {r.resumeAt === 'review' ? '已复用验收前的成果' : '已复用首轮计划与编码成果'} ·{' '}
          {r.recoveredFrom}
        </p>
      )}
      {r.recoveryFiles && (
        <div className="target">
          <b>已找回 {r.recoveryFiles} 个文件 · 待验收</b>
          <p>
            已修复首轮代码中的 JSON 换行转义。沿用原计划和 Agent 绑定，在新运行中继续整合、测试和验收。
          </p>
          <button className="primary" onClick={resume}>
            从代码整合继续
          </button>
        </div>
      )}
      {r.status === '待修改' && (
        <p className="warn">{r.pauseReason || '已达到返工上限，请调整配置或需求后重新运行。'}</p>
      )}
      {['失败', '已取消', '待修改'].includes(r.status) && (
        <div className="flex">
          <button title="沿用原输入和节点配置，旧版默认超时按岗位升级" onClick={retry}>
            重试快照
          </button>
          <button onClick={restore}>按快照新建</button>
        </div>
      )}
      {r.deliveryPath &&
        r.status === '已交付' &&
        (!n || n.role === 'pack') &&
        round?.index === r.rounds.length && <DeliveryPath path={r.deliveryPath} />}
      {r.output.length > 0 && !n && round?.index === r.rounds.length && (
        <div className="delivery">
          <a className="primary button" href={url + '/zip'}>
            <Download />
            下载 ZIP
          </a>
          {r.output.map((f) => {
            const path = url + '/file?name=' + encodeURIComponent(f.name)
            return (
              <div className="row" key={f.name}>
                <button className="bare" title="预览" onClick={() => preview(path + '&preview=1')}>
                  <FileText />
                  {f.name}
                </button>
                <a title="下载" href={path}>
                  <Download />
                </a>
              </div>
            )
          })}
        </div>
      )}
      {r.rounds
        .filter((o) => o.report && !o.report.approved && o !== round)
        .map((o) => (
          <button className="bare warn" key={o.index} onClick={() => selectRound(o.index)}>
            <AlertCircle />第 {o.index} 轮{o.report?.returned === false ? '未通过' : '退回'} ·{' '}
            {o.report?.origin === 'test' ? '测试 · ' : '验收 · '}
            {o.report?.issues.join('，')}
          </button>
        ))}
      {report && (
        <details open>
          <summary>
            {report.origin === 'test'
              ? '测试退回指挥'
              : report.approved
                ? '验收通过'
                : report.returned === false
                  ? '验收未通过'
                  : report.dispatch === 'review'
                    ? '验收直派返工'
                    : '验收退回指挥'}
          </summary>
          <p>
            {report.issues.join('，')} {report.changes}
          </p>
          <p>证据 · {report.evidence}</p>
          {report.repairs?.map((t) => (
            <p key={t.id}>
              <b>{r.flow.nodes.find((job) => job.id === t.id)?.name}</b> · {t.task}
              <br />
              回归标准 · {t.expected}
            </p>
          ))}
          {!report.repairs?.length &&
            report.affected.map((id) => (
              <small key={id}>{r.flow.nodes.find((n) => n.id === id)?.name} </small>
            ))}
        </details>
      )}
      {p && (
        <details>
          <summary>指挥计划</summary>
          <p>
            {p.goal} · {p.criteria}
          </p>
          {p.tasks.map((t) => (
            <p key={t.id}>
              {r.flow.nodes.find((n) => n.id === t.id)?.name} · {t.task} / {t.expected}
            </p>
          ))}
        </details>
      )}
      {n && (
        <>
          <p>
            {task?.task} {s?.diagnosis || s?.error || s?.handoff?.completed}
          </p>
          {s?.handoff?.baseline && (
            <div className="target">
              <b>架构基线 · {s.handoff.baseline.version.slice(0, 12)}</b>
              <p>{s.handoff.baseline.document}</p>
              {s.handoff.baseline.assignments.map((a) => (
                <details key={a.id}>
                  <summary>
                    {r.flow.nodes.find((x) => x.id === a.id)?.name} · {a.paths.join('、')}
                  </summary>
                  <p>{a.guidance}</p>
                </details>
              ))}
            </div>
          )}
          {s?.handoff?.baselineVersion && (
            <p>
              基线 {s.handoff.baselineVersion.slice(0, 12)} · 可写 {s.handoff.assignedPaths?.join('、')}
            </p>
          )}
          {s?.testReport && (
            <details open>
              <summary>{s.testReport.approved ? '复核结果 · 测试通过' : '复核结果 · 需整改'}</summary>
              <p>{s.testReport.evidence}</p>
              <p>{s.testReport.changes}</p>
            </details>
          )}
          {s?.recovered && <p>已复用首轮结果，未重新调用模型</p>}
          {!s?.reused && s?.lastActivity && (
            <p>
              第 {s.attempt} 次调用 · 最近进度 {new Date(s.lastActivity).toLocaleTimeString()}
            </p>
          )}
          {!s?.reused &&
            s?.sessions?.map((entry) => (
              <div className="session" key={entry.sessionId}>
                <small>
                  {isLocal(entry.provider) ? clientNames[entry.provider] : entry.provider} · 独立会话{' '}
                  {entry.attempt}
                </small>
                <p className="mono">{entry.sessionId}</p>
              </div>
            ))}
          <details>
            <summary>上游交接</summary>
            <pre>{JSON.stringify(upstream, null, 2)}</pre>
          </details>
          <details>
            <summary>产物与版本</summary>
            <pre>{JSON.stringify(s?.handoff, null, 2)}</pre>
          </details>
        </>
      )}
      <details open>
        <summary>执行日志</summary>
        {logs.map((e) => (
          <p key={e.seq}>
            <small>{new Date(e.at).toLocaleTimeString('zh-CN', { hour12: false })} </small>
            {e.text}
          </p>
        ))}
      </details>
    </section>
  )
}

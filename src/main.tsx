import React, { useState, useEffect, useRef, useCallback } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ReactFlow,
  ReactFlowProvider,
  Background,
  BackgroundVariant,
  MiniMap,
  MarkerType,
  useReactFlow,
  useStore,
  applyNodeChanges,
  SelectionMode,
  type Node,
  type Edge,
} from '@xyflow/react'
import {
  Boxes,
  Bot,
  History,
  Settings2,
  Plus,
  Copy,
  Play,
  Square,
  ChevronDown,
  Layers3,
  Download,
  Upload,
  Undo2,
  Redo2,
  Maximize,
  Minus,
  Paperclip,
  FolderOpen,
  ArrowUp,
  Check,
  Trash2,
  X,
  GripVertical,
  PanelRight,
  PanelLeft,
  Waypoints,
  BookOpen,
  CheckCircle2,
  CircleDashed,
  SquarePen,
  SquareStack,
} from 'lucide-react'
import '@xyflow/react/dist/style.css'
import './style.css'
import {
  empty,
  isLocal,
  localProviders,
  roles,
  uid,
  issues,
  edgeKey,
  isReviewReturn,
  isReviewDispatch,
  reviewTarget,
  setReviewDispatch,
  isRepairLink,
  development,
  migrateReturn,
  structural,
  makeJob,
  insertArchitecture,
  flowSchema,
  stateSchema,
  demoGoal,
  type Flow,
  type Job,
  type State,
  type Agent,
  type Role,
} from './graph'
import {
  icons,
  colors,
  tint,
  roleList,
  Card,
  JobForm,
  FeedbackEdge,
  ReviewDispatchEdge,
  RepairEdge,
  AgentEditor,
  ClientContext,
  ConnectionsPanel,
  type ClientMap,
  Settings,
  Inspector,
  RunActivity,
  NodeProgress,
  Status,
  type Run,
} from './ui'
import example from '../examples/todo.json'

const types = { job: Card }
const edgeTypes = { feedback: FeedbackEdge, repair: RepairEdge, reviewDispatch: ReviewDispatchEdge }
const tabs = ['节点库', 'Agent 管理', '运行历史', '设置']
const nav = [Boxes, Bot, History, Settings2]
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e))
async function api<T>(url: string, body?: unknown, method = 'POST'): Promise<T> {
  const res = await fetch(
    '/api/' + url,
    body ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {},
  )
  const value = await res.json()
  if (!res.ok) throw Error(value.error)
  return value
}
const inFlight = (r: Run) => r.status === '运行中' || r.status === '等待指挥'
const leader = (r: Run) => r.flow.nodes.find((n) => n.role === 'command')
function ZoomLabel() {
  const zoom = useStore((state) => state.transform[2])
  return <small>{Math.round(zoom * 100)}%</small>
}
function App({ initial }: { initial: State }) {
  const [state, setState] = useState(initial),
    [panel, setPanel] = useState(Number(localStorage.getItem('ncagt-panel') || '0')),
    [right, setRight] = useState(localStorage.getItem('ncagt-right') !== 'false')
  const [saved, setSaved] = useState('已保存'),
    [notice, show] = useState(''),
    [online, connect] = useState(false)
  const [clients, setClients] = useState<ClientMap>({})
  const [showClients, showConnections] = useState(false),
    [scanning, scan] = useState(false)
  const connected = localProviders.filter((p) => clients[p]?.ready).length
  async function refreshClients() {
    scan(true)
    try {
      setClients(await api<ClientMap>('clients/refresh', {}))
    } catch (e) {
      toast(msg(e))
    } finally {
      scan(false)
    }
  }
  const [records, record] = useState<Record<string, Run>>({}),
    [focus, setFocus] = useState(sessionStorage.getItem('ncagt-focus') || ''),
    [which, pick] = useState(0)
  const [queue, setQueue] = useState(false),
    [busy, setBusy] = useState(false),
    [goal, setGoal] = useState('')
  const [files, attach] = useState<{ name: string; content: string }[]>([])
  const [picking, setPicking] = useState(false)
  const [archivedId, setArchivedId] = useState('')
  const [archivedRound, setArchivedRound] = useState(0)
  const archived = records[archivedId]
  const [selected, select] = useState<string[]>([]),
    [lines, setLines] = useState<string[]>([])
  const [menu, context] = useState<{ x: number; y: number } | null>(null),
    [preview, view] = useState<string | null>(null)
  const [dimensions, measure] = useState<Record<string, { width: number; height: number }>>({})
  const [, tick] = useState(0)
  useEffect(() => {
    localStorage.setItem('ncagt-panel', String(panel))
    localStorage.setItem('ncagt-right', String(right))
  }, [panel, right])
  const history = useRef<{ past: Flow[]; future: Flow[] }>({ past: [], future: [] })
  const clipboard = useRef<Flow | null>(null),
    drag = useRef<Flow | null>(null)
  const upload = useRef<HTMLInputElement>(null),
    directory = useRef<HTMLInputElement>(null),
    importer = useRef<HTMLInputElement>(null),
    sidebar = useRef<HTMLElement>(null),
    canvas = useRef<HTMLDivElement>(null)
  const saveChain = useRef(Promise.resolve()),
    timer = useRef(0)
  const rf = useReactFlow()
  const locating = useRef(0)
  const { agents, flows, active } = state
  const f = flows.find((f) => f.id === active)!
  const runs = Object.values(records).sort((a, b) => b.created - a.created)
  const live = runs.filter(inFlight)
  const waiting = live
    .filter((r) => r.status === '等待指挥')
    .sort((a, b) => a.commandOrder - b.commandOrder)
  const current = live.filter((r) => r.flow.id === active)
  useEffect(() => {
    sessionStorage.setItem('ncagt-focus', focus)
  }, [focus])
  const run =
    runs.find((r) => r.id === focus && r.flow.id === active) ||
    current.find((r) => r.status === '运行中') ||
    current[0] ||
    runs.find((r) => r.flow.id === active)
  const round = run?.rounds[which - 1] || run?.rounds.at(-1)
  const command = f.nodes.find((n) => n.role === 'command'),
    commander = agents.find((a) => a.id === command?.agentId)
  const backlog = commander ? waiting.filter((r) => leader(r)?.agentId === commander.id) : []
  const planning =
    commander &&
    live.some((r) => {
      const node = leader(r)
      return node?.agentId === commander.id && r.rounds.at(-1)?.nodes[node.id]?.status === '运行中'
    })
  const n = selected.length === 1 ? f.nodes.find((n) => n.id === selected[0]) : undefined
  const problems = issues(f, agents)
  for (const node of f.nodes) {
    const a = agents.find((a) => a.id === node.agentId)
    if (
      node.role === 'command' &&
      a &&
      isLocal(a.provider) &&
      clients[a.provider] &&
      !clients[a.provider]?.ready
    )
      problems.push(node.name + ' · ' + a.name + ' ' + clients[a.provider]?.detail)
  }
  const toast = useCallback((s: string) => {
    show(s)
    clearTimeout(timer.current)
    timer.current = window.setTimeout(() => show(''), 5000)
  }, [])
  const receive = useCallback(
    (r: Run) =>
      record((prev) => (prev[r.id]?.events.length > r.events.length ? prev : { ...prev, [r.id]: r })),
    [],
  )
  useEffect(() => {
    const es = new EventSource('/api/events')
    es.onopen = () => connect(true)
    es.onerror = () => {
      connect(false)
      setClients({})
    }
    es.addEventListener('clients', (e) => setClients(JSON.parse(e.data)))
    es.onmessage = (e) => receive(JSON.parse(e.data))
    return () => es.close()
  }, [])
  useEffect(() => {
    if (!live.length) return
    const id = setInterval(() => tick((x) => x + 1), 500)
    return () => clearInterval(id)
  }, [live.length])
  useEffect(() => {
    let current = true,
      dirty = true
    if (state === initial) return
    const save = () => {
      saveChain.current = saveChain.current.then(async () => {
        try {
          await api('state', state, 'PUT')
          if (current) {
            dirty = false
            setSaved('已保存')
          }
        } catch (e) {
          if (current) {
            setSaved('保存失败')
            toast(msg(e))
          }
        }
      })
    }
    setSaved('保存中')
    const id = setTimeout(save, 240)
    const leave = () => {
      if (dirty && stateSchema.safeParse(state).success)
        void fetch('/api/state', {
          method: 'PUT',
          body: JSON.stringify(state),
          headers: { 'Content-Type': 'application/json' },
          keepalive: true,
        }).catch(() => {})
    }
    addEventListener('pagehide', leave)
    return () => {
      current = false
      clearTimeout(id)
      removeEventListener('pagehide', leave)
    }
  }, [state])
  function remember(before: Flow) {
    history.current = { past: [...history.current.past.slice(-59), before], future: [] }
  }
  function edit(v: Partial<Flow>, track = true) {
    const next = { ...f, ...v }
    const error = structural(next)
    if (error) {
      toast(error)
      return false
    }
    if (track) remember(f)
    setState((s) => ({
      ...s,
      flows: s.flows.map((item) => (item.id === active ? { ...item, ...v } : item)),
    }))
    return true
  }
  const latest = useRef(f)
  latest.current = f
  async function browse(nodeId: string) {
    setPicking(true)
    try {
      const destination = await api<Job['destination'] | null>('destination', {})
      if (!destination) return
      const flow = latest.current
      if (flow.id !== active || !flow.nodes.some((n) => n.id === nodeId && n.role === 'pack'))
        return toast('节点已切换，请重新选择文件夹')
      remember(flow)
      setState((s) => ({
        ...s,
        flows: s.flows.map((item) =>
          item.id !== flow.id
            ? item
            : { ...item, nodes: item.nodes.map((n) => (n.id === nodeId ? { ...n, destination } : n)) },
        ),
      }))
    } catch (e) {
      toast(msg(e))
    } finally {
      setPicking(false)
    }
  }
  function patch(id: string, v: Partial<Job>) {
    edit({ nodes: f.nodes.map((n) => (n.id === id ? { ...n, ...v } : n)) })
  }
  function travel(back: boolean) {
    const { past, future } = history.current
    const to = (back ? past : future).pop()
    if (to) {
      ;(back ? future : past).push(f)
      edit({ ...to, viewport: f.viewport }, false)
      select([])
      setLines([])
    }
  }
  function reset() {
    select([])
    setLines([])
    context(null)
    pick(0)
    setFocus('')
    history.current = { past: [], future: [] }
    setQueue(false)
    attach([])
    setGoal('')
  }
  useEffect(() => {
    document.querySelector('.tabs .active')?.scrollIntoView({ inline: 'nearest', block: 'nearest' })
  }, [active])
  function deleteFlow(item: Flow) {
    if (busy || live.some((r) => r.flow.id === item.id)) return toast('请等运行和排队任务结束后再删除')
    if (!confirm('删除工作流「' + item.name + '」？运行历史、已交付的项目文件和 Agent 配置都会保留。'))
      return
    const rest = flows.filter((x) => x.id !== item.id)
    if (!rest.length) rest.push(empty('工作流 01'))
    const next = item.id === active ? rest[Math.min(flows.indexOf(item), rest.length - 1)].id : active
    if (next !== active) reset()
    setState({ ...state, flows: rest, active: next })
  }
  function switchTo(id: string) {
    if (id !== active) {
      reset()
      setState((s) => ({ ...s, active: id }))
    }
  }
  function open(flow: Flow, extra: Agent[] = [], fit = false) {
    const error = structural(flow)
    if (error) return toast(error)
    const id = uid(),
      mapping = new Map<string, string>(),
      all = [...agents]
    for (const a of extra) {
      const existing = all.find((b) => b.id === a.id)
      if (!existing) all.push(a)
      else if (JSON.stringify(existing) !== JSON.stringify(a)) {
        const m = uid()
        mapping.set(a.id, m)
        all.push({ ...a, id: m })
      }
    }
    const next = {
      ...flow,
      id,
      nodes: flow.nodes.map((n) => ({ ...n, agentId: mapping.get(n.agentId) || n.agentId })),
    }
    const result = stateSchema.safeParse({ flows: [...flows, next], active: id, agents: all })
    if (!result.success) return toast('工作流或 Agent 配置无效，检查名称及数量')
    reset()
    setState(result.data)
    if (fit) setTimeout(() => rf.fitView({ padding: 0.07, maxZoom: 1 }), 100)
  }
  function template() {
    const a = agents.find((a) => a.provider === 'Mock' && a.tools.length === 3)
    const demo: Agent = a || {
      id: uid(),
      provider: 'Mock',
      model: 'Mock · Todo',
      credential: 'DEFAULT',
      temperature: 0.3,
      system: '',
      name: '本地演示',
      tools: ['read', 'write', 'check'],
    }
    open(
      {
        ...flowSchema.parse(example),
        nodes: flowSchema.parse(example).nodes.map((n) => ({ ...n, agentId: demo.id })),
      },
      a ? [] : [demo],
      true,
    )
    setGoal(demoGoal)
    setPanel(-1)
    setRight(true)
  }
  function rename(flow: Flow) {
    const name = prompt('工作流名称', flow.name)?.trim()
    if (name)
      setState({
        ...state,
        flows: flows.map((x) => (x.id === flow.id ? { ...x, name: name.slice(0, 96) } : x)),
      })
  }
  function saveAgents(list: Agent[]) {
    setState({
      ...state,
      agents: list,
      flows: flows.map((x) => ({
        ...x,
        nodes: x.nodes.map((n) => (list.some((a) => a.id === n.agentId) ? n : { ...n, agentId: '' })),
      })),
    })
  }
  function add(role: Role, at?: { x: number; y: number }) {
    if (!roleList.includes(role)) return
    const box = canvas.current!.getBoundingClientRect()
    const p = rf.screenToFlowPosition(
      at || { x: box.left + box.width / 2, y: box.top + box.height / 2 },
    )
    const pos = { x: p.x - 110, y: p.y - 90 }
    while (
      f.nodes.some((n) => Math.abs(n.position.x - pos.x) < 20 && Math.abs(n.position.y - pos.y) < 20)
    ) {
      pos.x += 34
      pos.y += 32
    }
    const node = makeJob(
      role,
      role === 'architecture' && commander ? commander.id : agents[0]?.id || '',
      pos.x,
      pos.y,
    )
    const added = role === 'architecture' ? insertArchitecture(f, node) : { nodes: [...f.nodes, node] }
    if (edit(added)) {
      select([node.id])
      setLines([])
      setRight(true)
    }
    context(null)
  }
  function remove() {
    edit({
      nodes: f.nodes.filter((n) => !selected.includes(n.id)),
      edges: f.edges.filter(
        (e) =>
          !lines.includes(edgeKey(e)) && !selected.includes(e.source) && !selected.includes(e.target),
      ),
    })
    select([])
    setLines([])
  }
  function copy() {
    if (!selected.length) return
    clipboard.current = {
      ...f,
      nodes: f.nodes.filter((n) => selected.includes(n.id)),
      edges: f.edges.filter((e) => selected.includes(e.source) && selected.includes(e.target)),
    }
  }
  function paste() {
    const src = clipboard.current
    if (!src) return
    const ids = new Map(src.nodes.map((n) => [n.id, uid()]))
    const nodes = src.nodes.map((n) => ({
      ...n,
      id: ids.get(n.id)!,
      position: { x: n.position.x + 42, y: n.position.y + 42 },
    }))
    const edges = src.edges.map((e) => ({ source: ids.get(e.source)!, target: ids.get(e.target)! }))
    if (edit({ nodes: [...f.nodes, ...nodes], edges: [...f.edges, ...edges] })) {
      select(nodes.map((n) => n.id))
      setLines([])
      clipboard.current = { ...src, nodes, edges }
    }
  }
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        context(null)
        if (preview === null) setArchivedId('')
        view(null)
        showConnections(false)
        setQueue(false)
      }
      if (archived || preview !== null) return
      if ((e.target as HTMLElement).closest('input,select,textarea,[contenteditable=true]')) return
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selected.length || lines.length) remove()
      }
      if (!e.ctrlKey && !e.metaKey) return
      const k = e.key.toLowerCase()
      if (['c', 'v', 'a', 'z', 'y', 'd'].includes(k)) e.preventDefault()
      if (k === 'z' || k === 'y') travel(k === 'z' && !e.shiftKey)
      if (k === 'a') select(f.nodes.map((n) => n.id))
      if (k === 'c' || k === 'd') copy()
      if (k === 'v' || k === 'd') paste()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })
  function exportJSON() {
    if (saved !== '已保存') return toast('请等待配置保存成功后再导出')
    const safe = stateSchema.parse({
      flows: [withoutDestination(f)],
      active,
      agents: agents.filter((a) => f.nodes.some((n) => n.agentId === a.id)),
    })
    const link = document.createElement('a')
    link.href = URL.createObjectURL(
      new Blob([JSON.stringify(safe, null, 2)], { type: 'application/json' }),
    )
    link.download = f.name + '.json'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 2000)
  }
  function withoutDestination(flow: Flow): Flow {
    return { ...flow, nodes: flow.nodes.map(({ destination: _local, ...node }) => node) }
  }
  async function importFile(file: File) {
    if (!file) return
    try {
      const data = JSON.parse(await file.text())
      if (data.flows) {
        const config = stateSchema.parse(data)
        open(withoutDestination(config.flows.find((x) => x.id === config.active)!), config.agents)
      } else open(withoutDestination(flowSchema.parse(data)), [], true)
    } catch {
      toast('JSON 格式错误或包含未授权字段')
    }
  }
  async function attachFiles(input: HTMLInputElement) {
    try {
      const list = Array.from(input.files || []).filter(
        (f) =>
          !/(^|\/)(node_modules|dist|\.git|\.env[^/]*|\.ncagt|\.work)(\/|$)/i.test(
            f.webkitRelativePath || f.name,
          ),
      )
      if (
        list.length + files.length > 100 ||
        list.some((f) => f.size > 500000) ||
        list.reduce((a, b) => a + b.size, 0) > 3000000
      )
        throw Error('最多 100 个文本文件，每个 500 KB，总计 3 MB')
      const added = await Promise.all(
        list.map(async (file) => {
          const content = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
          if (content.includes('\0')) throw Error('只支持 UTF-8 文本')
          return { name: file.webkitRelativePath.split('/').slice(1).join('/') || file.name, content }
        }),
      )
      attach([...files, ...added])
    } catch (e) {
      toast(msg(e))
    } finally {
      input.value = ''
    }
  }
  function inspect(r: Run) {
    if (!flows.some((f) => f.id === r.flow.id)) {
      setArchivedRound(0)
      setArchivedId(r.id)
      setQueue(false)
      return
    }
    switchTo(r.flow.id)
    setFocus(r.id)
    pick(0)
    setQueue(false)
    select([])
    setRight(true)
  }
  async function submit(retry?: Run, recover = false, reviewAgent?: Agent) {
    if (
      reviewAgent &&
      !confirm(
        '把已核验的项目文件交给 ' +
          reviewAgent.name +
          '（' +
          reviewAgent.model +
          '）重新验收？其余节点沿用原快照。验收通过后继续整理文件，退回时按原流程返工。可能消耗模型额度。',
      )
    )
      return
    if (recover && !confirm('将按原快照把找回的首轮文件交给下游 Agent，可能消耗模型额度。继续吗？'))
      return
    if (busy) return
    showConnections(false)
    if (!retry && problems.length) {
      setRight(true)
      return toast(problems[0])
    }
    if (!retry && !goal.trim()) return toast('先在底部输入需求')
    if (
      !retry &&
      files.length &&
      f.nodes.some((n) => agents.some((a) => a.id === n.agentId && a.provider !== 'Mock')) &&
      !confirm('所选文件可能发送到工作流绑定的模型服务。请确认文件不含凭据并允许发送。')
    )
      return
    setBusy(true)
    try {
      const requestId = crypto.randomUUID()
      const r = retry
        ? await api<Run>('runs/' + retry.id + '/retry', { requestId, recover, reviewAgent })
        : await api<Run>('runs', { state, input: { requirement: goal, files, requestId } })
      receive(r)
      if (!retry) {
        setGoal((v) => (v === goal ? '' : v))
        attach((v) => (v === files ? [] : v))
      }
      if (!retry && run && inFlight(run)) {
        setFocus(run.id)
        toast(
          r.status === '等待指挥'
            ? '新指令已入队，指挥空闲后自动接收'
            : '指挥已接收新指令，当前任务继续执行',
        )
      } else {
        inspect(r)
        setPanel(-1)
      }
    } catch (e) {
      toast(msg(e))
    } finally {
      setBusy(false)
    }
  }
  async function stop(r: Run) {
    try {
      receive(await api<Run>('runs/' + r.id + '/stop', {}))
    } catch (e) {
      toast(msg(e))
    }
  }
  async function previewFile(url: string) {
    try {
      const res = await fetch(url)
      view(await res.text())
    } catch (e) {
      toast(msg(e))
    }
  }
  function RunList({ items }: { items: Run[] }) {
    return (
      <>
        {items.length === 0 && <p>暂无运行记录</p>}
        {items.map((r) => (
          <div className="historyItem" key={r.id}>
            <button onClick={() => inspect(r)}>
              <div className="row">
                <b>{r.flow.name}</b>
                <Status value={r.status} />
              </div>
              <p>{r.requirement}</p>
              <small>
                {new Date(r.created).toLocaleTimeString()} ·{' '}
                {r.agents.find((a) => a.id === leader(r)?.agentId)?.name} ·{' '}
                {r.status === '等待指挥'
                  ? '排队第 ' +
                    (waiting
                      .filter((x) => leader(x)?.agentId === leader(r)?.agentId)
                      .findIndex((x) => x.id === r.id) +
                      1) +
                    ' 位'
                  : '第 ' + (r.rounds.length || 1) + ' 轮'}
              </small>
            </button>
            {inFlight(r) && (
              <button onClick={() => stop(r)}>
                <Square />
                {r.status === '等待指挥' ? '取消排队' : '停止'}
              </button>
            )}
          </div>
        ))}
      </>
    )
  }
  // Recovery keeps the submitted graph, even after nodes are added to the editable canvas.
  const matched = new Map(
    run?.flow.nodes
      .filter((job) => f.nodes.some((x) => x.id === job.id && x.role === job.role))
      .map((job) => [job.id, job]),
  )
  const snapshotNode = n && matched.get(n.id)
  const reviewNode = f.nodes.find((job) => job.role === 'review' && matched.has(job.id))
  const reviewAgent = reviewNode && agents.find((a) => a.id === reviewNode.agentId)
  const canResumeReview =
    run?.status === '失败' &&
    run.rounds.length === 1 &&
    !round?.report &&
    reviewNode &&
    round?.nodes[reviewNode.id]?.status === '失败' &&
    reviewAgent
  const detached = run?.flow.nodes.filter(
    (job) => !matched.has(job.id) && ['运行中', '失败'].includes(round?.nodes[job.id]?.status || ''),
  )
  function locate(job: Job) {
    const exists = matched.has(job.id)
    setRight(true)
    context(null)
    setLines([])
    select(exists ? [job.id] : [])
    requestAnimationFrame(() => {
      sidebar.current?.scrollTo(0, 0)
      if (!exists) return
      // A temporary inspection must not replace the user's saved overview.
      locating.current++
      rf.fitView({ nodes: [{ id: job.id }], padding: 0.35, maxZoom: 1, duration: 220 }).finally(() => {
        // React Flow queues onMoveEnd on the next timer tick.
        window.setTimeout(() => {
          locating.current--
        }, 0)
      })
    })
  }
  const reviewLinks = f.edges.filter((e) => isReviewDispatch(f, e))
  const dual = reviewLinks.length > 0
  const nodes: Node[] = f.nodes.map((item) => ({
    id: item.id,
    type: 'job',
    position: item.position,
    selected: selected.includes(item.id),
    measured: dimensions[item.id],
    data: {
      n: item,
      agents,
      dual,
      outside: Boolean(run && !matched.has(item.id)),
      usedAgent: run?.agents.find((a) => a.id === matched.get(item.id)?.agentId),
      result: matched.has(item.id) ? round?.nodes[item.id] : undefined,
      change: (v: Partial<Job>) => patch(item.id, v),
    },
  }))
  const architect = f.nodes.find((job) => job.role === 'architecture')
  const repairEdges = f.edges
    .filter((e) => isRepairLink(f, e))
    .sort(
      (a, b) =>
        f.nodes.find((n) => n.id === a.target)!.position.y -
        f.nodes.find((n) => n.id === b.target)!.position.y,
    )
  const edges: Edge[] = f.edges.map((e) => {
    const id = edgeKey(e),
      inSnapshot = matched.has(e.source) && matched.has(e.target),
      chosen =
        inSnapshot &&
        round?.plan?.edges.some((x) => edgeKey(x) === id) &&
        !round.direct?.some((x) => x.target === e.target) &&
        !round.nodes[e.target]?.reused,
      src = f.nodes.find((x) => x.id === e.source)!
    if (architect && repairEdges.includes(e)) {
      const index = repairEdges.indexOf(e)
      const target = f.nodes.find((n) => n.id === e.target)!
      const active = inSnapshot && round?.direct?.some((x) => edgeKey(x) === id)
      const upper = target.position.y <= architect.position.y + 10
      const rank = upper ? index : repairEdges.length - 1 - index
      const lane = upper
        ? architect.position.y - 41 - rank * 19
        : architect.position.y + (dimensions[architect.id]?.height || 192) + 41 + rank * 19
      const color = lines.includes(id) ? '#fff' : active ? '#c9a2ff' : '#8875be'
      return {
        ...e,
        id,
        type: 'repair',
        selected: lines.includes(id),
        animated: !!active && round?.nodes[e.target]?.status === '运行中',
        data: { lane, offset: Math.min(54, 23 + rank * 13), label: index === 0 },
        style: {
          stroke: color,
          strokeWidth: active || lines.includes(id) ? 3.6 : 2,
          strokeDasharray: '5 6',
          opacity: active || lines.includes(id) ? 1 : 0.8,
        },
        markerEnd: { type: MarkerType.ArrowClosed, color, width: 11, height: 11 },
        interactionWidth: 12,
      }
    }
    if (reviewLinks.includes(e)) {
      const chosen = !!(
        inSnapshot &&
        (round?.direct?.some((x) => edgeKey(x) === id) ||
          (round?.report?.dispatch === 'review' && round.report.affected.includes(e.target)))
      )
      const color = lines.includes(id) ? '#fff' : chosen ? '#5fffd1' : '#46baa3'
      const lane =
        Math.min(
          ...f.nodes
            .filter((x) => ['merge', 'test', 'review'].includes(x.role))
            .map((x) => x.position.y),
        ) - 65
      return {
        ...e,
        id,
        type: 'reviewDispatch',
        sourceHandle: 'return',
        targetHandle: 'reviewFix',
        selected: lines.includes(id),
        data: { lane, caption: e === reviewLinks.at(-1) },
        animated: chosen && round?.nodes[e.target]?.status === '运行中',
        style: {
          stroke: color,
          strokeDasharray: '8 6',
          strokeWidth: chosen || lines.includes(id) ? 3.8 : 2.3,
          opacity: chosen || lines.includes(id) ? 1 : 0.8,
        },
        markerEnd: { type: MarkerType.ArrowClosed, color, width: 11, height: 11 },
        interactionWidth: 12,
      }
    }
    if (isReviewReturn(f, e)) {
      const triggered =
        inSnapshot &&
        round?.report?.returned === true &&
        round.report.source === e.source &&
        round.report.dispatch !== 'review'
      const color = lines.includes(id) ? '#fff' : triggered ? '#ff9452' : '#e9ad66'
      const target = f.nodes.find((x) => x.id === e.target)!
      const [left, right] = [src.position.x, target.position.x].sort((a, b) => a - b)
      const top = Math.min(
        ...f.nodes
          .filter((x) => x.position.x >= left && x.position.x <= right)
          .map((x) => x.position.y),
      )
      return {
        ...e,
        id,
        type: 'feedback',
        sourceHandle: 'return',
        targetHandle: 'return',
        selected: lines.includes(id),
        data: { top: dual ? top - 55 : top, triggered, fallback: dual },
        animated: triggered && run?.status === '运行中',
        style: {
          stroke: color,
          strokeDasharray: '8 6',
          strokeWidth: triggered || lines.includes(id) ? 3.6 : 2.3,
        },
        markerEnd: { type: MarkerType.ArrowClosed, color, width: 12, height: 12 },
        interactionWidth: 22,
      }
    }
    const color = lines.includes(id)
      ? '#fff'
      : chosen
        ? colors[src.role]
        : round?.plan
          ? '#3e485b'
          : colors[src.role]
    return {
      ...e,
      id,
      selected: lines.includes(id),
      animated: chosen && round?.nodes[e.target]?.status === '运行中',
      style: { stroke: color, strokeWidth: chosen || lines.includes(id) ? 3.4 : 2.3 },
      markerEnd: { type: MarkerType.ArrowClosed, color, width: 11, height: 11 },
      interactionWidth: 20,
    }
  })
  const bar = run && inFlight(run) ? run : undefined
  const buttons = (
    <>
      <button title="导入 JSON" onClick={() => importer.current?.click()}>
        <Upload />
        导入
      </button>
      <button title="导出 JSON" onClick={exportJSON}>
        <Download />
        导出
      </button>
    </>
  )
  return (
    <ClientContext.Provider value={clients}>
      <div className="app">
        <header className="top">
          <div className="brand">
            <img src="/ncagt.png" alt="" width="34" height="34" />
            NCAGT
          </div>
          <div
            className="tabs"
            onWheel={(e) => {
              if (!e.deltaX && !e.shiftKey && !e.ctrlKey) e.currentTarget.scrollLeft += e.deltaY
            }}
          >
            {flows.map((item) => (
              <div key={item.id} className={item.id === active ? 'tab active' : 'tab'}>
                <button
                  className="tabName bare"
                  title={item.name + ' · 双击重命名'}
                  onClick={() => switchTo(item.id)}
                  onDoubleClick={() => rename(item)}
                >
                  <Layers3 />
                  <span>{item.name}</span>
                </button>
                <button
                  className="deleteFlow bare"
                  aria-label={'删除工作流 ' + item.name}
                  title={
                    live.some((r) => r.flow.id === item.id) ? '运行或排队中，暂不可删除' : '删除工作流'
                  }
                  disabled={busy || live.some((r) => r.flow.id === item.id)}
                  onClick={() => deleteFlow(item)}
                >
                  <Trash2 />
                </button>
              </div>
            ))}
          </div>
          <button
            className="bare"
            title="新建工作流"
            onClick={() => open(empty('工作流 ' + String(flows.length + 1).padStart(2, '0')))}
          >
            <Plus />
          </button>
          <span className="spacer" />
          <small className="saved">
            {saved === '已保存' && <Check />}
            {saved}
          </small>
          <button
            title="查看本机 Agent 连接"
            className="connected"
            onClick={() => {
              showConnections(!showClients)
              setQueue(false)
            }}
          >
            <Bot /> 本机{' '}
            <span className={connected ? 'clientgood' : ''}>{online ? connected + '/4' : '离线'}</span>
          </button>
          {showClients && (
            <ConnectionsPanel
              refresh={refreshClients}
              scanning={scanning}
              close={() => showConnections(false)}
            />
          )}
          <button
            onClick={() => {
              setQueue(!queue)
              showConnections(false)
            }}
          >
            <SquareStack />
            任务队列 <em>{live.length}</em>
            <ChevronDown />
          </button>
          <button
            title={bar?.status === '等待指挥' ? '取消当前排队指令' : '停止当前运行'}
            disabled={!bar}
            onClick={() => bar && stop(bar)}
          >
            <Square />
            {bar?.status === '等待指挥' ? '取消排队' : '停止'}
          </button>
          <button className="primary" disabled={busy} onClick={() => submit()}>
            <Play fill="currentColor" />
            {current.length ? '提交新指令' : '运行'}
          </button>
          {queue && (
            <div className="queue floating">
              <div className="row">
                <b>
                  运行中 {live.length - waiting.length} · 等待指挥 {waiting.length}
                </b>
                <button className="bare" onClick={() => setQueue(false)}>
                  <X />
                </button>
              </div>
              <RunList items={[...waiting, ...live.filter((r) => r.status === '运行中')]} />
              {runs.some((r) => r.flow.id === active && !inFlight(r)) && (
                <>
                  <h4>本工作流最近结束</h4>
                  <RunList
                    items={runs.filter((r) => r.flow.id === active && !inFlight(r)).slice(0, 3)}
                  />
                </>
              )}
              <button
                onClick={() => {
                  setPanel(2)
                  setQueue(false)
                }}
              >
                查看运行历史
              </button>
            </div>
          )}
        </header>
        <div className="workspace">
          <nav>
            {nav.map((Icon, i) => (
              <button
                key={i}
                aria-label={tabs[i]}
                title={tabs[i]}
                onClick={() => setPanel(panel === i ? -1 : i)}
                className={i === panel ? 'lit' : ''}
              >
                <Icon />
              </button>
            ))}
            <span className="spacer" />
            <i title={online ? '已连接' : '重连中'} className={online ? 'online' : ''} />
          </nav>
          {panel >= 0 && (
            <aside className={'left panel' + panel}>
              {panel !== 1 && (
                <div className="row">
                  <b>{tabs[panel]}</b>
                  <button className="bare" title="收起" onClick={() => setPanel(-1)}>
                    <PanelLeft />
                  </button>
                </div>
              )}
              {panel === 0 && (
                <>
                  <p>拖到画布或单击添加</p>
                  {roleList.map((role) => {
                    const Icon = icons[role]
                    return (
                      <React.Fragment key={role}>
                        {role === 'command' && <h4>规划</h4>}
                        {role === 'front' && <h4>执行</h4>}
                        {role === 'review' && <h4>交付</h4>}
                        {role === 'custom' && <h4>扩展</h4>}
                        <button
                          className="library"
                          draggable
                          onDragStart={(e) => {
                            e.dataTransfer.setData('application/ncagt', role)
                            e.dataTransfer.effectAllowed = 'copy'
                          }}
                          style={tint(role)}
                          onClick={() => add(role)}
                        >
                          <Icon />
                          {roles[role]}
                          <GripVertical />
                        </button>
                      </React.Fragment>
                    )
                  })}
                  <hr />
                  <button className="wide" onClick={template}>
                    <BookOpen />
                    加载待办示例
                  </button>
                </>
              )}
              {panel === 1 && <AgentEditor agents={agents} save={saveAgents} />}
              {panel === 2 && <RunList items={runs} />}
              {panel === 3 && (
                <>
                  <Settings flow={f} edit={edit} />
                  <div className="flex">{buttons}</div>
                  <hr />
                  <button onClick={template}>加载待办示例</button>
                  <p>Shift 拖动框选 · Ctrl+C / V 复制粘贴 · Delete 删除 · Ctrl+Z / Y 撤销重做</p>
                  <p>NCAGT 0.1.0 · 本地工作区</p>
                </>
              )}
            </aside>
          )}
          <main>
            <div
              className="canvas"
              ref={canvas}
              onDragOver={(e) => {
                e.preventDefault()
                e.dataTransfer.dropEffect = 'copy'
              }}
              onDrop={(e) => {
                e.preventDefault()
                add(e.dataTransfer.getData('application/ncagt') as Role, { x: e.clientX, y: e.clientY })
              }}
            >
              <ReactFlow
                key={active}
                nodes={nodes}
                edges={edges}
                nodeTypes={types}
                edgeTypes={edgeTypes}
                defaultViewport={f.viewport}
                minZoom={0.08}
                maxZoom={4}
                deleteKeyCode={null}
                selectionMode={SelectionMode.Partial}
                multiSelectionKeyCode={['Control', 'Meta']}
                colorMode="dark"
                proOptions={{ hideAttribution: true }}
                onMoveEnd={(event, v) => {
                  if (event || !locating.current) edit({ viewport: v }, false)
                }}
                onPaneContextMenu={(e) => {
                  e.preventDefault()
                  context({ x: e.clientX, y: e.clientY })
                }}
                onPaneClick={() => {
                  context(null)
                  select([])
                  setLines([])
                  setQueue(false)
                }}
                onNodeClick={() => {
                  sidebar.current?.scrollTo(0, 0)
                  setRight(true)
                  context(null)
                }}
                onNodeDragStart={() => {
                  drag.current = f
                }}
                onNodeDragStop={() => {
                  if (drag.current) remember(drag.current)
                  drag.current = null
                }}
                onNodesChange={(changes) => {
                  const updated = applyNodeChanges(changes, nodes)
                  if (changes.some((c) => c.type === 'dimensions'))
                    measure(
                      Object.fromEntries(
                        updated
                          .filter((n) => n.measured)
                          .map((n) => [n.id, n.measured! as { width: number; height: number }]),
                      ),
                    )
                  if (changes.some((c) => c.type === 'select'))
                    select(updated.filter((n) => n.selected).map((n) => n.id))
                  if (changes.some((c) => c.type === 'position'))
                    edit(
                      { nodes: f.nodes.map((n, i) => ({ ...n, position: updated[i].position })) },
                      false,
                    )
                }}
                onEdgesChange={(changes) =>
                  setLines((prev) => {
                    const ids = new Set(prev)
                    for (const c of changes)
                      if (c.type === 'select') {
                        if (c.selected) ids.add(c.id)
                        else ids.delete(c.id)
                      }
                    return [...ids]
                  })
                }
                onConnect={({ source, target, sourceHandle, targetHandle }) => {
                  const link = { source, target }
                  const feedback = isReviewReturn(f, link)
                  const direct = isReviewDispatch(f, link)
                  if (targetHandle === 'reviewFix' && !direct) return toast('该端口仅接收验收直派')
                  if (sourceHandle === 'return' && !feedback && !direct)
                    return toast('返工端口仅可连接指挥、开发分支或代码整合')
                  const next = [...f.edges, link]
                  if (
                    command &&
                    architect &&
                    source === architect.id &&
                    f.nodes.some((job) => job.id === target && development(job.role)) &&
                    !next.some((e) => e.source === command.id && e.target === target)
                  )
                    next.push({ source: command.id, target })
                  if (edit({ edges: next })) {
                    if (direct) toast('已连接验收直派线')
                    else if (feedback) toast('已连接验收至指挥的返工线')
                    else if (isRepairLink(f, link)) toast('已连接按需直派线，仅用于返工')
                  }
                }}
              >
                <Background
                  variant={BackgroundVariant.Lines}
                  gap={28}
                  color="#232730"
                  lineWidth={0.75}
                />
                {nodes.length > 0 && (
                  <MiniMap
                    pannable
                    zoomable
                    nodeColor={(item) => colors[(item.data.n as Job).role]}
                    maskColor="#0b1017aa"
                    style={{ width: 142, height: 88 }}
                  />
                )}
              </ReactFlow>
              {run && round && <RunActivity {...{ run, round, locate }} />}
              <div className="strip floating">
                <button
                  title="撤销 Ctrl+Z"
                  disabled={!history.current.past.length}
                  onClick={() => travel(true)}
                >
                  <Undo2 />
                </button>
                <button
                  title="重做 Ctrl+Y"
                  disabled={!history.current.future.length}
                  onClick={() => travel(false)}
                >
                  <Redo2 />
                </button>
                <span />
                <button title="缩小" onClick={() => rf.zoomOut()}>
                  <Minus />
                </button>
                <ZoomLabel />
                <button title="放大" onClick={() => rf.zoomIn()}>
                  <Plus />
                </button>
                <button
                  title="适应视图"
                  onClick={() =>
                    rf.fitView({
                      padding: f.edges.some((e) => isReviewReturn(f, e)) ? 0.24 : 0.07,
                      maxZoom: 1.2,
                    })
                  }
                >
                  <Maximize />
                </button>
                {(selected.length > 0 || lines.length > 0) && (
                  <>
                    <span />
                    {!!selected.length && (
                      <button
                        title="复制选中节点"
                        onClick={() => {
                          copy()
                          paste()
                        }}
                      >
                        <Copy />
                      </button>
                    )}
                    <button title="删除选中项" onClick={remove}>
                      <Trash2 />
                    </button>
                  </>
                )}
              </div>
              {!right && (
                <button className="reopen floating" title="展开属性" onClick={() => setRight(true)}>
                  <PanelRight />
                </button>
              )}
              {!nodes.length && (
                <div className="empty">
                  <div className="motif">
                    <span>
                      <Waypoints />
                    </span>
                    <svg viewBox="0 0 86 96">
                      <path d="M0 48 C46 48 35 16 86 16 M0 48 C46 48 35 80 86 80" />
                    </svg>
                    <div>
                      <span>
                        <Boxes />
                      </span>
                      <span>
                        <Bot />
                      </span>
                    </div>
                  </div>
                  <h2>从一个指挥节点开始</h2>
                  <p>拖入岗位，连接路径，再把需求交给指挥。</p>
                  <div className="flex">
                    <button className="primary" onClick={() => add('command')}>
                      <Plus />
                      添加指挥
                    </button>
                    <button onClick={template}>
                      <BookOpen />
                      加载示例
                    </button>
                  </div>
                </div>
              )}
              {menu && (
                <div
                  className="context floating"
                  style={{
                    left: Math.min(innerWidth - 190, menu.x),
                    top: Math.min(innerHeight - 375, menu.y),
                  }}
                >
                  {roleList.map((r) => {
                    const Icon = icons[r]
                    return (
                      <button key={r} onClick={() => add(r, menu)}>
                        <Icon color={colors[r]} />
                        {roles[r]}
                      </button>
                    )
                  })}
                </div>
              )}
              {notice && (
                <div className="notice floating" onClick={() => show('')}>
                  {notice}
                </div>
              )}
            </div>
            <footer>
              <div className="composer">
                <div className="row">
                  <b className="flex">
                    <Waypoints />
                    指挥{' '}
                    <span>{commander ? commander.name + ' · ' + commander.provider : '尚未绑定'}</span>
                  </b>
                  {commander && (
                    <button
                      className="bare dispatch"
                      onClick={() => setQueue(!queue)}
                      title="同一指挥按顺序处理，其他节点可继续执行"
                    >
                      {planning ? '规划中' : '空闲'}
                      {backlog.length ? ' · ' + backlog.length + ' 条排队' : ''}
                    </button>
                  )}
                  {run && (
                    <button className="bare" onClick={() => inspect(run)}>
                      第 {round?.index || 1} 轮{' '}
                      <Status value={round?.report && !round.report.approved ? '待修改' : run.status} />
                    </button>
                  )}
                </div>
                {files.length > 0 && (
                  <button title={files.map((f) => f.name).join('\n')} onClick={() => attach([])}>
                    {files.length} 个输入文件 <X />
                  </button>
                )}
                <textarea
                  aria-label="需求"
                  placeholder={
                    current.length
                      ? '输入新指令，指挥空闲时独立执行，不打断当前任务…'
                      : '描述你的需求，按 Enter 提交，Shift + Enter 换行…'
                  }
                  value={goal}
                  onChange={(e) => setGoal(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault()
                      submit()
                    }
                  }}
                />
                <div className="flex">
                  <button className="bare" onClick={() => upload.current?.click()}>
                    <Paperclip />
                    附件
                  </button>
                  <button className="bare" onClick={() => directory.current?.click()}>
                    <FolderOpen />
                    项目目录
                  </button>
                  <span className="spacer" />
                  {current.length > 0 && <small>独立运行 · 不打断当前任务</small>}
                  <small>{goal.length} / 32000</small>
                  <button className="primary" title="提交需求" disabled={busy} onClick={() => submit()}>
                    <ArrowUp />
                  </button>
                </div>
              </div>
            </footer>
          </main>
          {right && (
            <aside className="right" ref={sidebar}>
              <div className="row head">
                <b>{n ? '节点属性' : '工作流总览'}</b>
                <button className="bare" title="收起属性" onClick={() => setRight(false)}>
                  <PanelRight />
                </button>
              </div>
              {run && round && snapshotNode && <NodeProgress {...{ run, round }} job={snapshotNode} />}
              {run &&
                round &&
                !n &&
                detached?.map((job) => <NodeProgress key={job.id} {...{ run, round, job }} />)}
              {run && canResumeReview && (!n || n.id === reviewNode?.id) && (
                <div className="target resumeReview">
                  <b>验收失败 · 可保留上游成果</b>
                  <p>仅验收使用当前选择的 {canResumeReview.name}，其余节点沿用原快照。</p>
                  <button
                    className="primary"
                    disabled={busy || saved !== '已保存' || !!current.length}
                    onClick={() => submit(run, false, canResumeReview)}
                  >
                    从验收继续
                  </button>
                </div>
              )}
              {n ? (
                <>
                  {n.role === 'command' && architect && (
                    <div className="feedbackOptions dispatchOptions">
                      <b>首轮先做架构设计</b>
                      <p>
                        {dual
                          ? '优先由验收直派。紫色虚线仅在退回指挥时生效。'
                          : '紫色虚线仅用于返工。指挥按验收意见直派责任岗位，其余分支复用成果。'}
                      </p>
                      {f.nodes
                        .filter((job) => development(job.role))
                        .map((job) => (
                          <label key={job.id}>
                            <input
                              type="checkbox"
                              checked={repairEdges.some((e) => e.target === job.id)}
                              onChange={(event) =>
                                edit({
                                  edges: event.target.checked
                                    ? [...f.edges, { source: n.id, target: job.id }]
                                    : f.edges.filter((e) => e.source !== n.id || e.target !== job.id),
                                })
                              }
                            />
                            直派{job.name}
                          </label>
                        ))}
                    </div>
                  )}
                  {n.role === 'review' && (
                    <div className="feedbackOptions dualOptions">
                      <label>
                        <input
                          type="checkbox"
                          checked={dual}
                          disabled={!f.nodes.some((job) => reviewTarget(job.role))}
                          onChange={(e) => edit({ edges: setReviewDispatch(f, e.target.checked) })}
                        />
                        双主控 · 验收直派
                      </label>
                      <p>首轮由指挥规划。验收只唤醒需要修改的岗位，跳过指挥队列。</p>
                      {dual &&
                        f.nodes
                          .filter((job) => reviewTarget(job.role))
                          .map((job) => (
                            <label key={job.id}>
                              <input
                                type="checkbox"
                                checked={reviewLinks.some((e) => e.target === job.id)}
                                onChange={(ev) =>
                                  edit({
                                    edges: ev.target.checked
                                      ? [...f.edges, { source: n.id, target: job.id }]
                                      : f.edges.filter((e) => e.source !== n.id || e.target !== job.id),
                                  })
                                }
                              />
                              验收直派{job.name}
                            </label>
                          ))}
                    </div>
                  )}
                  {n.role === 'review' && (
                    <div className="feedbackOptions">
                      <label>
                        <input
                          type="checkbox"
                          disabled={!command}
                          checked={f.edges.some((e) => e.source === n.id && isReviewReturn(f, e))}
                          onChange={(e) =>
                            command &&
                            edit({
                              edges: e.target.checked
                                ? [...f.edges, { source: n.id, target: command.id }]
                                : f.edges.filter(
                                    (e) => !(e.source === n.id && e.target === command.id),
                                  ),
                            })
                          }
                        />{' '}
                        {dual ? '超出直派范围时退回指挥' : '验收不通过时退回指挥'}
                      </label>
                      <p>
                        {dual
                          ? '涉及架构等未连线岗位时，整份报告退回指挥。关闭此项则暂停等待处理。'
                          : command
                            ? '通过后交给文件整理。断开返工线时，验收不通过将暂停，等待人工处理。'
                            : '请先添加指挥节点。'}
                      </p>
                    </div>
                  )}
                  <JobForm
                    key={n.id}
                    {...{ n, agents, remove, picking }}
                    browse={() => browse(n.id)}
                    change={(v) => patch(n.id, v)}
                  />
                </>
              ) : (
                <>
                  <div className="row">
                    <b className="flowname">{f.name}</b>
                    <button className="bare" title="重命名" onClick={() => rename(f)}>
                      <SquarePen />
                    </button>
                    <button
                      className="bare"
                      title="复制工作流"
                      onClick={() => open({ ...f, name: f.name + ' 副本' })}
                    >
                      <Copy />
                    </button>
                  </div>
                  <div className="stats">
                    <div>
                      <b>{nodes.length}</b>节点
                    </div>
                    <div>
                      <b>{edges.length}</b>连线
                    </div>
                    <div>
                      <b>{new Set(f.nodes.map((n) => n.agentId).filter(Boolean)).size}</b>Agent
                    </div>
                  </div>
                </>
              )}
              {run &&
                JSON.stringify([run.flow.edges, run.flow.nodes.map((n) => [n.id, n.agentId])]) !==
                  JSON.stringify([f.edges, f.nodes.map((n) => [n.id, n.agentId])]) && (
                  <p className="warn">画布已修改。状态按原快照显示，新增节点未参与本次运行。</p>
                )}
              {run && (!n || snapshotNode) && (
                <Inspector
                  key={run.id + (n?.id || '')}
                  {...{ run, round }}
                  n={snapshotNode}
                  selectRound={pick}
                  retry={() => submit(run)}
                  resume={() => submit(run, true)}
                  preview={previewFile}
                  restore={() => {
                    open(migrateReturn(run.flow), run.agents, true)
                    setGoal(run.requirement)
                  }}
                />
              )}
              {!n && (
                <>
                  <hr />
                  <b className="flex">
                    {problems.length ? <CircleDashed /> : <CheckCircle2 color="#50cc9c" />}
                    {problems.length ? '运行前检查' : '路径检查通过'}
                  </b>
                  {problems.map((p, i) => (
                    <p className="issue" key={i}>
                      {p}
                    </p>
                  ))}
                  <hr />
                  <b>全局设置</b>
                  <Settings flow={f} edit={edit} />
                  <div className="flex">{buttons}</div>
                </>
              )}
            </aside>
          )}
        </div>
        <input ref={upload} hidden type="file" multiple onChange={(e) => attachFiles(e.target)} />
        <input
          ref={directory}
          hidden
          type="file"
          multiple
          {...{ webkitdirectory: '' }}
          onChange={(e) => attachFiles(e.target)}
        />
        <input
          ref={importer}
          type="file"
          hidden
          accept=".json"
          onChange={(e) => {
            importFile(e.target.files![0])
            e.target.value = ''
          }}
        />
        {archived && (
          <div className="overlay" onClick={() => setArchivedId('')}>
            <div
              role="dialog"
              aria-label="已删除工作流的运行记录"
              className="modal floating archived"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="row">
                <b>{archived.flow.name} · 工作流已删除</b>
                <button title="关闭历史" onClick={() => setArchivedId('')}>
                  <X />
                </button>
              </div>
              <Inspector
                run={archived}
                round={archived.rounds[archivedRound - 1] || archived.rounds.at(-1)}
                selectRound={setArchivedRound}
                retry={() => submit(archived)}
                resume={() => submit(archived, true)}
                preview={previewFile}
                restore={() => {
                  open(migrateReturn(archived.flow), archived.agents, true)
                  setGoal(archived.requirement)
                  setArchivedId('')
                }}
              />
            </div>
          </div>
        )}
        {preview !== null && (
          <div className="overlay" onClick={() => view(null)}>
            <div className="modal floating" onClick={(e) => e.stopPropagation()}>
              <div className="row">
                <b>文件预览</b>
                <button onClick={() => view(null)}>
                  <X />
                </button>
              </div>
              <pre>{preview}</pre>
            </div>
          </div>
        )}
      </div>
    </ClientContext.Provider>
  )
}
api<State>('state')
  .then((initial) =>
    createRoot(document.getElementById('root')!).render(
      <ReactFlowProvider>
        <App initial={initial} />
      </ReactFlowProvider>,
    ),
  )
  .catch((e) => {
    document.body.textContent = '工作区加载失败 · ' + msg(e)
  })

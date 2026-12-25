import { createRunId } from '../group-chat-engine.mjs'
import {
  issues,
  walk,
  forwardEdges,
  isReviewReturn,
  isReviewDispatch,
  isRepairLink,
  development,
  isLocal,
} from '../src/graph.ts'
import { Disk, projectFile, syntax, hash } from './files.mjs'
import { validateOutput, checkAssignedPaths, check, order, validateState, parse } from './contracts.mjs'
import { invoke, noSecrets } from './models.mjs'
import { z } from 'zod'
import { checkFolder, deliver } from './delivery.mjs'

const inputSchema = z.strictObject({
  requestId: z.string().uuid(),
  requirement: z.string().trim().min(1).max(32000),
  files: z.array(z.strictObject({ name: z.string(), content: z.string().max(500000) })).max(100),
})
const label = (e) => e?.message || '执行失败'
const byName = (f) => f.name.toLowerCase()
function unique(files) {
  const names = new Set()
  for (const f of files) {
    projectFile(f.name)
    check(!names.has(byName(f)), '文件重名：' + f.name)
    names.add(byName(f))
  }
  check(files.reduce((n, f) => n + Buffer.byteLength(f.content), 0) <= 3000000, '文件总量超过 3 MB')
}
function union(sets) {
  const files = new Map()
  for (const f of sets.flat()) files.set(f.ref, f)
  // A branch forwarding an unchanged ancestor does not conflict with its descendant.
  const superseded = new Set([...files.values()].flatMap((f) => f.parents || []))
  const versions = new Map()
  for (const f of files.values())
    if (!superseded.has(f.ref)) versions.set(byName(f) + ':' + f.version, f)
  return [...versions.values()]
}
function dto(n) {
  return { id: n.id, role: n.role, name: n.name }
}
function last(r) {
  return r.rounds.at(-1)
}
// Reserve in submission order, before any attachment I/O. A slot covers only
// planning (including validation and retries), never the worker DAG.
class CommandQueue {
  lanes = new Map()
  sequence = 0

  reserve(agentId) {
    const lane = this.lanes.get(agentId) ?? []
    this.lanes.set(agentId, lane)
    const gate = Promise.withResolvers()
    const slot = {
      number: ++this.sequence,
      get waiting() {
        return lane[0] !== slot
      },
      grant: gate.resolve,
      async enter(signal) {
        signal.throwIfAborted()
        // Wake a cancelled waiter even when the head is still planning.
        signal.addEventListener('abort', gate.resolve, { once: true })
        try {
          await gate.promise
          signal.throwIfAborted()
        } finally {
          signal.removeEventListener('abort', gate.resolve)
        }
      },
      release: () => {
        const i = lane.indexOf(slot)
        if (i < 0) return
        lane.splice(i, 1)
        if (!lane.length) this.lanes.delete(agentId)
        else if (i === 0) lane[0].grant()
      },
    }
    lane.push(slot)
    if (lane.length === 1) slot.grant()
    return slot
  }
}
const isActive = (r) => ['运行中', '等待指挥'].includes(r.status)

export class Scheduler {
  commands = new CommandQueue()
  recoveries = new WeakMap()
  constructor(disk = new Disk(), adapter = invoke, notify = () => {}) {
    this.disk = disk
    this.adapter = adapter
    this.notify = notify
    this.runs = new Map()
    this.active = new Map()
    this.requests = new Map()
    this.chain = Promise.resolve()
  }
  async load() {
    for (const id of await this.disk.json('index.json', [])) {
      const r = await this.disk.json(id + '/run.json')
      if (!r) continue
      this.runs.set(id, r)
      this.requests.set(r.requestId, Promise.resolve(r))
      if (isActive(r)) {
        this.block(r, '服务已中断')
        r.status = '失败'
        await this.event(r, '服务已中断，可重试')
      }
    }
  }
  event(r, text, nodeId, type = 'log') {
    const event = {
      seq: r.events.length + 1,
      at: Date.now(),
      round: r.rounds.length,
      text,
      nodeId,
      type,
    }
    r.events.push(event)
    const snapshot = structuredClone(r)
    const job = this.chain.then(async () => {
      await this.disk.save(r.id + '/run.json', snapshot)
      this.notify(snapshot)
    })
    this.chain = job.catch(() => {})
    return job
  }
  start(state, raw, recovery) {
    const input = parse(inputSchema, raw)
    if (this.requests.has(input.requestId)) return this.requests.get(input.requestId)
    const job = this.create(validateState(state), input, recovery)
    this.requests.set(input.requestId, job)
    job.catch(() => this.requests.delete(input.requestId))
    return job
  }
  async create(state, { requestId, requirement, files }, recovery) {
    const flow = state.flows.find((f) => f.id === state.active)
    const agents = state.agents.filter((a) => flow.nodes.some((n) => n.agentId === a.id))
    const errors = issues(flow, agents)
    check(!errors.length, errors.join('；'))
    unique(files)
    const slot = this.commands.reserve(flow.nodes.find((n) => n.role === 'command').agentId)
    const created = Date.now()
    const id = createRunId()
    try {
      const target = flow.nodes.find((n) => n.role === 'pack')?.destination
      if (target) await checkFolder(this.disk, target)
      const inputs = []
      for (const f of files) inputs.push(await this.disk.write(id + '/input', f.name, f.content))
      const r = {
        id,
        requestId,
        flow,
        agents,
        requirement,
        inputs,
        created,
        commandOrder: slot.number,
        status: slot.waiting ? '等待指挥' : '运行中',
        rounds: [],
        events: [],
        output: [],
      }
      if (recovery) {
        r.recoveredFrom = recovery.source
        if (recovery.verified) r.resumeAt = 'review'
        this.recoveries.set(r, recovery)
      }
      await this.disk.save(id + '/snapshot.json', {
        flow,
        agents,
        requirement,
        inputs,
        recoveredFrom: r.recoveredFrom,
        resumeAt: r.resumeAt,
      })
      this.runs.set(id, r)
      const index = this.chain.then(() => this.disk.save('index.json', [...this.runs.keys()]))
      this.chain = index.catch(() => {})
      await index
      this.launch(r, slot)
      return r
    } catch (e) {
      this.runs.delete(id)
      slot.release()
      throw e
    }
  }
  launch(r, slot) {
    const ac = new AbortController()
    const handle = { ac }
    this.active.set(r.id, handle)
    handle.done = this.execute(r, ac.signal, slot)
      .catch((e) => {
        r.status = '失败'
        r.error = '运行记录写入失败：' + label(e)
        this.notify(r)
      })
      .finally(() => {
        slot.release()
        this.active.delete(r.id)
        this.recoveries.delete(r)
      })
  }
  async stop(id) {
    const h = this.active.get(id)
    if (h && isActive(this.runs.get(id)) && !this.runs.get(id).deliveryPath) {
      h.ac.abort(Error('已取消'))
      await h.done
    }
  }
  block(r, reason, cancel = false) {
    const round = last(r)
    if (!round) return
    for (const s of Object.values(round.nodes)) {
      if (['等待', '运行中'].includes(s.status)) {
        s.status = cancel ? '已取消' : '阻塞'
        s.error = reason
        s.end = Date.now()
      }
    }
  }
  async execute(r, signal, firstSlot) {
    try {
      await this.event(r, '已创建独立工作区')
      for (let i = 1; i <= r.flow.limit + 1; i++) {
        signal.throwIfAborted()
        const round = {
          index: i,
          nodes: Object.fromEntries(r.flow.nodes.map((n) => [n.id, { status: '等待' }])),
        }
        r.rounds.push(round)
        await this.event(r, '开始第 ' + i + ' 轮')
        const result = await this.round(r, round, signal, i === 1 ? firstSlot : undefined)
        signal.throwIfAborted()
        if (result) {
          r.output = result
          r.status = '已交付'
          await this.event(r, '已交付 ' + result.length + ' 个文件')
          return
        }
        if (!round.report.returned && i <= r.flow.limit) {
          r.status = '待修改'
          r.pauseReason = r.flow.edges.some((e) => isReviewDispatch(r.flow, e))
            ? '问题涉及未连接的责任岗位，无法直派且未连接指挥返工线。'
            : '验收未通过，未连接验收返工线，等待人工处理。'
          await this.event(r, r.pauseReason)
          return
        }
        if (i > r.flow.limit) {
          r.status = '待修改'
          await this.event(r, '达到返工上限，等待人工介入')
          return
        }
      }
    } catch (e) {
      const cancel = signal.aborted
      r.status = cancel ? '已取消' : '失败'
      r.output = []
      r.error = cancel ? '用户已停止' : label(e)
      const command = r.flow.nodes.find((n) => n.role === 'command')
      const blocked = !cancel && last(r)?.nodes[command.id]?.status === '失败'
      this.block(r, blocked ? '指挥节点失败，未下发任务' : r.error, cancel)
      await this.event(r, r.error)
    }
  }
  async round(r, round, signal, firstSlot) {
    const { flow } = r,
      prev = r.rounds.at(-2)
    const find = (id) => flow.nodes.find((n) => n.id === id)
    const command = flow.nodes.find((n) => n.role === 'command')
    const graph = {
      nodes: flow.nodes.map((n) => ({
        ...dto(n),
        agentId: n.agentId,
        task: n.task,
        tools: this.access(r, n),
      })),
      edges: forwardEdges(flow),
      reviewTargets: flow.edges.filter((e) => isReviewDispatch(flow, e)).map((e) => e.target),
      ...(prev ? { repairEdges: flow.edges.filter((e) => isRepairLink(flow, e)) } : {}),
    }
    const dispatched = prev?.report?.dispatch === 'review'
    const dispatcher = dispatched ? prev.report.source : command.id
    if (dispatched) {
      // No command queue slot, model invocation, or new planning session.
      const prior = prev.nodes[command.id]
      round.plan = validateOutput(
        'command',
        { repairs: prev.report.repairs },
        { id: command.id, graph, report: prev.report, previousPlan: prev.plan },
        r.agents,
      )
      round.nodes[command.id] = {
        status: '已完成',
        reused: prior.reused || prev.index,
        files: prior.files,
        handoff: prior.handoff,
      }
      await this.disk.save(r.id + '/round-' + round.index + '/' + command.id + '/plan.json', round.plan)
      await this.event(r, '验收直派 · 沿用已校验的指挥计划，本轮不调用指挥', dispatcher, 'reuse')
    } else {
      const slot = firstSlot ?? this.commands.reserve(command.agentId)
      r.commandOrder = slot.number
      try {
        if (slot.waiting) {
          r.status = '等待指挥'
          await this.event(
            r,
            prev ? '返工已排队，等待指挥空闲' : '指令已排队，等待指挥空闲',
            command.id,
            'queued',
          )
        }
        await slot.enter(signal)
        r.status = '运行中'
        await this.runNode(
          r,
          round,
          command,
          { graph, requirement: r.requirement, report: prev?.report, previousPlan: prev?.plan },
          r.inputs,
          [],
          signal,
        )
      } finally {
        slot.release()
      }
    }
    const plan = round.plan
    const enabled = walk(command.id, plan.edges)
    const team = flow.nodes
      .filter((n) => enabled.has(n.id) && !['review', 'pack', 'command'].includes(n.role))
      .map(dto)
    const dirty = new Set(prev?.report.affected || [])
    const rebased = new Set()
    for (const n of flow.nodes) if (!enabled.has(n.id)) round.nodes[n.id].status = '已跳过'
    if (prev) {
      const architect = flow.nodes.find((n) => n.role === 'architecture')
      round.repairs = [...dirty]
      round.dispatcher = dispatched ? 'review' : 'command'
      round.direct = dispatched
        ? flow.edges.filter((e) => isReviewDispatch(flow, e) && dirty.has(e.target))
        : architect && !dirty.has(architect.id)
          ? graph.repairEdges.filter((e) => dirty.has(e.target))
          : []
      await this.event(
        r,
        '本轮整改：' + round.repairs.map((id) => find(id).name).join('、'),
        dispatcher,
        'dispatch',
      )
    }
    await this.event(r, '计划已校验，启用 ' + plan.edges.length + ' 条路径', dispatcher, 'plan')
    // Each vertex owns exactly one promise. Only selected direct parents are awaited.
    const jobs = new Map([[command.id, Promise.resolve(true)]])
    const run = async (n, parents, wait) => {
      const results = await Promise.all(wait)
      signal.throwIfAborted()
      const state = round.nodes[n.id]
      if (results.includes(false)) {
        state.status = '阻塞'
        state.error =
          '上游未成功：' +
          parents
            .filter((_, i) => !results[i])
            .map((x) => find(x).name)
            .join('、')
        await this.event(r, state.error, n.id)
        return false
      }
      if (n.role === 'pack' && !round.report?.approved) {
        state.status = '阻塞'
        state.error = '等待验收通过'
        await this.event(r, state.error, n.id)
        return true
      }
      if (round.index === 1 && r.resumeAt === 'review' && !['review', 'pack'].includes(n.role)) {
        const verified = this.recoveries.get(r)?.verified.get(n.id)
        check(verified, '缺少已核验的上游结果')
        round.nodes[n.id] = structuredClone(verified)
        await this.event(r, n.name + ' · 已复用并核验验收前的成果', n.id, 'recovered')
        return true
      }
      const upstream = parents.map((id) => round.nodes[id])
      let files = union(upstream.map((s) => s.files))
      // A downstream integration pass must not repeat an older direct repair.
      const taskPlan = prev && !dirty.has(n.id) && n.role === 'merge' ? r.rounds[0].plan : plan
      const task = taskPlan.tasks.find((t) => t.id === n.id)
      const old = prev?.nodes[n.id]
      const baseline = upstream.find((s) => s.handoff?.baseline)?.handoff.baseline
      const direct = round.direct?.some((e) => e.target === n.id)
      const reusable =
        old?.status === '已完成' &&
        n.role !== 'review' &&
        !dirty.has(n.id) &&
        ((development(n.role) && baseline) ||
          parents.every((id) => id === command.id || (round.nodes[id].reused && !rebased.has(id))))
      if (reusable) {
        // If the architect changed, carry only this branch's own files onto the
        // new baseline. Never reintroduce stale shared files from the previous round.
        const cached = {
          status: '已完成',
          reused: old.reused || prev.index,
          handoff: old.handoff,
          files: old.files,
          syntaxFailures: old.syntaxFailures,
        }
        if (baseline && baseline.version !== old.handoff.baselineVersion) {
          const assignment = baseline.assignments.find((a) => a.id === n.id)
          check(assignment, '架构更新缺少复用分支的授权')
          checkAssignedPaths(assignment, old.handoff.changed)
          const own = new Set(old.handoff.changed.map(byName))
          cached.files = [...files.filter((f) => !own.has(byName(f))), ...old.handoff.changed]
          cached.handoff = {
            ...old.handoff,
            artifacts: cached.files,
            baselineVersion: baseline.version,
            assignedPaths: assignment.paths,
          }
          rebased.add(n.id)
        }
        try {
          for (const file of cached.files) await this.disk.verify(file)
        } catch (e) {
          Object.assign(state, { status: '失败', error: '不能复用：' + label(e) })
          await this.event(r, state.error, n.id, 'error')
          throw Error(state.error)
        }
        round.nodes[n.id] = cached
        await this.event(
          r,
          n.name + ' · 复用第 ' + cached.reused + ' 轮已核验成果，未调用模型',
          n.id,
          'reuse',
        )
        return true
      }
      const context = {
        goal: plan.goal,
        criteria: plan.criteria,
        task: task.task,
        expected: task.expected,
        upstream: upstream.map((s, i) =>
          parents[i] === command.id
            ? { id: command.id, task: task.task, goal: plan.goal, expected: task.expected }
            : s.handoff,
        ),
      }
      if (n.role === 'architecture') {
        context.requirement = r.requirement
        context.plan = plan
        context.branches = plan.edges
          .filter((e) => e.source === n.id)
          .map(({ target }) => ({
            ...dto(find(target)),
            ...plan.tasks.find((t) => t.id === target),
          }))
        if (prev) {
          context.report = prev.report
          context.previousBaseline = old?.handoff?.baseline
          if (old?.status === '已完成') files = union([files, old.files])
        }
      }
      if (baseline) {
        const assignment = baseline.assignments.find((a) => a.id === n.id)
        check(assignment, '未找到本节点的架构分工')
        context.baseline = { version: baseline.version, document: baseline.document, ...assignment }
        context.upstream = context.upstream.map((h) =>
          h.baseline ? { ...h, baseline: context.baseline } : h,
        )
      }
      if (direct) {
        if (dispatched) context.upstream = context.upstream.filter((h) => h.id !== command.id)
        context.upstream.unshift({ id: dispatcher, task: task.task, expected: task.expected })
        await this.event(
          r,
          (dispatched ? '验收直派 ' : '指挥直派 ') +
            n.name +
            (baseline ? '，沿用已核验的架构基线' : ''),
          n.id,
          'dispatch',
        )
      }
      if (r.agents.find((a) => a.id === n.agentId).provider === 'Mock' || n.role === 'review')
        context.team = team
      if (n.role === 'review') {
        context.directTargets = graph.reviewTargets.filter((id) => enabled.has(id))
        context.canReturnToCommand = flow.edges.some((e) => isReviewReturn(flow, e))
        if (prev?.report)
          context.previousIssues = {
            issues: prev.report.issues,
            repairs: prev.report.repairs,
            changes: prev.report.changes,
          }
        context.requirement = r.requirement
        context.syntaxFailures = team
          .flatMap((a) => round.nodes[a.id].syntaxFailures || [])
          .filter((problem) =>
            files.some((f) => f.name === problem.name && f.version === problem.version),
          )
      }
      if (prev && dirty.has(n.id)) {
        context.repairSource = { role: round.dispatcher, id: dispatcher, round: prev.index }
        context.revision = task.task
        context.regression = task.expected
        // Only show the worker its own verified edits from the preceding round.
        if (old?.handoff && this.access(r, n).includes('read')) {
          context.previousEdits = []
          for (const f of old.handoff.changed) {
            if (development(n.role)) {
              context.previousEdits.push(f)
              continue
            }
            try {
              const bytes = await this.disk.verify(f)
              context.previousEdits.push({
                ...f,
                content: bytes.length <= 96000 ? bytes.toString() : undefined,
              })
            } catch {
              context.invalidPriorVersion = true
            }
          }
        }
      }
      // A repair may only return the changed files. Carry forward this branch's
      // own untouched work without exposing another developer's private context.
      if (prev && old?.handoff && development(n.role)) {
        const own = old.handoff.changed
        if (context.baseline) checkAssignedPaths(context.baseline, own)
        const names = new Set(own.map(byName))
        files = [...files.filter((f) => !names.has(byName(f))), ...own]
      }
      if (old?.handoff && n.role === 'merge') {
        const incoming = new Set(files.map(byName))
        files.push(...old.handoff.changed.filter((f) => !incoming.has(byName(f))))
      }
      await this.runNode(r, round, n, context, files, upstream, signal)
      return true
    }
    for (const id of order(flow.nodes, plan.edges)) {
      if (!enabled.has(id) || id === command.id) continue
      const parents = plan.edges.filter((e) => e.target === id).map((e) => e.source)
      jobs.set(
        id,
        run(
          find(id),
          parents,
          parents.map((p) => jobs.get(p)),
        ).catch(async (e) => {
          if (!signal.aborted) {
            round.error ??= find(id).name + '：' + label(e)
            const failed = round.nodes[id]
            if (failed.status === '等待') {
              Object.assign(failed, { status: '失败', error: label(e) })
              await this.event(r, failed.error, id, 'error')
            }
          }
          return false
        }),
      )
    }
    const outcomes = await Promise.all(jobs.values())
    signal.throwIfAborted()
    check(!outcomes.includes(false), round.error || '节点执行失败')
    return round.report.approved
      ? round.nodes[flow.nodes.find((n) => n.role === 'pack').id].files
      : null
  }
  access(r, n) {
    const a = r.agents.find((a) => a.id === n.agentId)
    return n.tools.filter((t) => a.tools.includes(t))
  }
  async runNode(r, round, n, input, files, upstream, signal) {
    signal.throwIfAborted()
    const s = round.nodes[n.id],
      member = r.agents.find((a) => a.id === n.agentId)
    const tools = this.access(r, n)
    const base = r.id + '/round-' + round.index + '/' + n.id
    Object.assign(s, { status: '运行中', start: Date.now() })
    await this.event(r, n.name + ' 开始', n.id, 'start')
    try {
      const views = []
      for (const f of files) {
        signal.throwIfAborted()
        const bytes = await this.disk.verify(f)
        views.push({
          ...f,
          content: tools.includes('read') && bytes.length <= 96000 ? bytes.toString() : undefined,
        })
      }
      if (n.role === 'review') check(files.length, '没有可验收的文件')
      if (tools.includes('check') && !tools.includes('read')) throw Error('语法检查需要读取权限')
      const conflicts = files
        .filter((f, i) => files.findIndex((a) => byName(a) === byName(f)) !== i)
        .map(byName)
      check(
        !conflicts.length || n.role === 'merge',
        '存在同名冲突，需先由代码整合节点处理：' + conflicts.join('、'),
      )
      const ctx = {
        ...dto(n),
        runId: r.id,
        round: round.index,
        tools,
        instructions: n.task,
        prompt: n.prompt,
        context: n.context,
        files: views,
        ...input,
        conflicts,
      }
      if (member.provider === 'Mock') ctx.demo = r.flow.demo
      const saved = round.index === 1 ? this.recoveries.get(r)?.answers.get(n.id) : undefined
      if (saved) {
        s.recovered = true
        await this.event(r, n.name + ' · 复用原运行首轮结果，重新校验', n.id, 'recovered')
      }
      let output
      for (let attempt = 0; attempt <= n.retries; attempt++) {
        signal.throwIfAborted()
        s.attempt = attempt + 1
        const deadline = new AbortController()
        const combined = AbortSignal.any([signal, deadline.signal])
        const timer = setTimeout(() => deadline.abort(), n.timeout * 1000)
        let closed = false,
          lastUpdate = 0
        delete s.lastActivity
        const onActivity = () => {
          if (closed || combined.aborted) return
          timer.refresh()
          s.lastActivity = Date.now()
          if (s.lastActivity - lastUpdate >= 5000) {
            lastUpdate = s.lastActivity
            this.notify(r)
          }
        }
        const interrupted = Promise.withResolvers()
        const interrupt = () => interrupted.reject(combined.reason)
        combined.addEventListener('abort', interrupt, { once: true })
        try {
          const raw =
            saved ??
            (await Promise.race([
              this.adapter(structuredClone(ctx), {
                member: structuredClone(member),
                signal: combined,
                workspace: base + '/client-' + (attempt + 1),
                onActivity,
                onSession: async (sessionId) => {
                  combined.throwIfAborted()
                  if (closed) return
                  noSecrets(sessionId)
                  onActivity()
                  s.sessions ??= []
                  s.sessions.push({ provider: member.provider, sessionId, attempt: attempt + 1 })
                  await this.event(r, '独立会话 · ' + sessionId, n.id, 'session')
                  combined.throwIfAborted()
                },
              }),
              interrupted.promise,
            ]))
          signal.throwIfAborted()
          output = validateOutput(n.role, raw, ctx, r.agents)
          if (output.writes) {
            unique(output.writes)
            check(!output.writes.length || tools.includes('write'), '未授权写入')
            check(
              conflicts.every((k) => output.writes.some((f) => byName(f) === k)),
              '整合未解决冲突：' + conflicts.join('、'),
            )
          }
          break
        } catch (e) {
          signal.throwIfAborted()
          const msg = deadline.signal.aborted
            ? '模型调用超时 · ' +
              (isLocal(member.provider)
                ? '连续 ' + n.timeout + ' 秒未收到有效进度'
                : n.timeout + ' 秒内未返回完整结果')
            : label(e)
          if (e?.retryable === false && !deadline.signal.aborted) {
            s.errorCode = e.code
            throw Error(msg)
          }
          if (saved || attempt === n.retries) throw Error(msg)
          ctx.correction = msg
          await this.event(r, '第 ' + s.attempt + ' 次失败，即将重试：' + msg, n.id)
        } finally {
          closed = true
          clearTimeout(timer)
          combined.removeEventListener('abort', interrupt)
        }
      }
      signal.throwIfAborted()
      let products = files,
        changed = [],
        completed,
        tests = '',
        issues = '',
        next = ''
      if (n.role === 'command') {
        round.plan = output
        completed = output.goal
        await this.disk.save(base + '/plan.json', output)
      } else if (n.role === 'review') {
        const canDispatch =
          !output.approved && output.affected.every((id) => ctx.directTargets.includes(id))
        const returned =
          !output.approved &&
          round.index <= r.flow.limit &&
          (canDispatch || r.flow.edges.some((e) => isReviewReturn(r.flow, e)))
        round.report = {
          ...output,
          origin: 'review',
          source: n.id,
          dispatch: returned ? (canDispatch ? 'review' : 'command') : undefined,
          returned,
          versions: files.map((f) => ({ name: f.name, version: f.version })),
        }
        await this.disk.save(base + '/report.json', round.report)
        completed = output.approved ? '验收通过' : output.changes
        issues = output.issues.join('，')
        if (returned)
          await this.event(
            r,
            (canDispatch
              ? '验收直派：' +
                output.affected.map((id) => r.flow.nodes.find((job) => job.id === id).name).join('、') +
                '。'
              : '验收退回指挥：') +
              issues +
              '。' +
              completed,
            n.id,
            'revision',
          )
      } else if (n.role === 'pack') {
        check(round.report?.approved, '无有效验收')
        check(files.length === round.report.versions.length, '验收文件不完整，已停止交付')
        const target = r.id + '/pending-output'
        products = []
        for (const f of files) {
          signal.throwIfAborted()
          check(
            round.report.versions.some((v) => v.name === f.name && v.version === f.version),
            '没有对应的验收版本',
          )
          products.push(await this.disk.write(target, f.name, await this.disk.verify(f)))
        }
        const add = async (name, text) => {
          if (products.some((f) => byName(f) === name.toLowerCase())) name = 'NCAGT-' + name
          check(!products.some((f) => byName(f) === name.toLowerCase()), '交付文档同名冲突')
          products.push(await this.disk.write(target, name, text))
        }
        await add('README.md', output.readme)
        await add('交付摘要.md', output.summary)
        await add(
          'manifest.json',
          JSON.stringify(
            products.map(({ name, version, size }) => ({ name, sha256: version, size })),
            null,
            2,
          ),
        )
        signal.throwIfAborted()
        await this.disk.publish(r.id, products)
        changed = products
        completed = output.summary
      } else {
        const merged = new Map(files.map((f) => [byName(f), f]))
        for (const file of output.writes) {
          signal.throwIfAborted()
          const f = await this.disk.write(base + '/stage', file.name, file.content)
          const parents = files.filter((old) => byName(old) === byName(f))
          f.parents = [...new Set(parents.flatMap((old) => [old.ref, ...(old.parents || [])]))]
          changed.push(f)
          merged.set(byName(f), f)
        }
        products = [...merged.values()]
        ;({ completed, tests, issues, next } = output)
        if (tools.includes('check')) {
          const scripts = products.filter((f) => /\.[cm]?js$/i.test(f.name))
          for (const f of scripts) {
            signal.throwIfAborted()
            try {
              await syntax(await this.disk.verify(f), !f.name.endsWith('.cjs'), signal)
            } catch (e) {
              signal.throwIfAborted()
              if (n.role !== 'test' || !e.syntaxError) throw e
              const author = r.flow.nodes.find((a) =>
                round.nodes[a.id].handoff?.changed.some((item) => item.ref === f.ref),
              )
              s.syntaxFailures ??= []
              s.syntaxFailures.push(
                noSecrets({
                  name: f.name,
                  version: f.version,
                  author: author?.id,
                  error: e.message.slice(0, 650),
                }),
              )
              tests += ' · ' + f.name + ' 语法检查失败'
              issues += ' ' + f.name + ' 语法检查失败'
              next = '请验收节点判定并提交整改意见'
            }
          }
          if (!s.syntaxFailures)
            tests += scripts.length
              ? ' · Node 语法检查 ' + scripts.length + ' 个 JS 文件通过'
              : ' · 无可检查的 JS 文件'
        }
      }
      signal.throwIfAborted()
      if (round.index > 1 && (development(n.role) || n.role === 'merge')) {
        const prior = r.rounds.at(-2).nodes[n.id]?.handoff?.changed || []
        const retained = new Set(products.map((f) => f.ref))
        changed.push(...prior.filter((f) => retained.has(f.ref)))
      }
      const handoff = {
        id: n.id,
        goal: input.goal || completed,
        task: input.task || '规划',
        completed,
        changed,
        artifacts: products,
        tests: [...new Set([...upstream.flatMap((s) => s.handoff.tests), ...(tests ? [tests] : [])])],
        issues,
        next,
      }
      if (n.role === 'architecture') {
        const { document, assignments } = output
        const version = hash(
          JSON.stringify({
            document,
            assignments,
            files: products.map((f) => [f.name, f.version]).sort(),
          }),
        )
        handoff.baseline = { version, document, assignments }
        await this.disk.save(base + '/baseline.json', { ...handoff.baseline, files: products })
        await this.event(
          r,
          '架构基线 ' + version.slice(0, 12) + ' 已校验 · ' + assignments.length + ' 个分支',
          n.id,
          'baseline',
        )
      } else if (input.baseline) {
        handoff.baselineVersion = input.baseline.version
        handoff.assignedPaths = input.baseline.paths
      }
      await this.disk.save(base + '/handoff.json', handoff)
      signal.throwIfAborted()
      if (n.role === 'pack')
        r.deliveryPath = await deliver(this.disk, r, products, n.destination, signal)
      Object.assign(s, {
        status:
          n.role === 'review' && !output.approved ? '待修改' : n.role === 'pack' ? '已交付' : '已完成',
        end: Date.now(),
        files: products,
        handoff,
      })
      await this.event(r, completed.slice(0, 240), n.id, 'finish')
    } catch (e) {
      Object.assign(s, { status: signal.aborted ? '已取消' : '失败', end: Date.now(), error: label(e) })
      await this.event(r, s.error, n.id, 'error')
      throw e
    }
  }
}

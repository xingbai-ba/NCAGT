/**
 * NCAGT 多 Agent 协作与群聊引擎 —— 文件一：核心编排与群聊引擎
 *
 * 架构定位：
 * 1. 默认模式：主 Agent 负责制（mode: 'orchestrator'）
 *    - 用户消息默认仅交付指定主 Agent，未被调用的子 Agent 不自动唤醒、不消耗 API 额度
 *    - 主 Agent 负责：任务理解 -> 任务拆解 -> 能力选人 -> 独立指令下达 -> DAG 串/并行调度
 *      -> 收集进度 -> 6 维质量验收 -> 受控返工 -> 冲突整合 -> 唯一正式交付（绝不伪造完成状态）
 *    - 保留用户直接 @ 某个子成员的直达机制，同时同步回主 Agent，不破坏主 Agent 任务管理状态
 *    - 适配二轮互 @ 机制：Round 1 子任务执行 -> Round 2 允许一次受控的执行 Agent 互 @ 或主 Agent 追问 -> 严禁 Round 3
 *    - 独立管理验收与受控返工阶段（受单任务返工上限、总返工轮次、总调用预算严格约束）
 * 2. 可选模式：全员唤醒广播模式（mode: 'broadcast'）
 *    - 完整保留原有 旧版 多 AI 群聊的 7 项核心能力，向后兼容
 *
 * 依赖：仅依赖同目录 ./group-chat-storage.mjs 与 Node.js 内置模块（node:crypto）。
 */

import crypto from 'node:crypto';
import {
  GroupChatStorage,
  parseAgentReply,
  isSkipReply,
  parseOrchestratorPlan,
  parseOrchestratorReview,
  ACCEPTANCE_DIMENSIONS,
} from './group-chat-storage.mjs';

/** 全员点名关键词（支持 @ 与 ＠） */
const ALL_MENTION_KEYWORDS = Object.freeze([
  '全体成员',
  '所有人',
  '全员',
  '全体',
  'everyone',
  'all',
]);

/** 严格群聊自动互 @ 轮次硬上限：第 1 轮 + 第 2 轮，绝不允许第 3 轮自动互 @ */
export const HARD_MAX_ROUNDS = 2;

/**
 * 格式化 UTC+8 当前时间（避免写“北京时间”防止模型误判用户所在地）。
 */
export function nowUTC8(ts = Date.now()) {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'long',
      hour12: false,
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toLocaleString('zh-CN', { hour12: false });
  }
}

/**
 * 生成全局唯一的 Run ID。
 */
export function createRunId() {
  return `run_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
}

function findCodeRangesForMention(text) {
  const ranges = [];
  const fencedRe = /```[\s\S]*?```/g;
  let m;
  while ((m = fencedRe.exec(text)) !== null) {
    ranges.push([m.index, m.index + m[0].length]);
  }
  const inlineRe = /`[^`\n]+`/g;
  while ((m = inlineRe.exec(text)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (!ranges.some(([s, e]) => start >= s && end <= e)) {
      ranges.push([start, end]);
    }
  }
  return ranges;
}

function isAsciiWord(str) {
  return /^[A-Za-z0-9_-]+$/.test(str);
}

/**
 * 边界安全的 @成员 解析器（防邮箱、路径、子串误匹配，支持全角＠、别名、大小写、去重与未知提及记录）。
 */
export function parseMentions(text, members = [], options = {}) {
  const input = String(text ?? '');
  const allowAllMention = options.allowAllMention !== false;
  const codeRanges = findCodeRangesForMention(input);

  const tokenEntries = [];
  for (const member of members) {
    if (!member || !member.id) continue;
    const rawTokens = [
      member.name,
      member.id,
      ...(Array.isArray(member.aliases) ? member.aliases : []),
    ];
    const localSeen = new Set();
    for (const raw of rawTokens) {
      const token = String(raw || '').trim();
      if (!token) continue;
      const norm = token.toLowerCase();
      if (localSeen.has(norm)) continue;
      localSeen.add(norm);
      tokenEntries.push({
        memberId: member.id,
        token,
        lower: norm,
        ascii: isAsciiWord(token),
      });
    }
  }
  tokenEntries.sort((a, b) => b.token.length - a.token.length);

  const allKeywords = [...ALL_MENTION_KEYWORDS].sort((a, b) => b.length - a.length);

  let allCalled = false;
  const mentionedIds = [];
  const mentionedSet = new Set();
  const duplicateMentions = [];
  const unknownMentions = [];
  const unknownSet = new Set();
  const matches = [];

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch !== '@' && ch !== '＠') continue;
    if (codeRanges.some(([s, e]) => i >= s && i < e)) continue;
    if (i > 0 && /[A-Za-z0-9._%+-]/.test(input[i - 1])) continue;

    const rest = input.slice(i + 1);
    if (!rest) continue;

    if (/^[^\s]*?(?:[\\/][^\s]+|\.(?:png|jpe?g|gif|webp|svg|js|mjs|ts|json|md|txt|rs)\b)/i.test(rest)) {
      continue;
    }

    let matchedAll = false;
    if (allowAllMention) {
      for (const kw of allKeywords) {
        const kwAscii = isAsciiWord(kw);
        const head = rest.slice(0, kw.length);
        const eq = kwAscii ? head.toLowerCase() === kw.toLowerCase() : head === kw;
        if (!eq) continue;
        const afterChar = rest[kw.length] || '';
        if (kwAscii && /[A-Za-z0-9_.-]/.test(afterChar)) continue;
        allCalled = true;
        matchedAll = true;
        i += kw.length;
        break;
      }
    }
    if (matchedAll) continue;

    let matchedMember = null;
    for (const entry of tokenEntries) {
      const head = rest.slice(0, entry.token.length);
      const eq = entry.ascii ? head.toLowerCase() === entry.lower : head === entry.token;
      if (!eq) continue;
      const afterChar = rest[entry.token.length] || '';
      if (entry.ascii && /[A-Za-z0-9_.-]/.test(afterChar)) continue;
      matchedMember = entry;
      break;
    }

    if (matchedMember) {
      matches.push({ memberId: matchedMember.memberId, token: matchedMember.token, index: i });
      if (mentionedSet.has(matchedMember.memberId)) {
        duplicateMentions.push(matchedMember.memberId);
      } else {
        mentionedSet.add(matchedMember.memberId);
        mentionedIds.push(matchedMember.memberId);
      }
      i += matchedMember.token.length;
      continue;
    }

    const unkMatch = /^([^\s@＠,，。！？!?:：;；()（）\[\]【】"'“”「」]+)/.exec(rest);
    if (unkMatch) {
      const unk = unkMatch[1];
      if (/[A-Za-z\u4e00-\u9fa5]/.test(unk) && !unknownSet.has(unk)) {
        unknownSet.add(unk);
        unknownMentions.push(unk);
      }
      i += unk.length;
    }
  }

  if (allCalled) {
    for (const member of members) {
      if (!member || !member.id) continue;
      if (!mentionedSet.has(member.id)) {
        mentionedSet.add(member.id);
        mentionedIds.push(member.id);
      }
    }
  }

  return {
    allCalled,
    mentionedIds,
    duplicateMentions,
    unknownMentions,
    matches,
  };
}

/**
 * 轻量并发信号量，控制异步并发上限（支持 AbortSignal 取消）。
 */
class ConcurrencyLimiter {
  constructor(limit) {
    this.limit = Math.max(1, Number(limit) || 1);
    this.active = 0;
    this.queue = [];
  }

  acquire(signal) {
    if (signal?.aborted) {
      return Promise.reject(createAbortError('Task cancelled before acquiring concurrency slot'));
    }
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const entry = {
        resolve: () => {
          cleanup();
          this.active += 1;
          resolve();
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      };
      const onAbort = () => {
        const idx = this.queue.indexOf(entry);
        if (idx >= 0) this.queue.splice(idx, 1);
        entry.reject(createAbortError('Task cancelled while waiting for concurrency slot'));
      };
      const cleanup = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      this.queue.push(entry);
    });
  }

  release() {
    this.active = Math.max(0, this.active - 1);
    const next = this.queue.shift();
    if (next) next.resolve();
  }
}

function createAbortError(message = 'Operation aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function createTimeoutError(timeoutMs) {
  const err = new Error(`Model request timed out after ${timeoutMs}ms`);
  err.name = 'TimeoutError';
  err.code = 'TIMEOUT_ERR';
  return err;
}

function createBudgetError(limit) {
  const err = new Error(`Run exceeded max model invocation budget (${limit})`);
  err.name = 'BudgetExceededError';
  err.code = 'BUDGET_EXCEEDED';
  return err;
}

/**
 * 归一化并冻结成员配置，确保每个成员的 System Prompt 与能力档案独立隔离、不可篡改。
 */
function normalizeMemberConfig(raw) {
  if (!raw || typeof raw !== 'object') {
    return { valid: false, reason: 'missing_config', member: null };
  }
  const id = String(raw.id || '').trim();
  const name = String(raw.name || '').trim();
  if (!id) return { valid: false, reason: 'missing_id', member: null };
  if (!name) return { valid: false, reason: 'missing_name', member: null };

  const enabled = raw.enabled !== false;
  const online = raw.online !== false;
  const systemPrompt = typeof raw.systemPrompt === 'string' ? raw.systemPrompt.trim() : '';
  const aliases = Array.isArray(raw.aliases)
    ? Object.freeze([...new Set(raw.aliases.map((a) => String(a || '').trim()).filter(Boolean))])
    : Object.freeze([]);
  const capabilities = Array.isArray(raw.capabilities)
    ? Object.freeze([...new Set(raw.capabilities.map((c) => String(c || '').trim()).filter(Boolean))])
    : Object.freeze([]);
  const role = raw.role === 'orchestrator' ? 'orchestrator' : 'worker';

  const member = Object.freeze({
    id,
    name,
    role,
    provider: raw.provider ? String(raw.provider).trim() : '',
    modelProfile: raw.modelProfile ? String(raw.modelProfile).trim() : '',
    description: raw.description ? String(raw.description).trim() : '',
    capabilities,
    aliases,
    enabled,
    online,
    systemPrompt,
    timeoutMs: raw.timeoutMs != null ? Number(raw.timeoutMs) : undefined,
    adapter: typeof raw.adapter === 'function' ? raw.adapter : null,
    metadata: raw.metadata ? Object.freeze({ ...raw.metadata }) : Object.freeze({}),
  });

  if (!enabled) return { valid: false, reason: 'disabled', member };
  if (!online) return { valid: false, reason: 'offline', member };
  if (!systemPrompt) return { valid: false, reason: 'missing_system_prompt', member };

  return { valid: true, reason: null, member };
}

/**
 * 广播模式（可选）：构造分离清晰的 4 层上下文请求对象。
 */
function buildBroadcastMemberRequest({
  runId,
  round,
  member,
  allMembers,
  recentMessages,
  memberMemory,
  userText,
  images,
  attachments,
  mentionedIds,
  isDirectlyMentioned,
  peerMessages,
  mentionedByPeers,
  retryNote,
  nowText,
}) {
  const nameMap = new Map(allMembers.map((m) => [m.id, m.name]));
  const allNamesText = allMembers.map((m) => m.name).join('、');
  const calledNames = mentionedIds.map((id) => nameMap.get(id) || id).join('、');
  const sanitizedText = String(userText || '').replace(/[@＠](全体成员|全员|所有人|全体)/g, '所有人');

  let mentionDirective = '';
  if (round === 1) {
    if (isDirectlyMentioned) {
      mentionDirective = `【点名】用户在这条消息中 @ 了你（${member.name}），正在等待你的回应，你必须参与回复，不要输出【略】。`;
    } else if (calledNames) {
      mentionDirective = `【没点名】用户这条消息 @ 了 ${calledNames}，没有直接 @ 你。你可以自主判断：有补充或想法就正常参与回复；确实不需要发言时，只输出【略】。`;
    } else {
      mentionDirective = '【没点名】用户这条消息没有 @ 任何人。你可以自主判断：有话想说或能帮上忙就正常回复；不需要参与时，只输出【略】。';
    }
  } else {
    const callers = [...new Set(mentionedByPeers.map((m) => m.memberName || m.memberId))].join('、');
    mentionDirective = `【二轮互 @ 回应】第一轮中，群成员 ${callers} 提到了你（${member.name}）。请针对他们提及你的内容做出回应；注意说话人都是其他 AI 成员，不是用户。本轮为最后互动轮，提到其他成员请直接喊名字，不要再触发新一轮循环。`;
  }

  if (retryNote) {
    mentionDirective += `\n${retryNote}`;
  }

  const tagRules = [
    '【结构化标记规则（可选）】',
    '· 日记：如有私密感受想写入个人日记本，请在回复末尾另起一行写【日记: 内容】，不会展示在群聊中。',
    '· 重点：如有值得长期记住的关键事实、约定或偏好，请在回复末尾另起一行写【重点: 一句话】，会独立保存，不展示在群聊中。',
    '· 普通聊天正文正常书写，不要把所有要说的话都塞进标记里。',
  ].join('\n');

  const sharedContext = Object.freeze({
    now: nowText,
    round,
    groupMembers: Object.freeze(allMembers.map((m) => Object.freeze({ id: m.id, name: m.name, provider: m.provider }))),
    recentMessages: Object.freeze(
      recentMessages.map((m) => Object.freeze({
        role: m.role,
        memberId: m.memberId,
        memberName: m.memberName || (m.role === 'user' ? '用户' : (nameMap.get(m.memberId) || m.memberId)),
        content: m.content,
        round: m.round,
        committedAt: m.committedAt,
      }))
    ),
    memberMemory: Object.freeze([...memberMemory]),
    tagRules,
    selfMarkerRule: `每条历史消息前标注了发言人，只有【${member.name}】是你自己说的话，其他名字均为其他成员或用户。`,
  });

  const userMessage = Object.freeze({
    text: userText,
    sanitizedText,
    images: Object.freeze([...images]),
    attachments: Object.freeze([...attachments]),
    mentionedIds: Object.freeze([...mentionedIds]),
    isDirectlyMentioned: Boolean(isDirectlyMentioned),
    mentionDirective,
  });

  const frozenPeers = Object.freeze(
    peerMessages.map((p) => Object.freeze({
      messageId: p.messageId,
      round: p.round,
      memberId: p.memberId,
      memberName: p.memberName,
      content: p.content,
      committedAt: p.committedAt,
    }))
  );

  const frozenMentionedBy = Object.freeze(
    mentionedByPeers.map((p) => Object.freeze({
      messageId: p.messageId,
      round: p.round,
      memberId: p.memberId,
      memberName: p.memberName,
      content: p.content,
    }))
  );

  const sections = [];
  sections.push(`【当前时间（UTC+8）】${nowText}`);
  sections.push(`【群聊公共信息】本群成员：${allNamesText}。你是其中的 ${member.name}。${sharedContext.selfMarkerRule}`);
  if (memberMemory.length) {
    sections.push('【你的独立记忆】\n' + memberMemory.map((x) => (typeof x === 'string' ? x : `[${x.ts || ''}] ${x.text || ''}`)).join('\n'));
  }
  if (sharedContext.recentMessages.length) {
    sections.push(
      '【群聊历史上下文】\n'
      + sharedContext.recentMessages
        .map((m) => `【${m.memberName}】${String(m.content || '').replace(/\n/g, ' ').slice(0, 240)}`)
        .join('\n')
    );
  }
  if (frozenPeers.length) {
    sections.push(
      '【本轮其他成员已发出的消息（均为 AI 成员，不是用户）】\n'
      + frozenPeers.map((p) => `【${p.memberName}】${p.content}`).join('\n')
    );
  }
  if (round === 2 && frozenMentionedBy.length) {
    sections.push(
      '【提及你的消息】\n'
      + frozenMentionedBy.map((p) => `【${p.memberName}】${p.content}`).join('\n')
    );
  }
  sections.push(tagRules);
  sections.push(mentionDirective);
  sections.push(`【用户当前消息】\n${sanitizedText || (images.length ? '[图片]' : '')}`);

  return Object.freeze({
    runId,
    mode: 'broadcast',
    phase: round === 2 ? 'round2_collab' : 'broadcast',
    round,
    memberId: member.id,
    memberName: member.name,
    systemPrompt: member.systemPrompt,
    sharedContext,
    userMessage,
    peerMessages: frozenPeers,
    mentionedByPeers: frozenMentionedBy,
    composedContext: sections.join('\n\n'),
  });
}

/**
 * 主 Agent 指挥制：构造主 Agent 规划请求（phase: 'planning'）。
 */
function buildOrchestratorPlanRequest({
  runId,
  orchestrator,
  workers,
  recentMessages,
  memberMemory,
  userText,
  images,
  attachments,
  directMentionResults,
  userMentionedIds,
  nowText,
}) {
  const workerCatalog = Object.freeze(
    workers.map((w) => Object.freeze({
      id: w.id,
      name: w.name,
      provider: w.provider,
      modelProfile: w.modelProfile,
      description: w.description,
      capabilities: w.capabilities,
      aliases: w.aliases,
    }))
  );

  const planningProtocol = [
    '【主 Agent 规划职责】你是本次任务的唯一负责人（主 Agent）。',
    '请先分析用户需求，自主判断是否需要调用其他子 Agent：',
    '· 如果你独自就能高质量完成，输出 {"delegate": false, "analysis": "...", "directReply": "正式回复"}（不要白白唤醒子 Agent）。',
    '· 如果需要协作，请将任务拆解为可执行子任务，按成员能力选择合适的子 Agent，并为每个子任务编写清晰、独立的执行指令：',
    '  {"delegate": true, "overallGoal": "明确的用户总目标", "analysis": "拆解思路", "tasks": [{',
    '    "taskId": "t1", "title": "子任务名", "assignee": "成员id", "goal": "子目标",',
    '    "instruction": "独立明确的执行指令", "deliverable": "可验证交付物要求",',
    '    "constraints": ["限制条件1"], "collaborators": ["协作方id(可选)"],',
    '    "dependsOn": ["前置taskId(无依赖则空数组，可并行)"], "contextSummary": "仅与本子任务相关的精简上下文"',
    '  }]}',
    '· 你可以一如既往地在文本外附带【日记: ...】或【重点: ...】标记，它们会被自动剥离保存。',
  ].join('\n');

  const sharedContext = Object.freeze({
    now: nowText,
    round: 1,
    workerCatalog,
    recentMessages: Object.freeze(
      recentMessages.map((m) => Object.freeze({
        role: m.role,
        memberId: m.memberId,
        memberName: m.memberName,
        content: m.content,
        phase: m.phase,
      }))
    ),
    memberMemory: Object.freeze([...memberMemory]),
    selfMarkerRule: `你是主 Agent【${orchestrator.name}】，只有【${orchestrator.name}】是你自己说的话。`,
  });

  const userMessage = Object.freeze({
    text: userText,
    images: Object.freeze([...images]),
    attachments: Object.freeze([...attachments]),
    mentionedIds: Object.freeze([...userMentionedIds]),
  });

  const frozenDirects = Object.freeze(
    directMentionResults.map((d) => Object.freeze({
      memberId: d.memberId,
      memberName: d.memberName,
      content: d.record?.content || '',
      status: d.status,
    }))
  );

  const sections = [
    `【当前时间（UTC+8）】${nowText}`,
    planningProtocol,
    '【可调用的子 Agent 能力目录】\n' + (workerCatalog.length
      ? workerCatalog.map((w) => `- id=${w.id} | 名称=${w.name} | 模型=${w.provider || '未标注'}${w.modelProfile ? `(${w.modelProfile})` : ''} | 能力=[${w.capabilities.join(', ')}] | 说明=${w.description || '无'}`).join('\n')
      : '（当前无可用子 Agent，请直接独立回复）'),
  ];
  if (frozenDirects.length) {
    sections.push(
      '【用户直接 @ 点名成员的同步回复（供你统筹，不破坏你的任务管理权）】\n'
      + frozenDirects.map((d) => `【${d.memberName}】${d.content || `(${d.status})`}`).join('\n')
    );
  }
  sections.push(`【用户原始需求】\n${userText}`);

  return Object.freeze({
    runId,
    mode: 'orchestrator',
    phase: 'planning',
    round: 1,
    memberId: orchestrator.id,
    memberName: orchestrator.name,
    systemPrompt: orchestrator.systemPrompt,
    sharedContext,
    userMessage,
    peerMessages: frozenDirects,
    workerCatalog,
    composedContext: sections.join('\n\n'),
  });
}

/**
 * 主 Agent 指挥制：构造子 Agent 独立任务执行 / 返工请求（只传入与该子任务相关的必要上下文）。
 */
function buildWorkerTaskRequest({
  runId,
  round,
  phase,
  member,
  orchestrator,
  task,
  overallGoal,
  dependencyResults,
  memberMemory,
  userText,
  reworkFeedback,
  nowText,
}) {
  const constraints = [
    ...(Array.isArray(task.constraints) ? task.constraints : []),
    '不得擅自更改整体项目目标；如有建议或风险可附带说明，但最终协调权属于主 Agent。',
  ];

  const taskBrief = Object.freeze({
    taskId: task.taskId,
    title: task.title,
    goal: task.goal,
    overallGoal,
    instruction: task.instruction,
    deliverable: task.deliverable,
    constraints: Object.freeze(constraints),
    collaborators: Object.freeze([...(task.collaborators || [])]),
    reportTo: task.reportTo || orchestrator.name,
    reportToId: orchestrator.id,
    attempt: task.attempt,
    reworkFeedback: reworkFeedback ? Object.freeze({ ...reworkFeedback }) : null,
  });

  const scopedContext = Object.freeze({
    now: nowText,
    round,
    phase,
    contextSummary: task.contextSummary || '',
    dependencyResults: Object.freeze(
      dependencyResults.map((d) => Object.freeze({
        taskId: d.taskId,
        title: d.title,
        assignee: d.assignee,
        assigneeName: d.assigneeName,
        content: d.content,
      }))
    ),
    memberMemory: Object.freeze([...memberMemory]),
    selfMarkerRule: `你是执行成员【${member.name}】，你的汇报对象是主 Agent【${orchestrator.name}】。`,
  });

  const sections = [
    `【当前时间（UTC+8）】${nowText}`,
    `【任务指令书（由主 Agent ${orchestrator.name} 下达）】`,
    `· 任务编号：${taskBrief.taskId}（${taskBrief.title}，第 ${taskBrief.attempt} 次执行）`,
    `· 整体目标（只读边界，禁止擅自变更）：${overallGoal}`,
    `· 你的子任务目标：${taskBrief.goal}`,
    `· 具体执行指令：${taskBrief.instruction}`,
    `· 必须提交的可验证交付物：${taskBrief.deliverable}`,
    `· 限制条件：${constraints.join('；')}`,
    `· 协作要求：${taskBrief.collaborators.length ? `需关注/配合 ${taskBrief.collaborators.join('、')}` : '独立完成，无需额外协作'}`,
    `· 汇报对象：完成后直接向主 Agent（${taskBrief.reportTo}）汇报并落盘`,
  ];

  if (reworkFeedback) {
    sections.push(
      '【主 Agent 验收退回与返工要求】\n'
      + `· 发现的具体问题：${reworkFeedback.issues.join('；')}\n`
      + `· 修改要求：${reworkFeedback.revisionInstruction}\n`
      + (reworkFeedback.previousSubmission ? `· 你上次提交的内容摘要：${reworkFeedback.previousSubmission.slice(0, 400)}` : '')
    );
  }
  if (task.contextSummary) {
    sections.push(`【任务相关必要上下文】\n${task.contextSummary}`);
  }
  if (dependencyResults.length) {
    sections.push(
      '【前置依赖任务交付结果】\n'
      + dependencyResults.map((d) => `【${d.taskId} / ${d.assigneeName}】${d.content}`).join('\n')
    );
  }
  if (memberMemory.length) {
    sections.push('【你的独立记忆】\n' + memberMemory.map((x) => (typeof x === 'string' ? x : `[${x.ts || ''}] ${x.text || ''}`)).join('\n'));
  }
  sections.push('【结构化标记（可选）】可在正文末尾单独行附带【日记: ...】或【重点: ...】，系统会自动剥离保存。');

  return Object.freeze({
    runId,
    mode: 'orchestrator',
    phase,
    round,
    taskId: task.taskId,
    attempt: task.attempt,
    memberId: member.id,
    memberName: member.name,
    systemPrompt: member.systemPrompt,
    sharedContext: scopedContext,
    scopedContext,
    taskBrief,
    userMessage: Object.freeze({
      text: userText,
      isDirectlyMentioned: true,
      mentionDirective: `主 Agent ${orchestrator.name} 已正式指派任务 ${task.taskId} 给 ${member.name}，必须完成并交付。`,
    }),
    peerMessages: scopedContext.dependencyResults,
    composedContext: sections.join('\n\n'),
  });
}

/**
 * 主 Agent 指挥制：构造二轮互 @ 或主 Agent 追问请求（round: 2, phase: 'round2_collab'）。
 */
function buildRound2CollabRequest({
  runId,
  member,
  orchestrator,
  overallGoal,
  userText,
  mentionedByPeers,
  orchestratorQuestions,
  memberMemory,
  nowText,
}) {
  const peerList = Object.freeze(
    mentionedByPeers.map((p) => Object.freeze({
      messageId: p.messageId,
      memberId: p.memberId,
      memberName: p.memberName,
      taskId: p.taskId || null,
      content: p.content,
    }))
  );
  const questionList = Object.freeze(
    orchestratorQuestions.map((q) => Object.freeze({
      taskId: q.taskId || null,
      question: q.question,
    }))
  );

  const sections = [
    `【当前时间（UTC+8）】${nowText}`,
    `【二轮受控协作 / 追问（第 2 轮，也是最后一轮群聊互动）】`,
    `· 整体目标（只读）：${overallGoal}`,
    `· 汇报对象：主 Agent（${orchestrator.name}）`,
  ];
  if (peerList.length) {
    sections.push(
      '【第一轮中其他执行 Agent 对你的 @ 提及】\n'
      + peerList.map((p) => `【${p.memberName}${p.taskId ? ` / ${p.taskId}` : ''}】${p.content}`).join('\n')
    );
  }
  if (questionList.length) {
    sections.push(
      `【主 Agent（${orchestrator.name}）对第一轮结果的追问与补充指令】\n`
      + questionList.map((q) => `- ${q.taskId ? `[${q.taskId}] ` : ''}${q.question}`).join('\n')
    );
  }
  sections.push('请针对以上协作点或追问作出简洁、可验证的回应；不要再触发新一轮循环。可按需附带【日记: ...】/【重点: ...】。');

  const scopedContext = Object.freeze({
    now: nowText,
    round: 2,
    phase: 'round2_collab',
    overallGoal,
    memberMemory: Object.freeze([...memberMemory]),
    selfMarkerRule: `你是【${member.name}】，请只回应针对你的协作或追问。`,
  });

  return Object.freeze({
    runId,
    mode: 'orchestrator',
    phase: 'round2_collab',
    round: 2,
    memberId: member.id,
    memberName: member.name,
    systemPrompt: member.systemPrompt,
    sharedContext: scopedContext,
    scopedContext,
    userMessage: Object.freeze({
      text: userText,
      isDirectlyMentioned: true,
      mentionDirective: '二轮受控协作/追问轮，必须针对提及或追问做出明确回应。',
    }),
    peerMessages: peerList,
    mentionedByPeers: peerList,
    orchestratorQuestions: questionList,
    composedContext: sections.join('\n\n'),
  });
}

/**
 * 主 Agent 指挥制：构造主 Agent 质量验收请求（phase: 'review'）。
 */
function buildOrchestratorReviewRequest({
  runId,
  orchestrator,
  overallGoal,
  userText,
  taskStates,
  round2Messages,
  directMentionResults,
  reworkCycle,
  maxReworkCycles,
  maxReworksPerTask,
  round2AlreadyUsed,
  nowText,
}) {
  const submissions = Object.freeze(
    taskStates.map((t) => Object.freeze({
      taskId: t.taskId,
      title: t.title,
      assignee: t.assignee,
      assigneeName: t.assigneeName,
      goal: t.goal,
      deliverable: t.deliverable,
      status: t.status,
      attempt: t.attempt,
      reworkCount: t.reworkCount,
      canRework: t.reworkCount < maxReworksPerTask,
      latestContent: t.latestContent,
      error: t.error,
    }))
  );

  const reviewProtocol = [
    `【主 Agent 质量验收阶段（第 ${reworkCycle + 1} 次验收，总返工上限 ${maxReworkCycles} 轮，单任务返工上限 ${maxReworksPerTask} 次）】`,
    '你不能仅凭子 Agent 声称完成就接受结果，必须逐项核查以下 6 项标准：',
    '1. taskCompleted：是否完成指定任务',
    '2. matchesUserGoal：是否符合用户原始要求',
    '3. noOmissions：是否存在遗漏',
    '4. noLogicErrors：是否存在逻辑错误',
    '5. noConflicts：是否与其他 Agent 的结果冲突',
    '6. verifiableDeliverable：是否有可验证的交付内容',
    '请输出 JSON 验收决定：',
    '- 全部合格：{"approved": true, "summary": "验收结论", "checklist": {...}, "finalReply": "可选：若可直接交付则填写整合后的正式结果"}',
    '- 有不合格项需要返工：{"approved": false, "summary": "发现的问题", "checklist": {...}, "reworks": [{"taskId": "t1", "issues": ["问题1"], "failedChecks": ["noOmissions"], "revisionInstruction": "明确修改要求"}]}',
    !round2AlreadyUsed
      ? '- 若需先做一次受控二轮追问（仅可用一次）：可附带 "round2Questions": [{"assignee": "成员id", "taskId": "t1", "question": "追问内容"}]'
      : '- （二轮群聊互动配额已使用，不得再发起二轮群聊追问）',
  ].join('\n');

  const sections = [
    `【当前时间（UTC+8）】${nowText}`,
    reviewProtocol,
    `【用户原始需求】\n${userText}`,
    `【整体目标】\n${overallGoal}`,
    '【全部子任务当前提交结果】\n' + submissions.map((s) => (
      `- [${s.taskId}] ${s.title} | 执行者=${s.assigneeName}(${s.assignee}) | 状态=${s.status} | 第${s.attempt}次提交(已返工${s.reworkCount}次)\n`
      + `  目标=${s.goal}\n  要求交付物=${s.deliverable}\n`
      + `  实际交付=${s.latestContent || (s.error ? `(执行失败: ${s.error})` : '(无内容)')}`
    )).join('\n'),
  ];

  if (round2Messages.length) {
    sections.push(
      '【二轮协作/追问补充结果】\n'
      + round2Messages.map((m) => `【${m.memberName}】${m.content}`).join('\n')
    );
  }
  if (directMentionResults.length) {
    sections.push(
      '【用户直接 @ 成员补充内容】\n'
      + directMentionResults.map((d) => `【${d.memberName}】${d.record?.content || ''}`).join('\n')
    );
  }

  return Object.freeze({
    runId,
    mode: 'orchestrator',
    phase: 'review',
    round: 1,
    reworkCycle,
    memberId: orchestrator.id,
    memberName: orchestrator.name,
    systemPrompt: orchestrator.systemPrompt,
    sharedContext: Object.freeze({
      now: nowText,
      overallGoal,
      acceptanceDimensions: ACCEPTANCE_DIMENSIONS,
      round2AlreadyUsed,
    }),
    userMessage: Object.freeze({ text: userText }),
    peerMessages: submissions,
    submissions,
    round2Messages: Object.freeze([...round2Messages]),
    composedContext: sections.join('\n\n'),
  });
}

/**
 * 主 Agent 指挥制：构造最终整合与唯一正式交付请求（phase: 'final_delivery'）。
 */
function buildOrchestratorFinalRequest({
  runId,
  orchestrator,
  overallGoal,
  userText,
  taskStates,
  round2Messages,
  directMentionResults,
  unresolvedIssues,
  reviewSummary,
  nowText,
}) {
  const hasUnresolved = unresolvedIssues.length > 0;
  const directive = hasUnresolved
    ? '【主 Agent 最终整合交付（存在未解决问题）】请整合已完成并通过验收的成果，并**必须如实向用户明确报告所有未解决的问题与失败原因，绝不可伪造完成状态**。'
    : '【主 Agent 最终整合交付】所有子任务已验收通过。请消除表述冲突、合并验证全部成果，作为唯一负责人向用户提交最终正式结果。';

  const sections = [
    `【当前时间（UTC+8）】${nowText}`,
    directive,
    `【用户原始需求】\n${userText}`,
    `【整体目标】\n${overallGoal}`,
    '【子任务最终成果汇总】\n' + taskStates.map((t) => (
      `- [${t.taskId}] ${t.title}（${t.assigneeName}，状态=${t.status}）：\n  ${t.latestContent || (t.error ? `执行失败：${t.error}` : '无交付')}`
    )).join('\n'),
  ];

  if (round2Messages.length) {
    sections.push('【二轮协作结论】\n' + round2Messages.map((m) => `【${m.memberName}】${m.content}`).join('\n'));
  }
  if (directMentionResults.length) {
    sections.push('【用户直接 @ 成员回复】\n' + directMentionResults.map((d) => `【${d.memberName}】${d.record?.content || ''}`).join('\n'));
  }
  if (reviewSummary) {
    sections.push(`【验收总结】\n${reviewSummary}`);
  }
  if (hasUnresolved) {
    sections.push('【未解决问题清单（必须如实向用户披露）】\n' + unresolvedIssues.map((x, i) => `${i + 1}. ${x}`).join('\n'));
  }

  return Object.freeze({
    runId,
    mode: 'orchestrator',
    phase: 'final_delivery',
    round: 1,
    memberId: orchestrator.id,
    memberName: orchestrator.name,
    systemPrompt: orchestrator.systemPrompt,
    sharedContext: Object.freeze({
      now: nowText,
      overallGoal,
      hasUnresolvedIssues: hasUnresolved,
      unresolvedIssues: Object.freeze([...unresolvedIssues]),
    }),
    userMessage: Object.freeze({ text: userText }),
    peerMessages: Object.freeze(taskStates.map((t) => Object.freeze({
      taskId: t.taskId,
      memberId: t.assignee,
      memberName: t.assigneeName,
      status: t.status,
      content: t.latestContent,
    }))),
    composedContext: sections.join('\n\n'),
  });
}

/**
 * NCAGT 多 Agent 协作与群聊核心引擎。
 */
export class GroupChatEngine {
  /**
   * @param {object} options
   * @param {Array<object>} options.members 成员配置列表（每人独立 systemPrompt，可配 role/capabilities/modelProfile）
   * @param {'orchestrator'|'broadcast'} [options.mode='orchestrator'] 默认工作模式：主 Agent 负责制；广播模式为可选
   * @param {string} [options.orchestratorId] 指定主 Agent 的成员 ID（不传则自动查找 role === 'orchestrator' 的成员）
   * @param {'execute_and_report'|'hint_orchestrator'} [options.directMentionPolicy='execute_and_report'] 主 Agent 模式下用户直接 @ 某子成员的处理策略
   * @param {number} [options.maxReworksPerTask=2] 单个子任务最大返工次数
   * @param {number} [options.maxReworkCycles=2] 整次运行最大验收返工轮次
   * @param {number} [options.maxTotalInvocations=24] 单次运行模型调用总预算（防止无限返工或失控消耗）
   * @param {boolean} [options.enforceHonestReport=true] 有未解决项时强制保证最终结果如实披露、绝不伪造完成
   * @param {GroupChatStorage} [options.storage] 消息处理与持久化实例
   * @param {string} [options.dataDir] 数据落盘目录
   * @param {Function} [options.adapter] 统一模型调用函数 async (request, { signal, member }) => string | object
   * @param {Function} [options.readMemberMemory] 可选：按成员读取独立长期记忆
   * @param {number} [options.maxConcurrency=4] 并发上限
   * @param {number} [options.defaultTimeoutMs=60000] 单次模型调用超时（ms）
   * @param {number} [options.runTimeoutMs=180000] 单次运行总超时（ms）
   * @param {number} [options.historyContextLimit=12] 注入上下文的最近历史消息条数
   * @param {number} [options.maxRounds=2] 群聊自动互 @ 最大轮次（硬上限为 2）
   * @param {number} [options.forcedSkipMaxRetries=1] 广播模式下被 @ 成员误回【略】时的强制重试次数
   * @param {'fallback'|'error'} [options.forcedSkipFallbackMode='fallback'] 广播模式强制参与兜底策略
   * @param {boolean} [options.allowAllMentionInRound2=false] 第一轮成员 @全员 是否允许触发二轮全员
   * @param {object} [options.hooks] 实时事件回调
   * @param {Function} [options.logger] 日志函数
   */
  constructor(options = {}) {
    this.storage = options.storage || new GroupChatStorage({
      dataDir: options.dataDir,
      logger: options.logger,
    });
    this.mode = options.mode === 'broadcast' ? 'broadcast' : 'orchestrator';
    this.orchestratorId = options.orchestratorId ? String(options.orchestratorId).trim() : null;
    this.directMentionPolicy = options.directMentionPolicy === 'hint_orchestrator'
      ? 'hint_orchestrator'
      : 'execute_and_report';
    this.maxReworksPerTask = Math.max(0, Number(options.maxReworksPerTask ?? 2));
    this.maxReworkCycles = Math.max(0, Number(options.maxReworkCycles ?? 2));
    this.maxTotalInvocations = Math.max(1, Number(options.maxTotalInvocations ?? 24));
    this.enforceHonestReport = options.enforceHonestReport !== false;
    this.inboundCacheMaxEntries = Math.max(1, Number(options.inboundCacheMaxEntries ?? 500));
    this.inboundCacheTtlMs = Math.max(1, Number(options.inboundCacheTtlMs ?? 10 * 60 * 1000));

    this.defaultAdapter = typeof options.adapter === 'function' ? options.adapter : null;
    this.readMemberMemory = typeof options.readMemberMemory === 'function' ? options.readMemberMemory : null;
    this.maxConcurrency = Math.max(1, Number(options.maxConcurrency ?? 4));
    this.defaultTimeoutMs = Math.max(50, Number(options.defaultTimeoutMs ?? 60_000));
    this.runTimeoutMs = Math.max(100, Number(options.runTimeoutMs ?? 180_000));
    this.historyContextLimit = Math.max(0, Number(options.historyContextLimit ?? 12));
    this.maxRounds = Math.min(HARD_MAX_ROUNDS, Math.max(1, Number(options.maxRounds ?? HARD_MAX_ROUNDS)));
    this.forcedSkipMaxRetries = Math.max(0, Number(options.forcedSkipMaxRetries ?? 1));
    this.forcedSkipFallbackMode = options.forcedSkipFallbackMode === 'error' ? 'error' : 'fallback';
    this.allowAllMentionInRound2 = Boolean(options.allowAllMentionInRound2);
    this.hooks = options.hooks || {};
    this.logger = typeof options.logger === 'function' ? options.logger : () => {};

    this._members = new Map();
    this._invalidMembers = new Map();
    if (Array.isArray(options.members)) {
      for (const m of options.members) {
        this.registerMember(m);
      }
    }

    this._activeRuns = new Map();
    // 有界 + TTL 过期的入站去重缓存：clientMessageId -> { promise, createdAt, expiresAt, settled }
    this._inboundMessageRuns = new Map();
  }

  registerMember(rawMember) {
    const check = normalizeMemberConfig(rawMember);
    const id = check.member?.id || String(rawMember?.id || `unknown_${this._invalidMembers.size + 1}`);
    if (check.valid) {
      this._invalidMembers.delete(id);
      this._members.set(id, check.member);
    } else {
      this._members.delete(id);
      this._invalidMembers.set(id, {
        id,
        name: check.member?.name || String(rawMember?.name || id),
        reason: check.reason,
        member: check.member,
      });
    }
    return check;
  }

  setMemberSystemPrompt(memberId, systemPrompt) {
    const existing = this._members.get(memberId) || this._invalidMembers.get(memberId)?.member;
    if (!existing) throw new Error(`Member not found: ${memberId}`);
    return this.registerMember({
      ...existing,
      aliases: [...existing.aliases],
      capabilities: [...existing.capabilities],
      metadata: { ...existing.metadata },
      systemPrompt: String(systemPrompt ?? ''),
    });
  }

  setOrchestrator(memberId) {
    const id = String(memberId || '').trim();
    if (!this._members.has(id)) {
      throw new Error(`Cannot set inactive or unknown member as orchestrator: ${id}`);
    }
    this.orchestratorId = id;
    return this._members.get(id);
  }

  getOrchestrator(overrideId) {
    const targetId = overrideId || this.orchestratorId;
    if (targetId) {
      return this._members.get(targetId) || null;
    }
    for (const m of this._members.values()) {
      if (m.role === 'orchestrator') return m;
    }
    return null;
  }

  getActiveMembers() {
    return [...this._members.values()];
  }

  getInactiveMembers() {
    return [...this._invalidMembers.values()];
  }

  cancelRun(runId, reason = 'Cancelled by user') {
    const entry = this._activeRuns.get(runId);
    if (!entry) return false;
    entry.state.cancelReason = reason;
    entry.controller.abort(createAbortError(reason));
    return true;
  }

  getActiveRunIds() {
    return [...this._activeRuns.keys()];
  }

  _emit(hookName, payload) {
    const fn = this.hooks?.[hookName];
    if (typeof fn !== 'function') return;
    try {
      fn(payload);
    } catch (err) {
      this.logger(`[engine] hook ${hookName} error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async _readMemorySafe(memberId, userText) {
    if (!this.readMemberMemory) return [];
    try {
      const loaded = await this.readMemberMemory(memberId, userText);
      return Array.isArray(loaded) ? loaded : [];
    } catch (err) {
      this.logger(`[engine] readMemberMemory failed for ${memberId}: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }

  /**
   * 统一底层模型调用器（带并发控制、预算校验、超时中止与取消传播）。
   */
  async _invokeAdapter(member, request, { timeoutMs, runSignal, runState, preserveObject = false }) {
    const adapter = member.adapter || this.defaultAdapter;
    if (typeof adapter !== 'function') {
      throw new Error(`No model adapter configured for member "${member.id}"`);
    }
    if (runSignal?.aborted) {
      throw createAbortError('Run cancelled before invoking model');
    }
    if (runState) {
      if (runState.invocations >= runState.maxTotalInvocations) {
        throw createBudgetError(runState.maxTotalInvocations);
      }
      runState.invocations += 1;
    }

    const effectiveTimeout = Math.max(50, Number(member.timeoutMs ?? timeoutMs ?? this.defaultTimeoutMs));
    const taskController = new AbortController();
    let timedOut = false;

    const onRunAbort = () => {
      taskController.abort(runSignal.reason || createAbortError('Run cancelled'));
    };
    if (runSignal) {
      runSignal.addEventListener('abort', onRunAbort, { once: true });
    }

    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        const timeoutErr = createTimeoutError(effectiveTimeout);
        taskController.abort(timeoutErr);
        reject(timeoutErr);
      }, effectiveTimeout);
    });

    try {
      const resultPromise = Promise.resolve().then(() => adapter(request, {
        signal: taskController.signal,
        member,
      }));
      const raw = await Promise.race([resultPromise, timeoutPromise]);
      if (runSignal?.aborted) {
        throw createAbortError('Run cancelled during model response');
      }
      if (preserveObject && raw && typeof raw === 'object') {
        return raw;
      }
      if (typeof raw === 'string') return raw;
      if (raw && typeof raw === 'object' && typeof raw.text === 'string') return raw.text;
      if (raw == null) return '';
      return String(raw);
    } catch (err) {
      if (timedOut) throw createTimeoutError(effectiveTimeout);
      if (runSignal?.aborted || taskController.signal.aborted) {
        throw createAbortError(err?.message || 'Task cancelled');
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      if (runSignal) runSignal.removeEventListener('abort', onRunAbort);
    }
  }

  /**
   * 将任意成员解析后的消息即时提交落盘并广播事件。
   */
  async _commitAndEmit({
    runState,
    round,
    member,
    parsed,
    mentions = [],
    startedAt,
    forced = false,
    mode,
    phase,
    taskId = null,
    attempt = 1,
    isFinalDelivery = false,
    orchestratorId = null,
    dedupeKey,
    extra = {},
  }) {
    const commitRes = await this.storage.commitAgentReply({
      runId: runState.runId,
      round,
      memberId: member.id,
      memberName: member.name,
      parsed,
      mentions,
      turnTs: runState.turnTs,
      createdAt: startedAt,
      forced,
      mode,
      phase,
      taskId,
      attempt,
      isFinalDelivery,
      orchestratorId,
      dedupeKey,
      extra,
    });

    if (commitRes.storageErrors.length) {
      runState.storageErrors.push(...commitRes.storageErrors);
    }
    if (!commitRes.ok) {
      this._emit('onMemberError', {
        runId: runState.runId,
        round,
        phase,
        taskId,
        memberId: member.id,
        memberName: member.name,
        status: 'persist_failed',
        storageErrors: commitRes.storageErrors,
      });
      return commitRes;
    }

    if (!commitRes.deduplicated) {
      runState.committedMessages.push(commitRes.record);
      this._emit('onMessageCommitted', {
        runId: runState.runId,
        round,
        phase,
        taskId,
        record: commitRes.record,
      });
      if (commitRes.diaries.length) {
        this._emit('onDiarySaved', {
          runId: runState.runId,
          round,
          memberId: member.id,
          diaries: commitRes.diaries,
        });
      }
      if (commitRes.keyMemories.length) {
        this._emit('onKeyMemorySaved', {
          runId: runState.runId,
          round,
          memberId: member.id,
          keyMemories: commitRes.keyMemories,
        });
      }
    }
    return commitRes;
  }

  /**
   * 清理已过期或超出容量上限的入站消息去重缓存（防止长期运行内存持续增长）。
   */
  pruneInboundCache(now = Date.now()) {
    let removed = 0;
    // 1. 先清理所有已结束且超过 TTL 的条目
    for (const [key, entry] of this._inboundMessageRuns.entries()) {
      if (entry.settled && now >= entry.expiresAt) {
        this._inboundMessageRuns.delete(key);
        removed += 1;
      }
    }
    // 2. 若仍超出容量上限，按最久未访问顺序优先驱逐已结束条目
    if (this._inboundMessageRuns.size > this.inboundCacheMaxEntries) {
      for (const [key, entry] of this._inboundMessageRuns.entries()) {
        if (this._inboundMessageRuns.size <= this.inboundCacheMaxEntries) break;
        if (entry.settled) {
          this._inboundMessageRuns.delete(key);
          removed += 1;
        }
      }
    }
    // 3. 极端情况：若全部在途仍超上限，硬性驱逐最旧条目确保有界
    while (this._inboundMessageRuns.size > this.inboundCacheMaxEntries) {
      const oldestKey = this._inboundMessageRuns.keys().next().value;
      if (oldestKey === undefined) break;
      this._inboundMessageRuns.delete(oldestKey);
      removed += 1;
    }
    return removed;
  }

  /**
   * 获取入站去重缓存当前状态（便于监控与验证有界清理）。
   */
  getInboundCacheStats() {
    return {
      size: this._inboundMessageRuns.size,
      maxEntries: this.inboundCacheMaxEntries,
      ttlMs: this.inboundCacheTtlMs,
    };
  }

  /**
   * 入口：发送用户消息，按模式分发至主 Agent 负责制（默认）或可选广播模式。
   */
  async sendMessage(input = {}) {
    const text = String(input.text ?? '').trim();
    const images = Array.isArray(input.images) ? [...input.images] : [];
    const attachments = Array.isArray(input.attachments) ? [...input.attachments] : [];
    if (!text && !images.length && !attachments.length) {
      throw new Error('Cannot send empty group chat message');
    }

    const now = Date.now();
    this.pruneInboundCache(now);

    const clientMessageId = input.clientMessageId ? String(input.clientMessageId).trim() : '';
    if (clientMessageId && this._inboundMessageRuns.has(clientMessageId)) {
      const cached = this._inboundMessageRuns.get(clientMessageId);
      if (!cached.settled || now < cached.expiresAt) {
        // 命中缓存时刷新 LRU 位置
        this._inboundMessageRuns.delete(clientMessageId);
        this._inboundMessageRuns.set(clientMessageId, cached);
        const existing = await cached.promise;
        return { ...existing, deduplicatedInbound: true };
      }
      this._inboundMessageRuns.delete(clientMessageId);
    }

    const effectiveMode = input.mode === 'broadcast'
      ? 'broadcast'
      : (input.mode === 'orchestrator' ? 'orchestrator' : this.mode);

    const runParams = {
      text,
      images,
      attachments,
      userId: String(input.userId || 'user'),
      userName: String(input.userName || '用户'),
      runId: input.runId ? String(input.runId) : createRunId(),
      clientMessageId,
      externalSignal: input.signal || null,
      timeoutMs: input.timeoutMs,
      runTimeoutMs: input.runTimeoutMs,
      parserOptions: input.parserOptions,
      orchestratorId: input.orchestratorId || this.orchestratorId,
    };

    const executePromise = effectiveMode === 'broadcast'
      ? this._executeBroadcastRun(runParams)
      : this._executeOrchestratorRun(runParams);

    if (clientMessageId) {
      const entry = {
        promise: executePromise,
        createdAt: now,
        expiresAt: now + this.inboundCacheTtlMs,
        settled: false,
      };
      this._inboundMessageRuns.set(clientMessageId, entry);
      this.pruneInboundCache(now);

      executePromise.then(
        () => {
          entry.settled = true;
          entry.expiresAt = Date.now() + this.inboundCacheTtlMs;
        },
        () => {
          // 发生未捕获异常时立即移除缓存，避免一次错误永久锁死 clientMessageId
          if (this._inboundMessageRuns.get(clientMessageId) === entry) {
            this._inboundMessageRuns.delete(clientMessageId);
          }
        }
      );
    }

    return executePromise;
  }

  // =========================================================================
  // 模式一（默认）：主 Agent 指挥制（Orchestrator-based Multi-Agent Architecture）
  // =========================================================================
  async _executeOrchestratorRun({
    text,
    images,
    attachments,
    userId,
    userName,
    runId,
    clientMessageId,
    externalSignal,
    timeoutMs,
    runTimeoutMs,
    parserOptions,
    orchestratorId,
  }) {
    const orchestrator = this.getOrchestrator(orchestratorId);
    if (!orchestrator) {
      throw new Error(
        'Orchestrator mode requires an active orchestrator member (set orchestratorId or member.role = "orchestrator", or explicitly use mode: "broadcast")'
      );
    }

    const turnTs = Date.now();
    const nowText = nowUTC8(turnTs);
    const runController = new AbortController();
    const effectiveRunTimeout = Math.max(100, Number(runTimeoutMs ?? this.runTimeoutMs));

    const runState = {
      runId,
      mode: 'orchestrator',
      orchestratorId: orchestrator.id,
      turnTs,
      status: 'running',
      currentRound: 1,
      maxRounds: this.maxRounds,
      invocations: 0,
      maxTotalInvocations: this.maxTotalInvocations,
      cancelReason: null,
      triggeredKeys: new Set(),
      committedMessages: [],
      storageErrors: [],
      round2Executed: false,
    };

    this._activeRuns.set(runId, { controller: runController, state: runState });

    const onExternalAbort = () => {
      runState.cancelReason = externalSignal?.reason?.message || 'Cancelled by external signal';
      runController.abort(externalSignal?.reason || createAbortError(runState.cancelReason));
    };
    if (externalSignal) {
      if (externalSignal.aborted) onExternalAbort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const runTimer = setTimeout(() => {
      runState.cancelReason = `Run exceeded max timeout (${effectiveRunTimeout}ms)`;
      runController.abort(createTimeoutError(effectiveRunTimeout));
    }, effectiveRunTimeout);

    const activeMembers = this.getActiveMembers();
    const inactiveMembers = this.getInactiveMembers();
    const workers = activeMembers.filter((m) => m.id !== orchestrator.id);
    const activeById = new Map(activeMembers.map((m) => [m.id, m]));
    const allKnownMembers = [...activeMembers, ...inactiveMembers.map((x) => x.member).filter(Boolean)];

    // 解析用户消息里的直接 @ 点名（保留直达点名能力，绝不自动全员唤醒）
    const userMentionInfo = parseMentions(text, allKnownMembers, { allowAllMention: false });
    const directWorkerIds = userMentionInfo.mentionedIds.filter((id) => id !== orchestrator.id && activeById.has(id));
    const inactiveMentionedIds = userMentionInfo.mentionedIds.filter((id) => !activeById.has(id));

    this._emit('onRunStart', {
      runId,
      mode: 'orchestrator',
      orchestratorId: orchestrator.id,
      orchestratorName: orchestrator.name,
      turnTs,
      text,
      availableWorkers: workers.map((w) => w.id),
      inactiveMembers: inactiveMembers.map((x) => ({ id: x.id, reason: x.reason })),
      directMentionedWorkers: directWorkerIds,
      unknownMentions: userMentionInfo.unknownMentions,
    });

    const limiter = new ConcurrencyLimiter(this.maxConcurrency);
    const taskBoard = new Map(); // taskId -> taskState
    const unresolvedIssues = [];
    const directMentionResults = [];
    const round2Messages = [];
    const reviewHistory = [];
    let plan = null;
    let finalDeliveryRecord = null;
    let deliveryStatus = 'completed';
    let reworkCyclesExecuted = 0;

    const persistTaskState = async (tState) => {
      const snap = await this.storage.commitTaskSnapshot({
        runId,
        orchestratorId: orchestrator.id,
        taskId: tState.taskId,
        title: tState.title,
        assignee: tState.assignee,
        assigneeName: tState.assigneeName,
        goal: tState.goal,
        deliverable: tState.deliverable,
        status: tState.status,
        attempt: tState.attempt,
        reworkCount: tState.reworkCount,
        dependsOn: tState.dependsOn,
        issues: tState.issues,
        lastMessageId: tState.lastMessageId,
      });
      if (!snap.ok && snap.error) {
        runState.storageErrors.push({ target: 'tasks', memberId: tState.assignee, message: snap.error });
      }
      this._emit('onTaskUpdated', { runId, task: { ...tState } });
    };

    try {
      await this.storage.init();

      const recentMessages = this.historyContextLimit > 0
        ? await this.storage.readMessages({ limit: this.historyContextLimit })
        : [];

      // 1. 用户消息落盘
      let userMessageRecord = null;
      try {
        const userCommit = await this.storage.commitUserMessage({
          runId,
          text,
          turnTs,
          userId,
          userName,
          mentions: userMentionInfo.mentionedIds,
          images,
          attachments,
          mode: 'orchestrator',
          orchestratorId: orchestrator.id,
          dedupeKey: clientMessageId
            ? `inbound:${clientMessageId}`
            : GroupChatStorage.makeDedupeKey(runId, 0, userId, 'user'),
        });
        userMessageRecord = userCommit.record;
      } catch (err) {
        runState.storageErrors.push({
          target: 'user_message',
          memberId: userId,
          message: err instanceof Error ? err.message : String(err),
        });
      }

      // 2. 可选：处理用户直接 @ 某个子成员的直达回复（仅触发被 @ 成员，不影响主 Agent 任务管理状态）
      if (directWorkerIds.length > 0 && this.directMentionPolicy === 'execute_and_report' && !runController.signal.aborted) {
        const directRuns = await Promise.all(
          directWorkerIds.map(async (workerId) => {
            const member = activeById.get(workerId);
            const startedAt = Date.now();
            try {
              await limiter.acquire(runController.signal);
            } catch {
              return { memberId: workerId, memberName: member.name, status: 'cancelled' };
            }
            try {
              const memberMemory = await this._readMemorySafe(member.id, text);
              const req = Object.freeze({
                runId,
                mode: 'orchestrator',
                phase: 'direct_mention',
                round: 1,
                memberId: member.id,
                memberName: member.name,
                systemPrompt: member.systemPrompt,
                sharedContext: Object.freeze({
                  now: nowText,
                  round: 1,
                  orchestratorId: orchestrator.id,
                  orchestratorName: orchestrator.name,
                  memberMemory: Object.freeze([...memberMemory]),
                  selfMarkerRule: `你是【${member.name}】，用户直接 @ 了你。本次整体任务仍由主 Agent【${orchestrator.name}】统筹。`,
                }),
                userMessage: Object.freeze({
                  text,
                  isDirectlyMentioned: true,
                  mentionDirective: `用户直接 @ 了你（${member.name}），请直接回应你的观点或专业信息；最终项目方向由主 Agent（${orchestrator.name}）统一管理。`,
                }),
                peerMessages: Object.freeze([]),
                composedContext: `【用户直接 @ 点名】\n用户直接点名了你（${member.name}），请给出你的回复（注意整体任务由主 Agent ${orchestrator.name} 负责统筹）。\n\n【用户消息】\n${text}`,
              });
              const raw = await this._invokeAdapter(member, req, {
                timeoutMs,
                runSignal: runController.signal,
                runState,
              });
              const parsed = parseAgentReply(raw, { member, ...(parserOptions || {}) });
              const commitRes = await this._commitAndEmit({
                runState,
                round: 1,
                member,
                parsed,
                startedAt,
                forced: true,
                mode: 'orchestrator',
                phase: 'direct_mention',
                orchestratorId: orchestrator.id,
                dedupeKey: GroupChatStorage.makeDedupeKey(runId, 1, member.id, 'assistant', 'direct_mention'),
              });
              return {
                memberId: member.id,
                memberName: member.name,
                status: commitRes.ok ? 'replied' : 'persist_failed',
                record: commitRes.record,
              };
            } catch (err) {
              return {
                memberId: member.id,
                memberName: member.name,
                status: err?.code === 'TIMEOUT_ERR' ? 'timeout' : (err?.code === 'ABORT_ERR' ? 'cancelled' : 'error'),
                error: err instanceof Error ? err.message : String(err),
              };
            } finally {
              limiter.release();
            }
          })
        );
        directMentionResults.push(...directRuns);
      }

      // 3. 主 Agent 任务理解与规划（phase: 'planning'）
      if (runController.signal.aborted) {
        return this._finalizeOrchestratorSummary({
          runState,
          orchestrator,
          userMessageRecord,
          userMentionInfo,
          inactiveMembers,
          inactiveMentionedIds,
          directMentionResults,
          plan: null,
          taskBoard,
          round2Messages,
          reviewHistory,
          unresolvedIssues,
          finalDeliveryRecord: null,
          deliveryStatus: 'cancelled',
          reworkCyclesExecuted,
        });
      }

      const planStartedAt = Date.now();
      const orchestratorMemory = await this._readMemorySafe(orchestrator.id, text);
      const planRequest = buildOrchestratorPlanRequest({
        runId,
        orchestrator,
        workers,
        recentMessages,
        memberMemory: orchestratorMemory,
        userText: text,
        images,
        attachments,
        directMentionResults,
        userMentionedIds: userMentionInfo.mentionedIds,
        nowText,
      });

      const rawPlanOutput = await this._invokeAdapter(orchestrator, planRequest, {
        timeoutMs,
        runSignal: runController.signal,
        runState,
        preserveObject: true,
      });

      plan = parseOrchestratorPlan(rawPlanOutput, {
        orchestrator,
        availableWorkers: workers,
        userText: text,
      });

      // 汇总所有规划错误（无效任务、未知依赖、自依赖、循环依赖），绝不静默丢弃
      if (Array.isArray(plan.planningErrors) && plan.planningErrors.length) {
        for (const perr of plan.planningErrors) {
          if (perr?.message && !unresolvedIssues.includes(perr.message)) {
            unresolvedIssues.push(perr.message);
          }
        }
      }

      this._emit('onPlanCreated', {
        runId,
        orchestratorId: orchestrator.id,
        delegate: plan.delegate,
        overallGoal: plan.overallGoal,
        analysis: plan.analysis,
        tasks: plan.tasks,
        invalidTasks: plan.invalidTasks,
        unknownDependencies: plan.unknownDependencies,
        planningErrors: plan.planningErrors,
        hasPlanningErrors: plan.hasPlanningErrors,
        hasCycle: plan.hasCycle,
      });

      const appendSideStorageIssues = () => {
        for (const se of runState.storageErrors) {
          if (se.target === 'diary' || se.target === 'keyMemories') {
            const label = se.target === 'diary' ? '日记' : '重点信息';
            const line = `${label}独立持久化失败（成员 ${se.memberId}，dedupeKey=${se.dedupeKey || 'n/a'}，可通过 storage.recoverPendingWrites 恢复）：${se.message}`;
            if (!unresolvedIssues.includes(line)) {
              unresolvedIssues.push(line);
            }
          }
        }
      };

      // 情况 A：主 Agent 自主判断不需要调用任何子 Agent → 直接完成交付，0 额外成员调用！
      if (!plan.delegate) {
        appendSideStorageIssues();
        const directParsed = {
          text: plan.directReply || '已收到你的需求。',
          rawText: plan.rawText || plan.directReply || '',
          diaries: plan.diaries,
          keys: plan.keys,
          hadStructuredTags: plan.diaries.length > 0 || plan.keys.length > 0,
          usedFallbackText: false,
          parseFailed: plan.parseFailed,
          parseError: plan.parseError,
        };

        const finalText = this._applyHonestReportGuard(directParsed.text, unresolvedIssues);
        const provisionalDeliveryStatus = unresolvedIssues.length ? 'completed_with_issues' : 'completed_direct';
        const finalCommit = await this._commitAndEmit({
          runState,
          round: 1,
          member: orchestrator,
          parsed: { ...directParsed, text: finalText },
          startedAt: planStartedAt,
          forced: true,
          mode: 'orchestrator',
          phase: 'final_delivery',
          isFinalDelivery: true,
          orchestratorId: orchestrator.id,
          dedupeKey: GroupChatStorage.makeDedupeKey(runId, 1, orchestrator.id, 'assistant', 'final_delivery'),
          extra: {
            unresolvedIssues: [...unresolvedIssues],
            deliveryStatus: provisionalDeliveryStatus,
          },
        });

        appendSideStorageIssues();

        if (!finalCommit.ok) {
          const persistErrMsg = `最终交付消息落盘失败：${finalCommit.storageErrors.map((e) => e.message).join('；') || '未知存储错误'}`;
          if (!unresolvedIssues.includes(persistErrMsg)) unresolvedIssues.push(persistErrMsg);
          deliveryStatus = 'delivery_persist_failed';
          finalDeliveryRecord = {
            ...finalCommit.record,
            status: 'persist_failed',
            persisted: false,
            deliveryStatus,
            unresolvedIssues: [...unresolvedIssues],
            storageErrors: [...finalCommit.storageErrors],
          };
        } else {
          deliveryStatus = unresolvedIssues.length > 0 ? 'completed_with_issues' : 'completed_direct';
          finalDeliveryRecord = {
            ...finalCommit.record,
            persisted: true,
            deliveryStatus,
          };
        }

        return this._finalizeOrchestratorSummary({
          runState,
          orchestrator,
          userMessageRecord,
          userMentionInfo,
          inactiveMembers,
          inactiveMentionedIds,
          directMentionResults,
          plan,
          taskBoard,
          round2Messages,
          reviewHistory,
          unresolvedIssues,
          finalDeliveryRecord,
          deliveryStatus,
          reworkCyclesExecuted,
        });
      }

      // 情况 B：主 Agent 拆解任务并调度选中的子 Agent（DAG 串/并行调度）
      const cycleSet = new Set(plan.cycleTaskIds);
      for (const t of plan.tasks) {
        const assigneeMember = activeById.get(t.assignee);
        const hasMissingDep = Array.isArray(t.missingDependencies) && t.missingDependencies.length > 0;
        const isCycle = cycleSet.has(t.taskId);
        let initialStatus = 'pending';
        const initialIssues = [];
        let initialError = null;

        if (hasMissingDep) {
          initialStatus = 'blocked_invalid_dependency';
          initialError = `missing_dependencies:${t.missingDependencies.join(',')}`;
          initialIssues.push(`依赖不存在或无效的任务：${t.missingDependencies.join('、')}`);
        } else if (isCycle) {
          initialStatus = 'blocked_cycle';
          initialError = 'dependency_cycle';
          initialIssues.push('存在循环依赖，无法调度');
        }

        const tState = {
          ...t,
          assigneeName: assigneeMember ? assigneeMember.name : t.assignee,
          status: initialStatus,
          attempt: 0,
          reworkCount: 0,
          latestContent: '',
          latestRecord: null,
          lastMessageId: null,
          mentions: [],
          issues: initialIssues,
          error: initialError,
        };
        taskBoard.set(t.taskId, tState);
        await persistTaskState(tState);
      }

      // 4. 执行阶段辅助：运行单个子任务（支持首次执行 & 受控返工）
      const executeWorkerTask = async (tState, { phase, round, reworkFeedback = null }) => {
        const member = activeById.get(tState.assignee);
        if (!member) {
          tState.status = 'failed';
          tState.error = 'member_unavailable';
          unresolvedIssues.push(`子任务 ${tState.taskId} 执行失败：成员 ${tState.assignee} 不可用`);
          await persistTaskState(tState);
          return tState;
        }

        tState.attempt += 1;
        const triggerKey = `${runId}:${phase}:${tState.taskId}:attempt:${tState.attempt}`;
        if (runState.triggeredKeys.has(triggerKey)) {
          return tState;
        }
        runState.triggeredKeys.add(triggerKey);

        if (runController.signal.aborted) {
          tState.status = 'cancelled';
          await persistTaskState(tState);
          return tState;
        }

        const startedAt = Date.now();
        try {
          await limiter.acquire(runController.signal);
        } catch {
          tState.status = 'cancelled';
          await persistTaskState(tState);
          return tState;
        }

        tState.status = phase === 'rework' ? 'reworking' : 'running';
        await persistTaskState(tState);

        try {
          const memberMemory = await this._readMemorySafe(member.id, `${tState.title} ${tState.instruction}`);
          const dependencyResults = tState.dependsOn
            .map((depId) => taskBoard.get(depId))
            .filter((d) => d && d.latestContent)
            .map((d) => ({
              taskId: d.taskId,
              title: d.title,
              assignee: d.assignee,
              assigneeName: d.assigneeName,
              content: d.latestContent,
            }));

          const req = buildWorkerTaskRequest({
            runId,
            round,
            phase,
            member,
            orchestrator,
            task: tState,
            overallGoal: plan.overallGoal,
            dependencyResults,
            memberMemory,
            userText: text,
            reworkFeedback,
            nowText,
          });

          const raw = await this._invokeAdapter(member, req, {
            timeoutMs,
            runSignal: runController.signal,
            runState,
          });

          const parsed = parseAgentReply(raw, { member, ...(parserOptions || {}) });
          const mentionInfo = parseMentions(parsed.text, activeMembers, {
            allowAllMention: this.allowAllMentionInRound2,
          });

          const dedupeKey = GroupChatStorage.makeDedupeKey(
            runId,
            round,
            member.id,
            'assistant',
            `${phase}:${tState.taskId}:attempt:${tState.attempt}`
          );

          const commitRes = await this._commitAndEmit({
            runState,
            round,
            member,
            parsed,
            mentions: mentionInfo.mentionedIds,
            startedAt,
            forced: true,
            mode: 'orchestrator',
            phase,
            taskId: tState.taskId,
            attempt: tState.attempt,
            orchestratorId: orchestrator.id,
            dedupeKey,
          });

          tState.latestContent = parsed.text;
          tState.latestRecord = commitRes.record;
          tState.lastMessageId = commitRes.record?.messageId || null;
          tState.mentions = mentionInfo.mentionedIds;
          tState.error = commitRes.ok ? null : 'persist_failed';
          tState.status = commitRes.ok ? 'submitted' : 'persist_failed';
          await persistTaskState(tState);
          return tState;
        } catch (err) {
          const isTimeout = err?.name === 'TimeoutError' || err?.code === 'TIMEOUT_ERR';
          const isAbort = err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || runController.signal.aborted;
          const isBudget = err?.code === 'BUDGET_EXCEEDED';
          tState.status = isTimeout
            ? 'timeout'
            : (isBudget ? 'budget_exhausted' : (isAbort ? 'cancelled' : 'failed'));
          tState.error = err instanceof Error ? err.message : String(err);
          this._emit('onMemberError', {
            runId,
            round,
            phase,
            taskId: tState.taskId,
            memberId: member.id,
            memberName: member.name,
            status: tState.status,
            error: tState.error,
          });
          await persistTaskState(tState);
          return tState;
        } finally {
          limiter.release();
        }
      };

      // 5. 第一轮：按 DAG 依赖动态调度子任务（无依赖并发，有依赖等待上游完成后串行执行）
      this._emit('onRoundStart', {
        runId,
        mode: 'orchestrator',
        round: 1,
        targets: [...taskBoard.values()].filter((t) => t.status === 'pending').map((t) => t.assignee),
        tasks: [...taskBoard.values()].map((t) => t.taskId),
      });

      const executableTasks = [...taskBoard.values()].filter((t) => t.status === 'pending');
      const taskPromises = new Map();

      const scheduleDagTask = (tState) => {
        if (taskPromises.has(tState.taskId)) return taskPromises.get(tState.taskId);
        // 已被规划校验阻断（未知依赖/循环依赖）或非 pending 状态的任务绝不可被下游递归拉起
        if (tState.status !== 'pending') {
          const resolved = Promise.resolve(tState);
          taskPromises.set(tState.taskId, resolved);
          return resolved;
        }
        const p = (async () => {
          if (tState.dependsOn.length > 0) {
            await Promise.all(
              tState.dependsOn.map((depId) => {
                const depTask = taskBoard.get(depId);
                return depTask ? scheduleDagTask(depTask) : Promise.resolve();
              })
            );
            // 检查前置依赖是否均存在且成功交付
            const failedDeps = tState.dependsOn
              .map((depId) => {
                const d = taskBoard.get(depId);
                return d ? { taskId: d.taskId, status: d.status } : { taskId: depId, status: 'missing' };
              })
              .filter((d) => d.status !== 'submitted');
            if (failedDeps.length > 0) {
              tState.status = 'blocked_by_dependency';
              tState.error = `前置依赖未完成: ${failedDeps.map((d) => `${d.taskId}(${d.status})`).join(', ')}`;
              tState.issues.push(tState.error);
              await persistTaskState(tState);
              return tState;
            }
          }
          return executeWorkerTask(tState, { phase: 'execution', round: 1 });
        })();
        taskPromises.set(tState.taskId, p);
        return p;
      };

      await Promise.all(executableTasks.map((t) => scheduleDagTask(t)));

      this._emit('onRoundEnd', {
        runId,
        mode: 'orchestrator',
        round: 1,
        tasks: [...taskBoard.values()].map((t) => ({
          taskId: t.taskId,
          assignee: t.assignee,
          status: t.status,
        })),
      });

      // 6. 适配后的二轮受控互动执行器（仅允许触发一次 Round 2，严禁 Round 3）
      const runControlledRound2 = async ({ peerMentionsMap, orchestratorQuestionsMap }) => {
        if (runState.round2Executed || runController.signal.aborted || this.maxRounds < 2) {
          return [];
        }
        const targetIds = new Set([
          ...peerMentionsMap.keys(),
          ...orchestratorQuestionsMap.keys(),
        ]);
        if (targetIds.size === 0) return [];

        runState.round2Executed = true;
        runState.currentRound = 2;
        const targets = [...targetIds];

        this._emit('onRoundStart', {
          runId,
          mode: 'orchestrator',
          round: 2,
          targets,
          forcedTargets: targets,
        });

        const results = await Promise.all(
          targets.map(async (targetId) => {
            const member = activeById.get(targetId);
            if (!member) return null;
            const startedAt = Date.now();
            try {
              await limiter.acquire(runController.signal);
            } catch {
              return { memberId: targetId, status: 'cancelled' };
            }
            try {
              const memberMemory = await this._readMemorySafe(member.id, text);
              const req = buildRound2CollabRequest({
                runId,
                member,
                orchestrator,
                overallGoal: plan.overallGoal,
                userText: text,
                mentionedByPeers: peerMentionsMap.get(targetId) || [],
                orchestratorQuestions: orchestratorQuestionsMap.get(targetId) || [],
                memberMemory,
                nowText,
              });
              const raw = await this._invokeAdapter(member, req, {
                timeoutMs,
                runSignal: runController.signal,
                runState,
              });
              const parsed = parseAgentReply(raw, { member, ...(parserOptions || {}) });
              const mentionInfo = parseMentions(parsed.text, activeMembers, {
                allowAllMention: false,
              });
              const commitRes = await this._commitAndEmit({
                runState,
                round: 2,
                member,
                parsed,
                mentions: mentionInfo.mentionedIds, // 仅记录，严格不触发第三轮！
                startedAt,
                forced: true,
                mode: 'orchestrator',
                phase: 'round2_collab',
                orchestratorId: orchestrator.id,
                dedupeKey: GroupChatStorage.makeDedupeKey(runId, 2, member.id, 'assistant', 'round2_collab'),
              });
              if (commitRes.ok && commitRes.record) {
                round2Messages.push(commitRes.record);
              }
              return {
                memberId: member.id,
                memberName: member.name,
                round: 2,
                status: commitRes.ok ? 'replied' : 'persist_failed',
                record: commitRes.record,
                mentions: mentionInfo.mentionedIds,
              };
            } catch (err) {
              return {
                memberId: member.id,
                memberName: member.name,
                round: 2,
                status: err?.code === 'TIMEOUT_ERR' ? 'timeout' : (err?.code === 'ABORT_ERR' ? 'cancelled' : 'error'),
                error: err instanceof Error ? err.message : String(err),
              };
            } finally {
              limiter.release();
            }
          })
        );

        this._emit('onRoundEnd', {
          runId,
          mode: 'orchestrator',
          round: 2,
          results: results.filter(Boolean),
        });
        return results.filter(Boolean);
      };

      // 检查第一轮执行 Agent 间是否出现跨成员互 @（自动触发唯一一次 Round 2）
      if (!runController.signal.aborted && this.maxRounds >= 2) {
        const peerMentionsMap = new Map();
        for (const tState of taskBoard.values()) {
          if (tState.status !== 'submitted' || !tState.latestRecord) continue;
          for (const targetId of tState.mentions) {
            if (targetId === tState.assignee) continue; // 排除自 @
            if (targetId === orchestrator.id) continue; // 向主 Agent 汇报属于验收阶段，不浪费二轮互 @
            if (!activeById.has(targetId)) continue;
            if (!peerMentionsMap.has(targetId)) peerMentionsMap.set(targetId, []);
            const arr = peerMentionsMap.get(targetId);
            if (!arr.some((x) => x.messageId === tState.latestRecord.messageId)) {
              arr.push(tState.latestRecord);
            }
          }
        }
        if (peerMentionsMap.size > 0) {
          await runControlledRound2({
            peerMentionsMap,
            orchestratorQuestionsMap: new Map(),
          });
        }
      }

      // 7. 主 Agent 独立质量验收与受控返工阶段（与群聊自动互 @ 轮次严格解耦）
      let latestReview = null;
      const maxReviewLoops = this.maxReworkCycles + 1;

      for (let cycle = 0; cycle < maxReviewLoops; cycle++) {
        if (runController.signal.aborted) break;

        for (const tState of taskBoard.values()) {
          if (tState.status === 'submitted') {
            tState.status = 'under_review';
            await persistTaskState(tState);
          }
        }

        const reviewRequest = buildOrchestratorReviewRequest({
          runId,
          orchestrator,
          overallGoal: plan.overallGoal,
          userText: text,
          taskStates: [...taskBoard.values()],
          round2Messages,
          directMentionResults,
          reworkCycle: reworkCyclesExecuted,
          maxReworkCycles: this.maxReworkCycles,
          maxReworksPerTask: this.maxReworksPerTask,
          round2AlreadyUsed: runState.round2Executed,
          nowText,
        });

        let rawReviewOutput;
        try {
          rawReviewOutput = await this._invokeAdapter(orchestrator, reviewRequest, {
            timeoutMs,
            runSignal: runController.signal,
            runState,
            preserveObject: true,
          });
        } catch (err) {
          unresolvedIssues.push(`主 Agent 验收阶段中断：${err instanceof Error ? err.message : String(err)}`);
          break;
        }

        latestReview = parseOrchestratorReview(rawReviewOutput, {
          orchestrator,
          tasks: [...taskBoard.values()],
        });

        reviewHistory.push({
          cycle: cycle + 1,
          valid: latestReview.valid,
          approved: latestReview.approved,
          summary: latestReview.summary,
          checklist: latestReview.checklist,
          approvedTaskIds: latestReview.approvedTaskIds,
          failedChecklistTasks: latestReview.failedChecklistTasks,
          validationErrors: latestReview.validationErrors,
          reworks: latestReview.reworks,
          round2Questions: latestReview.round2Questions,
          unresolvedIssues: latestReview.unresolvedIssues,
        });

        this._emit('onReviewCompleted', {
          runId,
          cycle: cycle + 1,
          review: latestReview,
        });

        // 若主 Agent 在尚未消耗二轮配额时发起了一次二轮追问（round2Questions），执行一次后重新验收
        if (latestReview.round2Questions.length > 0 && !runState.round2Executed && this.maxRounds >= 2) {
          const qMap = new Map();
          for (const q of latestReview.round2Questions) {
            const targetMember = activeById.get(q.assignee)
              || [...activeMembers].find((m) => m.name.toLowerCase() === q.assignee.toLowerCase());
            if (!targetMember || targetMember.id === orchestrator.id) continue;
            if (!qMap.has(targetMember.id)) qMap.set(targetMember.id, []);
            qMap.get(targetMember.id).push(q);
          }
          if (qMap.size > 0) {
            await runControlledRound2({
              peerMentionsMap: new Map(),
              orchestratorQuestionsMap: qMap,
            });
            // 追问完成后继续进入下一次验收（不计入返工次数消耗）
            cycle -= 1;
            continue;
          }
        }

        const approvedIdSet = new Set(latestReview.approvedTaskIds || []);

        // 严格批准条件：验收输出合法 + 显式批准 + 无返工 + 所有待验收任务均逐项通过六维校验
        if (latestReview.valid && latestReview.approved && latestReview.reworks.length === 0) {
          for (const tState of taskBoard.values()) {
            if ((tState.status === 'under_review' || tState.status === 'submitted') && approvedIdSet.has(tState.taskId)) {
              tState.status = 'approved';
              tState.issues = [];
              await persistTaskState(tState);
            }
          }
          if (latestReview.unresolvedIssues.length) {
            for (const u of latestReview.unresolvedIssues) {
              if (!unresolvedIssues.includes(u)) unresolvedIssues.push(u);
            }
          }
          break;
        }

        // 失败关闭保护：验收格式无效或六维校验未通过且没有可执行返工 → 绝不批准任何未达标任务
        if (!latestReview.valid && latestReview.reworks.length === 0) {
          for (const verr of latestReview.validationErrors || []) {
            if (!unresolvedIssues.includes(verr)) unresolvedIssues.push(verr);
          }
          for (const tState of taskBoard.values()) {
            if (tState.status === 'under_review' || tState.status === 'submitted') {
              tState.status = 'failed_acceptance';
              const failDetail = latestReview.validationErrors.join('；') || '验收结果无效，按失败关闭拒绝通过';
              if (!tState.issues.includes(failDetail)) tState.issues.push(failDetail);
              await persistTaskState(tState);
            }
          }
          break;
        }

        // 存在不合格项 → 尝试进入受控返工
        const eligibleReworks = [];
        const rejectedByBudget = [];
        const reworkTaskIds = new Set(latestReview.reworks.map((r) => r.taskId));

        // 仅允许在 checklist 中逐项通过全部六维指标的非返工任务标为 approved（严禁盲目放行）
        for (const tState of taskBoard.values()) {
          if ((tState.status === 'under_review' || tState.status === 'submitted') && !reworkTaskIds.has(tState.taskId)) {
            if (approvedIdSet.has(tState.taskId)) {
              tState.status = 'approved';
              tState.issues = [];
              await persistTaskState(tState);
            } else {
              tState.status = 'failed_acceptance';
              const reason = `任务 ${tState.taskId} 未提供完整且全部通过的六维验收指标，拒绝批准`;
              if (!tState.issues.includes(reason)) tState.issues.push(reason);
              if (!unresolvedIssues.includes(reason)) unresolvedIssues.push(reason);
              await persistTaskState(tState);
            }
          }
        }

        if (latestReview.validationErrors?.length) {
          for (const verr of latestReview.validationErrors) {
            if (!unresolvedIssues.includes(verr)) unresolvedIssues.push(verr);
          }
        }

        for (const rw of latestReview.reworks) {
          const tState = taskBoard.get(rw.taskId);
          if (!tState) continue;
          tState.issues = [...rw.issues];

          const cycleExhausted = reworkCyclesExecuted >= this.maxReworkCycles;
          const taskExhausted = tState.reworkCount >= this.maxReworksPerTask;
          const budgetExhausted = runState.invocations >= runState.maxTotalInvocations - 1; // 留 1 次预算给最终交付

          if (cycleExhausted || taskExhausted || budgetExhausted) {
            tState.status = budgetExhausted ? 'budget_exhausted' : 'failed_acceptance';
            await persistTaskState(tState);
            rejectedByBudget.push({
              taskId: tState.taskId,
              assigneeName: tState.assigneeName,
              issues: rw.issues,
              reason: budgetExhausted
                ? '达到运行调用预算上限'
                : (taskExhausted ? `达到单任务最大返工次数(${this.maxReworksPerTask})` : `达到最大返工轮次(${this.maxReworkCycles})`),
            });
          } else {
            tState.reworkCount += 1;
            tState.status = 'rework_requested';
            await persistTaskState(tState);
            eligibleReworks.push({ tState, rw });
          }
        }

        for (const rej of rejectedByBudget) {
          unresolvedIssues.push(
            `子任务 ${rej.taskId}（${rej.assigneeName}）未通过验收（${rej.reason}）：${rej.issues.join('；')}`
          );
        }

        if (eligibleReworks.length === 0) {
          break;
        }

        reworkCyclesExecuted += 1;
        this._emit('onReworkStart', {
          runId,
          reworkCycle: reworkCyclesExecuted,
          tasks: eligibleReworks.map(({ tState, rw }) => ({
            taskId: tState.taskId,
            assignee: tState.assignee,
            issues: rw.issues,
          })),
        });

        // 仅对不合格的子任务并发执行返工（受控调度，绝不触发新群聊轮次）
        await Promise.all(
          eligibleReworks.map(({ tState, rw }) => executeWorkerTask(tState, {
            phase: 'rework',
            round: 1,
            reworkFeedback: {
              issues: rw.issues,
              failedChecks: rw.failedChecks,
              revisionInstruction: rw.revisionInstruction,
              previousSubmission: tState.latestContent,
            },
          }))
        );
      }

      // 汇总所有未能最终 approved 的子任务问题（杜绝伪造完成状态）
      for (const tState of taskBoard.values()) {
        if (tState.status !== 'approved') {
          const detail = tState.issues.length
            ? tState.issues.join('；')
            : (tState.error || `当前状态为 ${tState.status}`);
          const line = `子任务 ${tState.taskId}（${tState.title} / ${tState.assigneeName}）未完成验收：${detail}`;
          if (!unresolvedIssues.some((x) => x.includes(tState.taskId))) {
            unresolvedIssues.push(line);
          }
        }
      }

      // 将子任务/二轮/直达阶段产生的日记与重点独立持久化失败纳入未解决事项，确保最终报告如实披露
      appendSideStorageIssues();

      // 8. 主 Agent 最终整合与唯一正式交付（phase: 'final_delivery'）
      if (!runController.signal.aborted) {
        const finalStartedAt = Date.now();
        let finalRawText = '';

        // 如果全部通过验收、无未解决项、且验收阶段主 Agent 已经给出了正式汇总回复，直接复用省一次调用
        if (unresolvedIssues.length === 0 && latestReview?.valid && latestReview?.approved && latestReview.finalReply) {
          finalRawText = latestReview.finalReply;
        } else if (runState.invocations < runState.maxTotalInvocations) {
          const finalRequest = buildOrchestratorFinalRequest({
            runId,
            orchestrator,
            overallGoal: plan.overallGoal,
            userText: text,
            taskStates: [...taskBoard.values()],
            round2Messages,
            directMentionResults,
            unresolvedIssues,
            reviewSummary: latestReview?.summary || '',
            nowText,
          });
          try {
            finalRawText = await this._invokeAdapter(orchestrator, finalRequest, {
              timeoutMs,
              runSignal: runController.signal,
              runState,
            });
          } catch (err) {
            unresolvedIssues.push(`主 Agent 最终整合失败：${err instanceof Error ? err.message : String(err)}`);
            finalRawText = this._buildDeterministicFallbackDelivery(taskBoard, unresolvedIssues);
          }
        } else {
          finalRawText = this._buildDeterministicFallbackDelivery(taskBoard, unresolvedIssues);
        }

        const parsedFinal = parseAgentReply(finalRawText, {
          member: orchestrator,
          ...(parserOptions || {}),
        });
        const mergedDiaries = [...new Set([...(plan.diaries || []), ...parsedFinal.diaries])];
        const mergedKeys = [...new Set([...(plan.keys || []), ...parsedFinal.keys])];
        const guardedText = this._applyHonestReportGuard(parsedFinal.text, unresolvedIssues);

        const provisionalDeliveryStatus = unresolvedIssues.length > 0 ? 'completed_with_issues' : 'completed';

        const finalCommit = await this._commitAndEmit({
          runState,
          round: runState.currentRound,
          member: orchestrator,
          parsed: {
            ...parsedFinal,
            text: guardedText,
            diaries: mergedDiaries,
            keys: mergedKeys,
          },
          startedAt: finalStartedAt,
          forced: true,
          mode: 'orchestrator',
          phase: 'final_delivery',
          isFinalDelivery: true,
          orchestratorId: orchestrator.id,
          dedupeKey: GroupChatStorage.makeDedupeKey(runId, runState.currentRound, orchestrator.id, 'assistant', 'final_delivery'),
          extra: {
            deliveryStatus: provisionalDeliveryStatus,
            unresolvedIssues: [...unresolvedIssues],
          },
        });

        // 检查本次最终交付本身伴随的日记/重点落盘错误
        appendSideStorageIssues();

        if (!finalCommit.ok) {
          const persistErrMsg = `最终交付消息落盘失败：${finalCommit.storageErrors.map((e) => e.message).join('；') || '未知存储错误'}`;
          if (!unresolvedIssues.includes(persistErrMsg)) unresolvedIssues.push(persistErrMsg);
          deliveryStatus = 'delivery_persist_failed';
          finalDeliveryRecord = {
            ...finalCommit.record,
            status: 'persist_failed',
            persisted: false,
            deliveryStatus,
            unresolvedIssues: [...unresolvedIssues],
            storageErrors: [...finalCommit.storageErrors],
          };
        } else {
          deliveryStatus = unresolvedIssues.length > 0 ? 'completed_with_issues' : 'completed';
          finalDeliveryRecord = {
            ...finalCommit.record,
            persisted: true,
            deliveryStatus,
          };
        }
      } else {
        deliveryStatus = runState.cancelReason?.includes('Run exceeded max timeout') ? 'timeout' : 'cancelled';
      }

      return this._finalizeOrchestratorSummary({
        runState,
        orchestrator,
        userMessageRecord,
        userMentionInfo,
        inactiveMembers,
        inactiveMentionedIds,
        directMentionResults,
        plan,
        taskBoard,
        round2Messages,
        reviewHistory,
        unresolvedIssues,
        finalDeliveryRecord,
        deliveryStatus,
        reworkCyclesExecuted,
      });
    } finally {
      clearTimeout(runTimer);
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
      this._activeRuns.delete(runId);
    }
  }

  /**
   * 诚实汇报护栏：如果存在未通过验收或失败项，确保最终文本明确披露未解决问题，绝不伪造完成状态。
   */
  _applyHonestReportGuard(text, unresolvedIssues) {
    const clean = String(text || '').trim();
    if (!this.enforceHonestReport || !unresolvedIssues.length) {
      return clean;
    }
    // 检查文本是否已经明显包含未解决/失败/未能通过验收等诚实披露信息
    const alreadyDisclosed = /(未解决|未通过验收|未能完成|失败|预算|返工上限|遗留问题)/.test(clean)
      && unresolvedIssues.some((issue) => {
        const idMatch = issue.match(/子任务\s+([^\s（(]+)/);
        return !idMatch || clean.includes(idMatch[1]);
      });
    if (alreadyDisclosed) {
      return clean;
    }
    const disclosure = '【未解决事项（系统诚实披露，未伪造完成状态）】\n'
      + unresolvedIssues.map((x, i) => `${i + 1}. ${x}`).join('\n');
    return clean ? `${clean}\n\n${disclosure}` : disclosure;
  }

  _buildDeterministicFallbackDelivery(taskBoard, unresolvedIssues) {
    const parts = [];
    const approved = [...taskBoard.values()].filter((t) => t.status === 'approved' && t.latestContent);
    if (approved.length) {
      parts.push('已完成并通过验收的部分：\n' + approved.map((t) => `- [${t.taskId}] ${t.title}：${t.latestContent}`).join('\n'));
    }
    if (unresolvedIssues.length) {
      parts.push('未解决事项：\n' + unresolvedIssues.map((x, i) => `${i + 1}. ${x}`).join('\n'));
    }
    return parts.join('\n\n') || '本次任务未能完成全部交付。';
  }

  async _finalizeOrchestratorSummary({
    runState,
    orchestrator,
    userMessageRecord,
    userMentionInfo,
    inactiveMembers,
    inactiveMentionedIds,
    directMentionResults,
    plan,
    taskBoard,
    round2Messages,
    reviewHistory,
    unresolvedIssues,
    finalDeliveryRecord,
    deliveryStatus,
    reworkCyclesExecuted,
  }) {
    const finalStatus = deliveryStatus === 'cancelled' || deliveryStatus === 'timeout'
      ? deliveryStatus
      : (deliveryStatus === 'delivery_persist_failed' ? 'completed_with_errors' : 'completed');
    runState.status = finalStatus;
    await this.storage.flush();

    const orderedMessages = [...runState.committedMessages].sort((a, b) => a.commitOrder - b.commitOrder);
    const invokedWorkerIds = [...new Set([
      ...directMentionResults.map((d) => d.memberId),
      ...[...taskBoard.values()].filter((t) => t.attempt > 0).map((t) => t.assignee),
      ...round2Messages.map((m) => m.memberId),
    ])];
    const pendingRecoveries = this.storage.getPendingRecoveries({ runId: runState.runId });

    const summary = {
      runId: runState.runId,
      mode: 'orchestrator',
      orchestratorId: orchestrator.id,
      orchestratorName: orchestrator.name,
      status: finalStatus,
      deliveryStatus,
      deliveryPersisted: Boolean(finalDeliveryRecord && finalDeliveryRecord.status === 'committed'),
      cancelReason: runState.cancelReason,
      roundsExecuted: runState.round2Executed ? 2 : 1,
      maxRounds: this.maxRounds,
      round3Blocked: true,
      reworkCyclesExecuted,
      totalInvocations: runState.invocations,
      maxTotalInvocations: runState.maxTotalInvocations,
      invokedWorkerIds,
      userMessage: userMessageRecord,
      mentions: {
        allCalled: userMentionInfo.allCalled,
        mentionedIds: userMentionInfo.mentionedIds,
        inactiveMentionedIds,
        duplicateMentions: userMentionInfo.duplicateMentions,
        unknownMentions: userMentionInfo.unknownMentions,
      },
      directMentions: directMentionResults,
      inactiveMembers: inactiveMembers.map((x) => ({ id: x.id, name: x.name, reason: x.reason })),
      plan,
      tasks: [...taskBoard.values()].map((t) => ({
        taskId: t.taskId,
        title: t.title,
        assignee: t.assignee,
        assigneeName: t.assigneeName,
        goal: t.goal,
        deliverable: t.deliverable,
        dependsOn: [...t.dependsOn],
        missingDependencies: [...(t.missingDependencies || [])],
        status: t.status,
        attempt: t.attempt,
        reworkCount: t.reworkCount,
        issues: [...t.issues],
        error: t.error,
        lastMessageId: t.lastMessageId,
      })),
      round2: round2Messages,
      reviews: reviewHistory,
      unresolvedIssues: [...unresolvedIssues],
      finalDelivery: finalDeliveryRecord,
      messages: orderedMessages,
      storageErrors: [...runState.storageErrors],
      hasStorageErrors: runState.storageErrors.length > 0,
      pendingRecoveries,
      elapsedMs: Date.now() - runState.turnTs,
    };

    this._emit('onRunEnd', summary);
    return summary;
  }

  // =========================================================================
  // 模式二（可选）：广播群聊模式（保留原有全员唤醒与七大核心能力）
  // =========================================================================
  async _runBroadcastMember({
    runState,
    round,
    member,
    allActiveMembers,
    recentMessages,
    userText,
    images,
    attachments,
    mentionedIds,
    isForced,
    mentionedByPeers,
    limiter,
    runSignal,
    timeoutMs,
    nowText,
    parserOptions,
  }) {
    const triggerKey = `${runState.runId}:${round}:${member.id}`;
    if (runState.triggeredKeys.has(triggerKey)) {
      return { memberId: member.id, memberName: member.name, round, status: 'duplicate_blocked' };
    }
    runState.triggeredKeys.add(triggerKey);

    if (!member.adapter && !this.defaultAdapter) {
      const outcome = { memberId: member.id, memberName: member.name, round, status: 'config_missing', error: 'missing_adapter' };
      this._emit('onMemberError', { runId: runState.runId, ...outcome });
      return outcome;
    }
    if (runSignal.aborted) {
      return { memberId: member.id, memberName: member.name, round, status: 'cancelled' };
    }

    const startedAt = Date.now();
    try {
      await limiter.acquire(runSignal);
    } catch {
      return { memberId: member.id, memberName: member.name, round, status: 'cancelled' };
    }

    try {
      if (runSignal.aborted) {
        return { memberId: member.id, memberName: member.name, round, status: 'cancelled' };
      }

      const memberMemory = await this._readMemorySafe(member.id, userText);
      const peerMessages = runState.committedMessages.filter((m) => m.role === 'assistant' && m.memberId !== member.id);

      let attempt = 0;
      let retryNote = '';
      let parsed = null;

      while (true) {
        const request = buildBroadcastMemberRequest({
          runId: runState.runId,
          round,
          member,
          allMembers: allActiveMembers,
          recentMessages,
          memberMemory,
          userText,
          images,
          attachments,
          mentionedIds,
          isDirectlyMentioned: isForced,
          peerMessages,
          mentionedByPeers,
          retryNote,
          nowText,
        });

        const rawResponse = await this._invokeAdapter(member, request, { timeoutMs, runSignal, runState });
        parsed = parseAgentReply(rawResponse, { member, ...(parserOptions || {}) });
        const wantsSkip = !parsed.parseFailed && !parsed.hadStructuredTags && isSkipReply(parsed.text);

        if (!isForced && wantsSkip) {
          const outcome = {
            memberId: member.id,
            memberName: member.name,
            round,
            status: 'skipped',
            forced: false,
            elapsedMs: Date.now() - startedAt,
          };
          this._emit('onMemberSkipped', { runId: runState.runId, ...outcome });
          return outcome;
        }

        if (isForced && wantsSkip) {
          if (attempt < this.forcedSkipMaxRetries && !runSignal.aborted) {
            attempt += 1;
            retryNote = '【强制参与提醒】你已被明确 @ 点名，必须给出正式回复，禁止输出【略】或空白。';
            continue;
          }
          if (this.forcedSkipFallbackMode === 'error') {
            throw new Error(`Forced member "${member.id}" returned empty/skip response`);
          }
          parsed = {
            ...parsed,
            text: `收到点名，${member.name} 在这里。`,
            usedFallbackText: true,
          };
        }
        break;
      }

      if (runSignal.aborted) {
        return { memberId: member.id, memberName: member.name, round, status: 'cancelled' };
      }

      const mentionInfo = parseMentions(parsed.text, allActiveMembers, {
        allowAllMention: this.allowAllMentionInRound2,
      });

      const dedupeKey = GroupChatStorage.makeDedupeKey(runState.runId, round, member.id, 'assistant');
      const commitRes = await this._commitAndEmit({
        runState,
        round,
        member,
        parsed,
        mentions: mentionInfo.mentionedIds,
        startedAt,
        forced: isForced,
        mode: 'broadcast',
        phase: round === 2 ? 'round2_collab' : 'broadcast',
        dedupeKey,
      });

      if (!commitRes.ok) {
        return {
          memberId: member.id,
          memberName: member.name,
          round,
          status: 'persist_failed',
          forced: isForced,
          record: commitRes.record,
          storageErrors: commitRes.storageErrors,
          elapsedMs: Date.now() - startedAt,
        };
      }

      return {
        memberId: member.id,
        memberName: member.name,
        round,
        status: 'replied',
        forced: isForced,
        deduplicated: commitRes.deduplicated,
        record: commitRes.record,
        parsed,
        mentions: mentionInfo.mentionedIds,
        diaries: commitRes.diaries,
        keyMemories: commitRes.keyMemories,
        storageErrors: commitRes.storageErrors,
        elapsedMs: Date.now() - startedAt,
      };
    } catch (err) {
      const isTimeout = err?.name === 'TimeoutError' || err?.code === 'TIMEOUT_ERR';
      const isAbort = err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || runSignal.aborted;
      const status = isTimeout ? 'timeout' : (isAbort ? 'cancelled' : 'error');
      const outcome = {
        memberId: member.id,
        memberName: member.name,
        round,
        status,
        forced: isForced,
        error: err instanceof Error ? err.message : String(err),
        elapsedMs: Date.now() - startedAt,
      };
      this._emit('onMemberError', { runId: runState.runId, ...outcome });
      return outcome;
    } finally {
      limiter.release();
    }
  }

  async _executeBroadcastRun({
    text,
    images,
    attachments,
    userId,
    userName,
    runId,
    clientMessageId,
    externalSignal,
    timeoutMs,
    runTimeoutMs,
    parserOptions,
  }) {
    const turnTs = Date.now();
    const nowText = nowUTC8(turnTs);
    const runController = new AbortController();
    const effectiveRunTimeout = Math.max(100, Number(runTimeoutMs ?? this.runTimeoutMs));

    const runState = {
      runId,
      mode: 'broadcast',
      turnTs,
      status: 'running',
      currentRound: 0,
      maxRounds: this.maxRounds,
      invocations: 0,
      maxTotalInvocations: this.maxTotalInvocations,
      cancelReason: null,
      triggeredKeys: new Set(),
      committedMessages: [],
      storageErrors: [],
    };

    this._activeRuns.set(runId, { controller: runController, state: runState });

    const onExternalAbort = () => {
      runState.cancelReason = externalSignal?.reason?.message || 'Cancelled by external signal';
      runController.abort(externalSignal?.reason || createAbortError(runState.cancelReason));
    };
    if (externalSignal) {
      if (externalSignal.aborted) onExternalAbort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const runTimer = setTimeout(() => {
      runState.cancelReason = `Run exceeded max timeout (${effectiveRunTimeout}ms)`;
      runController.abort(createTimeoutError(effectiveRunTimeout));
    }, effectiveRunTimeout);

    const activeMembers = this.getActiveMembers();
    const inactiveMembers = this.getInactiveMembers();
    const activeIdSet = new Set(activeMembers.map((m) => m.id));
    const allKnownMembers = [...activeMembers, ...inactiveMembers.map((x) => x.member).filter(Boolean)];

    const userMentionInfo = parseMentions(text, allKnownMembers, { allowAllMention: true });
    const activeMentionedIds = userMentionInfo.mentionedIds.filter((id) => activeIdSet.has(id));
    const inactiveMentionedIds = userMentionInfo.mentionedIds.filter((id) => !activeIdSet.has(id));

    this._emit('onRunStart', {
      runId,
      mode: 'broadcast',
      turnTs,
      text,
      activeMembers: activeMembers.map((m) => m.id),
      inactiveMembers: inactiveMembers.map((m) => ({ id: m.id, reason: m.reason })),
      mentionedIds: activeMentionedIds,
      unknownMentions: userMentionInfo.unknownMentions,
    });

    try {
      await this.storage.init();
      const recentMessages = this.historyContextLimit > 0
        ? await this.storage.readMessages({ limit: this.historyContextLimit })
        : [];

      let userMessageRecord = null;
      try {
        const userCommit = await this.storage.commitUserMessage({
          runId,
          text,
          turnTs,
          userId,
          userName,
          mentions: activeMentionedIds,
          images,
          attachments,
          mode: 'broadcast',
          dedupeKey: clientMessageId
            ? `inbound:${clientMessageId}`
            : GroupChatStorage.makeDedupeKey(runId, 0, userId, 'user'),
        });
        userMessageRecord = userCommit.record;
      } catch (err) {
        runState.storageErrors.push({
          target: 'user_message',
          memberId: userId,
          message: err instanceof Error ? err.message : String(err),
        });
      }

      const limiter = new ConcurrencyLimiter(this.maxConcurrency);

      // Round 1：全员唤醒
      runState.currentRound = 1;
      this._emit('onRoundStart', {
        runId,
        mode: 'broadcast',
        round: 1,
        targets: activeMembers.map((m) => m.id),
        forcedTargets: activeMentionedIds,
      });

      const round1Results = await Promise.all(
        activeMembers.map((member) => this._runBroadcastMember({
          runState,
          round: 1,
          member,
          allActiveMembers: activeMembers,
          recentMessages,
          userText: text,
          images,
          attachments,
          mentionedIds: activeMentionedIds,
          isForced: activeMentionedIds.includes(member.id),
          mentionedByPeers: [],
          limiter,
          runSignal: runController.signal,
          timeoutMs,
          nowText,
          parserOptions,
        }))
      );

      this._emit('onRoundEnd', { runId, mode: 'broadcast', round: 1, results: round1Results });

      // Round 2：严格受控的互 @ 对话
      let round2Results = [];
      let round2Triggered = false;
      const round2TargetsMeta = [];

      if (!runController.signal.aborted && runState.currentRound < this.maxRounds && this.maxRounds >= 2) {
        const mentionSourcesByTarget = new Map();
        const round1Replied = round1Results.filter((r) => r.status === 'replied' && r.record);

        for (const r1 of round1Replied) {
          for (const targetId of (r1.mentions || [])) {
            if (targetId === r1.memberId) continue;
            if (!activeIdSet.has(targetId)) continue;
            if (!mentionSourcesByTarget.has(targetId)) mentionSourcesByTarget.set(targetId, []);
            const sources = mentionSourcesByTarget.get(targetId);
            if (!sources.some((s) => s.messageId === r1.record.messageId)) sources.push(r1.record);
          }
        }

        if (mentionSourcesByTarget.size > 0) {
          round2Triggered = true;
          runState.currentRound = 2;
          const round2MemberIds = [...mentionSourcesByTarget.keys()];
          for (const id of round2MemberIds) {
            round2TargetsMeta.push({
              memberId: id,
              mentionedBy: mentionSourcesByTarget.get(id).map((m) => m.memberId),
            });
          }

          this._emit('onRoundStart', {
            runId,
            mode: 'broadcast',
            round: 2,
            targets: round2MemberIds,
            forcedTargets: round2MemberIds,
          });

          round2Results = await Promise.all(
            round2MemberIds.map((targetId) => this._runBroadcastMember({
              runState,
              round: 2,
              member: this._members.get(targetId),
              allActiveMembers: activeMembers,
              recentMessages,
              userText: text,
              images,
              attachments,
              mentionedIds: round2MemberIds,
              isForced: true,
              mentionedByPeers: mentionSourcesByTarget.get(targetId),
              limiter,
              runSignal: runController.signal,
              timeoutMs,
              nowText,
              parserOptions,
            }))
          );

          this._emit('onRoundEnd', { runId, mode: 'broadcast', round: 2, results: round2Results });
        }
      }

      const roundsExecuted = round2Triggered ? 2 : 1;
      const finalStatus = runController.signal.aborted
        ? (runState.cancelReason?.includes('Run exceeded max timeout') ? 'timeout' : 'cancelled')
        : 'completed';
      runState.status = finalStatus;
      await this.storage.flush();

      const orderedMessages = [...runState.committedMessages].sort((a, b) => a.commitOrder - b.commitOrder);
      const pendingRecoveries = this.storage.getPendingRecoveries({ runId: runState.runId });

      const summary = {
        runId,
        mode: 'broadcast',
        status: finalStatus,
        cancelReason: runState.cancelReason,
        roundsExecuted,
        maxRounds: this.maxRounds,
        round3Blocked: true,
        userMessage: userMessageRecord,
        mentions: {
          allCalled: userMentionInfo.allCalled,
          mentionedIds: activeMentionedIds,
          inactiveMentionedIds,
          duplicateMentions: userMentionInfo.duplicateMentions,
          unknownMentions: userMentionInfo.unknownMentions,
        },
        inactiveMembers: inactiveMembers.map((x) => ({ id: x.id, name: x.name, reason: x.reason })),
        round1: round1Results,
        round2: round2Results,
        round2Targets: round2TargetsMeta,
        messages: orderedMessages,
        storageErrors: [...runState.storageErrors],
        hasStorageErrors: runState.storageErrors.length > 0,
        pendingRecoveries,
        elapsedMs: Date.now() - turnTs,
      };

      this._emit('onRunEnd', summary);
      return summary;
    } finally {
      clearTimeout(runTimer);
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
      this._activeRuns.delete(runId);
    }
  }
}

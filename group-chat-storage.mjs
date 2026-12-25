/**
 * NCAGT 多 Agent 协作与群聊引擎 —— 文件二：消息处理、主 Agent 协议解析与持久化模块
 *
 * 职责范围：
 * 1. 标准化消息 / 日记 / 重点 / 任务看板数据结构（完整兼容 旧版 原 JSONL 格式）
 * 2. AI 回复内容结构化解析与剥离（【日记: ...】 / 【重点: ...】，防代码块/引号/占位符误剥离，异常安全降级）
 * 3. 主 Agent 结构化协议解析：
 *    - parseOrchestratorPlan：解析任务拆解计划、选人、6 要素子任务指令与依赖关系
 *    - parseOrchestratorReview：解析 6 项质量验收结果与受控返工指令
 *    - detectDependencyCycles：校验任务 DAG 是否存在循环依赖
 * 4. 异步即时落盘（串行写队列保证并发安全、顺序一致、无覆盖、无丢失）
 * 5. 多存储独立落盘：群聊消息（messages.jsonl）、日记（diary.jsonl）、重点（key-memories.jsonl）、任务进度（tasks.jsonl）
 * 6. 幂等去重与持久化失败隔离（单条写入失败不阻塞写队列、不破坏其他已提交消息）
 *
 * 依赖：仅使用 Node.js 内置模块（node:fs/promises, node:path, node:crypto）。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

/** 默认兜底文案（当模型把全部内容写进日记/重点导致正文为空时使用） */
export const DEFAULT_FALLBACK_TEXT = Object.freeze({
  diaryOnly: '（写进日记了。）',
  keyOnly: '（记住了。）',
  diaryAndKeyOnly: '（记在心里，也写进日记了。）',
});

/** 视为元语言占位符的示例内容（防止讨论标记格式时误剥离） */
const PLACEHOLDER_BODY_RE = /^(?:\.{2,}|…+|xxx|yyy|内容|一句话|日记内容|重点内容|这里写[^】\]]{0,8}|今天……|今天\.\.\.)$/i;

/** 标记前紧邻的举例/说明引导词 */
const META_PREFIX_RE = /(?:比如|例如|譬如|像|格式(?:为|是)?|示例[:：]?|例子[:：]?|写成|写个|输入|输出|使用|加上|写一行|标记(?:为|是)?|模板[:：]?)\s*$/;

/** 包裹引用的引号对 */
const QUOTE_PAIRS = new Map([
  ['“', '”'],
  ['「', '」'],
  ['『', '』'],
  ['"', '"'],
  ["'", "'"],
  ['《', '》'],
]);

/** 主 Agent 强制质量验收 6 维度键名 */
export const ACCEPTANCE_DIMENSIONS = Object.freeze([
  'taskCompleted',
  'matchesUserGoal',
  'noOmissions',
  'noLogicErrors',
  'noConflicts',
  'verifiableDeliverable',
]);

/**
 * 获取 UTC+8（Asia/Shanghai）日期字符串 YYYY-MM-DD。
 */
export function formatDateUTC8(ts = Date.now()) {
  try {
    const d = new Date(ts);
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(d);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const day = parts.find((p) => p.type === 'day')?.value;
    if (y && m && day) return `${y}-${m}-${day}`;
  } catch {
    // 兜底使用本地时间
  }
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * 找出文本中所有 Markdown 围栏代码块与行内代码区间 [start, end)。
 */
function findCodeRanges(text) {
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
    const insideFence = ranges.some(([fsStart, fsEnd]) => start >= fsStart && end <= fsEnd);
    if (!insideFence) {
      ranges.push([start, end]);
    }
  }
  return ranges;
}

function isInRanges(pos, end, ranges) {
  return ranges.some(([rStart, rEnd]) => pos >= rStart && end <= rEnd);
}

/**
 * 检查匹配到的标记是否属于普通聊天中的引用/示例讨论。
 */
function isQuotedOrMetaExample(text, start, end, body) {
  if (PLACEHOLDER_BODY_RE.test(body.trim())) {
    return true;
  }

  const prevChar = start > 0 ? text[start - 1] : '';
  const nextChar = end < text.length ? text[end] : '';
  if (prevChar && QUOTE_PAIRS.get(prevChar) === nextChar) {
    return true;
  }

  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const beforeOnLine = text.slice(lineStart, start);
  if (beforeOnLine.trim() && META_PREFIX_RE.test(beforeOnLine)) {
    return true;
  }

  return false;
}

/**
 * 清理模型在正文开头误输出的前导自身名与文件路径误 @。
 */
function stripLeadingArtifacts(text, memberInfo = {}) {
  let out = String(text ?? '');
  out = out.replace(/^@[^\s]*(?:\.(?:png|jpe?g|gif|webp|svg)|[\\/])[^\s]*\s*/i, '');

  const leadingMatch = /^【([^】]{1,24})】\s*/.exec(out);
  if (leadingMatch) {
    const label = leadingMatch[1].trim().toLowerCase();
    const candidates = new Set();
    if (memberInfo.id) candidates.add(String(memberInfo.id).trim().toLowerCase());
    if (memberInfo.name) candidates.add(String(memberInfo.name).trim().toLowerCase());
    if (Array.isArray(memberInfo.aliases)) {
      for (const a of memberInfo.aliases) {
        if (a) candidates.add(String(a).trim().toLowerCase());
      }
    }
    const pureLabel = label.replace(/[（(].*?[）)]$/, '').trim();
    if (candidates.has(label) || candidates.has(pureLabel)) {
      out = out.slice(leadingMatch[0].length);
    }
  }

  return out;
}

/**
 * 扫描严格括号配对的日记/重点标记，跳过代码块、引号引用与占位符。
 */
function scanStructuredTags(text) {
  const codeRanges = findCodeRanges(text);
  const tagRe = /【(日记|重点)[:：]\s*([^】]+?)】|\[(日记|重点)[:：]\s*([^\]]+?)\]/g;

  const matches = [];
  let m;
  while ((m = tagRe.exec(text)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    const kind = m[1] || m[3];
    const rawBody = m[2] ?? m[4] ?? '';
    const body = rawBody.trim();

    if (!body) continue;
    if (isInRanges(start, end, codeRanges)) continue;
    if (isQuotedOrMetaExample(text, start, end, body)) continue;

    matches.push({ kind, body, start, end, raw: m[0] });
  }
  return matches;
}

/**
 * 判断模型文本是否属于自主决定不参与（如【略】、[略]、略、空文本或仅单个标点）。
 */
export function isSkipReply(text) {
  const s = String(text ?? '').trim();
  if (!s) return true;
  if (/^[【\[（(]?\s*略\s*[】\]）)]?$/.test(s)) return true;
  if (/^[。\.…~～]+$/.test(s)) return true;
  return false;
}

/**
 * 解析并剥离 AI 原始回复中的日记与重点标记。
 * 解析异常时自动保留原始响应（parseFailed: true），绝不造成数据损坏。
 */
export function parseAgentReply(rawResponse, options = {}) {
  const rawText = String(rawResponse ?? '');
  const member = options.member || {};

  try {
    const normalized = stripLeadingArtifacts(rawText, member).trim();
    const scanner = typeof options.customScanner === 'function' ? options.customScanner : scanStructuredTags;
    const matches = scanner(normalized);

    if (!Array.isArray(matches)) {
      throw new Error('Structured tag scanner returned non-array result');
    }

    const diaries = [];
    const keys = [];
    const seenDiaries = new Set();
    const seenKeys = new Set();

    let stripped = normalized;
    for (let i = matches.length - 1; i >= 0; i--) {
      const item = matches[i];
      if (item.kind === '日记') {
        if (!seenDiaries.has(item.body)) {
          seenDiaries.add(item.body);
          diaries.unshift(item.body);
        }
      } else if (item.kind === '重点') {
        if (!seenKeys.has(item.body)) {
          seenKeys.add(item.body);
          keys.unshift(item.body);
        }
      }
      stripped = stripped.slice(0, item.start) + stripped.slice(item.end);
    }

    let cleanText = stripped
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    const hadStructuredTags = diaries.length > 0 || keys.length > 0;
    let usedFallbackText = false;

    if (!cleanText && hadStructuredTags) {
      usedFallbackText = true;
      if (diaries.length && keys.length) {
        cleanText = DEFAULT_FALLBACK_TEXT.diaryAndKeyOnly;
      } else if (diaries.length) {
        cleanText = DEFAULT_FALLBACK_TEXT.diaryOnly;
      } else {
        cleanText = DEFAULT_FALLBACK_TEXT.keyOnly;
      }
    }

    return {
      text: cleanText,
      rawText,
      diaries,
      keys,
      hadStructuredTags,
      usedFallbackText,
      parseFailed: false,
      parseError: null,
    };
  } catch (err) {
    return {
      text: rawText.trim(),
      rawText,
      diaries: [],
      keys: [],
      hadStructuredTags: false,
      usedFallbackText: false,
      parseFailed: true,
      parseError: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * 从模型输出中提取 JSON 对象（支持直接对象、纯 JSON 字符串、以及 ```json ... ``` 代码块）。
 */
function extractJsonObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { ok: true, data: raw, textWithoutJson: typeof raw.text === 'string' ? raw.text : '' };
  }

  const text = String(raw ?? '').trim();
  if (!text) return { ok: false, data: null, textWithoutJson: '' };

  // 1. 优先尝试提取 ```json ... ``` 或 ``` ... ``` 代码块
  const fencedRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m;
  while ((m = fencedRe.exec(text)) !== null) {
    const candidate = m[1].trim();
    if (!candidate.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rest = (text.slice(0, m.index) + text.slice(m.index + m[0].length)).trim();
        return { ok: true, data: parsed, textWithoutJson: rest };
      }
    } catch {
      // 继续尝试后续块
    }
  }

  // 2. 尝试整段作为 JSON 解析
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ok: true, data: parsed, textWithoutJson: '' };
      }
    } catch {
      // 继续尝试括号扫描
    }
  }

  // 3. 扫描首尾平衡的最外层 JSON 对象
  const firstBrace = text.indexOf('{');
  if (firstBrace >= 0) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = firstBrace; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          const slice = text.slice(firstBrace, i + 1);
          try {
            const parsed = JSON.parse(slice);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              const rest = (text.slice(0, firstBrace) + text.slice(i + 1)).trim();
              return { ok: true, data: parsed, textWithoutJson: rest };
            }
          } catch {
            break;
          }
        }
      }
    }
  }

  return { ok: false, data: null, textWithoutJson: text };
}

/**
 * 将成员标识（id / name / alias）解析为规范成员 ID。
 */
function resolveMemberId(ref, members = []) {
  const token = String(ref || '').trim().toLowerCase();
  if (!token) return null;
  for (const m of members) {
    if (!m) continue;
    if (String(m.id || '').trim().toLowerCase() === token) return m.id;
    if (String(m.name || '').trim().toLowerCase() === token) return m.id;
    if (Array.isArray(m.aliases)) {
      if (m.aliases.some((a) => String(a || '').trim().toLowerCase() === token)) return m.id;
    }
  }
  return null;
}

/**
 * 检测子任务 DAG 中是否存在循环依赖，并返回合法拓扑顺序或环路径。
 *
 * @param {Array<{ taskId: string, dependsOn?: string[] }>} tasks
 * @returns {{ hasCycle: boolean, cycleTaskIds: string[], order: string[] }}
 */
export function detectDependencyCycles(tasks = []) {
  const taskMap = new Map(tasks.map((t) => [t.taskId, t]));
  const inDegree = new Map();
  const dependents = new Map();

  for (const t of tasks) {
    inDegree.set(t.taskId, 0);
    dependents.set(t.taskId, []);
  }

  for (const t of tasks) {
    const deps = Array.isArray(t.dependsOn) ? t.dependsOn : [];
    for (const depId of deps) {
      if (!taskMap.has(depId)) continue;
      inDegree.set(t.taskId, (inDegree.get(t.taskId) || 0) + 1);
      dependents.get(depId).push(t.taskId);
    }
  }

  const queue = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }

  const order = [];
  while (queue.length > 0) {
    const cur = queue.shift();
    order.push(cur);
    for (const nxt of dependents.get(cur) || []) {
      const nextDeg = (inDegree.get(nxt) || 0) - 1;
      inDegree.set(nxt, nextDeg);
      if (nextDeg === 0) queue.push(nxt);
    }
  }

  const cycleTaskIds = tasks.filter((t) => !order.includes(t.taskId)).map((t) => t.taskId);
  return {
    hasCycle: cycleTaskIds.length > 0,
    cycleTaskIds,
    order,
  };
}

/**
 * 解析主 Agent 在规划阶段返回的任务方案。
 *
 * 兼容形式：
 * 1. 结构化对象：{ delegate, analysis, overallGoal, directReply, tasks: [...] }
 * 2. 包含 JSON 代码块的字符串（同时支持附带【日记: ...】/【重点: ...】）
 * 3. 普通自然语言回复（自动视为主 Agent 自主决定不拆解，直接向用户回复）
 *
 * @param {string | object} rawOutput 主 Agent 输出
 * @param {object} [options]
 * @param {object} [options.orchestrator] 主 Agent 信息
 * @param {Array<object>} [options.availableWorkers] 可选子 Agent 列表
 * @param {string} [options.userText] 用户原始需求
 */
export function parseOrchestratorPlan(rawOutput, options = {}) {
  const orchestrator = options.orchestrator || { id: 'orchestrator', name: '主Agent' };
  const availableWorkers = Array.isArray(options.availableWorkers) ? options.availableWorkers : [];
  const userText = String(options.userText || '');

  // 先提取日记/重点（若输出为字符串或对象带 rawText）
  const rawTextForTags = typeof rawOutput === 'string'
    ? rawOutput
    : (typeof rawOutput?.text === 'string' ? rawOutput.text : '');
  const tagParsed = parseAgentReply(rawTextForTags, { member: orchestrator });

  const sourceForJson = typeof rawOutput === 'string' ? tagParsed.text : rawOutput;
  const extracted = extractJsonObject(sourceForJson);

  // 未提供 JSON：默认视为主 Agent 自主判断无需委派，直接回复用户
  if (!extracted.ok || !extracted.data) {
    return {
      delegate: false,
      analysis: '',
      overallGoal: userText,
      directReply: tagParsed.text || String(rawOutput ?? '').trim(),
      tasks: [],
      invalidTasks: [],
      unknownDependencies: [],
      planningErrors: [],
      hasPlanningErrors: false,
      hasCycle: false,
      cycleTaskIds: [],
      diaries: tagParsed.diaries,
      keys: tagParsed.keys,
      parseFailed: tagParsed.parseFailed,
      parseError: tagParsed.parseError,
      rawText: tagParsed.rawText,
    };
  }

  const data = extracted.data;
  const rawTasks = Array.isArray(data.tasks) ? data.tasks : [];
  const delegateFlag = typeof data.delegate === 'boolean'
    ? data.delegate
    : (data.action === 'delegate' || rawTasks.length > 0);

  const overallGoal = String(data.overallGoal || data.goal || userText).trim();
  const analysis = String(data.analysis || data.summary || '').trim();
  const directReplyRaw = data.directReply ?? data.reply ?? data.finalResponse ?? extracted.textWithoutJson ?? '';
  const directReplyParsed = parseAgentReply(String(directReplyRaw || ''), { member: orchestrator });

  const normalizedTasks = [];
  const invalidTasks = [];
  const planningErrors = [];
  const unknownDependencies = [];
  const usedTaskIds = new Set();

  for (let i = 0; i < rawTasks.length; i++) {
    const t = rawTasks[i];
    if (!t || typeof t !== 'object') {
      const errObj = { index: i, reason: 'invalid_task_object', raw: t };
      invalidTasks.push(errObj);
      planningErrors.push({
        type: 'invalid_task',
        taskId: `index_${i}`,
        message: `第 ${i + 1} 个任务不是合法对象`,
      });
      continue;
    }

    let taskId = String(t.taskId || t.id || `task_${i + 1}`).trim();
    if (!taskId || usedTaskIds.has(taskId)) {
      taskId = `task_${i + 1}_${crypto.randomBytes(2).toString('hex')}`;
    }
    usedTaskIds.add(taskId);

    const assigneeRef = t.assignee || t.memberId || t.agentId || t.member || '';
    const resolvedAssignee = resolveMemberId(assigneeRef, availableWorkers);
    if (!resolvedAssignee) {
      invalidTasks.push({
        taskId,
        assignee: String(assigneeRef || ''),
        reason: 'assignee_unavailable_or_unknown',
      });
      planningErrors.push({
        type: 'invalid_assignee',
        taskId,
        assignee: String(assigneeRef || ''),
        message: `子任务 ${taskId} 分配失败：成员 "${assigneeRef || '未指定'}" 不可用或不存在`,
      });
      continue;
    }

    const instruction = String(t.instruction || t.prompt || t.description || '').trim();
    if (!instruction) {
      invalidTasks.push({
        taskId,
        assignee: resolvedAssignee,
        reason: 'missing_instruction',
      });
      planningErrors.push({
        type: 'missing_instruction',
        taskId,
        assignee: resolvedAssignee,
        message: `子任务 ${taskId} 缺少执行指令`,
      });
      continue;
    }

    const collaborators = Array.isArray(t.collaborators)
      ? [...new Set(t.collaborators.map((c) => resolveMemberId(c, availableWorkers) || String(c)).filter(Boolean))]
      : [];

    const constraints = Array.isArray(t.constraints)
      ? t.constraints.map((c) => String(c || '').trim()).filter(Boolean)
      : (t.constraints ? [String(t.constraints).trim()] : []);

    // 保留全部原始 dependsOn（绝不静默丢弃），同时检测自依赖
    const rawDependsOn = Array.isArray(t.dependsOn)
      ? [...new Set(t.dependsOn.map((d) => String(d || '').trim()).filter(Boolean))]
      : [];

    normalizedTasks.push({
      taskId,
      title: String(t.title || `子任务 ${i + 1}`).trim(),
      assignee: resolvedAssignee,
      goal: String(t.goal || overallGoal || instruction).trim(),
      instruction,
      deliverable: String(t.deliverable || t.expectedOutput || '清晰、可验证的执行结果与关键依据').trim(),
      constraints,
      collaborators,
      reportTo: String(t.reportTo || orchestrator.name || orchestrator.id).trim(),
      dependsOn: rawDependsOn,
      missingDependencies: [],
      contextSummary: String(t.contextSummary || t.context || '').trim(),
      priority: Number.isFinite(Number(t.priority)) ? Number(t.priority) : i + 1,
    });
  }

  // 严格校验 dependsOn：遇到不存在/无效/自依赖任务时必须标记规划错误，绝不静默删除
  const validIdSet = new Set(normalizedTasks.map((t) => t.taskId));
  for (const t of normalizedTasks) {
    const missing = [];
    for (const depId of t.dependsOn) {
      if (depId === t.taskId) {
        missing.push(depId);
        planningErrors.push({
          type: 'self_dependency',
          taskId: t.taskId,
          dependencyId: depId,
          message: `子任务 ${t.taskId} 存在自依赖 (${depId})`,
        });
      } else if (!validIdSet.has(depId)) {
        missing.push(depId);
        planningErrors.push({
          type: 'unknown_dependency',
          taskId: t.taskId,
          dependencyId: depId,
          message: `子任务 ${t.taskId} 依赖了不存在或无效的任务 "${depId}"`,
        });
      }
    }
    if (missing.length > 0) {
      t.missingDependencies = missing;
      unknownDependencies.push({
        taskId: t.taskId,
        missingDependencies: [...missing],
      });
    }
  }

  const cycleCheck = detectDependencyCycles(normalizedTasks);
  if (cycleCheck.hasCycle) {
    planningErrors.push({
      type: 'dependency_cycle',
      taskIds: [...cycleCheck.cycleTaskIds],
      message: `任务依赖图存在循环依赖：${cycleCheck.cycleTaskIds.join('、')}`,
    });
  }

  const allDiaries = [...new Set([...tagParsed.diaries, ...directReplyParsed.diaries])];
  const allKeys = [...new Set([...tagParsed.keys, ...directReplyParsed.keys])];

  return {
    delegate: Boolean(delegateFlag && normalizedTasks.length > 0),
    analysis,
    overallGoal,
    directReply: directReplyParsed.text || analysis,
    tasks: normalizedTasks,
    invalidTasks,
    unknownDependencies,
    planningErrors,
    hasPlanningErrors: planningErrors.length > 0,
    hasCycle: cycleCheck.hasCycle,
    cycleTaskIds: cycleCheck.cycleTaskIds,
    diaries: allDiaries,
    keys: allKeys,
    parseFailed: tagParsed.parseFailed,
    parseError: tagParsed.parseError,
    rawText: tagParsed.rawText,
  };
}

/**
 * 校验单条任务的六项验收指标（必须逐项存在且严格为布尔 true 才视为通过）。
 */
function validateTaskChecklistEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return {
      complete: false,
      allPassed: false,
      missingDimensions: [...ACCEPTANCE_DIMENSIONS],
      failedDimensions: [],
      invalidDimensions: [],
    };
  }

  const missingDimensions = [];
  const failedDimensions = [];
  const invalidDimensions = [];

  for (const dim of ACCEPTANCE_DIMENSIONS) {
    if (!(dim in entry) || entry[dim] === undefined) {
      missingDimensions.push(dim);
    } else if (typeof entry[dim] !== 'boolean') {
      invalidDimensions.push(dim);
    } else if (entry[dim] !== true) {
      failedDimensions.push(dim);
    }
  }

  return {
    complete: missingDimensions.length === 0 && invalidDimensions.length === 0,
    allPassed: missingDimensions.length === 0 && invalidDimensions.length === 0 && failedDimensions.length === 0,
    missingDimensions,
    failedDimensions,
    invalidDimensions,
  };
}

/**
 * 解析主 Agent 的质量验收结果（失败关闭 Fail-Closed）：
 * 1. 无效 JSON、缺失布尔型 approved 字段、空 checklist 或缺失六维检查结果时，一律拒绝默认通过（approved: false, valid: false）；
 * 2. 对所有待验收任务逐项验证全部 6 项验收指标（ACCEPTANCE_DIMENSIONS），只有全部为 true 才允许批准交付；
 * 3. 若出现某项指标为 false / 缺失 / 非布尔值，强制将 approved 置为 false 并输出清晰 validationErrors。
 *
 * @param {string | object} rawOutput 主 Agent 验收阶段输出
 * @param {object} [options]
 * @param {object} [options.orchestrator] 主 Agent 信息
 * @param {Array<object>} [options.tasks] 当前任务列表
 */
export function parseOrchestratorReview(rawOutput, options = {}) {
  const orchestrator = options.orchestrator || { id: 'orchestrator', name: '主Agent' };
  const tasks = Array.isArray(options.tasks) ? options.tasks : [];
  const taskById = new Map(tasks.map((t) => [t.taskId, t]));

  const rawTextForTags = typeof rawOutput === 'string'
    ? rawOutput
    : (typeof rawOutput?.text === 'string' ? rawOutput.text : '');
  const tagParsed = parseAgentReply(rawTextForTags, { member: orchestrator });

  const sourceForJson = typeof rawOutput === 'string' ? tagParsed.text : rawOutput;
  const extracted = extractJsonObject(sourceForJson);

  // 失败关闭 1：无效 JSON 或非对象 → 绝不允许默认通过
  if (!extracted.ok || !extracted.data) {
    const errMsg = '验收输出格式无效（无法解析为合法 JSON 对象），已按失败关闭策略拒绝批准';
    return {
      approved: false,
      valid: false,
      parseFailed: true,
      parseFallback: true,
      summary: tagParsed.text || String(rawOutput ?? '').trim(),
      checklist: {},
      approvedTaskIds: [],
      failedChecklistTasks: {},
      validationErrors: [errMsg],
      reworks: [],
      unresolvedIssues: [errMsg],
      round2Questions: [],
      finalReply: '',
      diaries: tagParsed.diaries,
      keys: tagParsed.keys,
    };
  }

  const data = extracted.data;
  const validationErrors = [];

  const rawReworks = Array.isArray(data.reworks)
    ? data.reworks
    : (Array.isArray(data.revisions) ? data.revisions : []);

  const reworks = [];
  for (const rw of rawReworks) {
    if (!rw || typeof rw !== 'object') continue;
    const taskId = String(rw.taskId || rw.id || '').trim();
    const task = taskById.get(taskId);
    if (!task) {
      validationErrors.push(`返工指令指向不存在的任务 "${taskId || '空'}"`);
      continue;
    }

    const issues = Array.isArray(rw.issues)
      ? rw.issues.map((x) => String(x || '').trim()).filter(Boolean)
      : (rw.issue || rw.reason ? [String(rw.issue || rw.reason).trim()] : ['结果未达到验收标准']);
    const revisionInstruction = String(
      rw.revisionInstruction || rw.instruction || rw.fix || `请针对以下问题修改并重新提交：${issues.join('；')}`
    ).trim();

    reworks.push({
      taskId: task.taskId,
      assignee: task.assignee,
      issues,
      revisionInstruction,
      failedChecks: Array.isArray(rw.failedChecks)
        ? rw.failedChecks.map((c) => String(c || '').trim()).filter(Boolean)
        : [],
    });
  }

  const round2Questions = Array.isArray(data.round2Questions)
    ? data.round2Questions
      .filter((q) => q && typeof q === 'object' && (q.assignee || q.memberId) && (q.question || q.instruction))
      .map((q) => ({
        assignee: String(q.assignee || q.memberId).trim(),
        taskId: q.taskId ? String(q.taskId).trim() : null,
        question: String(q.question || q.instruction).trim(),
      }))
    : [];

  const unresolvedIssues = Array.isArray(data.unresolvedIssues)
    ? data.unresolvedIssues.map((x) => String(x || '').trim()).filter(Boolean)
    : [];

  // 失败关闭 2：必须显式提供布尔型 approved 字段
  const hasExplicitApproved = typeof data.approved === 'boolean';
  if (!hasExplicitApproved) {
    validationErrors.push('验收结果缺失必填布尔字段 "approved"，已按失败关闭策略拒绝批准');
  }

  // 解析 checklist
  const rawChecklist = (data.checklist && typeof data.checklist === 'object' && !Array.isArray(data.checklist))
    ? { ...data.checklist }
    : null;

  // 筛选需要验收的任务（未传 tasks 或状态为可验收态的任务）
  const reviewableTasks = tasks.filter(
    (t) => !t.status || t.status === 'submitted' || t.status === 'under_review' || t.status === 'approved'
  );
  const nonReviewableTasks = tasks.filter(
    (t) => t.status && t.status !== 'submitted' && t.status !== 'under_review' && t.status !== 'approved'
  );

  // 判断是否为“合法的不批准/返工/追问”决策（仅当显式 approved === false 且给出 reworks 或 round2Questions 或 unresolvedIssues）
  const isExplicitRejectionWithAction = hasExplicitApproved
    && data.approved === false
    && (reworks.length > 0 || round2Questions.length > 0 || unresolvedIssues.length > 0 || nonReviewableTasks.length > 0);

  const approvedTaskIds = [];
  const failedChecklistTasks = {};
  const reworkTaskIdSet = new Set(reworks.map((r) => r.taskId));

  // 失败关闭 3：逐项验证六维检查结果
  const checklistKeys = rawChecklist ? Object.keys(rawChecklist) : [];
  const mustValidateChecklist = (hasExplicitApproved && data.approved === true)
    || (!isExplicitRejectionWithAction)
    || checklistKeys.length > 0;

  if (mustValidateChecklist && reviewableTasks.length > 0) {
    if (!rawChecklist || checklistKeys.length === 0) {
      validationErrors.push('验收结果缺失六维检查表 "checklist"（或为空对象），无法批准交付');
    } else {
      for (const task of reviewableTasks) {
        // 如果该任务已在明确返工列表中，且未填写 checklist，允许进入返工流程（但绝不会加入 approvedTaskIds）
        const entry = rawChecklist[task.taskId];
        if (!entry && reworkTaskIdSet.has(task.taskId) && data.approved === false) {
          failedChecklistTasks[task.taskId] = {
            missingDimensions: [...ACCEPTANCE_DIMENSIONS],
            failedDimensions: [],
            invalidDimensions: [],
          };
          continue;
        }

        const check = validateTaskChecklistEntry(entry);
        if (check.allPassed && !reworkTaskIdSet.has(task.taskId)) {
          approvedTaskIds.push(task.taskId);
        } else {
          failedChecklistTasks[task.taskId] = {
            missingDimensions: check.missingDimensions,
            failedDimensions: check.failedDimensions,
            invalidDimensions: check.invalidDimensions,
          };

          // 若主 Agent 试图批准，或者未在 reworks 中处理该不达标任务，均记录严格校验错误
          const reasonParts = [];
          if (check.missingDimensions.length) reasonParts.push(`缺失验收维度: ${check.missingDimensions.join(', ')}`);
          if (check.invalidDimensions.length) reasonParts.push(`非布尔验收维度: ${check.invalidDimensions.join(', ')}`);
          if (check.failedDimensions.length) reasonParts.push(`未通过验收维度: ${check.failedDimensions.join(', ')}`);

          if (data.approved === true || !reworkTaskIdSet.has(task.taskId)) {
            validationErrors.push(`任务 ${task.taskId} 未满足全部六项验收指标（${reasonParts.join('；') || '未提供有效检查结果'}）`);
          }
        }
      }
    }
  } else if (hasExplicitApproved && data.approved === true && reviewableTasks.length === 0 && nonReviewableTasks.length > 0) {
    // 所有任务均失败/阻断，绝不允许批准通过
    validationErrors.push('不存在可验收通过的已完成子任务，拒绝批准交付');
  } else if (hasExplicitApproved && data.approved === true && tasks.length === 0) {
    // 独立单元测试未传入 tasks 时，同样要求 checklist 非空且包含有效六维全 true
    if (!rawChecklist || checklistKeys.length === 0) {
      validationErrors.push('验收结果缺失六维检查表 "checklist"（或为空对象），无法批准交付');
    } else {
      // 支持顶层就是 6 维对象，或者按 taskId 映射的字典
      const isFlatSixDim = ACCEPTANCE_DIMENSIONS.some((d) => d in rawChecklist);
      if (isFlatSixDim) {
        const check = validateTaskChecklistEntry(rawChecklist);
        if (!check.allPassed) {
          const parts = [];
          if (check.missingDimensions.length) parts.push(`缺失维度: ${check.missingDimensions.join(', ')}`);
          if (check.invalidDimensions.length) parts.push(`非布尔维度: ${check.invalidDimensions.join(', ')}`);
          if (check.failedDimensions.length) parts.push(`未通过维度: ${check.failedDimensions.join(', ')}`);
          validationErrors.push(`六维验收指标未全部满足（${parts.join('；')}）`);
        }
      } else {
        for (const key of checklistKeys) {
          const check = validateTaskChecklistEntry(rawChecklist[key]);
          if (check.allPassed) {
            approvedTaskIds.push(key);
          } else {
            const parts = [];
            if (check.missingDimensions.length) parts.push(`缺失维度: ${check.missingDimensions.join(', ')}`);
            if (check.invalidDimensions.length) parts.push(`非布尔维度: ${check.invalidDimensions.join(', ')}`);
            if (check.failedDimensions.length) parts.push(`未通过维度: ${check.failedDimensions.join(', ')}`);
            validationErrors.push(`任务 ${key} 未满足全部六项验收指标（${parts.join('；')}）`);
          }
        }
      }
    }
  }

  // 当显式拒绝且部分未返工任务需要被判为通过时：仅允许六维全部满足的任务进入 approvedTaskIds
  if (isExplicitRejectionWithAction && rawChecklist && checklistKeys.length > 0) {
    for (const task of reviewableTasks) {
      if (reworkTaskIdSet.has(task.taskId) || approvedTaskIds.includes(task.taskId)) continue;
      const check = validateTaskChecklistEntry(rawChecklist[task.taskId]);
      if (check.allPassed) {
        approvedTaskIds.push(task.taskId);
      }
    }
  }

  const valid = validationErrors.length === 0;
  const approved = Boolean(
    valid
    && hasExplicitApproved
    && data.approved === true
    && reworks.length === 0
    && round2Questions.length === 0
    && nonReviewableTasks.length === 0
    && (reviewableTasks.length === 0 || approvedTaskIds.length === reviewableTasks.length)
  );

  const mergedUnresolved = [...unresolvedIssues];
  if (!valid) {
    for (const err of validationErrors) {
      if (!mergedUnresolved.includes(err)) mergedUnresolved.push(err);
    }
  }

  return {
    approved,
    valid,
    parseFailed: false,
    parseFallback: false,
    summary: String(data.summary || data.comment || extracted.textWithoutJson || '').trim(),
    checklist: rawChecklist || {},
    approvedTaskIds,
    failedChecklistTasks,
    validationErrors,
    reworks,
    unresolvedIssues: mergedUnresolved,
    round2Questions,
    finalReply: approved && typeof data.finalReply === 'string' ? data.finalReply.trim() : '',
    diaries: tagParsed.diaries,
    keys: tagParsed.keys,
  };
}

/**
 * 构造标准化的群聊消息对象（兼容 旧版 原 history.jsonl 字段，同时支持主 Agent 指挥制元数据）。
 */
export function createGroupMessageRecord({
  messageId,
  runId,
  round,
  commitOrder,
  role,
  memberId,
  memberName,
  content,
  rawContent,
  status = 'committed',
  createdAt,
  committedAt,
  turnTs,
  mentions = [],
  keys = [],
  diariesCount = 0,
  parseFailed = false,
  parseError = null,
  forced = false,
  mode = 'broadcast',
  phase = 'broadcast',
  taskId = null,
  attempt = 1,
  isFinalDelivery = false,
  orchestratorId = null,
  extra = {},
}) {
  const now = Date.now();
  const resolvedCommittedAt = committedAt ?? now;
  const resolvedCreatedAt = createdAt ?? resolvedCommittedAt;
  const id = messageId || `msg_${resolvedCommittedAt}_${crypto.randomBytes(4).toString('hex')}`;
  const isAssistant = role === 'assistant';
  const displayText = isAssistant && memberName
    ? `【${memberName}】${content}`
    : content;

  const record = {
    // NCAGT 标准化字段
    messageId: id,
    runId,
    round,
    commitOrder,
    role,
    memberId,
    memberName,
    content,
    status,
    createdAt: resolvedCreatedAt,
    committedAt: resolvedCommittedAt,
    mentions: [...mentions],
    keys: [...keys],
    diariesCount,
    forced: Boolean(forced),
    parseFailed: Boolean(parseFailed),
    // 主 Agent 指挥制扩展字段（广播模式下保持清晰默认值，不影响兼容）
    mode,
    phase,
    taskId,
    attempt,
    isFinalDelivery: Boolean(isFinalDelivery),
    orchestratorId,
    // 旧版 兼容字段
    ts: resolvedCommittedAt,
    turnTs: turnTs ?? resolvedCreatedAt,
    ai: 'all',
    text: displayText,
    ...(isAssistant
      ? {
          segments: [
            {
              ai: memberId,
              name: memberName,
              text: content,
              keys: [...keys],
              round,
              phase,
              taskId,
            },
          ],
        }
      : {}),
    ...extra,
  };

  if (parseFailed) {
    record.rawContent = rawContent;
    record.parseError = parseError;
  }

  return record;
}

/**
 * 构造标准化的日记记录对象（兼容原 旧版 diary.jsonl，并附加确定性 dedupeKey 以支持安全恢复）。
 */
export function createDiaryRecord({
  runId,
  round,
  messageId,
  memberId,
  memberName,
  text,
  ts = Date.now(),
  index = 0,
  dedupeKey,
}) {
  return {
    diaryId: `diary_${ts}_${crypto.randomBytes(4).toString('hex')}`,
    dedupeKey: dedupeKey || `${messageId}:diary:${index}`,
    date: formatDateUTC8(ts),
    who: 'ai',
    ai: memberId,
    memberId,
    memberName,
    text,
    ts,
    runId,
    round,
    messageId,
  };
}

/**
 * 构造标准化的重点信息记录对象（附加确定性 dedupeKey 以支持安全恢复不重）。
 */
export function createKeyMemoryRecord({
  runId,
  round,
  messageId,
  memberId,
  memberName,
  text,
  ts = Date.now(),
  source = 'group-chat',
  index = 0,
  dedupeKey,
}) {
  return {
    keyId: `key_${ts}_${crypto.randomBytes(4).toString('hex')}`,
    dedupeKey: dedupeKey || `${messageId}:key:${index}`,
    ai: memberId,
    memberId,
    memberName,
    text,
    ts,
    date: formatDateUTC8(ts),
    runId,
    round,
    messageId,
    source,
    important: true,
  };
}

/**
 * 构造标准化的子任务状态快照记录（用于任务进度追踪与验收审计）。
 */
export function createTaskSnapshotRecord({
  runId,
  orchestratorId,
  taskId,
  title,
  assignee,
  assigneeName,
  goal,
  deliverable,
  status,
  attempt = 1,
  reworkCount = 0,
  dependsOn = [],
  issues = [],
  lastMessageId = null,
  updatedAt = Date.now(),
}) {
  return {
    snapshotId: `tasksnap_${updatedAt}_${crypto.randomBytes(3).toString('hex')}`,
    runId,
    orchestratorId,
    taskId,
    title,
    assignee,
    assigneeName,
    goal,
    deliverable,
    status,
    attempt,
    reworkCount,
    dependsOn: [...dependsOn],
    issues: [...issues],
    lastMessageId,
    updatedAt,
  };
}

/**
 * 群聊消息与任务持久化管理器。
 */
export class GroupChatStorage {
  /**
   * @param {object} [options]
   * @param {string} [options.dataDir] 数据落盘目录
   * @param {string} [options.messagesFile] 群聊消息 JSONL 路径
   * @param {string} [options.diaryFile] 日记 JSONL 路径
   * @param {string} [options.keyMemoriesFile] 重点信息 JSONL 路径
   * @param {string} [options.tasksFile] 子任务状态快照 JSONL 路径
   * @param {object} [options.io] 可注入底层 I/O 适配
   * @param {Function} [options.logger] 日志函数
   */
  constructor(options = {}) {
    this.dataDir = path.resolve(options.dataDir || path.join(process.cwd(), 'data'));
    this.messagesFile = options.messagesFile || path.join(this.dataDir, 'messages.jsonl');
    this.diaryFile = options.diaryFile || path.join(this.dataDir, 'diary.jsonl');
    this.keyMemoriesFile = options.keyMemoriesFile || path.join(this.dataDir, 'key-memories.jsonl');
    this.tasksFile = options.tasksFile || path.join(this.dataDir, 'tasks.jsonl');
    this.logger = typeof options.logger === 'function' ? options.logger : () => {};

    const defaultIo = {
      mkdir: (dir) => fs.mkdir(dir, { recursive: true }),
      appendLine: (file, line) => fs.appendFile(file, line + '\n', { encoding: 'utf8' }),
      readText: (file) => fs.readFile(file, { encoding: 'utf8' }),
    };
    this.io = { ...defaultIo, ...(options.io || {}) };

    this._writeChain = Promise.resolve();
    this._dirReady = false;
    this._indexLoaded = false;

    this._committedByKey = new Map();
    this._commitSeqByRun = new Map();
    // 日记与重点的幂等去重集合（防恢复或重放时重复写入）
    this._committedDiaryKeys = new Set();
    this._committedKeyMemoryKeys = new Set();
    // 日记与重点落盘失败的可恢复暂存队列：dedupeKey -> { target, dedupeKey, record, attempts, lastError, failedAt }
    this._pendingRecoveries = new Map();
  }

  async init() {
    if (!this._dirReady) {
      await this.io.mkdir(this.dataDir);
      await this.io.mkdir(path.dirname(this.messagesFile));
      await this.io.mkdir(path.dirname(this.diaryFile));
      await this.io.mkdir(path.dirname(this.keyMemoriesFile));
      await this.io.mkdir(path.dirname(this.tasksFile));
      this._dirReady = true;
    }
    if (!this._indexLoaded) {
      this._indexLoaded = true;
      const existing = await this.readMessages({ limit: 5000 });
      for (const rec of existing) {
        if (rec.dedupeKey) {
          this._committedByKey.set(rec.dedupeKey, rec);
        }
        if (rec.runId && typeof rec.commitOrder === 'number') {
          const prev = this._commitSeqByRun.get(rec.runId) || 0;
          if (rec.commitOrder > prev) {
            this._commitSeqByRun.set(rec.runId, rec.commitOrder);
          }
        }
      }
      const existingDiaries = await this.readDiaries({ limit: 5000 });
      for (const d of existingDiaries) {
        if (d.dedupeKey) this._committedDiaryKeys.add(d.dedupeKey);
      }
      const existingKeys = await this.readKeyMemories({ limit: 5000 });
      for (const k of existingKeys) {
        if (k.dedupeKey) this._committedKeyMemoryKeys.add(k.dedupeKey);
      }
    }
  }

  _enqueueWrite(taskFn) {
    const runTask = () => taskFn();
    const next = this._writeChain.then(runTask, runTask);
    this._writeChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  /**
   * 生成幂等去重键（可选 scope 支持同一次运行内的多任务/受控返工精准去重）。
   */
  static makeDedupeKey(runId, round, memberId, role = 'assistant', scope = '') {
    return scope
      ? `${runId}:${round}:${role}:${memberId}:${scope}`
      : `${runId}:${round}:${role}:${memberId}`;
  }

  /**
   * 落盘用户发起的消息。
   */
  async commitUserMessage({
    runId,
    text,
    turnTs = Date.now(),
    userId = 'user',
    userName = '用户',
    mentions = [],
    images = [],
    attachments = [],
    mode = 'orchestrator',
    orchestratorId = null,
    dedupeKey,
    extra = {},
  }) {
    const key = dedupeKey || GroupChatStorage.makeDedupeKey(runId, 0, userId, 'user');
    return this._enqueueWrite(async () => {
      await this.init();
      if (this._committedByKey.has(key)) {
        return {
          ok: true,
          deduplicated: true,
          record: this._committedByKey.get(key),
          storageErrors: [],
        };
      }

      const seq = (this._commitSeqByRun.get(runId) || 0) + 1;
      const record = createGroupMessageRecord({
        runId,
        round: 0,
        commitOrder: seq,
        role: 'user',
        memberId: userId,
        memberName: userName,
        content: text,
        status: 'committed',
        createdAt: turnTs,
        committedAt: Date.now(),
        turnTs,
        mentions,
        mode,
        phase: 'user_input',
        orchestratorId,
        extra: {
          ...extra,
          ...(images.length ? { images } : {}),
          ...(attachments.length ? { attachments } : {}),
          dedupeKey: key,
        },
      });

      await this.io.appendLine(this.messagesFile, JSON.stringify(record));
      this._commitSeqByRun.set(runId, seq);
      this._committedByKey.set(key, record);

      return {
        ok: true,
        deduplicated: false,
        record,
        storageErrors: [],
      };
    });
  }

  /**
   * 即时落盘单个 AI 成员的有效回复（群聊正文 + 日记 + 重点独立落盘）。
   */
  async commitAgentReply({
    runId,
    round,
    memberId,
    memberName,
    parsed,
    mentions = [],
    turnTs,
    createdAt,
    forced = false,
    mode = 'broadcast',
    phase = 'broadcast',
    taskId = null,
    attempt = 1,
    isFinalDelivery = false,
    orchestratorId = null,
    dedupeKey,
    extra = {},
  }) {
    const key = dedupeKey || GroupChatStorage.makeDedupeKey(runId, round, memberId, 'assistant');

    return this._enqueueWrite(async () => {
      await this.init();

      if (this._committedByKey.has(key)) {
        return {
          ok: true,
          deduplicated: true,
          record: this._committedByKey.get(key),
          diaries: [],
          keyMemories: [],
          storageErrors: [],
        };
      }

      const committedAt = Date.now();
      const nextSeq = (this._commitSeqByRun.get(runId) || 0) + 1;
      const diariesInput = Array.isArray(parsed?.diaries) ? parsed.diaries : [];
      const keysInput = Array.isArray(parsed?.keys) ? parsed.keys : [];

      const record = createGroupMessageRecord({
        runId,
        round,
        commitOrder: nextSeq,
        role: 'assistant',
        memberId,
        memberName,
        content: parsed?.text ?? '',
        rawContent: parsed?.rawText ?? '',
        status: 'committed',
        createdAt: createdAt ?? committedAt,
        committedAt,
        turnTs: turnTs ?? committedAt,
        mentions,
        keys: keysInput,
        diariesCount: diariesInput.length,
        parseFailed: Boolean(parsed?.parseFailed),
        parseError: parsed?.parseError || null,
        forced,
        mode,
        phase,
        taskId,
        attempt,
        isFinalDelivery,
        orchestratorId,
        extra: {
          ...extra,
          dedupeKey: key,
        },
      });

      const storageErrors = [];
      let messagePersisted = false;

      try {
        await this.io.appendLine(this.messagesFile, JSON.stringify(record));
        messagePersisted = true;
        this._commitSeqByRun.set(runId, nextSeq);
        this._committedByKey.set(key, record);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        storageErrors.push({ target: 'messages', memberId, message: msg });
        this.logger(`[storage] 群聊消息落盘失败 (${memberId}): ${msg}`);
        return {
          ok: false,
          deduplicated: false,
          record: { ...record, status: 'persist_failed' },
          diaries: [],
          keyMemories: [],
          storageErrors,
        };
      }

      const savedDiaries = [];
      for (let i = 0; i < diariesInput.length; i++) {
        const diaryText = diariesInput[i];
        const diaryRec = createDiaryRecord({
          runId,
          round,
          messageId: record.messageId,
          memberId,
          memberName,
          text: diaryText,
          ts: Date.now(),
          index: i,
        });
        if (this._committedDiaryKeys.has(diaryRec.dedupeKey)) {
          continue;
        }
        try {
          await this.io.appendLine(this.diaryFile, JSON.stringify(diaryRec));
          this._committedDiaryKeys.add(diaryRec.dedupeKey);
          this._pendingRecoveries.delete(diaryRec.dedupeKey);
          savedDiaries.push(diaryRec);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this._pendingRecoveries.set(diaryRec.dedupeKey, {
            target: 'diary',
            dedupeKey: diaryRec.dedupeKey,
            runId,
            memberId,
            messageId: record.messageId,
            record: diaryRec,
            attempts: 1,
            lastError: msg,
            failedAt: Date.now(),
          });
          storageErrors.push({
            target: 'diary',
            memberId,
            messageId: record.messageId,
            dedupeKey: diaryRec.dedupeKey,
            recoverable: true,
            message: msg,
          });
          this.logger(`[storage] 日记落盘失败 (${memberId}): ${msg}`);
        }
      }

      const savedKeys = [];
      for (let i = 0; i < keysInput.length; i++) {
        const keyText = keysInput[i];
        const keyRec = createKeyMemoryRecord({
          runId,
          round,
          messageId: record.messageId,
          memberId,
          memberName,
          text: keyText,
          ts: Date.now(),
          source: `group-chat:${memberId}`,
          index: i,
        });
        if (this._committedKeyMemoryKeys.has(keyRec.dedupeKey)) {
          continue;
        }
        try {
          await this.io.appendLine(this.keyMemoriesFile, JSON.stringify(keyRec));
          this._committedKeyMemoryKeys.add(keyRec.dedupeKey);
          this._pendingRecoveries.delete(keyRec.dedupeKey);
          savedKeys.push(keyRec);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this._pendingRecoveries.set(keyRec.dedupeKey, {
            target: 'keyMemories',
            dedupeKey: keyRec.dedupeKey,
            runId,
            memberId,
            messageId: record.messageId,
            record: keyRec,
            attempts: 1,
            lastError: msg,
            failedAt: Date.now(),
          });
          storageErrors.push({
            target: 'keyMemories',
            memberId,
            messageId: record.messageId,
            dedupeKey: keyRec.dedupeKey,
            recoverable: true,
            message: msg,
          });
          this.logger(`[storage] 重点信息落盘失败 (${memberId}): ${msg}`);
        }
      }

      return {
        ok: messagePersisted,
        deduplicated: false,
        record,
        diaries: savedDiaries,
        keyMemories: savedKeys,
        storageErrors,
      };
    });
  }

  /**
   * 获取所有待恢复的日记/重点写入任务快照（可按 runId 过滤）。
   */
  getPendingRecoveries({ runId } = {}) {
    const items = [...this._pendingRecoveries.values()];
    const filtered = runId !== undefined ? items.filter((x) => x.runId === runId) : items;
    return filtered.map((x) => ({
      target: x.target,
      dedupeKey: x.dedupeKey,
      runId: x.runId,
      memberId: x.memberId,
      messageId: x.messageId,
      attempts: x.attempts,
      lastError: x.lastError,
      failedAt: x.failedAt,
      record: { ...x.record },
    }));
  }

  /**
   * 幂等恢复此前失败的日记与重点落盘任务：
   * - 已成功落盘过的 dedupeKey 会被跳过，确保绝不重复写入；
   * - 恢复成功的条目自动从待恢复队列移除；
   * - 仍失败的条目保留在队列并更新重试计数与错误信息。
   */
  async recoverPendingWrites({ runId } = {}) {
    return this._enqueueWrite(async () => {
      await this.init();
      const targets = [...this._pendingRecoveries.values()].filter(
        (x) => runId === undefined || x.runId === runId
      );

      const recovered = [];
      const skippedDuplicates = [];
      const errors = [];

      for (const item of targets) {
        const isDiary = item.target === 'diary';
        const committedSet = isDiary ? this._committedDiaryKeys : this._committedKeyMemoryKeys;
        const filePath = isDiary ? this.diaryFile : this.keyMemoriesFile;

        if (committedSet.has(item.dedupeKey)) {
          this._pendingRecoveries.delete(item.dedupeKey);
          skippedDuplicates.push(item.dedupeKey);
          continue;
        }

        try {
          await this.io.appendLine(filePath, JSON.stringify(item.record));
          committedSet.add(item.dedupeKey);
          this._pendingRecoveries.delete(item.dedupeKey);
          recovered.push({
            target: item.target,
            dedupeKey: item.dedupeKey,
            record: item.record,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          item.attempts += 1;
          item.lastError = msg;
          item.failedAt = Date.now();
          errors.push({
            target: item.target,
            dedupeKey: item.dedupeKey,
            memberId: item.memberId,
            messageId: item.messageId,
            attempts: item.attempts,
            message: msg,
          });
        }
      }

      return {
        recovered,
        skippedDuplicates,
        remaining: this.getPendingRecoveries({ runId }),
        errors,
      };
    });
  }

  /**
   * 落盘子任务进度快照（供主 Agent 进度管理、前端看板与审计回放使用，失败不破坏消息主链）。
   */
  async commitTaskSnapshot(snapshotInput) {
    return this._enqueueWrite(async () => {
      await this.init();
      const record = createTaskSnapshotRecord(snapshotInput);
      try {
        await this.io.appendLine(this.tasksFile, JSON.stringify(record));
        return { ok: true, record, error: null };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger(`[storage] 任务快照落盘失败 (${snapshotInput?.taskId}): ${msg}`);
        return { ok: false, record, error: msg };
      }
    });
  }

  hasCommitted(dedupeKey) {
    return this._committedByKey.has(dedupeKey);
  }

  async _readJsonl(file, limit = 200) {
    try {
      const raw = await this.io.readText(file);
      const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
      const sliced = limit > 0 ? lines.slice(-limit) : lines;
      const items = [];
      for (const line of sliced) {
        try {
          items.push(JSON.parse(line.replace(/^\uFEFF/, '')));
        } catch {
          // 跳过损坏行
        }
      }
      return items;
    } catch (err) {
      if (err && err.code === 'ENOENT') return [];
      throw err;
    }
  }

  async readMessages({ limit = 100, runId, round, memberId, phase } = {}) {
    const all = await this._readJsonl(this.messagesFile, 0);
    let filtered = all;
    if (runId !== undefined) filtered = filtered.filter((x) => x.runId === runId);
    if (round !== undefined) filtered = filtered.filter((x) => x.round === round);
    if (memberId !== undefined) filtered = filtered.filter((x) => x.memberId === memberId);
    if (phase !== undefined) filtered = filtered.filter((x) => x.phase === phase);
    return limit > 0 ? filtered.slice(-limit) : filtered;
  }

  async readDiaries({ limit = 200, memberId, runId } = {}) {
    const all = await this._readJsonl(this.diaryFile, 0);
    let filtered = all;
    if (memberId !== undefined) filtered = filtered.filter((x) => (x.memberId || x.ai) === memberId);
    if (runId !== undefined) filtered = filtered.filter((x) => x.runId === runId);
    return limit > 0 ? filtered.slice(-limit) : filtered;
  }

  async readKeyMemories({ limit = 200, memberId, runId } = {}) {
    const all = await this._readJsonl(this.keyMemoriesFile, 0);
    let filtered = all;
    if (memberId !== undefined) filtered = filtered.filter((x) => (x.memberId || x.ai) === memberId);
    if (runId !== undefined) filtered = filtered.filter((x) => x.runId === runId);
    return limit > 0 ? filtered.slice(-limit) : filtered;
  }

  async readTaskSnapshots({ limit = 500, runId, taskId, assignee } = {}) {
    const all = await this._readJsonl(this.tasksFile, 0);
    let filtered = all;
    if (runId !== undefined) filtered = filtered.filter((x) => x.runId === runId);
    if (taskId !== undefined) filtered = filtered.filter((x) => x.taskId === taskId);
    if (assignee !== undefined) filtered = filtered.filter((x) => x.assignee === assignee);
    return limit > 0 ? filtered.slice(-limit) : filtered;
  }

  async flush() {
    await this._writeChain;
  }
}

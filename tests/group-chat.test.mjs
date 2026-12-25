/**
 * NCAGT 多 Agent 协作与群聊引擎 —— 完整自动化测试套件（Mock 模型接口）
 *
 * 第一部分：广播模式（mode: 'broadcast'）全量回归测试（13 组，覆盖全部 15 个原始必测场景 + 4 项边界）
 * 第二部分：主 Agent 指挥制（mode: 'orchestrator'，默认模式）全流程测试（8 组深度场景）：
 *   O1. 默认模式为主 Agent 负责制；主 Agent 自主判断无需委派时 0 唤醒子 Agent
 *   O2. 完整 12 步流程：拆解、能力选人、6 要素指令、最小上下文、DAG 串/并行、闲置成员 0 消耗、唯一交付
 *   O3. 6 维质量验收与受控返工（只返工不合格任务，不重复消耗合格成员，重验收通过）
 *   O4. 返工次数/预算上限保护 + 诚实汇报护栏（绝不伪造完成状态）
 *   O5. 二轮互 @ 适配（Round 1 执行 Agent 互 @ -> Round 2 回应与剥离 -> 严禁 Round 3 -> 独立验收）
 *   O6. 主 Agent 二轮追问（round2Questions）仅允许一次，随后验收交付
 *   O7. 用户直接 @ 某子成员：保留直接点名机制，不唤醒其他成员，且不破坏主 Agent 任务管理状态
 *   O8. DAG 循环依赖检测防死锁、上游失败阻断下游并如实披露、任务取消即时终止
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  GroupChatEngine,
  parseMentions,
  HARD_MAX_ROUNDS,
} from '../group-chat-engine.mjs';
import {
  GroupChatStorage,
  parseAgentReply,
  detectDependencyCycles,
  parseOrchestratorPlan,
  parseOrchestratorReview,
  ACCEPTANCE_DIMENSIONS,
} from '../group-chat-storage.mjs';

const ALL_SIX_CHECKS_PASS = Object.freeze({
  taskCompleted: true,
  matchesUserGoal: true,
  noOmissions: true,
  noLogicErrors: true,
  noConflicts: true,
  verifiableDeliverable: true,
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ncagt-group-chat-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function createStandardMembers() {
  return [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      role: 'orchestrator',
      provider: 'DeepSeek',
      modelProfile: '强推理与全局架构规划',
      description: '主 Agent，负责任务拆解、质量验收与最终整合交付',
      capabilities: ['planning', 'architecture', 'review'],
      aliases: ['示例甲', 'dsh'],
      systemPrompt: '你是 DeepSeek，冷静严谨的主架构师与总负责人，习惯先拆解目标并严格验收。',
    },
    {
      id: 'claude',
      name: 'Claude',
      role: 'worker',
      provider: 'Anthropic',
      modelProfile: '严谨审查与边界安全分析',
      description: '擅长代码审查、安全边界与接口健壮性设计',
      capabilities: ['code-review', 'security', 'rust'],
      aliases: ['示例乙'],
      systemPrompt: '你是 Claude，细致温和的审查专家，擅长发现边界条件与安全隐患。',
    },
    {
      id: 'gemini',
      name: 'Gemini',
      role: 'worker',
      provider: 'Google',
      modelProfile: '快速创意与前端交互设计',
      description: '擅长 TypeScript/React 桌面交互与状态可视化设计',
      capabilities: ['frontend', 'react', 'ux'],
      aliases: ['示例丙'],
      systemPrompt: '你是 Gemini，热情敏捷的前端与体验设计师，擅长清晰交互设计。',
    },
    {
      id: 'kimi',
      name: 'Kimi',
      role: 'worker',
      provider: 'Moonshot AI',
      modelProfile: '长文整合与测试文档编写',
      description: '擅长集成测试、文档归纳与多源信息整合',
      capabilities: ['testing', 'docs', 'integration'],
      aliases: ['示例丁'],
      systemPrompt: '你是 Kimi，擅长条理化测试验证与文档编写。',
    },
    {
      id: 'glm',
      name: 'GLM',
      role: 'worker',
      provider: '智谱 AI',
      modelProfile: '轻快中文问答',
      description: '擅长常规中文润色与辅助问答',
      capabilities: ['copywriting'],
      aliases: [],
      systemPrompt: '你是 GLM，简洁克制的中文助手。',
    },
  ];
}

// =========================================================================
// 第一部分：广播模式（可选）全量回归测试（保留原有 7 项核心群聊能力）
// =========================================================================

test('[Broadcast] 1 & 2. 普通用户消息全员唤醒、自主判断是否回复、正确跳过禁用/离线/配置缺失成员', async () => {
  await withTempDir(async (dir) => {
    const calledMembers = [];
    const members = [
      ...createStandardMembers().slice(0, 4),
      { id: 'disabled_bot', name: 'DisabledBot', enabled: false, systemPrompt: '已禁用' },
      { id: 'offline_bot', name: 'OfflineBot', online: false, systemPrompt: '已离线' },
      { id: 'broken_bot', name: 'BrokenBot', enabled: true, online: true, systemPrompt: '' },
    ];

    const engine = new GroupChatEngine({
      mode: 'broadcast',
      dataDir: dir,
      members,
      adapter: async (req) => {
        calledMembers.push(req.memberId);
        if (req.memberId === 'claude') return '【略】';
        if (req.memberId === 'kimi') return '略';
        return `${req.memberName} 收到普通消息，来聊两句！`;
      },
    });

    const res = await engine.sendMessage({ text: '大家晚上好，今天过得怎么样？' });

    assert.equal(res.mode, 'broadcast');
    assert.equal(res.status, 'completed');
    assert.equal(res.roundsExecuted, 1);
    assert.deepEqual(calledMembers.sort(), ['claude', 'deepseek', 'gemini', 'kimi']);
    assert.equal(res.inactiveMembers.length, 3);
    assert.deepEqual(
      res.round1.filter((r) => r.status === 'skipped').map((r) => r.memberId).sort(),
      ['claude', 'kimi']
    );
    assert.deepEqual(res.messages.map((m) => m.memberId).sort(), ['deepseek', 'gemini']);
    assert.equal((await engine.storage.readMessages()).length, 3);
  });
});

test('[Broadcast] 3. 用户 @ 指定成员时强制参与，不能被自主【略】判断覆盖', async () => {
  await withTempDir(async (dir) => {
    const attemptsByMember = new Map();

    const engine = new GroupChatEngine({
      mode: 'broadcast',
      dataDir: dir,
      members: createStandardMembers().slice(0, 4),
      forcedSkipMaxRetries: 1,
      adapter: async (req) => {
        const n = (attemptsByMember.get(req.memberId) || 0) + 1;
        attemptsByMember.set(req.memberId, n);
        if (req.memberId === 'claude') {
          assert.equal(req.userMessage.isDirectlyMentioned, true);
          if (n === 1) return '【略】';
          return '收到点名，我立刻给出代码审查意见！';
        }
        if (req.memberId === 'gemini') return '我也顺便补充一条建议～';
        return '【略】';
      },
    });

    const res = await engine.sendMessage({ text: '@Claude 帮我看看这段接口设计' });

    assert.deepEqual(res.mentions.mentionedIds, ['claude']);
    assert.equal(attemptsByMember.get('claude'), 2);
    const claudeMsg = res.messages.find((m) => m.memberId === 'claude');
    assert.ok(claudeMsg);
    assert.equal(claudeMsg.forced, true);
    assert.match(claudeMsg.content, /代码审查意见/);
    assert.ok(res.messages.some((m) => m.memberId === 'gemini'));
    assert.ok(!res.messages.some((m) => m.memberId === 'deepseek'));
  });
});

test('[Broadcast] 4 & 5. 多人同时被 @、别名/全角支持、防邮箱与子串误匹配、未知成员与重复 @', async () => {
  const members = [
    ...createStandardMembers().slice(0, 4),
    { id: 'ai', name: 'AI', aliases: [], systemPrompt: '我是短名 AI' },
    { id: 'aipro', name: 'AIPro', aliases: [], systemPrompt: '我是长名 AIPro' },
  ];

  const edge = parseMentions(
    '请发邮件到 claude' + '@' + 'example.invalid 或参考 @public/icons/gemini.png，不要把 @allow 和 @air 当成成员，但要叫 @AIPro、＠示例乙、@示例甲、@Claude、@不存在的成员',
    members
  );
  assert.equal(edge.allCalled, false);
  assert.deepEqual(edge.mentionedIds, ['aipro', 'claude', 'deepseek']);
  assert.deepEqual(edge.duplicateMentions, ['claude']);
  assert.deepEqual(edge.unknownMentions, ['allow', 'air', '不存在的成员']);

  await withTempDir(async (dir) => {
    const engine = new GroupChatEngine({
      mode: 'broadcast',
      dataDir: dir,
      members: createStandardMembers().slice(0, 4),
      adapter: async (req) => (req.userMessage.isDirectlyMentioned ? `${req.memberName} 到位！` : '【略】'),
    });
    const res = await engine.sendMessage({ text: '@DeepSeek ＠Gemini @Kimi 你们三个一起来评审' });
    assert.deepEqual(res.messages.map((m) => m.memberId).sort(), ['deepseek', 'gemini', 'kimi']);
  });
});

test('[Broadcast] 6. 每人独立 System Prompt，互不共用、互不覆盖，与群聊公共上下文清晰分离', async () => {
  await withTempDir(async (dir) => {
    const receivedRequests = new Map();
    const members = createStandardMembers().slice(0, 4);

    const engine = new GroupChatEngine({
      mode: 'broadcast',
      dataDir: dir,
      members,
      readMemberMemory: async (memberId) => [`${memberId} 的专属长期记忆`],
      adapter: async (req) => {
        receivedRequests.set(req.memberId, req);
        assert.throws(() => { req.systemPrompt = '篡改'; });
        return `我是 ${req.memberName}`;
      },
    });

    engine.setMemberSystemPrompt('gemini', '你是 Gemini（独立更新后的专属人设）。');
    await engine.sendMessage({ text: '大家介绍一下自己' });

    assert.equal(receivedRequests.get('deepseek').systemPrompt, members[0].systemPrompt);
    assert.equal(receivedRequests.get('gemini').systemPrompt, '你是 Gemini（独立更新后的专属人设）。');
    for (const [id, req] of receivedRequests.entries()) {
      assert.ok(!req.composedContext.includes(req.systemPrompt));
      assert.ok(req.sharedContext.selfMarkerRule.includes(`【${req.memberName}】`));
      assert.deepEqual(req.sharedContext.memberMemory, [`${id} 的专属长期记忆`]);
    }
  });
});

test('[Broadcast] 7. 多人并发回复：谁先完成谁先落盘，顺序与提交顺序严格一致', async () => {
  await withTempDir(async (dir) => {
    const delays = { deepseek: 140, claude: 20, gemini: 80, kimi: 50 };
    const committedEvents = [];

    const engine = new GroupChatEngine({
      mode: 'broadcast',
      dataDir: dir,
      members: createStandardMembers().slice(0, 4),
      maxConcurrency: 4,
      hooks: { onMessageCommitted: ({ record }) => committedEvents.push(record.memberId) },
      adapter: async (req) => {
        await sleep(delays[req.memberId]);
        if (req.memberId === 'deepseek') {
          const onDisk = (await engine.storage.readMessages()).filter((m) => m.role === 'assistant').map((m) => m.memberId);
          assert.ok(onDisk.includes('claude'));
          assert.ok(onDisk.includes('kimi'));
        }
        return `${req.memberName} 回复完成`;
      },
    });

    const t0 = Date.now();
    const res = await engine.sendMessage({ text: '并发速度测试' });
    assert.ok(Date.now() - t0 < 260);
    assert.deepEqual(committedEvents, ['claude', 'kimi', 'gemini', 'deepseek']);
    assert.deepEqual(res.messages.map((m) => m.memberId), ['claude', 'kimi', 'gemini', 'deepseek']);
  });
});

test('[Broadcast] 8. 单个成员回复失败时完全隔离，其他成员正常落盘', async () => {
  await withTempDir(async (dir) => {
    const engine = new GroupChatEngine({
      mode: 'broadcast',
      dataDir: dir,
      members: createStandardMembers().slice(0, 4),
      adapter: async (req) => {
        if (req.memberId === 'kimi') throw new Error('503 Upstream Service Unavailable');
        return `${req.memberName} 正常回复`;
      },
    });
    const res = await engine.sendMessage({ text: '单成员故障测试' });
    assert.equal(res.messages.length, 3);
    assert.equal(res.round1.find((r) => r.memberId === 'kimi').status, 'error');
  });
});

test('[Broadcast] 9-12. 日记与重点正确剥离并独立保存、防误剥离示例文本、解析异常保留原文', async () => {
  await withTempDir(async (dir) => {
    const engine = new GroupChatEngine({
      mode: 'broadcast',
      dataDir: dir,
      members: createStandardMembers().slice(0, 4),
      adapter: async (req) => {
        if (req.memberId === 'deepseek') return '【DeepSeek】架构顺利！\n【日记: 今天拆得很干净。】';
        if (req.memberId === 'claude') return '收到。[重点：NCAGT 核心使用 Rust]';
        if (req.memberId === 'gemini') return '记牢啦！\n【日记: 夸了方案。】\n【重点: 二轮严控一轮】\n【重点: 不硬编码 Key】';
        return '提示：写日记可用 `【日记: 今天很开心】`，像“【重点: 示例规则】”或例如【日记: 内容】只是示范。';
      },
    });

    const res = await engine.sendMessage({ text: '记录重要决定' });
    assert.equal(res.messages.find((m) => m.memberId === 'deepseek').content, '架构顺利！');
    assert.equal(res.messages.find((m) => m.memberId === 'claude').content, '收到。');
    assert.equal(res.messages.find((m) => m.memberId === 'gemini').content, '记牢啦！');
    assert.ok(res.messages.find((m) => m.memberId === 'kimi').content.includes('`【日记: 今天很开心】`'));
    assert.equal((await engine.storage.readDiaries()).length, 2);
    assert.equal((await engine.storage.readKeyMemories()).length, 3);

    const degraded = parseAgentReply('原文【日记: 不丢】', {
      customScanner: () => { throw new Error('simulated failure'); },
    });
    assert.equal(degraded.parseFailed, true);
    assert.equal(degraded.rawText, '原文【日记: 不丢】');
  });
});

test('[Broadcast] 13 & 14. 第一轮成员互 @ 触发第二轮，第二轮再次互 @ 严格不触发第三轮', async () => {
  await withTempDir(async (dir) => {
    const calls = [];
    const engine = new GroupChatEngine({
      mode: 'broadcast',
      dataDir: dir,
      members: createStandardMembers().slice(0, 4),
      maxRounds: 99,
      adapter: async (req) => {
        calls.push({ round: req.round, memberId: req.memberId });
        if (req.round === 1) {
          if (req.memberId === 'deepseek') return '方案定了，@Claude @Claude 看看边界？@Gemini 也看看，@DeepSeek 不触发自己。';
          if (req.memberId === 'kimi') return '补充请 @Claude 核对去重。';
          return '【略】';
        }
        if (req.round === 2) {
          if (req.memberId === 'claude') return '没问题！@DeepSeek @Kimi 复核。\n【重点: 二轮重点剥离】';
          if (req.memberId === 'gemini') return '超棒！@DeepSeek 冲！\n【日记: 二轮日记剥离】';
        }
        throw new Error(`Unexpected round ${req.round}`);
      },
    });

    assert.equal(engine.maxRounds, HARD_MAX_ROUNDS);
    const res = await engine.sendMessage({ text: '讨论落地细节' });
    assert.equal(res.roundsExecuted, 2);
    assert.deepEqual(calls.filter((c) => c.round === 2).map((c) => c.memberId).sort(), ['claude', 'gemini']);
    assert.equal(calls.filter((c) => c.round >= 3).length, 0);
    assert.equal((await engine.storage.readDiaries()).length, 1);
    assert.equal((await engine.storage.readKeyMemories()).length, 1);
  });
});

test('[Broadcast] 15. 重复 @、重复入站消息与落盘层幂等去重', async () => {
  await withTempDir(async (dir) => {
    let claudeCalls = 0;
    const engine = new GroupChatEngine({
      mode: 'broadcast',
      dataDir: dir,
      members: createStandardMembers().slice(0, 4),
      adapter: async (req) => {
        if (req.memberId === 'claude') { claudeCalls += 1; return '只回一次'; }
        return '【略】';
      },
    });

    const [rA, rB] = await Promise.all([
      engine.sendMessage({ text: '@Claude @Claude ＠示例乙 帮我看看', clientMessageId: 'msg-dup-001' }),
      engine.sendMessage({ text: '@Claude @Claude ＠示例乙 帮我看看', clientMessageId: 'msg-dup-001' }),
    ]);
    assert.equal(claudeCalls, 1);
    assert.equal(rB.deduplicatedInbound, true);

    const dup = await engine.storage.commitAgentReply({
      runId: rA.runId, round: 1, memberId: 'claude', memberName: 'Claude', parsed: parseAgentReply('重复落盘'),
    });
    assert.equal(dup.deduplicated, true);
    assert.equal((await engine.storage.readMessages()).filter((m) => m.role === 'assistant').length, 1);
  });
});

test('[Broadcast] 16-19. API 超时、用户取消、持久化失败隔离与并发上限', async () => {
  // 16. 超时
  await withTempDir(async (dir) => {
    let aborted = false;
    const engine = new GroupChatEngine({
      mode: 'broadcast', dataDir: dir, members: createStandardMembers().slice(0, 4), defaultTimeoutMs: 100,
      adapter: async (req, { signal }) => {
        if (req.memberId === 'kimi') {
          return new Promise((resolve, reject) => {
            const t = setTimeout(() => resolve('late'), 5000);
            signal.addEventListener('abort', () => { clearTimeout(t); aborted = true; reject(signal.reason); }, { once: true });
          });
        }
        await sleep(15);
        return `${req.memberName} ok`;
      },
    });
    const res = await engine.sendMessage({ text: '超时测试' });
    assert.equal(aborted, true);
    assert.equal(res.round1.find((r) => r.memberId === 'kimi').status, 'timeout');
    assert.equal(res.messages.length, 3);
  });

  // 17. 取消
  await withTempDir(async (dir) => {
    const runId = 'run_broadcast_cancel';
    const engine = new GroupChatEngine({
      mode: 'broadcast', dataDir: dir, members: createStandardMembers().slice(0, 4), maxConcurrency: 2,
      adapter: async (req, { signal }) => {
        if (req.memberId === 'deepseek') {
          await sleep(10);
          setTimeout(() => engine.cancelRun(runId, 'stop'), 10);
          return '先说一句 @Claude';
        }
        return new Promise((resolve, reject) => {
          const t = setTimeout(() => resolve('slow'), 500);
          signal.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
        });
      },
    });
    const res = await engine.sendMessage({ text: '取消测试', runId });
    assert.equal(res.status, 'cancelled');
    assert.equal(res.roundsExecuted, 1);
  });

  // 18. 持久化失败隔离
  await withTempDir(async (dir) => {
    const realAppend = (file, line) => fs.appendFile(file, line + '\n', { encoding: 'utf8' });
    const storage = new GroupChatStorage({
      dataDir: dir,
      io: {
        appendLine: async (file, line) => {
          if (file.endsWith('messages.jsonl') && line.includes('"memberId":"claude"')) {
            throw new Error('Simulated EIO');
          }
          return realAppend(file, line);
        },
      },
    });
    const engine = new GroupChatEngine({
      mode: 'broadcast', storage, members: createStandardMembers().slice(0, 4),
      adapter: async (req) => {
        await sleep({ deepseek: 10, claude: 25, gemini: 40, kimi: 55 }[req.memberId]);
        return `${req.memberName} 消息`;
      },
    });
    const res = await engine.sendMessage({ text: '持久化容错' });
    assert.equal(res.round1.find((r) => r.memberId === 'claude').status, 'persist_failed');
    assert.deepEqual(
      (await storage.readMessages()).filter((m) => m.role === 'assistant').map((m) => m.memberId),
      ['deepseek', 'gemini', 'kimi']
    );
  });

  // 19. 并发上限
  await withTempDir(async (dir) => {
    let active = 0;
    let peak = 0;
    const engine = new GroupChatEngine({
      mode: 'broadcast', dataDir: dir, members: createStandardMembers().slice(0, 4), maxConcurrency: 2,
      adapter: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await sleep(30);
        active -= 1;
        return 'ok';
      },
    });
    await engine.sendMessage({ text: '并发上限' });
    assert.equal(peak, 2);
  });
});

// =========================================================================
// 第二部分：主 Agent 指挥制（默认模式）全流程测试
// =========================================================================

test('[Orchestrator] O1. 默认进入主 Agent 负责制；无需拆解时 0 唤醒子 Agent（不消耗额外额度）', async () => {
  await withTempDir(async (dir) => {
    const invoked = [];

    // 不传 mode，验证默认就是 orchestrator 模式！
    const engine = new GroupChatEngine({
      dataDir: dir,
      members: createStandardMembers(),
      adapter: async (req) => {
        invoked.push({ memberId: req.memberId, phase: req.phase });
        assert.equal(req.memberId, 'deepseek', '默认只应唤醒主 Agent');
        assert.equal(req.phase, 'planning');
        return JSON.stringify({
          delegate: false,
          analysis: '这是一个简单的概念问答，主 Agent 独自即可高质量完成，无需消耗子 Agent 额度。',
          directReply: 'Rust 的所有权机制通过编译期借用检查避免数据竞争。\n【重点: 用户正在学习 Rust 核心设计】',
        });
      },
    });

    assert.equal(engine.mode, 'orchestrator');
    const res = await engine.sendMessage({ text: '用一句话解释 Rust 所有权的核心价值' });

    assert.equal(res.mode, 'orchestrator');
    assert.equal(res.orchestratorId, 'deepseek');
    assert.equal(res.deliveryStatus, 'completed_direct');
    assert.deepEqual(invoked, [{ memberId: 'deepseek', phase: 'planning' }]);
    assert.deepEqual(res.invokedWorkerIds, [], '任何子 Agent 都不应被调用');
    assert.equal(res.finalDelivery.memberId, 'deepseek');
    assert.equal(res.finalDelivery.isFinalDelivery, true);
    assert.equal(res.finalDelivery.content, 'Rust 的所有权机制通过编译期借用检查避免数据竞争。');

    // 主 Agent 的重点标记同样被正确剥离并落盘
    const keys = await engine.storage.readKeyMemories();
    assert.equal(keys.length, 1);
    assert.equal(keys[0].memberId, 'deepseek');
  });
});

test('[Orchestrator] O2. 完整 12 步流程：拆解、能力选人、6 要素指令、最小上下文、DAG 串/并行、闲置成员 0 消耗与唯一正式交付', async () => {
  await withTempDir(async (dir) => {
    const timeline = [];
    const invokedSet = new Set();
    const receivedWorkerReqs = new Map();
    const committedOrder = [];

    const engine = new GroupChatEngine({
      dataDir: dir,
      members: createStandardMembers(),
      maxConcurrency: 4,
      hooks: {
        onMessageCommitted: ({ record }) => committedOrder.push(`${record.phase}:${record.memberId}`),
      },
      adapter: async (req) => {
        invokedSet.add(req.memberId);

        // 1) 主 Agent 规划阶段：选出 claude、gemini 并行，kimi 依赖二者串行；绝不选中 glm
        if (req.memberId === 'deepseek' && req.phase === 'planning') {
          assert.ok(req.workerCatalog.some((w) => w.id === 'claude' && w.capabilities.includes('rust')));
          assert.ok(req.workerCatalog.some((w) => w.id === 'gemini' && w.capabilities.includes('react')));
          return {
            delegate: true,
            overallGoal: '完成 NCAGT 群聊工作台的 Rust 后端协议与 React 界面设计并输出集成测试方案',
            analysis: '拆为并行后端协议(Claude) + 并行前端界面(Gemini) + 串行集成方案(Kimi)',
            tasks: [
              {
                taskId: 't_backend',
                title: '设计 Rust IPC 协议',
                assignee: 'claude',
                goal: '输出 Rust 侧命令与事件协议',
                instruction: '定义 send_group_message 与 cancel_run 的结构体和错误码',
                deliverable: '包含字段与错误码的 Rust 协议清单',
                constraints: ['必须支持取消句柄', '禁止硬编码密钥'],
                collaborators: ['gemini'],
                dependsOn: [],
                contextSummary: '只需关注 Rust 核心侧事件结构，不涉及 UI 样式',
              },
              {
                taskId: 't_frontend',
                title: '设计 React 状态看板',
                assignee: 'gemini',
                goal: '设计任务进度条与即时消息流 UI',
                instruction: '基于 onMessageCommitted 与 onTaskUpdated 设计组件状态流',
                deliverable: 'TypeScript 状态接口与组件清单',
                constraints: ['展示顺序必须等于落盘提交顺序'],
                collaborators: ['claude'],
                dependsOn: [],
                contextSummary: '只需关注 React 前端事件消费与展示状态',
              },
              {
                taskId: 't_integration',
                title: '编写端到端联调清单',
                assignee: 'kimi',
                goal: '对齐前后端协议并产出联调验收步骤',
                instruction: '综合后端协议和前端状态流，检查字段一致性并列出联调用例',
                deliverable: '前后端一致的联调用例清单',
                constraints: ['必须覆盖取消和超时'],
                collaborators: [],
                dependsOn: ['t_backend', 't_frontend'],
                contextSummary: '基于上游 t_backend 与 t_frontend 的成果完成整合验收清单',
              },
            ],
          };
        }

        // 2) 子 Agent 执行阶段
        if (req.phase === 'execution') {
          receivedWorkerReqs.set(req.taskId, req);
          timeline.push(`start:${req.taskId}`);
          if (req.taskId === 't_backend') {
            await sleep(70); // 比 gemini 慢，验证谁先完成谁先落盘
            timeline.push(`end:${req.taskId}`);
            return 'Rust 协议交付：SendGroupMessageCmd / GroupEvent::MessageCommitted / CancelRunCmd。\n【重点: Rust 侧通过 runId 路由取消句柄】';
          }
          if (req.taskId === 't_frontend') {
            await sleep(20); // 先完成，先落盘
            timeline.push(`end:${req.taskId}`);
            return 'React 看板交付：TaskBoardPanel + MessageStream(按 commitOrder 渲染)。\n【日记: 和主 Agent 协作非常丝滑】';
          }
          if (req.taskId === 't_integration') {
            // 必须在 t_backend 和 t_frontend 都完成后才开始！
            assert.ok(timeline.includes('end:t_backend'), '串行依赖任务必须在 t_backend 完成后启动');
            assert.ok(timeline.includes('end:t_frontend'), '串行依赖任务必须在 t_frontend 完成后启动');
            assert.equal(req.scopedContext.dependencyResults.length, 2);
            await sleep(15);
            timeline.push(`end:${req.taskId}`);
            return '联调清单交付：已核对 runId / commitOrder 字段完全一致，含超时与取消用例。';
          }
        }

        // 3) 主 Agent 验收阶段
        if (req.memberId === 'deepseek' && req.phase === 'review') {
          assert.equal(req.submissions.length, 3);
          return {
            approved: true,
            summary: '三项子任务全部通过 6 维检查，无遗漏无冲突，交付物可验证。',
            checklist: {
              t_backend: { taskCompleted: true, matchesUserGoal: true, noOmissions: true, noLogicErrors: true, noConflicts: true, verifiableDeliverable: true },
              t_frontend: { taskCompleted: true, matchesUserGoal: true, noOmissions: true, noLogicErrors: true, noConflicts: true, verifiableDeliverable: true },
              t_integration: { taskCompleted: true, matchesUserGoal: true, noOmissions: true, noLogicErrors: true, noConflicts: true, verifiableDeliverable: true },
            },
          };
        }

        // 4) 主 Agent 最终整合与唯一正式交付
        if (req.memberId === 'deepseek' && req.phase === 'final_delivery') {
          return '【正式交付方案】已整合 Rust 协议、React 状态看板与联调清单，全部验收通过并可直接进入开发。';
        }

        throw new Error(`Unexpected call: ${req.memberId} / ${req.phase}`);
      },
    });

    const res = await engine.sendMessage({ text: '帮我统筹设计 NCAGT 群聊工作台的前后端方案与联调清单' });

    assert.equal(res.status, 'completed');
    assert.equal(res.deliveryStatus, 'completed');
    assert.ok(!invokedSet.has('glm'), '未被主 Agent 选中的 glm 绝不能被调用或消耗额度');

    // 验证并行与串行顺序：gemini 比 claude 先完成先落盘，kimi 在二者之后完成，最后是主 Agent 唯一正式交付
    assert.deepEqual(committedOrder, [
      'execution:gemini',
      'execution:claude',
      'execution:kimi',
      'final_delivery:deepseek',
    ]);

    // 验证子 Agent 收到的 6 要素任务书 + 独立 System Prompt + 最小必要上下文
    const backendReq = receivedWorkerReqs.get('t_backend');
    assert.equal(backendReq.systemPrompt, createStandardMembers()[1].systemPrompt);
    assert.equal(backendReq.taskBrief.goal, '输出 Rust 侧命令与事件协议');
    assert.equal(backendReq.taskBrief.deliverable, '包含字段与错误码的 Rust 协议清单');
    assert.equal(backendReq.taskBrief.reportTo, 'DeepSeek');
    assert.ok(backendReq.taskBrief.constraints.some((c) => c.includes('不得擅自更改整体项目目标')));
    assert.equal(backendReq.scopedContext.contextSummary, '只需关注 Rust 核心侧事件结构，不涉及 UI 样式');

    // 验证只有主 Agent 的最终消息标记 isFinalDelivery = true
    const finalDeliveries = res.messages.filter((m) => m.isFinalDelivery);
    assert.equal(finalDeliveries.length, 1);
    assert.equal(finalDeliveries[0].memberId, 'deepseek');

    // 验证子任务快照、日记与重点全部正确落盘
    const snapshots = await engine.storage.readTaskSnapshots({ runId: res.runId });
    assert.ok(snapshots.some((s) => s.taskId === 't_backend' && s.status === 'approved'));
    assert.equal((await engine.storage.readDiaries()).length, 1);
    assert.equal((await engine.storage.readKeyMemories()).length, 1);
  });
});

test('[Orchestrator] O3. 主 Agent 6 维质量验收与受控返工（只让不合格成员修改，不重复消耗合格成员）', async () => {
  await withTempDir(async (dir) => {
    const workerCalls = { claude: 0, gemini: 0 };
    let reviewCount = 0;

    const engine = new GroupChatEngine({
      dataDir: dir,
      members: createStandardMembers(),
      maxReworksPerTask: 2,
      maxReworkCycles: 2,
      adapter: async (req) => {
        if (req.memberId === 'deepseek' && req.phase === 'planning') {
          return {
            delegate: true,
            overallGoal: '完成鉴权模块与登录页方案',
            tasks: [
              { taskId: 't_auth', title: '鉴权设计', assignee: 'claude', goal: '输出完整鉴权方案', instruction: '包含 Token 过期与刷新机制', deliverable: '鉴权设计说明' },
              { taskId: 't_ui', title: '登录页设计', assignee: 'gemini', goal: '输出登录页状态', instruction: '列出表单校验与错误提示', deliverable: '登录页组件清单' },
            ],
          };
        }

        if (req.memberId === 'claude') {
          workerCalls.claude += 1;
          if (req.phase === 'execution') {
            return '初版鉴权方案：用 JWT 校验。'; // 故意遗漏刷新机制
          }
          if (req.phase === 'rework') {
            assert.ok(req.taskBrief.reworkFeedback.issues.some((x) => x.includes('刷新机制')));
            assert.match(req.taskBrief.reworkFeedback.revisionInstruction, /补齐/);
            return '修订版鉴权方案：AccessToken 15m + RefreshToken 轮换 + 黑名单撤销机制，可验证。';
          }
        }

        if (req.memberId === 'gemini') {
          workerCalls.gemini += 1;
          return '登录页组件清单：含表单校验、加载态、过期重登提示。';
        }

        if (req.memberId === 'deepseek' && req.phase === 'review') {
          reviewCount += 1;
          if (reviewCount === 1) {
            return {
              approved: false,
              summary: 't_ui 合格；t_auth 遗漏了 Token 刷新与撤销机制，退回返工。',
              checklist: {
                t_ui: { ...ALL_SIX_CHECKS_PASS },
                t_auth: { ...ALL_SIX_CHECKS_PASS, noOmissions: false, verifiableDeliverable: false },
              },
              reworks: [
                {
                  taskId: 't_auth',
                  issues: ['遗漏 Token 刷新机制', '缺少吊销边界说明'],
                  failedChecks: ['noOmissions', 'verifiableDeliverable'],
                  revisionInstruction: '请补齐 RefreshToken 轮换与撤销方案后重新提交。',
                },
              ],
            };
          }
          return {
            approved: true,
            summary: '返工后的 t_auth 已补齐刷新与撤销机制，全部通过验收。',
            checklist: {
              t_ui: { ...ALL_SIX_CHECKS_PASS },
              t_auth: { ...ALL_SIX_CHECKS_PASS },
            },
            finalReply: '【正式交付】鉴权模块（含 RefreshToken 轮换与撤销）及登录页方案已全部验收通过。',
          };
        }

        throw new Error(`Unexpected: ${req.memberId}/${req.phase}`);
      },
    });

    const res = await engine.sendMessage({ text: '设计鉴权模块与登录页' });

    assert.equal(res.deliveryStatus, 'completed');
    assert.equal(res.reworkCyclesExecuted, 1);
    assert.equal(reviewCount, 2);
    assert.equal(workerCalls.claude, 2, '不合格的 claude 应返工一次（共调用 2 次）');
    assert.equal(workerCalls.gemini, 1, '首轮已合格的 gemini 绝不应被重复调用');
    assert.equal(res.tasks.find((t) => t.taskId === 't_auth').reworkCount, 1);
    assert.equal(res.tasks.find((t) => t.taskId === 't_auth').status, 'approved');
    assert.match(res.finalDelivery.content, /全部验收通过/);
  });
});

test('[Orchestrator] O4. 返工达到上限时自动终止，且诚实汇报护栏防止主 Agent 伪造完成状态', async () => {
  await withTempDir(async (dir) => {
    let claudeCalls = 0;

    const engine = new GroupChatEngine({
      dataDir: dir,
      members: createStandardMembers(),
      maxReworksPerTask: 1, // 最多允许返工 1 次
      maxReworkCycles: 2,
      enforceHonestReport: true,
      adapter: async (req) => {
        if (req.memberId === 'deepseek' && req.phase === 'planning') {
          return {
            delegate: true,
            overallGoal: '完成性能优化报告',
            tasks: [
              { taskId: 't_perf', title: '性能压测', assignee: 'claude', goal: '提供量化基准数据', instruction: '给出 P99 延迟实测数据', deliverable: '量化基准表' },
            ],
          };
        }
        if (req.memberId === 'claude') {
          claudeCalls += 1;
          return '我觉得性能应该挺快的（没有实测数据）。'; // 每次都不合格
        }
        if (req.memberId === 'deepseek' && req.phase === 'review') {
          return {
            approved: false,
            summary: '缺少可验证的 P99 实测数据。',
            reworks: [
              {
                taskId: 't_perf',
                issues: ['缺少可验证的 P99 量化压测数据'],
                revisionInstruction: '补充实测数据',
              },
            ],
          };
        }
        if (req.memberId === 'deepseek' && req.phase === 'final_delivery') {
          // 故意模拟主 Agent 试图含糊粉饰“全部完成”
          return '本次任务已经顺利完成，一切正常！';
        }
        throw new Error(`Unexpected: ${req.memberId}/${req.phase}`);
      },
    });

    const res = await engine.sendMessage({ text: '给我出一份可验证的性能压测报告' });

    assert.equal(claudeCalls, 2, '首次执行 + 1 次返工后必须硬停止，绝不无限返工');
    assert.equal(res.reworkCyclesExecuted, 1);
    assert.equal(res.deliveryStatus, 'completed_with_issues', '绝不能标成完全成功');
    assert.equal(res.tasks[0].status, 'failed_acceptance');
    assert.ok(res.unresolvedIssues.length >= 1);
    assert.match(res.finalDelivery.content, /未解决事项/, '诚实汇报护栏必须强制披露未解决问题');
    assert.match(res.finalDelivery.content, /t_perf/);
  });
});

test('[Orchestrator] O5. 二轮互 @ 适配：Round 1 执行 Agent 互 @ 触发一次 Round 2，严禁 Round 3，随后主 Agent 独立验收', async () => {
  await withTempDir(async (dir) => {
    const roundCalls = [];

    const engine = new GroupChatEngine({
      dataDir: dir,
      members: createStandardMembers(),
      adapter: async (req) => {
        roundCalls.push({ memberId: req.memberId, phase: req.phase, round: req.round });

        if (req.memberId === 'deepseek' && req.phase === 'planning') {
          return {
            delegate: true,
            overallGoal: '核对前后端事件字段',
            tasks: [
              { taskId: 't1', title: '后端字段', assignee: 'claude', goal: '列事件字段', instruction: '定义事件字段并在不确定前端需求时向 Gemini 确认', deliverable: '字段清单', collaborators: ['gemini'] },
              { taskId: 't2', title: '前端消费', assignee: 'gemini', goal: '列展示字段', instruction: '定义前端展示所需字段', deliverable: '展示字段清单', collaborators: ['claude'] },
            ],
          };
        }

        if (req.phase === 'execution') {
          if (req.memberId === 'claude') {
            return '后端事件提供 runId 和 commitOrder，@Gemini 确认前端是否还需要 phase 字段？';
          }
          if (req.memberId === 'gemini') {
            return '前端展示需要 memberName、content、commitOrder。';
          }
        }

        if (req.phase === 'round2_collab') {
          assert.equal(req.round, 2);
          assert.equal(req.memberId, 'gemini');
          // 第二轮故意再 @Claude，验证绝对不会触发第三轮自动互 @！
          return '需要 phase 字段来区分正式交付和子任务进度！@Claude 记得加上哦。\n【重点: 前端展示依赖 phase 字段】';
        }

        if (req.memberId === 'deepseek' && req.phase === 'review') {
          assert.equal(req.round2Messages.length, 1);
          assert.equal(req.sharedContext.round2AlreadyUsed, true);
          return {
            approved: true,
            summary: '结合二轮协作结论，前后端字段已对齐。',
            checklist: {
              t1: { ...ALL_SIX_CHECKS_PASS },
              t2: { ...ALL_SIX_CHECKS_PASS },
            },
            finalReply: '【正式交付】前后端已对齐字段：runId、commitOrder、phase、memberName、content。',
          };
        }

        throw new Error(`Unexpected: ${req.memberId}/${req.phase}/${req.round}`);
      },
    });

    const res = await engine.sendMessage({ text: '对齐前后端群聊事件字段' });

    assert.equal(res.roundsExecuted, 2);
    assert.equal(res.round3Blocked, true);
    assert.equal(res.round2.length, 1);
    assert.equal(res.round2[0].memberId, 'gemini');
    // 验证绝没有触发第 3 轮，且第二轮的重点已被剥离保存
    assert.equal(roundCalls.filter((c) => c.phase === 'round2_collab').length, 1);
    assert.equal(roundCalls.filter((c) => c.round >= 3).length, 0);
    assert.equal((await engine.storage.readKeyMemories()).length, 1);
    assert.equal(res.deliveryStatus, 'completed');
  });
});

test('[Orchestrator] O6. 主 Agent 在首次验收时通过 round2Questions 发起一次二轮追问（消耗唯一 Round 2 配额）', async () => {
  await withTempDir(async (dir) => {
    let reviewCalls = 0;

    const engine = new GroupChatEngine({
      dataDir: dir,
      members: createStandardMembers(),
      adapter: async (req) => {
        if (req.memberId === 'deepseek' && req.phase === 'planning') {
          return {
            delegate: true,
            overallGoal: '评估存储方案',
            tasks: [
              { taskId: 't_store', title: '存储评估', assignee: 'kimi', goal: '对比 JSONL 与 SQLite', instruction: '给出迁移建议', deliverable: '对比结论' },
            ],
          };
        }
        if (req.memberId === 'kimi' && req.phase === 'execution') {
          return '当前阶段推荐继续使用 JSONL 追加写。';
        }
        if (req.memberId === 'deepseek' && req.phase === 'review') {
          reviewCalls += 1;
          if (reviewCalls === 1) {
            return {
              approved: false,
              summary: '先追问一下 JSONL 超过十万行后的读取策略',
              round2Questions: [
                { assignee: 'kimi', taskId: 't_store', question: 'JSONL 文件过大时如何按日切分或做索引？' },
              ],
            };
          }
          assert.equal(req.round2Messages.length, 1);
          assert.equal(req.sharedContext.round2AlreadyUsed, true);
          return {
            approved: true,
            summary: '追问补充清晰，验收通过。',
            checklist: {
              t_store: { ...ALL_SIX_CHECKS_PASS },
            },
            finalReply: '【正式交付】现阶段保留 JSONL，按月滚动归档并在启动时加载尾部索引。',
          };
        }
        if (req.memberId === 'kimi' && req.phase === 'round2_collab') {
          assert.equal(req.orchestratorQuestions.length, 1);
          return '可按月切分文件，并在内存仅缓存最近 5000 条去重键。';
        }
        throw new Error(`Unexpected: ${req.memberId}/${req.phase}`);
      },
    });

    const res = await engine.sendMessage({ text: '评估一下群聊存储方案' });
    assert.equal(res.roundsExecuted, 2);
    assert.equal(res.reworkCyclesExecuted, 0, '二轮追问不消耗返工次数');
    assert.equal(res.round2.length, 1);
    assert.equal(res.deliveryStatus, 'completed');
  });
});

test('[Orchestrator] O7. 用户直接 @ 某子成员：保留直达点名机制，不唤醒其他无关成员，且不破坏主 Agent 任务状态', async () => {
  await withTempDir(async (dir) => {
    const called = [];

    const engine = new GroupChatEngine({
      dataDir: dir,
      members: createStandardMembers(),
      directMentionPolicy: 'execute_and_report',
      adapter: async (req) => {
        called.push(`${req.phase}:${req.memberId}`);

        if (req.phase === 'direct_mention') {
          assert.equal(req.memberId, 'claude');
          return '安全基线建议：所有 API Key 走环境变量，禁止落盘明文。';
        }
        if (req.memberId === 'deepseek' && req.phase === 'planning') {
          // 主 Agent 应收到用户直接 @ Claude 的回复，并据此继续稳健统筹
          assert.equal(req.peerMessages.length, 1);
          assert.equal(req.peerMessages[0].memberId, 'claude');
          assert.match(req.peerMessages[0].content, /禁止落盘明文/);
          return {
            delegate: true,
            overallGoal: '结合安全基线输出配置加载器设计',
            tasks: [
              { taskId: 't_cfg', title: '配置文档', assignee: 'kimi', goal: '整理环境变量说明', instruction: '基于安全基线整理配置项清单', deliverable: '环境变量配置表', contextSummary: '已由 Claude 确认严禁落盘明文 Key' },
            ],
          };
        }
        if (req.memberId === 'kimi' && req.phase === 'execution') {
          return '配置表交付：OPENAI_API_KEY / ANTHROPIC_API_KEY 均仅从进程环境变量读取。';
        }
        if (req.memberId === 'deepseek' && req.phase === 'review') {
          return {
            approved: true,
            summary: '安全基线与配置表一致，验收通过。',
            checklist: {
              t_cfg: { ...ALL_SIX_CHECKS_PASS },
            },
            finalReply: '【正式交付】已采纳 Claude 的安全基线与 Kimi 的环境变量配置表。',
          };
        }
        throw new Error(`Unexpected: ${req.memberId}/${req.phase}`);
      },
    });

    const res = await engine.sendMessage({ text: '@Claude 先给个安全基线，整体配置方案由主 Agent 统筹' });

    assert.equal(res.deliveryStatus, 'completed');
    assert.equal(res.directMentions.length, 1);
    assert.equal(res.directMentions[0].memberId, 'claude');
    assert.ok(!called.some((x) => x.endsWith(':gemini') || x.endsWith(':glm')), '未被 @ 也未被主 Agent 调度的成员绝不唤醒');
    assert.equal(res.tasks.length, 1);
    assert.equal(res.tasks[0].taskId, 't_cfg');
    assert.equal(res.tasks[0].status, 'approved');
    assert.equal(res.finalDelivery.memberId, 'deepseek');
  });
});

test('[Orchestrator] O8. 循环依赖阻断、上游失败阻断下游并如实披露、以及任务取消保护', async () => {
  // 8a. 循环依赖检测
  const cycle = detectDependencyCycles([
    { taskId: 'a', dependsOn: ['b'] },
    { taskId: 'b', dependsOn: ['a'] },
    { taskId: 'c', dependsOn: [] },
  ]);
  assert.equal(cycle.hasCycle, true);
  assert.deepEqual(cycle.cycleTaskIds.sort(), ['a', 'b']);

  // 8b. 上游任务失败 → 下游自动阻断不浪费 API，且最终如实报告
  await withTempDir(async (dir) => {
    let downstreamCalled = false;
    const engine = new GroupChatEngine({
      dataDir: dir,
      members: createStandardMembers(),
      adapter: async (req) => {
        if (req.memberId === 'deepseek' && req.phase === 'planning') {
          return {
            delegate: true,
            overallGoal: '两步串行任务',
            tasks: [
              { taskId: 'step1', title: '数据采集', assignee: 'claude', goal: '采集数据', instruction: '执行采集', deliverable: '原始数据' },
              { taskId: 'step2', title: '数据分析', assignee: 'kimi', goal: '分析数据', instruction: '分析 step1 数据', deliverable: '分析报告', dependsOn: ['step1'] },
            ],
          };
        }
        if (req.memberId === 'claude') throw new Error('API 502 Bad Gateway');
        if (req.memberId === 'kimi') {
          downstreamCalled = true;
          return '不应该被执行';
        }
        if (req.memberId === 'deepseek' && req.phase === 'review') {
          return { approved: true, summary: 'step1 失败导致 step2 被阻断' };
        }
        if (req.memberId === 'deepseek' && req.phase === 'final_delivery') {
          return '未能完成：step1 数据采集接口返回 502，因此 step2 数据分析被阻断，待接口恢复后重试。';
        }
        throw new Error(`Unexpected: ${req.memberId}/${req.phase}`);
      },
    });

    const res = await engine.sendMessage({ text: '采集并分析日志' });
    assert.equal(downstreamCalled, false, '上游失败时下游依赖任务不应白白消耗 API');
    assert.equal(res.tasks.find((t) => t.taskId === 'step1').status, 'failed');
    assert.equal(res.tasks.find((t) => t.taskId === 'step2').status, 'blocked_by_dependency');
    assert.equal(res.deliveryStatus, 'completed_with_issues');
    assert.ok(res.unresolvedIssues.length >= 2);
  });

  // 8c. 用户取消立即停止后续验收与最终交付
  await withTempDir(async (dir) => {
    const runId = 'run_orch_cancel_001';
    let reviewInvoked = false;
    const engine = new GroupChatEngine({
      dataDir: dir,
      members: createStandardMembers(),
      adapter: async (req, { signal }) => {
        if (req.memberId === 'deepseek' && req.phase === 'planning') {
          return {
            delegate: true,
            overallGoal: '长耗时任务',
            tasks: [
              { taskId: 't_long', title: '长任务', assignee: 'claude', goal: '运行长任务', instruction: '等待执行', deliverable: '结果' },
            ],
          };
        }
        if (req.memberId === 'claude') {
          setTimeout(() => engine.cancelRun(runId, '用户手动中止'), 15);
          return new Promise((resolve, reject) => {
            const t = setTimeout(() => resolve('迟到结果'), 2000);
            signal.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
          });
        }
        if (req.phase === 'review') {
          reviewInvoked = true;
          return { approved: true };
        }
        return '';
      },
    });

    const res = await engine.sendMessage({ text: '启动长任务', runId });
    assert.equal(res.status, 'cancelled');
    assert.equal(res.deliveryStatus, 'cancelled');
    assert.equal(reviewInvoked, false, '取消后绝不应继续进入验收阶段');
  });
});

// =========================================================================
// 第三部分：第二轮代码审查修复专项 —— 负面测试与边界测试（N1–N6）
// =========================================================================

test('[ReviewFix] N1. 格式错误的验收 JSON 必须失败关闭（单测 + 端到端引擎拒绝批准）', async () => {
  const sampleTasks = [{ taskId: 't1', assignee: 'claude', status: 'under_review' }];

  // 1) 单元测试：截断 JSON、纯文本、空串一律失败关闭
  for (const badInput of [
    '{"approved": true, "checklist": {',
    '我觉得大家都做得很好，直接通过吧！',
    '',
  ]) {
    const parsed = parseOrchestratorReview(badInput, { tasks: sampleTasks });
    assert.equal(parsed.approved, false, `无效验收输入绝不允许通过: ${badInput}`);
    assert.equal(parsed.valid, false);
    assert.equal(parsed.parseFailed, true);
    assert.ok(parsed.validationErrors.length >= 1);
  }

  // 2) 端到端引擎测试：主 Agent 返回损坏 JSON 时拒绝批准交付并如实披露
  await withTempDir(async (dir) => {
    const engine = new GroupChatEngine({
      dataDir: dir,
      members: createStandardMembers(),
      adapter: async (req) => {
        if (req.memberId === 'deepseek' && req.phase === 'planning') {
          return {
            delegate: true,
            overallGoal: '验证坏 JSON 验收拦截',
            tasks: [{ taskId: 't1', title: '子任务', assignee: 'claude', goal: '输出结论', instruction: '给出结论', deliverable: '结论' }],
          };
        }
        if (req.memberId === 'claude') return '子任务已提交。';
        if (req.memberId === 'deepseek' && req.phase === 'review') {
          return '{"approved": true, "summary": "被截断的坏JSON';
        }
        if (req.memberId === 'deepseek' && req.phase === 'final_delivery') {
          return '表面上看已经完成了。';
        }
        throw new Error(`Unexpected: ${req.memberId}/${req.phase}`);
      },
    });

    const res = await engine.sendMessage({ text: '测试坏 JSON 验收拦截' });
    assert.equal(res.deliveryStatus, 'completed_with_issues');
    assert.equal(res.tasks[0].status, 'failed_acceptance');
    assert.equal(res.reviews[0].valid, false);
    assert.equal(res.reviews[0].approved, false);
    assert.ok(res.unresolvedIssues.some((x) => x.includes('JSON')));
    assert.match(res.finalDelivery.content, /未解决事项/);
  });
});

test('[ReviewFix] N2. 缺失 approved、空 checklist、缺少某一验收维度、某维度为 false 或非布尔值均拒绝批准', async () => {
  const sampleTasks = [
    { taskId: 't1', assignee: 'claude', status: 'under_review' },
    { taskId: 't2', assignee: 'gemini', status: 'under_review' },
  ];

  // 1) 缺失 approved 字段
  const noApproved = parseOrchestratorReview(
    { summary: '忘了写 approved', checklist: { t1: { ...ALL_SIX_CHECKS_PASS }, t2: { ...ALL_SIX_CHECKS_PASS } } },
    { tasks: sampleTasks }
  );
  assert.equal(noApproved.approved, false);
  assert.equal(noApproved.valid, false);
  assert.ok(noApproved.validationErrors.some((e) => e.includes('approved')));

  // 2) 空 checklist
  const emptyChecklist = parseOrchestratorReview(
    { approved: true, summary: '空 checklist 企图蒙混过关', checklist: {} },
    { tasks: sampleTasks }
  );
  assert.equal(emptyChecklist.approved, false);
  assert.equal(emptyChecklist.valid, false);
  assert.ok(emptyChecklist.validationErrors.some((e) => e.includes('checklist')));

  // 3) 缺少六维中的某一个维度（逐个维度验证都不允许通过！）
  for (const omittedDim of ACCEPTANCE_DIMENSIONS) {
    const partial = { ...ALL_SIX_CHECKS_PASS };
    delete partial[omittedDim];
    const r = parseOrchestratorReview(
      { approved: true, checklist: { t1: partial, t2: { ...ALL_SIX_CHECKS_PASS } } },
      { tasks: sampleTasks }
    );
    assert.equal(r.approved, false, `缺少维度 ${omittedDim} 时必须拒绝批准`);
    assert.equal(r.valid, false);
    assert.ok(r.failedChecklistTasks.t1.missingDimensions.includes(omittedDim));
  }

  // 4) 某一维度为 false 或非布尔字符串
  const oneFalse = parseOrchestratorReview(
    {
      approved: true,
      checklist: {
        t1: { ...ALL_SIX_CHECKS_PASS, noLogicErrors: false },
        t2: { ...ALL_SIX_CHECKS_PASS },
      },
    },
    { tasks: sampleTasks }
  );
  assert.equal(oneFalse.approved, false);
  assert.equal(oneFalse.valid, false);
  assert.deepEqual(oneFalse.failedChecklistTasks.t1.failedDimensions, ['noLogicErrors']);

  const nonBool = parseOrchestratorReview(
    {
      approved: true,
      checklist: {
        t1: { ...ALL_SIX_CHECKS_PASS, verifiableDeliverable: 'true' },
        t2: { ...ALL_SIX_CHECKS_PASS },
      },
    },
    { tasks: sampleTasks }
  );
  assert.equal(nonBool.approved, false);
  assert.equal(nonBool.valid, false);
  assert.deepEqual(nonBool.failedChecklistTasks.t1.invalidDimensions, ['verifiableDeliverable']);

  // 5) 端到端测试：缺少单一维度时引擎拒绝批准
  await withTempDir(async (dir) => {
    const engine = new GroupChatEngine({
      dataDir: dir,
      members: createStandardMembers(),
      adapter: async (req) => {
        if (req.memberId === 'deepseek' && req.phase === 'planning') {
          return {
            delegate: true,
            overallGoal: '验证单维缺失拦截',
            tasks: [{ taskId: 't_only', title: '核对', assignee: 'claude', goal: '核对', instruction: '执行', deliverable: '结果' }],
          };
        }
        if (req.memberId === 'claude') return '结果已交。';
        if (req.memberId === 'deepseek' && req.phase === 'review') {
          const incomplete = { ...ALL_SIX_CHECKS_PASS };
          delete incomplete.noConflicts;
          return { approved: true, summary: '漏检查了 noConflicts', checklist: { t_only: incomplete } };
        }
        if (req.memberId === 'deepseek' && req.phase === 'final_delivery') {
          return '交付内容。';
        }
        throw new Error(`Unexpected: ${req.memberId}/${req.phase}`);
      },
    });

    const res = await engine.sendMessage({ text: '验证缺失单一验收维度' });
    assert.equal(res.deliveryStatus, 'completed_with_issues');
    assert.equal(res.tasks[0].status, 'failed_acceptance');
    assert.ok(res.unresolvedIssues.some((e) => e.includes('noConflicts')));
  });
});

test('[ReviewFix] N3. parseOrchestratorPlan 遇到未知 dependsOn 必须标记规划错误且不得静默删除，引擎阻断执行', async () => {
  const workers = createStandardMembers().filter((m) => m.role === 'worker');

  // 1) 单元测试：绝不静默删除 dependsOn，准确标记 planningErrors 与 unknownDependencies
  const plan = parseOrchestratorPlan(
    {
      delegate: true,
      overallGoal: '依赖校验测试',
      tasks: [
        { taskId: 't_ok', title: '独立任务', assignee: 'claude', instruction: '独立执行' },
        { taskId: 't_bad', title: '未知依赖任务', assignee: 'gemini', instruction: '依赖幽灵任务', dependsOn: ['t_ghost', 't_ok'] },
        { taskId: 't_self', title: '自依赖任务', assignee: 'kimi', instruction: '自己依赖自己', dependsOn: ['t_self'] },
      ],
    },
    { availableWorkers: workers }
  );

  assert.equal(plan.hasPlanningErrors, true);
  const tBad = plan.tasks.find((t) => t.taskId === 't_bad');
  assert.deepEqual(tBad.dependsOn, ['t_ghost', 't_ok'], '不得静默删除未知 dependsOn');
  assert.deepEqual(tBad.missingDependencies, ['t_ghost']);
  assert.ok(plan.planningErrors.some((e) => e.type === 'unknown_dependency' && e.taskId === 't_bad' && e.dependencyId === 't_ghost'));
  assert.ok(plan.planningErrors.some((e) => e.type === 'self_dependency' && e.taskId === 't_self'));

  // 2) 端到端引擎测试：含未知依赖的任务及其下游均不执行，独立正常任务照常执行，最终如实报告规划错误
  await withTempDir(async (dir) => {
    const executedTaskIds = [];
    const engine = new GroupChatEngine({
      dataDir: dir,
      members: createStandardMembers(),
      adapter: async (req) => {
        if (req.memberId === 'deepseek' && req.phase === 'planning') {
          return {
            delegate: true,
            overallGoal: '带未知依赖的计划',
            tasks: [
              { taskId: 't_ok', title: '独立任务', assignee: 'claude', instruction: '独立完成', deliverable: '独立成果' },
              { taskId: 't_bad', title: '坏依赖任务', assignee: 'gemini', instruction: '依赖不存在的任务', deliverable: '成果', dependsOn: ['t_nonexistent'] },
              { taskId: 't_down', title: '下游任务', assignee: 'kimi', instruction: '依赖 t_bad', deliverable: '下游成果', dependsOn: ['t_bad'] },
            ],
          };
        }
        if (req.phase === 'execution') {
          executedTaskIds.push(req.taskId);
          return `${req.taskId} 完成`;
        }
        if (req.memberId === 'deepseek' && req.phase === 'review') {
          return {
            approved: false,
            summary: 't_ok 合格，但 t_bad 与 t_down 因规划依赖错误被阻断',
            checklist: { t_ok: { ...ALL_SIX_CHECKS_PASS } },
            unresolvedIssues: ['t_bad 依赖不存在任务 t_nonexistent'],
          };
        }
        if (req.memberId === 'deepseek' && req.phase === 'final_delivery') {
          return 't_ok 已完成，但 t_bad 因依赖不存在任务 t_nonexistent 未执行，t_down 被连带阻断。';
        }
        throw new Error(`Unexpected: ${req.memberId}/${req.phase}`);
      },
    });

    const res = await engine.sendMessage({ text: '运行带未知依赖的计划' });
    assert.deepEqual(executedTaskIds, ['t_ok'], '未知依赖任务及下游绝不能盲目执行');
    assert.equal(res.tasks.find((t) => t.taskId === 't_bad').status, 'blocked_invalid_dependency');
    assert.equal(res.tasks.find((t) => t.taskId === 't_down').status, 'blocked_by_dependency');
    assert.equal(res.tasks.find((t) => t.taskId === 't_ok').status, 'approved');
    assert.equal(res.deliveryStatus, 'completed_with_issues');
    assert.ok(res.unresolvedIssues.some((e) => e.includes('t_nonexistent')));
  });
});

test('[ReviewFix] N4. 最终交付消息落盘失败时更新交付状态并如实报告（覆盖直接交付与多任务整合两条路径）', async () => {
  // 4a. 直接交付路径落盘失败
  await withTempDir(async (dir) => {
    const realAppend = (file, line) => fs.appendFile(file, line + '\n', { encoding: 'utf8' });
    const storage = new GroupChatStorage({
      dataDir: dir,
      io: {
        appendLine: async (file, line) => {
          if (file.endsWith('messages.jsonl') && line.includes('"phase":"final_delivery"')) {
            throw new Error('ENOSPC: no space left on device');
          }
          return realAppend(file, line);
        },
      },
    });

    const engine = new GroupChatEngine({
      storage,
      members: createStandardMembers(),
      adapter: async () => JSON.stringify({ delegate: false, directReply: '直接回答结果' }),
    });

    const res = await engine.sendMessage({ text: '直接交付落盘失败测试' });
    assert.equal(res.deliveryStatus, 'delivery_persist_failed');
    assert.equal(res.status, 'completed_with_errors');
    assert.equal(res.deliveryPersisted, false);
    assert.equal(res.finalDelivery.status, 'persist_failed');
    assert.equal(res.hasStorageErrors, true);
    assert.ok(res.unresolvedIssues.some((x) => x.includes('最终交付消息落盘失败')));
  });

  // 4b. 多任务整合交付路径落盘失败（子任务已成功落盘不受破坏）
  await withTempDir(async (dir) => {
    const realAppend = (file, line) => fs.appendFile(file, line + '\n', { encoding: 'utf8' });
    const storage = new GroupChatStorage({
      dataDir: dir,
      io: {
        appendLine: async (file, line) => {
          if (file.endsWith('messages.jsonl') && line.includes('"phase":"final_delivery"')) {
            throw new Error('EIO: final delivery disk write failed');
          }
          return realAppend(file, line);
        },
      },
    });

    const engine = new GroupChatEngine({
      storage,
      members: createStandardMembers(),
      adapter: async (req) => {
        if (req.memberId === 'deepseek' && req.phase === 'planning') {
          return {
            delegate: true,
            overallGoal: '测试整合交付落盘失败',
            tasks: [{ taskId: 't1', title: '子任务', assignee: 'claude', instruction: '完成子任务', deliverable: '结果' }],
          };
        }
        if (req.memberId === 'claude') return '子任务正常落盘。';
        if (req.memberId === 'deepseek' && req.phase === 'review') {
          return {
            approved: true,
            summary: '全部合格',
            checklist: { t1: { ...ALL_SIX_CHECKS_PASS } },
            finalReply: '【正式交付】整合完成。',
          };
        }
        throw new Error(`Unexpected: ${req.memberId}/${req.phase}`);
      },
    });

    const res = await engine.sendMessage({ text: '整合交付落盘失败测试' });
    assert.equal(res.deliveryStatus, 'delivery_persist_failed');
    assert.equal(res.status, 'completed_with_errors');
    assert.equal(res.deliveryPersisted, false);
    assert.equal(res.finalDelivery.status, 'persist_failed');
    assert.ok(res.storageErrors.some((e) => e.target === 'messages' && e.memberId === 'deepseek'));
    assert.ok(res.unresolvedIssues.some((x) => x.includes('最终交付消息落盘失败')));

    // 子任务 claude 的消息已成功落盘，未受影响
    const saved = await storage.readMessages();
    assert.ok(saved.some((m) => m.memberId === 'claude' && m.phase === 'execution'));
  });
});

test('[ReviewFix] N5. 日记与重点独立持久化失败纳入错误报告，且支持幂等恢复（避免重复写入）', async () => {
  await withTempDir(async (dir) => {
    const realAppend = (file, line) => fs.appendFile(file, line + '\n', { encoding: 'utf8' });
    let failSideWrites = true;
    let diaryWriteCount = 0;
    let keyWriteCount = 0;

    const storage = new GroupChatStorage({
      dataDir: dir,
      io: {
        appendLine: async (file, line) => {
          if (file.endsWith('diary.jsonl')) {
            diaryWriteCount += 1;
            // 第一条日记成功，第二条日记在故障期间失败
            if (failSideWrites && line.includes('第二篇日记')) {
              throw new Error('EIO diary write failed');
            }
          }
          if (file.endsWith('key-memories.jsonl')) {
            keyWriteCount += 1;
            // 第一条重点在故障期间失败，第二条重点成功
            if (failSideWrites && line.includes('第一条重点')) {
              throw new Error('EIO key memory write failed');
            }
          }
          return realAppend(file, line);
        },
      },
    });

    const engine = new GroupChatEngine({
      storage,
      members: createStandardMembers(),
      adapter: async (req) => {
        if (req.memberId === 'deepseek' && req.phase === 'planning') {
          return {
            delegate: true,
            overallGoal: '验证副存储失败上报与幂等恢复',
            tasks: [{ taskId: 't_mem', title: '记忆写入', assignee: 'claude', instruction: '完成并记录日记重点', deliverable: '结果' }],
          };
        }
        if (req.memberId === 'claude') {
          return '任务完成！\n【日记: 第一篇日记】\n【日记: 第二篇日记】\n【重点: 第一条重点】\n【重点: 第二条重点】';
        }
        if (req.memberId === 'deepseek' && req.phase === 'review') {
          return {
            approved: true,
            summary: '子任务内容通过六维校验',
            checklist: { t_mem: { ...ALL_SIX_CHECKS_PASS } },
          };
        }
        if (req.memberId === 'deepseek' && req.phase === 'final_delivery') {
          return '子任务内容已完成，但部分日记与重点落盘失败待恢复。';
        }
        throw new Error(`Unexpected: ${req.memberId}/${req.phase}`);
      },
    });

    const res = await engine.sendMessage({ text: '测试日记和重点落盘失败恢复' });

    // 1) 必须纳入运行错误报告并降级交付状态
    assert.equal(res.hasStorageErrors, true);
    assert.equal(res.deliveryStatus, 'completed_with_issues');
    assert.ok(res.storageErrors.some((e) => e.target === 'diary' && e.recoverable === true));
    assert.ok(res.storageErrors.some((e) => e.target === 'keyMemories' && e.recoverable === true));
    assert.ok(res.unresolvedIssues.some((x) => x.includes('日记独立持久化失败')));
    assert.ok(res.unresolvedIssues.some((x) => x.includes('重点信息独立持久化失败')));

    // 2) 待恢复队列仅含失败的那 2 条，成功的那 2 条已落盘
    assert.equal(res.pendingRecoveries.length, 2);
    assert.equal((await storage.readDiaries()).length, 1);
    assert.equal((await storage.readKeyMemories()).length, 1);

    // 3) 磁盘恢复后执行 recoverPendingWrites：精准补写失败条目
    failSideWrites = false;
    const rec1 = await storage.recoverPendingWrites({ runId: res.runId });
    assert.equal(rec1.recovered.length, 2);
    assert.equal(rec1.remaining.length, 0);
    assert.equal(rec1.errors.length, 0);

    const diariesAfter = await storage.readDiaries();
    const keysAfter = await storage.readKeyMemories();
    assert.equal(diariesAfter.length, 2, '恢复后应恰好 2 篇日记，无遗漏无重复');
    assert.equal(keysAfter.length, 2, '恢复后应恰好 2 条重点，无遗漏无重复');

    // 4) 再次重复调用 recoverPendingWrites，验证幂等不重复写入
    const beforeDiaryWrites = diaryWriteCount;
    const beforeKeyWrites = keyWriteCount;
    const rec2 = await storage.recoverPendingWrites({ runId: res.runId });
    assert.equal(rec2.recovered.length, 0);
    assert.equal(diaryWriteCount, beforeDiaryWrites);
    assert.equal(keyWriteCount, beforeKeyWrites);

    // 5) 新开存储实例重启加载磁盘去重索引，验证跨实例同样防重复
    const storage2 = new GroupChatStorage({ dataDir: dir });
    await storage2.init();
    assert.equal((await storage2.readDiaries()).length, 2);
    assert.equal((await storage2.readKeyMemories()).length, 2);
  });
});

test('[ReviewFix] N6. _inboundMessageRuns 有界缓存上限、TTL 过期清理与异常自清理', async () => {
  await withTempDir(async (dir) => {
    let execCount = 0;
    let shouldThrow = false;

    const engine = new GroupChatEngine({
      dataDir: dir,
      members: createStandardMembers(),
      inboundCacheMaxEntries: 3,
      inboundCacheTtlMs: 60,
      adapter: async () => {
        execCount += 1;
        if (shouldThrow) {
          throw new Error('transient planning error');
        }
        return JSON.stringify({ delegate: false, directReply: `第 ${execCount} 次执行` });
      },
    });

    // 1) 连续发 6 条不同 clientMessageId，验证缓存大小始终受限于 maxEntries = 3
    for (let i = 1; i <= 6; i++) {
      await engine.sendMessage({ text: `消息 ${i}`, clientMessageId: `cid-${i}` });
      assert.ok(engine.getInboundCacheStats().size <= 3, '缓存条数绝不能超过上限 3');
    }
    assert.equal(engine.getInboundCacheStats().size, 3);

    // 2) 在 TTL 内重复发 cid-6 应命中去重
    const beforeDedup = execCount;
    const dupRes = await engine.sendMessage({ text: '消息 6', clientMessageId: 'cid-6' });
    assert.equal(dupRes.deduplicatedInbound, true);
    assert.equal(execCount, beforeDedup);

    // 3) 超过 TTL 后自动过期清理，重新发送 cid-6 会执行新运行
    await sleep(85);
    const removed = engine.pruneInboundCache();
    assert.equal(removed, 3, '全部过期条目应被可靠清理');
    assert.equal(engine.getInboundCacheStats().size, 0);

    const freshRes = await engine.sendMessage({ text: '消息 6 过期后重发', clientMessageId: 'cid-6' });
    assert.equal(freshRes.deduplicatedInbound, undefined);
    assert.equal(execCount, beforeDedup + 1);

    // 4) 某次运行直接 reject 异常时自动清理缓存，不永久占坑
    shouldThrow = true;
    await assert.rejects(() => engine.sendMessage({ text: '触发异常', clientMessageId: 'cid-err' }));
    shouldThrow = false;
    // 清理后同 clientMessageId 可以正常重试成功
    const retryRes = await engine.sendMessage({ text: '异常后重试', clientMessageId: 'cid-err' });
    assert.equal(retryRes.deliveryStatus, 'completed_direct');
  });
});

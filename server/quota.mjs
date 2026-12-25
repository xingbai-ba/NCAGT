import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

// Only return a fixed classification. Provider errors may contain credentials or request bodies.
export function quotaError(text) {
  if (typeof text !== 'string') return
  if (/User location is not supported for (?:the )?API use/i.test(text))
    return Object.assign(
      Error('服务地区受限 (400) · 模型服务不支持当前请求所在地区，请检查可用地区或更换服务'),
      { code: 'MODEL_REGION', retryable: false },
    )
  const zero = /quota exceeded for metric:[^\r\n]{0,200}\blimit:\s*0(?=,|\s|$)/i.test(text)
  const exhausted =
    zero ||
    /RESOURCE_EXHAUSTED|exceeded your current quota|quota (?:exceeded|exhausted)|insufficient_quota|配额(?:已用尽|不足)/i.test(
      text,
    )
  const limited = /(?:error|http|status|code)\D{0,8}429\b|too many requests|rate limit exceeded/i.test(
    text,
  )
  if (!exhausted && !limited) return
  const model = text.match(
    /quota exceeded for metric:[^\r\n]{0,225}model:\s*(gemini-[0-9.]+-[a-z]+)\b/i,
  )?.[1]
  const code = limited || /\b429\b/.test(text) ? ' (429)' : ''
  const reason = zero ? '配额上限为 0' : exhausted ? '模型配额不足或请求受限' : '请求频率受限'
  const source = /authenticated via gemini_api_key/.test(text) ? 'Gemini API Key · ' : ''
  const message =
    reason +
    code +
    ' · ' +
    source +
    (model ? model + ' · ' : '') +
    (zero ? '请更换有额度的模型或调整配额' : '请稍后重试或检查模型配额')
  return Object.assign(Error(message), { code: 'MODEL_LIMIT', retryable: false })
}

// agy can report end_turn with a generic text response even when the model rejected the call.
// Match an NCAGT session and its child PID (or a legacy failure timestamp) before using any log.
export async function agyFailure(
  { sessionId, pid, ended },
  dir = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'log'),
) {
  if (!/^[a-f0-9-]{36}$/i.test(sessionId) || !(Number.isInteger(pid) || Number.isFinite(ended))) return
  try {
    const logs = await fs.readdir(dir)
    for (const file of logs.reverse()) {
      if (
        !/^acp-server-\d{8}_\d{6}-\d+\.log$/.test(file) ||
        (pid && !file.endsWith('-' + pid + '.log'))
      )
        continue
      const loc = path.join(dir, file)
      const st = await fs.lstat(loc).catch(() => null)
      if (!st?.isFile() || st.size > 2000000 || (!pid && Math.abs(st.mtimeMs - ended) > 2500)) continue
      const log = await fs.readFile(loc, 'utf8').catch(() => '')
      if (!log.includes('Created conversation ' + sessionId + ' ')) continue
      if (
        /^E[^\n]*errorreport\.go:\d+\][^\n]*HTTP 400[^\n]*User location is not supported for (?:the )?API use/im.test(
          log,
        )
      )
        return quotaError('User location is not supported for the API use')
      const failure = log.match(
        /^E[^\n]*errorreport\.go:\d+\][^\n]*Error 429\b[^\n]*(?:\r?\n(?![IWEF]\d{4} ).*)*/m,
      )
      if (failure)
        return quotaError(
          failure[0] +
            (log.includes('authenticated via gemini_api_key')
              ? ' authenticated via gemini_api_key'
              : ''),
        )
    }
  } catch {
    /* CLI logs are optional. Preserve the original error if unavailable. */
  }
}

export const claudeLoginMessage = 'Claude Code 未登录或授权失效，请检查登录状态或更换 Agent'
export function claudeAuthFailure(event) {
  return (
    event?.error === 'authentication_failed' ||
    (event?.is_error && typeof event.result === 'string' && /^Not logged in\b/i.test(event.result))
  )
}

// For older runs that saved only an exit code, inspect just the known task's session.
async function legacyClaudeAuth(run, round, id, node, session) {
  if (!/^[a-f0-9-]{36}$/i.test(session.sessionId) || !Number.isFinite(node.end)) return false
  const cwd = path.resolve('.ncagt', run.id, 'round-' + round.index, id, 'client-' + session.attempt)
  const folder = cwd.replace(/[^a-zA-Z0-9]/g, '-')
  const file = path.join(
    process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'),
    'projects',
    folder,
    session.sessionId + '.jsonl',
  )
  try {
    const stat = await fs.lstat(file)
    if (!stat.isFile() || stat.size > 16000000) return false
    for (const line of (await fs.readFile(file, 'utf8')).split('\n')) {
      if (!line.includes('authentication_failed')) continue
      const entry = JSON.parse(line)
      if (
        entry.type === 'assistant' &&
        entry.isApiErrorMessage &&
        entry.sessionId === session.sessionId &&
        Math.abs(Date.parse(entry.timestamp) - node.end) < 5000 &&
        claudeAuthFailure(entry)
      )
        return true
    }
  } catch {
    /* Older sessions can be missing or truncated. */
  }
  return false
}

export async function explainLegacyFailures(run, dir) {
  for (const round of run.rounds) {
    for (const [id, node] of Object.entries(round.nodes)) {
      const last = node.sessions?.at(-1)
      if (
        last?.provider === 'ClaudeLocal' &&
        node.error?.startsWith('本机程序退出码 1，') &&
        (await legacyClaudeAuth(run, round, id, node, last))
      ) {
        node.diagnosis = 'Claude Code 当次未获得登录授权'
        if (round === run.rounds.at(-1) && run.error?.endsWith(node.error))
          run.error = run.error.slice(0, -node.error.length) + node.diagnosis
      }
      if (last?.provider !== 'AgLocal' || node.error !== '本机 Agent 未返回有效 JSON') continue
      const cause = await agyFailure({ sessionId: last.sessionId, ended: node.end }, dir)
      if (cause) node.diagnosis = cause.message
    }
  }
}

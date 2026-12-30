import { reportContract, weeklyPrompt } from './report-contract.js';
import { deliverWeekly, type PartStatus } from './weekly-parts.js';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { sendQqPrivateMessage } from './client.js';
import { logger } from '../../utils/logger.js';
import type { QqBotConfig } from '../../qq-daemon.js';

const PROBE = '狗爷晨间流程测试：已在原 QQ 会话中完成一次自动触发。';
const WORKSPACE = '/home/admin/ai/bot';
const ROOT = join(WORKSPACE, '.state/morning');
const clock = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric',
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function read(file: string) {
  try { return JSON.parse(readFileSync(join(ROOT, file), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
function save(file: string, value: unknown) {
  mkdirSync(ROOT, { recursive: true, mode: 0o700 });
  const temp = join(ROOT, '.' + randomUUID());
  writeFileSync(temp, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(temp, join(ROOT, file));
}

const MAX_ATTEMPTS = 2;
const RETRY_MS = 60_000;

// CLI and QQ errors may contain prompt fragments, bearer tokens or private IDs.
// Persist only recognized diagnostics. Classification never controls GPT retries.
function diagnostic(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  const http = /\b(?:http(?: status)?|status(?: code)?)[: =]+([45]\d\d)\b/i.exec(text)?.[1];
  const code = /\b(ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENOENT|EACCES)\b/.exec(text)?.[1];
  let reason = '未识别的错误';
  if (/usage.limit|quota|credits|billing|subscription|额度/i.test(text)) reason = '用量或订阅限制';
  else if (/authentication|unauthorized|login required|invalid.api.key|\b401\b/i.test(text)) reason = '认证失败';
  else if (/rate.limit|\b429\b/i.test(text)) reason = '请求受限';
  else if (/timed? ?out|timeout|ETIMEDOUT/i.test(text)) reason = '请求超时';
  else if (/network|connection|fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|stream disconnected/i.test(text)) reason = '网络连接失败';
  else if (/Invalid report contract/i.test(text)) reason = '报告规则无效';
  else if (/Invalid .*format|Unexpected wake decision|without an assistant text/i.test(text)) reason = '返回内容不符合要求';
  else if (/QQ delivery was not confirmed/.test(text)) reason = 'QQ 未返回回执';
  else if (/session is not identified/i.test(text)) reason = '会话不可用';
  else if (http?.startsWith('5')) reason = '服务端错误';
  else if (/CodeBuddy exited/.test(text)) reason = '模型进程异常退出';
  return [reason, code, http && 'HTTP ' + http].filter(Boolean).join(' ');
}

async function notifyFailure(send: (text: string) => Promise<string>, text: string) {
  try {
    await send('⚠️ ' + text);
    return 'accepted';
  } catch (error) {
    logger.warn('[morning] alert failed ' + diagnostic(error));
    return 'unconfirmed';
  }
}

type Queue = (openid: string, work: (run: (prompt: string) => Promise<string>) => Promise<void>) => Promise<void>;

async function mondayReport(date: string, run: (prompt: string) => Promise<string>,
  send: (content: string) => Promise<string>) {
  // date is the Beijing calendar date. UTC here only handles calendar arithmetic.
  const monday = new Date(date + 'T00:00:00Z');
  if (date < '2026-12-21' || monday.getUTCDay() !== 1) return;
  const prior = (days: number) => new Date(+monday - days * 86400000).toISOString().slice(0, 10);
  const start = prior(7);
  const end = prior(1);
  const path = join(WORKSPACE, 'notes/Inbox', start + '_个人周报.md');
  const file = 'weekly-' + start + '.json';
  if (existsSync(path) || read(file)) return;
  let status = 'generating';
  const parts: PartStatus[] = [];
  const failures: string[] = [];
  const mark = () => save(file, { date, start, status, parts, failures, at: Date.now() });
  mark();
  try {
    const contract = reportContract(WORKSPACE, 'weekly', start, end);
    let report = '';
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        report = (await run(weeklyPrompt(start, end))).trim();
        if (!contract.accepts(report)) throw Error('Invalid weekly format');
        break;
      } catch (error) {
        if (attempt === MAX_ATTEMPTS) throw error;
        failures.push(diagnostic(error));
        mark();
        await new Promise<void>(resolve => setTimeout(resolve, 5_000));
      }
    }
    writeFileSync(path, report + '\n', { flag: 'wx', mode: 0o600 });
    status = 'sending';
    mark();
    await deliverWeekly(report, send, part => {
      parts[part.part - 1] = part;
      mark();
    });
    status = 'sent';
    mark();
  } catch (error) {
    status = status === 'sending' ? 'delivery_unknown' : 'failed';
    const reason = diagnostic(error);
    failures.push(reason);
    mark();
    logger.warn(`[morning] weekly ${start} ${status} ${reason}`);
    const outcome = status === 'failed' ? '未能生成或归档' : '发送结果不明，请核对是否收全';
    await notifyFailure(send, `${start} 起的个人周报${outcome}（${reason}）。日报不受影响。`);
  }
}

export function startMorningTrial(config: QqBotConfig, queue: Queue) {
  if (config.workingDir !== WORKSPACE || config.cliId !== 'codex'
      || config.sessionScope !== 'bot' || config.ownerUsers?.length !== 1
      || config.allowedUsers?.length !== 1 || config.allowedUsers[0] !== config.ownerUsers[0]) return;
  const openId = config.ownerUsers[0];
  let busy = false;
  let loggedDate = '';
  const loggedSlots = new Set<string>();
  function logDecision(date: string, slot: string, reason: string) {
    if (loggedDate !== date) {
      loggedDate = date;
      loggedSlots.clear();
    }
    if (loggedSlots.has(slot)) return;
    loggedSlots.add(slot);
    logger.info(`[morning] ${date} checkpoint=${slot} decision=${reason}`);
  }

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const parts = Object.fromEntries(clock.formatToParts(Date.now()).map(p => [p.type, p.value]));
      const date = `${parts.year}-${parts.month}-${parts.day}`;
      const time = Number(parts.hour) * 60 + Number(parts.minute);
      const command = read('probe-request.json');
      const manual = command?.date === date;
      if (!manual && (time < 600 || time >= 810)) return;
      const trigger = manual ? 'manual' : time < 780 ? '10:00' : '13:00';
      const file = manual ? 'probe-result.json' : `trial-result-${date}.json`;
      const saved = read(file);
      const legacy = saved || manual ? null : read('trial-result.json');
      const existing = saved ?? (legacy?.date === date ? legacy : null);
      if (existing?.date === date &&
          (['sent', 'sending', 'generating'].includes(existing.status) ||
           (trigger !== '13:00' && existing.status === 'deferred'))) {
        if (!manual) logDecision(date, trigger, `already_${existing.status}`);
        return;
      }
      const state = (existing?.date === date ? existing : null) ?? { date, trigger, attemptedAt: 0, content: null, status: 'pending' };
      // Count queue submissions too. A missing session fails before work starts.
      state.attempts ??= {};
      const attempts = state.attempts[trigger] ?? state.steps?.filter(
        (step: {trigger: string; event: string}) => step.trigger === trigger && step.event === 'queued'
      ).length ?? 0;
      if (attempts >= MAX_ATTEMPTS || (manual && state.status === 'unexpected_response')) return;
      if (attempts && Date.now() - state.attemptedAt < RETRY_MS) return;
      state.attempts[trigger] = attempts + 1;
      state.attemptedAt = Date.now();
      state.trigger = trigger;
      // Keep checkpoints on the existing daily result. Never include prompts, replies or recipient IDs.
      function checkpoint(event: string) {
        state.steps = [...(state.steps ?? []), { at: Date.now(), trigger, event }].slice(-200);
        save(file, state);
      }
      if (!manual) logDecision(date, trigger, 'queue');
      checkpoint('queued');
      let entered = false;
      await queue(openId, async run => {
        entered = true;
        if (!state.content) {
          state.status = 'generating'; state.attemptedAt = Date.now(); checkpoint('session_started');
          let content: string;
          try {
            if (trigger === '10:00' && !state.awake) {
              const result = (await run(
                `[晨间只读判断，日期 ${date}，北京时间 10:00] 按 AGENTS.md 和 workflows/daily.md 只读判断，仅返回 SEND 或 WAIT。`
              )).trim();
              if (result === 'WAIT') { state.status = 'deferred'; checkpoint('WAIT'); return; }
              if (result !== 'SEND') {
                state.status = 'unexpected_response'; checkpoint('unexpected_response');
                throw new Error('Unexpected wake decision');
              }
              state.awake = true;
              checkpoint('SEND');
            }
            if (manual) {
              content = (await run(`[手动测试] 仅回复原文：${PROBE} 不调用工具、不修改记录。`)).trim();
            } else {
              const contract = reportContract(WORKSPACE, 'daily', date);
              const result = (await run(
                `[生成正式日报，日期 ${date}，北京时间 ${trigger}] 按 AGENTS.md 和 workflows/daily.md 执行正式流程，仅返回正文，不自行发送。`
              )).trim();
              content = result;
              if (content.length > 1500 || !contract.accepts(content)) {
                state.status = 'unexpected_response'; checkpoint('unexpected_response');
                throw new Error('Invalid daily report format');
              }
            }
            if (manual && content !== PROBE) {
              state.status = 'unexpected_response'; checkpoint('unexpected_response');
              throw new Error('Invalid daily report format');
            }
          } catch (error) {
            if (state.status === 'generating') { state.status = 'generation_failed'; checkpoint('agent_failed'); }
            throw error;
          }
          state.content = content;
        }
        state.status = 'sending'; state.attemptedAt = Date.now(); checkpoint('sending');
        try {
          state.messageId = await sendQqPrivateMessage(config, openId, state.content);
        } catch (error) {
          // A lost response can mean the message was sent. Retry only explicit rejections.
          if (error instanceof Error && /failed: HTTP 4\d\d /.test(error.message)) {
            state.status = 'rejected'; checkpoint('qq_rejected');
          } else checkpoint('delivery_unknown');
          throw error;
        }
        state.status = 'sent'; state.sentAt = Date.now(); checkpoint('qq_accepted');
        if (manual) unlinkSync(join(ROOT, 'probe-request.json'));
        logger.info(`[morning] message sent ${date} via ${trigger}`);
        // Never let weekly errors change the daily delivery checkpoint.
        if (!manual) {
          await mondayReport(date, run, text => sendQqPrivateMessage(config, openId, text))
            .catch(() => logger.warn('[morning] weekly checkpoint failed'));
        }
      }).catch(async error => {
        if (state.status === 'sent') throw error;
        const stage = !entered ? '排队' : state.status === 'sending' || state.status === 'rejected'
          ? 'QQ 发送' : trigger === '10:00' && !state.awake ? '起床判断' : '日报生成';
        const reason = diagnostic(error);
        const attempt = state.attempts[trigger];
        const unknown = state.status === 'sending';
        if (!entered) state.status = 'queue_failed';
        state.failures ??= [];
        state.failures.push({ at: Date.now(), trigger, attempt, stage, reason });
        state.attemptedAt = Date.now();
        checkpoint(entered ? 'attempt_failed' : 'queue_failed');
        logger.warn(`[morning] ${date} ${trigger} attempt=${attempt} ${stage} ${reason}`);
        if (manual) {
          if (unknown || attempt >= MAX_ATTEMPTS || state.status === 'unexpected_response') {
            unlinkSync(join(ROOT, 'probe-request.json'));
          }
          return;
        }
        if (!unknown && attempt < MAX_ATTEMPTS) return;
        const outcome = unknown ? '结果不明，为避免重复发送，请核对是否收到。'
          : `连续失败 ${attempt} 次。` + (trigger === '10:00' ? '13:00 会再尝试。' : '本次晨报未发出。');
        state.alerts ??= {};
        state.alerts[trigger] = await notifyFailure(
          text => sendQqPrivateMessage(config, openId, text),
          `${date} ${trigger} ${stage}${outcome}（${reason}）`
        );
        checkpoint('alert_' + state.alerts[trigger]);
      });
    } finally { busy = false; }
  }
  const poll = () => { void tick().catch(() => logger.warn('[morning] report failed; see private result state')); };
  const timer = setInterval(poll, 15_000);
  timer.unref();
  poll();
}

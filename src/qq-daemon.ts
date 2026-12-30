import { weeklyParts } from './im/qq/weekly-parts.js';
import { startMorningTrial } from './im/qq/morning.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { startQqEventDispatcher, type QqInboundMessage } from './im/qq/event-dispatcher.js';
import { downloadQqAttachments, formatQqAttachments } from './im/qq/attachments.js';
import { replyToQqC2cMessage, replyToQqGroupMessage, type QqBotCredentials } from './im/qq/client.js';
import { logger, formatBeijingTime } from './utils/logger.js';
import { buildQqUserPrompt, isQqSenderAllowed, validateQqPromptConfig, type QqPromptConfig } from './im/qq/prompt.js';

type QqCliId = 'codebuddy' | 'codex' | 'claude-code';

export interface QqBotConfig extends QqBotCredentials, QqPromptConfig {
  /** Legacy CodeBuddy path. Prefer cliId + cliPath for new deployments. */
  codebuddyPath?: string;
  cliId?: QqCliId;
  cliPath?: string;
  model?: string;
  effort?: string;
  workingDir: string;
  attachmentSubdir?: 'qq';
  /** CodeBuddy permission mode. Use bypassPermissions only with an external sandbox. */
  permissionMode?: 'acceptEdits' | 'bypassPermissions' | 'default' | 'plan' | 'dontAsk' | 'auto';
  /** conversation: isolated per group/private chat; user: one session per sender; bot: one shared session for this bot. */
  sessionScope?: 'conversation' | 'user' | 'bot';
  /**
   * When true, attachment-only image messages (empty text) are still sent to the
   * CLI agent. When false (default), image-only messages are acknowledged with a
   * "downloaded to <path>" reply but not handed to the agent; the user can then
   * reference the path in a later text message. Non-image file attachments are
   * never auto-sent to the agent. Text messages always go to the agent.
   */
  imageSendToAgent?: boolean;
}

type SessionState = Record<string, string>;

function configPath(): string {
  return process.env.QQ_BOT_CONFIG ?? join(homedir(), '.botmux', 'qq.json');
}

function sessionPath(): string {
  return process.env.QQ_BOT_SESSIONS ?? join(homedir(), '.botmux', 'qq-sessions.json');
}

function loadConfig(): QqBotConfig {
  const value = JSON.parse(readFileSync(configPath(), 'utf8')) as QqBotConfig;
  for (const key of ['appId', 'appSecret', 'workingDir'] as const) {
    if (!value[key] || typeof value[key] !== 'string') throw new Error(`QQ config requires ${key}`);
  }
  const cliId = value.cliId ?? 'codebuddy';
  if (!['codebuddy', 'codex', 'claude-code'].includes(cliId)) throw new Error(`Unsupported QQ cliId: ${String(value.cliId)}`);
  if (!value.cliPath && !(cliId === 'codebuddy' && value.codebuddyPath)) {
    throw new Error('QQ config requires cliPath (or legacy codebuddyPath for cliId=codebuddy)');
  }
  validateQqPromptConfig(value);
  return value;
}

function loadSessions(): SessionState {
  try { return JSON.parse(readFileSync(sessionPath(), 'utf8')) as SessionState; } catch { return {}; }
}

function saveSessions(sessions: SessionState): void {
  writeFileSync(sessionPath(), JSON.stringify(sessions, null, 2) + '\n', { mode: 0o600 });
}

/** Migrate legacy private-chat keys to the equivalent per-user session. Group
 * keys are intentionally retained: they cannot be mapped to one user safely. */
function migrateLegacySessions(config: QqBotConfig, sessions: SessionState): boolean {
  const cli = config.cliId ?? 'codebuddy';
  let changed = false;
  for (const [key, sessionId] of Object.entries(sessions)) {
    if (key === 'bot:shared') {
      const target = `cli:${cli}:bot:shared`;
      if (!sessions[target]) sessions[target] = sessionId;
      delete sessions[key];
      changed = true;
      continue;
    }
    if (!key.startsWith('c2c:') || config.sessionScope !== 'user') continue;
    const userKey = `cli:${cli}:user:${key.slice(4)}`;
    if (!sessions[userKey]) sessions[userKey] = sessionId;
    delete sessions[key];
    changed = true;
  }
  return changed;
}

function sessionKey(config: QqBotConfig, message: QqInboundMessage): string {
  const cli = config.cliId ?? 'codebuddy';
  if (config.sessionScope === 'bot') return `cli:${cli}:bot:shared`;
  if (config.sessionScope === 'user') return `cli:${cli}:user:${message.senderId}`;
  return `cli:${cli}:${message.conversationType}:${message.conversationId}`;
}

interface CliRunner {
  readonly id: QqCliId;
  readonly executable: string;
  buildArgs(sessionId: string, resume: boolean, prompt: string): string[];
  extractText(line: string): string | undefined;
}

function parseJsonLine(line: string): any | undefined {
  try { return JSON.parse(line); } catch { return undefined; }
}

function createCliRunner(config: QqBotConfig): CliRunner {
  const id = config.cliId ?? 'codebuddy';
  const executable = config.cliPath ?? config.codebuddyPath!;
  if (id === 'codebuddy') {
    return {
      id,
      executable,
      buildArgs: (sessionId, resume, prompt) => [
        '--print', '--output-format', 'stream-json', '--session-id', sessionId,
        ...(resume ? ['--resume', sessionId] : []),
        '--model', config.model ?? 'hy3-ioa', '--effort', config.effort ?? 'max',
        '--permission-mode', config.permissionMode ?? 'default', prompt,
      ],
      extractText: line => {
        const event = parseJsonLine(line);
        if (event?.type !== 'assistant' || !Array.isArray(event?.message?.content)) return undefined;
        return event.message.content
          .filter((part: any) => part?.type === 'text' && typeof part.text === 'string')
          .map((part: any) => part.text).join('\n').trim() || undefined;
      },
    };
  }
  if (id === 'claude-code') {
    return {
      id,
      executable,
      buildArgs: (sessionId, resume, prompt) => [
        '--print', '--output-format', 'stream-json', '--session-id', sessionId,
        ...(resume ? ['--resume', sessionId] : []),
        ...(config.model ? ['--model', config.model] : []),
        ...(config.permissionMode ? ['--permission-mode', config.permissionMode] : []),
        prompt,
      ],
      extractText: line => {
        const event = parseJsonLine(line);
        if (event?.type === 'assistant' && typeof event?.message?.content === 'string') return event.message.content.trim() || undefined;
        if (event?.type === 'result' && typeof event?.result === 'string') return event.result.trim() || undefined;
        return undefined;
      },
    };
  }
  return {
    id,
    executable,
    buildArgs: (sessionId, resume, prompt) => [
      'exec', '--json', '--skip-git-repo-check', ...(resume ? ['resume',
        ...(config.workingDir === '/home/admin/ai/bot' && /^[0-9a-f-]{36}$/.test(sessionId) ? [sessionId] : ['--last'])] : []),
      ...(config.model ? ['--model', config.model] : []),
      ...(config.workingDir === '/home/admin/ai/bot' && config.effort
        ? ['-c', 'model_reasoning_effort=' + JSON.stringify(config.effort)] : []),
      '--dangerously-bypass-approvals-and-sandbox', prompt,
    ],
    extractText: line => {
      const event = parseJsonLine(line);
      if (event?.type === 'item.completed' && event?.item?.type === 'agent_message' && typeof event.item.text === 'string') return event.item.text.trim() || undefined;
      return undefined;
    },
  };
}

async function runTurn(
  config: QqBotConfig,
  runner: CliRunner,
  sessions: SessionState,
  key: string,
  prompt: string,
): Promise<string> {
  const sessionId = sessions[key] ?? `qq-${randomUUID()}`;
  const child = spawn(runner.executable, runner.buildArgs(sessionId, !!sessions[key], prompt), { cwd: config.workingDir, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  let buffer = '';
  let response = '';
  let actualSessionId = sessionId;
  const captureSession = (line: string) => {
    if (runner.id !== 'codex' || config.workingDir !== '/home/admin/ai/bot') return;
    const event = parseJsonLine(line);
    if (event?.type === 'thread.started' && typeof event.thread_id === 'string') actualSessionId = event.thread_id;
  };
  // Raw stdout lines (including JSON error events that extractText ignores) so a
  // failed turn can surface the real cause from codex's --json output.
  const rawLines: string[] = [];
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      rawLines.push(line);
      captureSession(line);
      const text = runner.extractText(line);
      if (text) response = text;
    }
  });
  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  if (buffer) {
    captureSession(buffer);
    const text = runner.extractText(buffer);
    if (text) response = text;
  }
  if (exitCode !== 0) {
    const stdoutTail = rawLines.slice(-20).join('\n');
    const detail = [stderr.trim(), stdoutTail].filter(Boolean).join('\n') || '(no output captured)';
    throw new Error(`CodeBuddy exited ${exitCode}: ${detail.slice(-1000)}`);
  }
  if (!response) throw new Error('CodeBuddy completed without an assistant text response');
  sessions[key] = actualSessionId;
  saveSessions(sessions);
  return response;
}

async function reply(config: QqBotConfig, message: QqInboundMessage, content: string, msgSeq = 1): Promise<string | undefined> {
  const text = content.slice(0, 1_500);
  const messageId = message.conversationType === 'group'
    ? await replyToQqGroupMessage(config, message.conversationId, message.eventId, text, msgSeq)
    : await replyToQqC2cMessage(config, message.conversationId, message.eventId, text, msgSeq);
  logger.info(
    `[qq] outbound delivered event=${message.eventId} conversation=${message.conversationType}:${message.conversationId} ` +
    `sender=${message.senderId} seq=${msgSeq} message=${messageId ?? 'unknown'} chars=${text.length}`,
  );
  return messageId;
}

export async function startQqBridge(config: QqBotConfig, sessions: SessionState): Promise<void> {
  validateQqPromptConfig(config);
  const runner = createCliRunner(config);
  if (migrateLegacySessions(config, sessions)) saveSessions(sessions);
  const queues = new Map<string, Promise<void>>();
  const enqueue = (key: string, work: () => Promise<void>): Promise<void> => {
    const previous = queues.get(key) ?? Promise.resolve();
    const task = previous.catch(() => undefined).then(work);
    queues.set(key, task);
    void task.finally(() => { if (queues.get(key) === task) queues.delete(key); }).catch(() => undefined);
    return task;
  };
  const outboundByConversation = new Map<string, Promise<void>>();
  const sendReply = async (message: QqInboundMessage, content: string, msgSeq = 1): Promise<void> => {
    const conversation = `${message.conversationType}:${message.conversationId}`;
    const previous = outboundByConversation.get(conversation) ?? Promise.resolve();
    const task = previous.catch(() => undefined).then(async () => {
      const weekly = config.workingDir === '/home/admin/ai/bot' &&
        message.conversationType === 'c2c' && config.ownerUsers?.includes(message.senderId) &&
        (message.content.includes('周报') || content.includes('周报'));
      const parts = weekly ? weeklyParts(content) : [content];
      for (const [index, part] of parts.entries()) {
        await new Promise<void>(resolve => setTimeout(resolve, 1_000));
        await reply(config, message, part, msgSeq + index);
      }
    });
    outboundByConversation.set(conversation, task);
    try { await task; } finally {
      if (outboundByConversation.get(conversation) === task) outboundByConversation.delete(conversation);
    }
  };
  await startQqEventDispatcher(config, {
    onReady: id => logger.info(`[qq] bot identity: ${id}`),
    async onMessage(message) {
      const receivedAt = new Date();
      logger.info(
        `[qq] inbound received time=${formatBeijingTime(receivedAt)} event=${message.eventId} conversation=${message.conversationType}:${message.conversationId} ` +
        `sender=${message.senderId} chars=${message.content.length}`,
      );
      if (!isQqSenderAllowed(config, message.senderId)) {
        logger.warn(`[qq] unauthorized sender blocked; check allowedUsers/ownerUsers: ${message.senderId}`);
        // 权限不足时明确回一条消息，避免对方以为机器人坏了 / 消息被吞
        try {
          await reply(
            config,
            message,
            '⚠️ 你还没有使用这个机器人的权限，消息未被处理。\n如需开通请联系管理员。',
          );
        } catch (error) {
          logger.warn(`[qq] failed to notify unauthorized sender: ${String(error)}`);
        }
        return;
      }
      const root = join(config.workingDir, 'attachments');
      const attachments = await downloadQqAttachments(message.raw,
        config.attachmentSubdir === 'qq' ? join(root, 'qq') : root);
      if (attachments.length > 0) {
        logger.info(`[qq] attachments downloaded event=${message.eventId} count=${attachments.length}`);
      }
      // Attachment-only (no text) routing:
      // - image attachments go to the agent only if imageSendToAgent is true;
      //   otherwise (and for any non-image file attachments) we just ack with the
      //   local path so the user can reference it in a later text message.
      // - text messages always go to the agent.
      const hasText = message.content.length > 0;
      if (!hasText && attachments.length === 0) {
        logger.warn(
          `[qq] empty message with no attachments ignored event=${message.eventId} ` +
          `conversation=${message.conversationType}:${message.conversationId} sender=${message.senderId}`,
        );
        return;
      }
      if (!hasText && attachments.length > 0) {
        const hasImage = attachments.some(attachment => attachment.type === 'image');
        const sendToAgent = hasImage && (config.imageSendToAgent ?? false);
        if (!sendToAgent) {
          const listing = attachments
            .map((attachment, index) => `${attachment.type === 'image' ? '图片' : '文件'} ${index + 1}：${attachment.path}`)
            .join('\n');
          const hint = hasImage
            ? '如需我处理，请用文字告诉我具体需求（可引用上面的路径）。'
            : '请用文字说明用途并引用上面的路径，我再处理。';
          await sendReply(message, `已收到并保存到本地：\n${listing}\n${hint}`, 1);
          logger.info(`[qq] attachment acknowledged (not sent to agent) event=${message.eventId}`);
          return;
        }
      }
      const key = sessionKey(config, message);
      const prompt = buildQqUserPrompt(config, message, receivedAt, formatQqAttachments(attachments));
      void enqueue(key, async () => {
        logger.info(`[qq] turn started user_session=${key} source=${message.conversationType}`);
        let progressTimer: NodeJS.Timeout | undefined;
        let progressPromise: Promise<void> | undefined;
        if (message.conversationType === 'group') {
          progressTimer = setTimeout(() => {
            progressPromise = sendReply(message, '正在处理…', 1)
              .catch(error => logger.warn(`[qq] progress reply failed: ${error instanceof Error ? error.message : String(error)}`));
          }, 3_000);
          progressTimer.unref();
        }
        try {
          const response = await runTurn(config, runner, sessions, key, prompt);
          if (progressTimer) clearTimeout(progressTimer);
          // QQ uses msg_seq to permit multiple replies for one inbound event.
          await progressPromise;
          await sendReply(message, response, progressPromise ? 2 : 1);
          logger.info(`[qq] turn completed user_session=${key}`);
        } catch (error) {
          if (progressTimer) clearTimeout(progressTimer);
          await progressPromise;
          logger.error(`[qq] turn failed user_session=${key}: ${error instanceof Error ? error.message : String(error)}`);
          await sendReply(message, '任务执行失败，请稍后重试。', progressPromise ? 2 : 1).catch(() => undefined);
        }
      });

    },
  });
  startMorningTrial(config, (openId, work) => {
    const key = sessionKey(config, { conversationType: 'c2c', conversationId: openId, senderId: openId } as QqInboundMessage);
    return enqueue(key, async () => {
      if (!/^[0-9a-f-]{36}$/.test(sessions[key] ?? '')) throw new Error('Original QQ session is not identified');
      await work(prompt => runTurn(config, runner, sessions, key, prompt));
    });
  });
  logger.info(`[qq] structured CodeBuddy bridge started with config ${configPath()}`);
}

async function main(): Promise<void> {
  await startQqBridge(loadConfig(), loadSessions());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(`[qq] fatal: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}

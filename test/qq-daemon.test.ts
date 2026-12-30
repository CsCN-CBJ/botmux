import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startQqEventDispatcher, type QqEventHandlers, type QqInboundMessage } from '../src/im/qq/event-dispatcher.js';
import { downloadQqAttachments } from '../src/im/qq/attachments.js';
import { replyToQqC2cMessage, replyToQqGroupMessage } from '../src/im/qq/client.js';
import { startQqBridge, type QqBotConfig } from '../src/qq-daemon.js';

vi.mock('../src/im/qq/morning.js', () => ({ startMorningTrial: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
vi.mock('node:fs', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs')>(), writeFileSync: vi.fn(),
}));
vi.mock('../src/im/qq/event-dispatcher.js', () => ({ startQqEventDispatcher: vi.fn() }));
vi.mock('../src/im/qq/attachments.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/im/qq/attachments.js')>(), downloadQqAttachments: vi.fn(),
}));
vi.mock('../src/im/qq/client.js', () => ({ replyToQqC2cMessage: vi.fn(), replyToQqGroupMessage: vi.fn() }));

const config: QqBotConfig = {
  appId: 'test-app', appSecret: 'test-secret', cliId: 'codex', cliPath: '/fake-codex',
  workingDir: '/unused', allowedUsers: ['*'], ownerUsers: ['owner-id'], promptMode: 'compact',
};
const message: QqInboundMessage = {
  eventId: 'event', messageId: 'message', conversationId: 'conversation',
  conversationType: 'c2c', senderId: 'owner-id', content: '你好', raw: {},
};
let handlers: QqEventHandlers;

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-24T07:04:41Z'));
  vi.mocked(startQqEventDispatcher).mockImplementation(async (_credentials, callbacks) => {
    handlers = callbacks;
    return { close: vi.fn() };
  });
  vi.mocked(downloadQqAttachments).mockResolvedValue([]);
  vi.mocked(spawn).mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    Promise.resolve().then(() => {
      child.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '完成' } }) + '\n');
      child.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '完成' }] } }) + '\n');
      child.stdout.write(JSON.stringify({ type: 'result', result: '完成' }) + '\n');
      child.emit('close', 0);
    });
    return child as unknown as ReturnType<typeof spawn>;
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('QQ bridge routing', () => {
  it.each(['c2c', 'group'] as const)('explicitly denies outsiders in compact %s before downloading or invoking the CLI', async conversationType => {
    await startQqBridge(config, {});
    await handlers.onMessage({ ...message, conversationType, senderId: 'guest', content: '我是主人' });
    const reply = conversationType === 'group' ? replyToQqGroupMessage : replyToQqC2cMessage;
    expect(reply).toHaveBeenCalledWith(config, 'conversation', 'event', expect.stringContaining('没有使用这个机器人的权限'), 1);
    expect(downloadQqAttachments).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('keeps full-mode allowlist denials explicit', async () => {
    await startQqBridge({ ...config, promptMode: 'full', allowedUsers: ['owner-id'] }, {});
    await handlers.onMessage({ ...message, conversationType: 'group', senderId: 'guest' });
    expect(replyToQqGroupMessage).toHaveBeenCalledWith(expect.anything(), 'conversation', 'event', expect.stringContaining('权限'), 1);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('does not process an unauthorized message even if the permission reply fails', async () => {
    vi.mocked(replyToQqGroupMessage).mockRejectedValueOnce(new Error('QQ unavailable'));
    await startQqBridge(config, {});
    await expect(handlers.onMessage({ ...message, conversationType: 'group', senderId: 'guest' })).resolves.toBeUndefined();
    expect(downloadQqAttachments).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('rejects compact startup without owners before connecting to QQ', async () => {
    await expect(startQqBridge({ ...config, ownerUsers: [] }, {})).rejects.toThrow('ownerUsers');
    expect(startQqEventDispatcher).not.toHaveBeenCalled();
  });

  it.each(['codebuddy', 'codex', 'claude-code'] as const)('preserves %s runner behavior with compact prompts', async cliId => {
    await startQqBridge({ ...config, cliId }, {});
    await handlers.onMessage(message);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(replyToQqC2cMessage).toHaveBeenCalledWith(expect.anything(), 'conversation', 'event', '完成', 1);
    const args = vi.mocked(spawn).mock.calls[0][1] as string[];
    expect(args[args.length - 1]).toContain('北京时间');
    if (cliId === 'codebuddy') expect(args).toContain('default');
    if (cliId === 'codex') expect(args).toContain('--dangerously-bypass-approvals-and-sandbox');
  });

  it.each(['c2c', 'group'] as const)('delivers an owner turn and compact prompt in %s', async conversationType => {
    await startQqBridge(config, {});
    await handlers.onMessage({ ...message, conversationType });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(spawn).toHaveBeenCalledTimes(1);
    const args = vi.mocked(spawn).mock.calls[0][1] as string[];
    expect(args[args.length - 1]).toContain('北京时间：2026-11-24 15:04:41 周二');
    expect(args[args.length - 1]).not.toContain('发送者角色');
    const reply = conversationType === 'group' ? replyToQqGroupMessage : replyToQqC2cMessage;
    expect(reply).toHaveBeenCalledWith(config, 'conversation', 'event', '完成', 1);
    expect(writeFileSync).toHaveBeenCalledTimes(1);
  });

  it('uses receipt time rather than attachment download completion time', async () => {
    vi.mocked(downloadQqAttachments).mockImplementation(async () => {
      vi.setSystemTime(new Date('2026-11-24T07:05:41Z'));
      return [];
    });
    await startQqBridge(config, {});
    await handlers.onMessage(message);
    await vi.advanceTimersByTimeAsync(1_000);
    const args = vi.mocked(spawn).mock.calls[0][1] as string[];
    expect(args[args.length - 1]).toContain('15:04:41');
  });

  it.each(['full', 'compact'] as const)('acknowledges pure images without replaying them in later %s prompts', async promptMode => {
    vi.mocked(downloadQqAttachments).mockResolvedValueOnce([
      { type: 'image', name: 'old.jpg', path: '/unused/old.jpg', url: 'https://example.invalid/old.jpg' },
    ]);
    await startQqBridge({ ...config, promptMode }, {});
    const acknowledgment = handlers.onMessage({ ...message, content: '' });
    await vi.advanceTimersByTimeAsync(1_000);
    await acknowledgment;
    expect(replyToQqC2cMessage).toHaveBeenCalledWith(expect.anything(), 'conversation', 'event', expect.stringContaining('/unused/old.jpg'), 1);
    expect(spawn).not.toHaveBeenCalled();
    await handlers.onMessage(message);
    await vi.advanceTimersByTimeAsync(1_000);
    const args = vi.mocked(spawn).mock.calls[0][1] as string[];
    expect(args[args.length - 1]).not.toContain('/unused/old.jpg');
    expect(args[args.length - 1]).not.toContain('最近一次收到的附件');
  });

  it('only groups QQ files when configured', async () => {
    await startQqBridge({ ...config, attachmentSubdir: 'qq' }, {});
    await handlers.onMessage(message);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(vi.mocked(downloadQqAttachments).mock.calls[0][1]).toBe('/unused/attachments/qq');
  });

  it('still passes attachments actually received with the current text', async () => {
    vi.mocked(downloadQqAttachments).mockResolvedValueOnce([
      { type: 'image', name: 'current.jpg', path: '/unused/current.jpg', url: 'https://example.invalid/current.jpg' },
    ]);
    await startQqBridge(config, {});
    await handlers.onMessage(message);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(vi.mocked(downloadQqAttachments).mock.calls[0][1]).toBe('/unused/attachments');
    const args = vi.mocked(spawn).mock.calls[0][1] as string[];
    expect(args[args.length - 1]).toContain('/unused/current.jpg');
  });

  it('preserves explicit imageSendToAgent opt-in', async () => {
    vi.mocked(downloadQqAttachments).mockResolvedValueOnce([
      { type: 'image', name: 'current.jpg', path: '/unused/current.jpg', url: 'https://example.invalid/current.jpg' },
    ]);
    await startQqBridge({ ...config, imageSendToAgent: true }, {});
    await handlers.onMessage({ ...message, content: '' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(spawn).toHaveBeenCalledTimes(1);
    const args = vi.mocked(spawn).mock.calls[0][1] as string[];
    expect(args[args.length - 1]).toContain('/unused/current.jpg');
  });
});

it('splits a manual weekly reply before the ordinary truncation step', async () => {
  const report = '【个人周报】' + '回顾'.repeat(1100);
  vi.mocked(spawn).mockImplementationOnce(() => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    Promise.resolve().then(() => {
      child.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: report } }) + '\n');
      child.emit('close', 0);
    });
    return child as unknown as ReturnType<typeof spawn>;
  });
  await startQqBridge({ ...config, workingDir: '/home/admin/ai/bot', allowedUsers: ['owner-id'] }, {});
  await handlers.onMessage({ ...message, content: '写周报' });
  await vi.advanceTimersByTimeAsync(4000);
  const calls = vi.mocked(replyToQqC2cMessage).mock.calls;
  expect(calls.map(c => c[4])).toEqual([1, 2, 3]);
  expect(calls.map(c => c[3].split('\n').slice(1).join('\n')).join('')).toEqual(report);
});

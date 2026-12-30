import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startMorningTrial } from '../src/im/qq/morning.js';
import { reportContract } from '../src/im/qq/report-contract.js';

const { files, send } = vi.hoisted(() => ({
  files: new Map<string, string>(), send: vi.fn(async () => 'mock'),
}));
vi.mock('../src/im/qq/client.js', () => ({ sendQqPrivateMessage: send }));
vi.mock('../src/utils/logger.js', () => ({logger:{info:vi.fn(),warn:vi.fn()}}));
vi.mock('node:fs', () => ({
  readFileSync(path: string) {
    if (!files.has(path)) throw Object.assign(new Error('missing'), {code:'ENOENT'});
    return files.get(path);
  },
  existsSync: (path: string) => files.has(path),
  writeFileSync: (path: string, value: string) => files.set(path, value),
  renameSync: (from: string, to: string) => files.set(to, files.get(from)!),
  mkdirSync: vi.fn(), unlinkSync: vi.fn(),
}));
const root = '/home/admin/ai/bot';
const config = {workingDir:root, cliId:'codex',sessionScope:'bot',ownerUsers:['mock'],allowedUsers:['mock']} as Parameters<typeof startMorningTrial>[0];
const daily = '【2026-12-21 测试】\n甲乙';
const weekly = '【2026-12-14 至 2026-12-20】\n丙';
const archive = root + '/notes/Inbox/2026-12-14_个人周报.md';
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-21T10:00:00+08:00'));
  files.clear();
  send.mockClear();
  files.set(root+'/workflows/daily.md','首行模板：『【YYYY-MM-DD 测试】』\n必含词：甲、乙');
  files.set(root+'/workflows/weekly.md','首行模板：『【YYYY-MM-DD 至 YYYY-MM-DD】』\n必含词：丙');
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });
it('uses Markdown formats, separate prompts and Monday delivery', async () => {
  const run = vi.fn().mockResolvedValueOnce('SEND').mockResolvedValueOnce(daily).mockResolvedValueOnce(weekly);
  startMorningTrial(config, (_, work) => work(run));
  await vi.advanceTimersByTimeAsync(16000);
  expect(run.mock.calls.map(c=>c[0].match(/workflows\/(\w+)/)[1])).toEqual(['daily','daily','weekly']);
  expect(files.get(archive)).toBe(weekly+'\n');
  expect(send).toHaveBeenCalledTimes(2);
});
it('defers until 13 and skips archived weeks', async () => {
  files.set(archive,'saved');
  const run = vi.fn().mockResolvedValueOnce('WAIT').mockResolvedValueOnce(daily);
  startMorningTrial(config, (_,work)=>work(run));
  await vi.advanceTimersByTimeAsync(16000);
  expect(send).not.toHaveBeenCalled();
  vi.setSystemTime(new Date('2026-12-21T13:00:00+08:00'));
  await vi.advanceTimersByTimeAsync(16000);
  expect(send).toHaveBeenCalledTimes(1);
  expect(files.get(archive)).toBe('saved');
});
it('rejects missing rules, wrong dates and incomplete reports', () => {
  const contract=reportContract(root,'daily','2026-12-21');
  expect(contract.accepts(daily.replace('21','22'))).toBe(false);
  expect(contract.accepts(daily.slice(0,-1))).toBe(false);
  files.set(root+'/workflows/daily.md','invalid');
  expect(()=>reportContract(root,'daily','2026-12-21')).toThrow();
});

const resultFile = root + '/.state/morning/trial-result-2026-12-21.json';
const state = () => JSON.parse(files.get(resultFile)!);
it.each(['network ECONNRESET', 'usage limit', 'HTTP 401 unauthorized'])(
  'retries %s and preserves a successful wake decision', async reason => {
    files.set(archive, 'saved');
    const run = vi.fn().mockResolvedValueOnce('SEND')
      .mockRejectedValueOnce(Error(reason + ' sk-secret')).mockResolvedValueOnce(daily);
    startMorningTrial(config, (_, work) => work(run));
    await vi.advanceTimersByTimeAsync(59000);
    expect(run).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(90000);
    expect(run).toHaveBeenCalledTimes(3);
    expect(run.mock.calls[2][0]).toContain('生成正式日报');
    expect(state().status).toBe('sent');
    expect(files.get(resultFile)).not.toContain('sk-secret');
    expect(send).toHaveBeenCalledTimes(1);
  });
it('caps each slot across restarts, keeps fallback and redacts alerts', async () => {
  const run = vi.fn().mockRejectedValue(Error('quota HTTP 429 token=secret'));
  const boot = () => startMorningTrial(config, (_,work) => work(run));
  boot();
  await vi.advanceTimersByTimeAsync(20000);
  vi.clearAllTimers();
  vi.setSystemTime(new Date('2026-12-21T10:00:20+08:00'));
  boot();
  await vi.advanceTimersByTimeAsync(180000);
  expect(run).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledTimes(1);
  vi.setSystemTime(new Date('2026-12-21T13:00:00+08:00'));
  await vi.advanceTimersByTimeAsync(180000);
  expect(run).toHaveBeenCalledTimes(4);
  expect(send).toHaveBeenCalledTimes(2);
  expect(state().attempts).toEqual({'10:00':2,'13:00':2});
  expect(state().failures[0].reason).toContain('HTTP 429');
  expect(JSON.stringify(send.mock.calls)).not.toContain('secret');
  expect(files.get(resultFile)).not.toContain('secret');
});
it('does not resend a report with uncertain QQ receipt', async () => {
  send.mockRejectedValueOnce(Error('ETIMEDOUT'));
  const run = vi.fn().mockResolvedValueOnce('SEND').mockResolvedValueOnce(daily);
  startMorningTrial(config, (_,work) => work(run));
  await vi.advanceTimersByTimeAsync(180000);
  expect(run).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenLastCalledWith(config,'mock',expect.stringContaining('结果不明'));
  expect(state().status).toBe('sending');
});
it('retries weekly generation without replaying the daily message', async () => {
  const run = vi.fn().mockResolvedValueOnce('SEND').mockResolvedValueOnce(daily)
    .mockRejectedValueOnce(Error('network')).mockResolvedValueOnce(weekly);
  startMorningTrial(config, (_,work) => work(run));
  await vi.advanceTimersByTimeAsync(16000);
  expect(files.get(archive)).toBe(weekly+'\n');
  expect(send).toHaveBeenCalledTimes(2);
  expect(run).toHaveBeenCalledTimes(4);
});
it('limits queue failures and failed alerts', async () => {
  const queue = vi.fn().mockRejectedValue(Error('Original QQ session is not identified'));
  send.mockRejectedValueOnce(Error('network'));
  startMorningTrial(config,queue);
  await vi.advanceTimersByTimeAsync(180000);
  expect(queue).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledTimes(1);
  expect(state().alerts['10:00']).toBe('unconfirmed');
});
it('recovers at 13 after persistent morning failure, without a third morning attempt', async () => {
  files.set(archive, 'saved');
  const run = vi.fn().mockRejectedValueOnce(Error('usage limit'))
    .mockRejectedValueOnce(Error('network')).mockResolvedValueOnce(daily);
  startMorningTrial(config, (_,work) => work(run));
  await vi.advanceTimersByTimeAsync(180000);
  expect(send).toHaveBeenCalledTimes(1);
  vi.setSystemTime(new Date('2026-12-21T13:00:00+08:00'));
  await vi.advanceTimersByTimeAsync(180000);
  expect(run).toHaveBeenCalledTimes(3);
  expect(send).toHaveBeenLastCalledWith(config,'mock',daily);
  expect(state().status).toBe('sent');
});
it('alerts on weekly failure and keeps the daily receipt', async () => {
  const run = vi.fn().mockResolvedValueOnce('SEND').mockResolvedValueOnce(daily)
    .mockRejectedValue(Error('HTTP 503 token=secret'));
  startMorningTrial(config, (_,work) => work(run));
  await vi.advanceTimersByTimeAsync(180000);
  expect(run).toHaveBeenCalledTimes(4);
  expect(send).toHaveBeenLastCalledWith(config,'mock',expect.stringContaining('个人周报'));
  expect(JSON.stringify(send.mock.calls)).not.toContain('secret');
  expect(state().status).toBe('sent');
  expect(files.has(archive)).toBe(false);
});

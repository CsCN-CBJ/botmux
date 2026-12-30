import { describe, expect, it, vi } from 'vitest';
import { deliverWeekly, weeklyParts, type PartStatus } from '../src/im/qq/weekly-parts.js';

vi.mock('node:timers/promises', () => ({ setTimeout: async () => {} }));

describe('QQ weekly delivery', () => {
  it('keeps single messages including the exact limit unchanged', () => {
    for (const text of ['短报', '字'.repeat(1000)]) expect(weeklyParts(text)).toEqual([text]);
  });
  it('counts prefixes and preserves every character, even above ten parts', () => {
    for (const text of ['字'.repeat(1001), '字'.repeat(12000), '👨‍👩‍👧‍👦'.repeat(300)]) {
      const parts = weeklyParts(text);
      const bodies = parts.map((part, i) => {
        const header = `（${i + 1}/${parts.length}）\n`;
        expect(part.startsWith(header)).toBe(true);
        expect(part.length).toBeLessThanOrEqual(1000);
        const body = part.slice(header.length);
        if (text.startsWith('👨')) expect(body.replaceAll('👨‍👩‍👧‍👦', '')).toBe('');
        return body;
      });
      expect(bodies.join('')).toBe(text);
    }
  });
  it('prefers paragraph breaks', () => {
    const head = '甲'.repeat(700) + '\n\n';
    expect(weeklyParts(head + '乙'.repeat(210) + '\n' + '丙'.repeat(300))[0]).toBe('（1/2）\n' + head);
  });
  it('stops at ambiguous delivery without replaying earlier parts', async () => {
    const states: PartStatus[] = [];
    const send = vi.fn().mockResolvedValueOnce('ack').mockRejectedValueOnce(Error('offline'));
    await expect(deliverWeekly('字'.repeat(2400), send, x => states.push(x))).rejects.toThrow('offline');
    expect(states).toEqual([{part: 1, total: 3}, {part: 1, total: 3, messageId: 'ack'}, {part: 2, total: 3}]);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

import { setTimeout as wait } from 'node:timers/promises';

const LIMIT = 1000;
const prefix = (n: number, total: number) => `（${n}/${total}）\n`;

// Count UTF-16 units conservatively, but split only at whole graphemes.
export function weeklyParts(text: string): string[] {
  if (text.length <= LIMIT) return [text];
  const segmenter = new Intl.Segmenter('zh', { granularity: 'grapheme' });
  // Even a one-grapheme part cannot make the count exceed text.length.
  const budget = LIMIT - prefix(text.length, text.length).length;
  const parts: string[] = [];
  let current = '';
  for (const { segment } of segmenter.segment(text)) {
    if (segment.length > budget) throw new Error('Oversized grapheme in weekly report');
    if (current.length + segment.length > budget) {
      let paragraph = 0, line = 0, sentence = 0;
      for (const { segment: token, index } of segmenter.segment(current)) {
        const end = index + token.length;
        if (end < budget * 0.6) continue;
        if (token.endsWith('\n')) {
          if (current[index - 1] === '\n') paragraph = end;
          line = end;
        } else if (/^[。！？；]/u.test(token)) sentence = end;
      }
      const cut = paragraph || line || sentence || current.length;
      const end = current.length - cut + segment.length <= budget ? cut : current.length;
      parts.push(current.slice(0, end));
      current = current.slice(end);
    }
    current += segment;
  }
  if (current) parts.push(current);
  return parts.map((part, i) => prefix(i + 1, parts.length) + part);
}

export type PartStatus = { part: number; total: number; messageId?: string };

export async function deliverWeekly(text: string, send: (part: string) => Promise<string>,
  checkpoint: (state: PartStatus) => void) {
  const parts = weeklyParts(text);
  for (const [index, part] of parts.entries()) {
    if (index) await wait(1000);
    const state = { part: index + 1, total: parts.length };
    checkpoint(state);
    const messageId = await send(part);
    checkpoint({ ...state, messageId });
  }
}

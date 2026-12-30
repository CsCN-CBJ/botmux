import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function reportContract(root: string, kind: 'daily' | 'weekly', ...dates: string[]) {
  const path = 'workflows/' + kind + '.md';
  const rules = readFileSync(join(root, path), 'utf8');
  const template = /^首行模板：『(.+)』$/m.exec(rules)?.[1];
  const words = /^必含词：(.+)$/m.exec(rules)?.[1].split('、').map(s => s.trim());
  if (!template || template.split('YYYY-MM-DD').length !== dates.length + 1 ||
      !words || words.some(s => !s)) throw Error('Invalid report contract: ' + path);
  let i = 0;
  const title = template.replace(/YYYY-MM-DD/g, () => dates[i++]);
  return {
    title,
    accepts: (text: string) => text.split(/\r?\n/, 1)[0] === title && words.every(k => text.includes(k)),
  };
}

export function weeklyPrompt(start: string, end: string) {
  return `[个人周报兜底，${start} 至 ${end}，北京时间] 按 AGENTS.md 和 workflows/weekly.md 只读生成，仅返回正文，不写入或发送。`;
}

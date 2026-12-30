import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { homedir } from 'node:os';

export interface QqAttachment {
  type: 'image' | 'file';
  name: string;
  path: string;
  url: string;
}

const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
const URL_KEYS = new Set(['url', 'file_url', 'image_url', 'download_url', 'fileurl', 'imageurl',
  'voice_url', 'audio_url', 'video_url', 'voiceurl', 'audiourl', 'videourl']);
type Metadata = { name: string; type: string };

function collectUrls(value: unknown, urls: Map<string, Metadata>, depth = 0): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (Array.isArray(value)) {
    for (const item of value) collectUrls(item, urls, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  const item = value as Record<string, unknown>;
  const name = [item.filename, item.file_name, item.fileName, item.name].find(v => typeof v === 'string' && v.trim());
  const type = item.content_type ?? item.contentType ?? item.mime_type;
  for (const [key, child] of Object.entries(value)) {
    if (typeof child === 'string' && URL_KEYS.has(key.toLowerCase()) && /^https?:\/\//i.test(child)) {
      const saved = urls.get(child);
      urls.set(child, {
        name: typeof name === 'string' ? name : saved?.name ?? '',
        type: typeof type === 'string' ? type : saved?.type ?? '',
      });
    } else collectUrls(child, urls, depth + 1);
  }
}

/** 附件按「天」建目录：YYYY-MM-DD（Asia/Shanghai） */
function dayInShanghai(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** 附件文件名用秒级时间：HHMMSS（Asia/Shanghai） */
function clockInShanghai(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '';
  return `${get('hour')}${get('minute')}${get('second')}`;
}

const TYPES: Record<string, string> = {
  'image/jpeg':'jpg', 'image/png':'png', 'image/webp':'webp', 'image/gif':'gif',
  'image/bmp':'bmp', 'image/x-ms-bmp':'bmp', 'image/heic':'heic', 'image/avif':'avif',
  'image/tiff':'tif', 'application/pdf':'pdf', 'application/zip':'zip',
  'application/x-zip-compressed':'zip', 'application/json':'json', 'text/plain':'txt',
  'text/csv':'csv', 'application/x-7z-compressed':'7z', 'application/x-rar':'rar',
  'application/vnd.rar':'rar', 'application/gzip':'gz', 'application/x-tar':'tar',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document':'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation':'pptx',
  'audio/mpeg':'mp3', 'audio/mp4':'m4a', 'audio/x-m4a':'m4a', 'audio/amr':'amr',
  'audio/silk':'silk', 'audio/ogg':'ogg', 'audio/opus':'opus', 'audio/aac':'aac',
  'audio/x-wav':'wav', 'audio/wav':'wav', 'audio/flac':'flac', 'audio/webm':'webm',
  'video/mp4':'mp4', 'video/webm':'webm', 'video/quicktime':'mov', 'video/x-matroska':'mkv',
};
const MEDIA = /^\.(jpg|jpeg|png|webp|gif|bmp|avif|heic|tiff?|mp3|m4a|amr|silk|ogg|opus|aac|wav|flac|mp4|webm|mov|mkv)$/;
const DOCUMENT = /^\.(docx|xlsx|pptx|odt|ods|odp|epub)$/;

function extensionFor(mime: string): string {
  const type = mime.split(';')[0].trim().toLowerCase();
  return Object.hasOwn(TYPES, type) ? '.' + TYPES[type] : '';
}

// Probe only a bounded prefix, never unpack or execute the attachment.
function detect(bytes: Buffer): Promise<string> {
  const header = bytes.toString('latin1', 0, 16);
  if (/^\x02?#!SILK_V3/.test(header)) return Promise.resolve('.silk');
  if (header.startsWith('#!AMR\n')) return Promise.resolve('.amr');
  return new Promise(resolve => {
    const child = execFile('file', ['-b', '--mime-type', '-'], {timeout: 2500, maxBuffer: 4096},
      (error, output) => resolve(error ? '' : extensionFor(output)));
    child.stdin?.on('error', () => {}); // file may close the pipe after finding a signature
    child.stdin?.end(bytes.subarray(0, 65536));
  });
}

function decode(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

function dispositionName(value: string): string {
  const encoded = /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i.exec(value);
  if (encoded) return decode(encoded[1].trim());
  const plain = /(?:^|;)\s*filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(value);
  return (plain?.[1] ?? plain?.[2] ?? '').trim();
}

function suffix(name: string): string {
  const ext = extname(name).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(ext) && ext !== '.bin' ? ext : '';
}

async function identify(url: string, meta: Metadata, headers: Headers, bytes: Buffer) {
  const basename = decode(new URL(url).pathname.split('/').pop() ?? '');
  const original = (meta.name || dispositionName(headers.get('content-disposition') ?? ''))
    .split(/[\\/]/).pop()?.trim() ?? '';
  const hint = suffix(original) || extensionFor(meta.type) ||
    extensionFor(headers.get('content-type') ?? '') || suffix(basename);
  const found = await detect(bytes);
  // A ZIP container alone does not distinguish Office documents. Plain text is also generic.
  const specific = (found === '.zip' && DOCUMENT.test(hint)) ||
    (found === '.txt' && /^\.(md|csv|json|log|xml|txt|silk|amr)$/.test(hint)) ||
    (found === '.ogg' && hint === '.opus');
  const extension = specific ? hint : found || hint || '.bin';
  const source = original || basename;
  const stem = source.replace(/\.[^.]*$/, '').replace(/[^\p{L}\p{N}._-]+/gu, '_')
    .replace(/^[._-]+|[._-]+$/g, '').slice(0, 60);
  const generic = !original && /^(qqdownload\w*|download|img|file|image|voice|audio|video)$/i.test(stem);
  return { extension, stem: generic || MEDIA.test(extension) ? '' : stem };
}

/**
 * 文件名 = 秒级时间 + (原文件名) + 扩展名；同名已存在则递增避让（-1、-2…）。
 * 用 flag 'wx' 把「检测存在」和「创建」合成原子操作，并发下也不会互相覆盖。
 */
async function writeUniqueFile(
  directory: string,
  clock: string,
  stem: string,
  extension: string,
  bytes: Buffer,
): Promise<{ name: string; path: string }> {
  const middle = stem ? `-${stem}` : '';
  for (let n = 0; n < 1_000; n++) {
    const suffix = n === 0 ? '' : `-${n}`;
    const name = `${clock}${middle}${suffix}${extension}`;
    const path = join(directory, name);
    try {
      await writeFile(path, bytes, { mode: 0o600, flag: 'wx' });
      return { name, path };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new Error(`附件同名过多，无法避让：${clock}${middle}${extension}`);
}

export async function downloadQqAttachments(raw: unknown, baseDir?: string): Promise<QqAttachment[]> {
  const urls = new Map<string, Metadata>();
  collectUrls(raw, urls);
  if (urls.size === 0) return [];

  // 目录：<baseDir>/YYYY-MM-DD/ ；文件名：HHMMSS[.ext]，同名递增避让。
  // baseDir 由调用方传入（通常是该机器人的工作目录），不传则回退到旧位置。
  const now = new Date();
  const directory = join(baseDir ?? join(homedir(), '.botmux', 'qq-attachments'), dayInShanghai(now));
  const clock = clockInShanghai(now);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const attachments: QqAttachment[] = [];
  for (const [url, meta] of urls) {
    try {
      const response = await fetch(url);
      if (!response.ok) continue;
      const declared = Number(response.headers.get('content-length') ?? 0);
      if (declared > MAX_ATTACHMENT_BYTES) continue;
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > MAX_ATTACHMENT_BYTES) continue;
      const { extension, stem } = await identify(url, meta, response.headers, bytes);
      const { name, path } = await writeUniqueFile(directory, clock, stem, extension, bytes);
      const isImage = IMAGE_EXTENSIONS.has(extension);
      attachments.push({ type: isImage ? 'image' : 'file', name, path, url });
    } catch {
      // Best-effort attachment download: the text turn still proceeds.
    }
  }
  return attachments;
}

export function formatQqAttachments(attachments: QqAttachment[]): string {
  if (attachments.length === 0) return '';
  return [
    '[QQ 附件（已下载到本地）]',
    ...attachments.map((attachment, index) => `${attachment.type === 'image' ? '图片' : '文件'} ${index + 1}：${attachment.path}（${attachment.name}）`),
    '请按需读取这些本地路径；不要仅凭文件名推断内容。',
  ].join('\n');
}

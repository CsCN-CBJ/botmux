import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { downloadQqAttachments } from '../src/im/qq/attachments.js';

const zip = Buffer.from('504b0506' + '00'.repeat(18), 'hex');
const url = 'https://example.invalid/qqdownloadftnv5?token=hidden';
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'qq-files-'));
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-20T05:08:03Z'));
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await rm(dir, { recursive:true, force:true });
});
async function receive(bytes:Buffer, item:object={url}, headers:Record<string,string>={}) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(bytes),{headers})));
  const [file] = await downloadQqAttachments({attachments:[item]},dir);
  expect(file.path).toBe(join(dir,'2026-12-20',file.name));
  expect(await readFile(file.path)).toEqual(bytes);
  return file;
}
it('recognizes ZIP on QQ download endpoint even with a generic type', async () => {
  expect((await receive(zip,{url},{'content-type':'application/octet-stream'})).name).toBe('130803.zip');
});
it('uses the QQ filename and prevents directory traversal and duplicate writes', async () => {
  const a = {file_name:'../../编码.zip',file_url:url};
  expect((await receive(zip,a)).name).toBe('130803-编码.zip');
  expect((await receive(zip,a)).name).toBe('130803-编码-1.zip');
});
it('prefers file data to misleading name and content type',async()=>{
  const f=await receive(zip,{url:url+'.jpg',filename:'资料.jpg'},{'content-type':'image/jpeg'});
  expect(f.name).toBe('130803-资料.zip');
  expect(f.type).toBe('file');
});
it('preserves a more specific ZIP document name',async()=>{
  expect((await receive(zip,{url,filename:'周报.docx'})).name).toBe('130803-周报.docx');
});
it('decodes the response filename',async()=>{
  expect((await receive(zip,{url},{'content-disposition':"attachment; filename*=UTF-8''%E7%AC%94%E8%AE%B0.zip"})).name).toBe('130803-笔记.zip');
});
it.each(['#!SILK_V3','\x02#!SILK_V3'])('handles SILK voice %s',async header=>{
  expect((await receive(Buffer.from(header),{voice_url:url,filename:'语音.amr'})).name).toBe('130803.silk');
});
it('uses content detection for images and keeps the image route', async()=>{
  const png=Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489','hex');
  expect(await receive(png,{url,filename:'截图.png'})).toMatchObject({name:'130803.png',type:'image'});
});
it('uses header or URL when the format is unknown', async()=>{
  const bytes=Buffer.from([0,1,2,3]);
  expect((await receive(bytes,{url},{'content-type':'audio/mpeg'})).name).toBe('130803.mp3');
  expect((await receive(bytes,{url:'https://example.invalid/report.pdf'})).name).toBe('130803-report.pdf');
  expect((await receive(bytes)).name).toBe('130803.bin');
});
it('filters oversize attachments and deduplicates URLs',async()=>{
  const mock=vi.fn(async()=>new Response(null,{headers:{'content-length':'52428801'}}));
  vi.stubGlobal('fetch',mock);
  expect(await downloadQqAttachments([{url},{file_url:url}],dir)).toEqual([]);
  expect(mock).toHaveBeenCalledTimes(1);
});
it('keeps videos time-only and uses a video URL', async () => {
  const f = await receive(Buffer.from([0,1,2,3]), {video_url:url, filename:'视频.mp4'});
  expect(f.name).toBe('130803.mp4');
  expect(f.type).toBe('file');
});
it('falls back to QQ metadata when file is unavailable', async () => {
  vi.stubEnv('PATH', dir);
  try {
    const f = await receive(zip, {url, filename:'笔记.zip'});
    expect(f.name).toBe('130803-笔记.zip');
  } finally { vi.unstubAllEnvs(); }
});
it('accepts the QQ attachment type when there is no extension', async () => {
  const f = await receive(Buffer.from([0,1,2,3]), {url, content_type:'audio/amr'});
  expect(f.name).toBe('130803.amr');
});

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_MAX_CHARS,
  MAX_FILE_BYTES,
  PURPOSES,
  describeOcrError,
  renderFullResult,
  renderOcr,
  shapeOcrResult,
  sniffExtension,
  uploadName,
} from '../index.js';

const rawResult = () => ({
  id: 'ocr-test-1',
  object: 'ocr.result',
  created: 1762790000,
  purpose: 'text_recognition',
  page_count: 2,
  pages: [
    { index: 0, text: '第一页：发票 A-7391', finish_reason: 'stop' },
    { index: 1, text: '第二页：金额 1,280.50 元', finish_reason: 'length' },
  ],
  usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
});

test('shapeOcrResult keeps every page when the budget is sufficient', () => {
  const value = shapeOcrResult(rawResult(), DEFAULT_MAX_CHARS);
  assert.equal(value.object, 'ocr.result');
  assert.equal(value.page_count, 2);
  assert.equal(value.pages.length, 2);
  assert.equal(value.truncated, false);
  assert.equal(value.pages[0].text, '第一页：发票 A-7391');
  assert.equal(value.pages[1].finish_reason, 'length');
  assert.deepEqual(value.usage, { input_tokens: 100, output_tokens: 50, total_tokens: 150 });
});

test('shapeOcrResult truncates a long page and marks truncated', () => {
  const raw = rawResult();
  raw.pages[0].text = '1234567890';
  const value = shapeOcrResult(raw, 6);
  assert.equal(value.pages.length, 1);
  assert.equal(value.pages[0].text, '123456');
  assert.equal(value.truncated, true);
});

test('shapeOcrResult omits pages after the budget is spent', () => {
  const value = shapeOcrResult(rawResult(), 5);
  assert.equal(value.pages.length, 1);
  assert.equal(value.pages[0].text, '第一页：发');
  assert.equal(value.truncated, true);
});

test('shapeOcrResult never leaves a lone high surrogate at the cut', () => {
  const raw = rawResult();
  raw.pages[0].text = 'ab\uD83D\uDE00cd';
  const value = shapeOcrResult(raw, 3); // 'ab' + high surrogate of the emoji
  assert.equal(value.pages[0].text, 'ab');
  assert.equal(value.truncated, true);
});

test('shapeOcrResult tolerates missing optional fields', () => {
  const value = shapeOcrResult({ pages: [{ text: 'x' }] }, 100);
  assert.equal(value.id, '');
  assert.equal(value.created, 0);
  assert.equal(value.purpose, 'text_recognition');
  assert.equal(value.page_count, 1);
  assert.equal(value.pages[0].index, 0);
  assert.equal(value.pages[0].finish_reason, 'stop');
  assert.deepEqual(value.usage, { input_tokens: 0, output_tokens: 0, total_tokens: 0 });
});

test('renderOcr prints page headings and truncation path', () => {
  const value = shapeOcrResult(rawResult(), 400);
  value.truncated = true;
  value.full_result_path = 'C:/Temp/ocr.txt';
  const [block] = renderOcr({}, value);
  assert.equal(block.type, 'text');
  assert.match(block.text, /page 1 \(index 0\) · finish_reason=stop/);
  assert.match(block.text, /page 2 \(index 1\) · finish_reason=length/);
  assert.match(block.text, /第一页：发票 A-7391/);
  assert.match(block.text, /C:\/Temp\/ocr\.txt/);
});

test('renderFullResult includes every page untouched', () => {
  const text = renderFullResult(rawResult());
  assert.match(text, /=== page 1 \(index 0\) · finish_reason=stop ===/);
  assert.match(text, /第二页：金额 1,280.50 元/);
  assert.match(text, /"total_tokens":150/);
});

test('describeOcrError maps statuses to actionable messages', () => {
  assert.match(describeOcrError(401, { error: { message: 'bad key' } }), /HTTP 401.*bad key.*DEEPSEEK_API_KEY/);
  assert.match(describeOcrError(402, null), /余额不足（HTTP 402）/);
  assert.match(describeOcrError(413, { error: { message: 'file is too large: max 100 MiB' } }), /HTTP 413.*100 MiB/);
  assert.match(describeOcrError(429, null), /15 个识别/);
  assert.match(describeOcrError(503, null), /稍后重试/);
  assert.match(describeOcrError(200, { error: { message: 'OCR did not finish in time' } }), /识别失败.*180 秒/);
  assert.match(describeOcrError(200, { error: { message: 'The file is password-protected' } }), /识别失败.*password-protected/);
  assert.match(describeOcrError(418, null, '<html>teapot</html>'), /HTTP 418.*teapot/);
});

test('sniffExtension recognizes common formats', () => {
  assert.equal(sniffExtension(Buffer.from('%PDF-1.7\n')), '.pdf');
  assert.equal(sniffExtension(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])), '.png');
  assert.equal(sniffExtension(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), '.jpg');
  assert.equal(sniffExtension(Buffer.from('RIFF1234WEBP', 'latin1')), '.webp');
  assert.equal(sniffExtension(Buffer.from('GIF89a', 'latin1')), '.gif');
  assert.equal(sniffExtension(Buffer.from([0x42, 0x4d, 0x00])), '.bmp');
  assert.equal(sniffExtension(Buffer.from([0x49, 0x49, 0x2a, 0x00])), '.tiff');
  assert.equal(sniffExtension(Buffer.from('not a known format', 'latin1')), '');
});

test('uploadName keeps a supported extension and appends one when missing', () => {
  assert.equal(uploadName('C:/x/report.PDF', Buffer.from('%PDF-1.4')), 'report.PDF');
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(uploadName('C:/x/377fbb', png), '377fbb.png');
  assert.equal(uploadName('C:/x/blob.bin', png), 'blob.bin.png');
  assert.throws(() => uploadName('C:/x/blob.bin', Buffer.from('plain text')), /不支持的文件类型/);
});

test('constants match the official limits', () => {
  assert.equal(MAX_FILE_BYTES, 100 * 1024 * 1024);
  assert.deepEqual([...PURPOSES], ['text_recognition', 'rich_layout_recognition']);
});

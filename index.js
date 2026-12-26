/**
 * DeepSeek OCR for DeepSeek Harness.
 *
 * Registers the model-facing `deepseek_ocr` tool on ctx.tools. The tool uploads
 * one local document or image to the official DeepSeek OCR API
 * (`POST /v1/tools/ocr`) and returns the recognized text page by page.
 * Credentials come from the host `ctx.deepseekAuth` service
 * (`DEEPSEEK_API_KEY`), so the plugin never stores or prints a key.
 *
 * @module @jsh-bitsae/dsh-deepseek-ocr
 */

import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';

export const name = '@jsh-bitsae/dsh-deepseek-ocr';
export const inject = ['tools'];

export const OCR_PATH = '/v1/tools/ocr';
export const OCR_CONSUMER = 'dsh-deepseek-ocr';

export const MAX_FILE_BYTES = 100 * 1024 * 1024;
export const DEFAULT_MAX_CHARS = 100_000;
export const MIN_MAX_CHARS = 1_000;
export const MAX_MAX_CHARS = 500_000;
export const REQUEST_TIMEOUT_MS = 210_000;
export const TOOL_TIMEOUT_MS = 240_000;

export const PURPOSES = Object.freeze(['text_recognition', 'rich_layout_recognition']);
export const SUPPORTED_EXTENSIONS = Object.freeze([
  '.pdf', '.doc', '.docx', '.ppt', '.pptx',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tif', '.tiff',
]);
const SUPPORTED_EXTENSION_SET = new Set(SUPPORTED_EXTENSIONS);

/** Short one-line excerpt of raw response text, never used for secrets. */
function snippet(text, max = 300) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * Detect a supported file extension from the leading bytes. Used when the
 * supplied path has no recognizable extension (for example, an attachment
 * stored under an extensionless object hash).
 */
export function sniffExtension(buf) {
  if (!buf || buf.length === 0) return '';
  const head = (n) => buf.subarray(0, Math.min(n, buf.length)).toString('latin1');
  if (head(5) === '%PDF-') return '.pdf';
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.length >= 12 && head(4) === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return '.webp';
  if (buf.length >= 6 && (head(6) === 'GIF87a' || head(6) === 'GIF89a')) return '.gif';
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return '.bmp';
  if (buf.length >= 4 && (
    (buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00)
    || (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a)
  )) return '.tiff';
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05) && (buf[3] === 0x04 || buf[3] === 0x06)) {
    const sample = buf.subarray(0, Math.min(buf.length, 512 * 1024)).toString('latin1');
    if (sample.includes('word/')) return '.docx';
    if (sample.includes('ppt/')) return '.pptx';
  }
  return '';
}

/**
 * The multipart filename sent to the API. A recognizable extension is kept;
 * otherwise one is appended from the file's magic bytes. The API judges the
 * actual format by content, but the upload still needs a filename.
 */
export function uploadName(filePath, buf) {
  const original = basename(String(filePath ?? '')).replace(/[\u0000-\u001f\u007f]/g, '_').trim() || 'upload';
  const ext = extname(original).toLowerCase();
  if (SUPPORTED_EXTENSION_SET.has(ext)) return original;
  const sniffed = sniffExtension(buf);
  if (!sniffed) {
    throw new Error(`不支持的文件类型（${ext || '无扩展名'}）。支持 PDF、DOC/DOCX、PPT/PPTX、PNG/JPEG/WebP/GIF/BMP/TIFF。`);
  }
  return original + sniffed;
}

/** HTTP status and gateway error bodies mapped to actionable Chinese messages. */
export function describeOcrError(status, json, rawText = '') {
  const apiMessage = typeof json?.error?.message === 'string' && json.error.message.trim()
    ? json.error.message.trim()
    : typeof json?.error === 'string' ? json.error.trim() : '';
  const detail = apiMessage ? `：${apiMessage}` : rawText ? `：${snippet(rawText)}` : '';
  switch (status) {
    case 400:
      return `DeepSeek OCR 拒绝了请求（HTTP 400）${detail}。请检查文件能否正常解析、格式是否受支持、purpose 是否有效。`;
    case 401:
      return `DeepSeek OCR 鉴权失败（HTTP 401）${detail}。请确认 DSH 凭据中的 DEEPSEEK_API_KEY 有效。`;
    case 402:
      return `DeepSeek OCR 余额不足（HTTP 402）${detail}。请为 DeepSeek API 账户充值后重试；失败的请求不计费。`;
    case 408:
      return `DeepSeek OCR 上传过慢（HTTP 408）${detail}。上传需在 120 秒内完成且中途停顿不超过 30 秒；可重试或减小文件。`;
    case 413:
      return `DeepSeek OCR 文件过大（HTTP 413）${detail}。文件上限 100 MiB。`;
    case 429:
      return `DeepSeek OCR 并发达到上限（HTTP 429）${detail}。每个账号最多同时进行 15 个识别；稍后重试。`;
    case 500:
      return `DeepSeek OCR 文件上传或提交识别失败（HTTP 500）${detail}。可稍后重试。`;
    case 503:
      return `DeepSeek OCR 服务暂时繁忙（HTTP 503）${detail}。稍后重试。`;
    case 504:
      return `DeepSeek OCR 超时（HTTP 504）${detail}。上传与识别总时限 180 秒；可拆分或缩小文件后重试。`;
    default:
      if (status >= 200 && status < 300) {
        const hint = /did not finish|timed? ?out|timeout/i.test(apiMessage)
          ? '。服务端总时限 180 秒，可缩小或拆分文件后重试'
          : '';
        return `DeepSeek OCR 识别失败${detail}${hint}。`;
      }
      return `DeepSeek OCR 请求失败（HTTP ${status}）${detail}。`;
  }
}

/**
 * Bound the model-visible text to `maxChars` while preserving the API's
 * page shape. `truncated` is set when any page text was cut or a page was
 * omitted because the character budget ran out.
 */
export function shapeOcrResult(raw, maxChars = DEFAULT_MAX_CHARS) {
  const sourcePages = Array.isArray(raw?.pages) ? raw.pages : [];
  const pages = [];
  let budget = maxChars;
  let truncated = false;

  for (let i = 0; i < sourcePages.length; i += 1) {
    if (budget <= 0) {
      truncated = true;
      break;
    }
    const page = sourcePages[i] ?? {};
    const fullText = typeof page.text === 'string' ? page.text : '';
    let text = fullText;
    if (text.length > budget) {
      text = text.slice(0, budget);
      // Do not leave a lone high surrogate at the cut point.
      if (text.length > 0) {
        const last = text.charCodeAt(text.length - 1);
        if (last >= 0xd800 && last <= 0xdbff) text = text.slice(0, -1);
      }
      truncated = true;
    }
    budget -= text.length;
    pages.push({
      index: Number.isInteger(page.index) ? page.index : i,
      text,
      finish_reason: page.finish_reason === 'length' ? 'length' : 'stop',
    });
    if (truncated) break;
  }

  const usage = raw?.usage ?? {};
  return {
    id: typeof raw?.id === 'string' ? raw.id : '',
    object: 'ocr.result',
    created: Number.isFinite(raw?.created) ? raw.created : 0,
    purpose: PURPOSES.includes(raw?.purpose) ? raw.purpose : 'text_recognition',
    page_count: Number.isInteger(raw?.page_count) && raw.page_count >= 0 ? raw.page_count : sourcePages.length,
    pages,
    usage: {
      input_tokens: Number.isFinite(usage.input_tokens) ? usage.input_tokens : 0,
      output_tokens: Number.isFinite(usage.output_tokens) ? usage.output_tokens : 0,
      total_tokens: Number.isFinite(usage.total_tokens) ? usage.total_tokens : 0,
    },
    truncated,
  };
}

/** Page-by-page model-facing rendering of the bounded result. */
export function renderOcr(_args, value) {
  const lines = [
    `DeepSeek OCR · ${value.purpose} · ${value.page_count} page(s) · id ${value.id}`,
  ];
  if (value.truncated) {
    lines.push(value.full_result_path
      ? `[truncated] 工具输出已截断；完整识别结果保存在 ${value.full_result_path}，可用 read 工具读取。`
      : '[truncated] 工具输出已截断；完整识别结果未能写入本地文件。');
  }
  for (const page of value.pages) {
    lines.push('');
    lines.push(`=== page ${page.index + 1} (index ${page.index}) · finish_reason=${page.finish_reason} ===`);
    lines.push(page.text);
  }
  return [{ type: 'text', text: lines.join('\n') }];
}

/** Complete plain-text copy written only when the visible output is truncated. */
export function renderFullResult(raw) {
  const lines = [
    'DeepSeek OCR full result',
    `id: ${raw?.id ?? ''}`,
    `purpose: ${raw?.purpose ?? ''}`,
    `page_count: ${raw?.page_count ?? ''}`,
    `created: ${raw?.created ?? ''}`,
    `usage: ${JSON.stringify(raw?.usage ?? {})}`,
  ];
  for (const page of Array.isArray(raw?.pages) ? raw.pages : []) {
    lines.push('');
    lines.push(`=== page ${Number(page?.index) + 1} (index ${page?.index}) · finish_reason=${page?.finish_reason} ===`);
    lines.push(String(page?.text ?? ''));
  }
  return lines.join('\n');
}

/** Persist the complete text in a per-user temp directory; returns the path. */
export async function saveFullText(raw) {
  const dir = join(tmpdir(), 'dsh-deepseek-ocr');
  await mkdir(dir, { recursive: true });
  const safeId = String(raw?.id ?? 'ocr').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'ocr';
  const file = join(dir, `${safeId}-${Date.now()}.txt`);
  await writeFile(file, renderFullResult(raw), { encoding: 'utf8' });
  return file;
}

function parseArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('参数必须是对象，至少包含 file_path。');
  }
  if (typeof args.file_path !== 'string' || !args.file_path.trim()) {
    throw new Error('file_path 必须是非空字符串。');
  }
  const purpose = args.purpose === undefined ? 'text_recognition' : args.purpose;
  if (!PURPOSES.includes(purpose)) {
    throw new Error('purpose 只能是 text_recognition 或 rich_layout_recognition。');
  }
  const maxChars = args.max_chars === undefined ? DEFAULT_MAX_CHARS : args.max_chars;
  if (!Number.isInteger(maxChars) || maxChars < MIN_MAX_CHARS || maxChars > MAX_MAX_CHARS) {
    throw new Error(`max_chars 必须是 ${MIN_MAX_CHARS}–${MAX_MAX_CHARS} 的整数。`);
  }
  return { filePath: args.file_path.trim(), purpose, maxChars };
}

function sessionBase(exec) {
  try {
    const cwd = exec?.agent?.session?.header?.cwd;
    if (typeof cwd === 'string' && cwd.trim()) return cwd;
  } catch { /* fall back to the host working directory */ }
  return process.cwd();
}

export const PARAMETERS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['file_path'],
  properties: {
    file_path: {
      type: 'string',
      description: '本地文件路径（推荐绝对路径；相对路径按当前会话工作目录解析）。支持 PDF、Word（DOC/DOCX）、PowerPoint（PPT/PPTX）、PNG、JPEG、WebP、GIF、BMP、TIFF。文件上限 100 MiB、1000 页。',
    },
    purpose: {
      type: 'string',
      enum: [...PURPOSES],
      default: 'text_recognition',
      description: 'text_recognition（默认）：不含图片的 Word/PowerPoint 直接提取文字，其他文件逐页识别；rich_layout_recognition：所有文件都逐页识别，并保留模型原始输出中的版面标记（<｜ref｜>、<｜box｜> 等）。',
    },
    max_chars: {
      type: 'integer',
      default: DEFAULT_MAX_CHARS,
      minimum: MIN_MAX_CHARS,
      maximum: MAX_MAX_CHARS,
      description: '返回给模型的 OCR 文本总字符上限（1000–500000，默认 100000）。超出部分被截断，完整结果另存为本地文本文件并在 full_result_path 返回。',
    },
  },
};

export const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'object', 'created', 'purpose', 'page_count', 'pages', 'usage', 'truncated'],
  properties: {
    id: { type: 'string' },
    object: { type: 'string' },
    created: { type: 'number' },
    purpose: { type: 'string', enum: [...PURPOSES] },
    page_count: { type: 'integer' },
    pages: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['index', 'text', 'finish_reason'],
        properties: {
          index: { type: 'integer' },
          text: { type: 'string' },
          finish_reason: { type: 'string', enum: ['stop', 'length'] },
        },
      },
    },
    usage: {
      type: 'object',
      additionalProperties: false,
      required: ['input_tokens', 'output_tokens', 'total_tokens'],
      properties: {
        input_tokens: { type: 'number' },
        output_tokens: { type: 'number' },
        total_tokens: { type: 'number' },
      },
    },
    truncated: { type: 'boolean' },
    full_result_path: { type: 'string' },
  },
};

/** Build the cordis tool definition around the host context. */
export function createTool(ctx) {
  return {
    name: 'deepseek_ocr',
    description: '用 DeepSeek 官方 OCR API 识别本地文件中的文字，按页返回。支持 PDF、Word（DOC/DOCX）、PowerPoint（PPT/PPTX）以及 PNG/JPEG/WebP/GIF/BMP/TIFF 图片；适合整页扫描件、票据、截图和带版面的文档。文件会上传到 DeepSeek API 并按成功识别的页数计费（每 1000 页 1.5 元，失败或超时不计费），不会存入 Files API。逐页输出可能带 <｜ref｜>、<｜box｜> 等版面标记；finish_reason=length 表示该页输出达到上限、文本不完整。长输出会被截断并另存完整文本文件。',
    parameters: PARAMETERS_SCHEMA,
    output: {
      schema: OUTPUT_SCHEMA,
      render: renderOcr,
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    async execute(args, exec) {
      const parsed = parseArgs(args);
      const abs = isAbsolute(parsed.filePath) ? parsed.filePath : resolve(sessionBase(exec), parsed.filePath);

      let info;
      try {
        info = await stat(abs);
      } catch (error) {
        const reason = error?.code === 'ENOENT' ? '文件不存在' : (error?.message ?? String(error));
        throw new Error(`无法访问文件 ${abs}：${reason}`);
      }
      if (!info.isFile()) throw new Error(`不是普通文件：${abs}`);
      if (info.size === 0) throw new Error(`文件为空：${abs}`);
      if (info.size > MAX_FILE_BYTES) {
        throw new Error(`文件 ${info.size} 字节，超过 DeepSeek OCR 的 100 MiB 上限。`);
      }

      let buf;
      try {
        buf = await readFile(abs);
      } catch (error) {
        throw new Error(`读取文件失败 ${abs}：${error?.message ?? error}`);
      }
      const filename = uploadName(abs, buf);

      const auth = typeof ctx.get === 'function' ? ctx.get('deepseekAuth') : ctx.deepseekAuth;
      if (!auth || typeof auth.authorize !== 'function') {
        throw new Error('宿主没有提供 deepseekAuth 服务。需要 DSH 0.3.0+，并在 DSH 凭据中配置 DEEPSEEK_API_KEY。');
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('OCR request timeout')), REQUEST_TIMEOUT_MS);
      const signal = exec?.signal ? AbortSignal.any([exec.signal, controller.signal]) : controller.signal;
      try {
        let authorization;
        try {
          authorization = await auth.authorize({
            consumer: OCR_CONSUMER,
            accepts: ['api-key'],
            billing: 'api-key',
            destination: { path: OCR_PATH },
          }, signal);
        } catch (error) {
          if (exec?.signal?.aborted) throw new Error('OCR 请求已取消。');
          throw new Error(`读取 DeepSeek API 凭据失败：${error?.message ?? error}`);
        }
        if (!authorization) {
          throw new Error('没有可用的 DeepSeek API Key。请在 DSH 凭据中设置 DEEPSEEK_API_KEY（在 platform.deepseek.com 创建）后重试。');
        }

        const form = new FormData();
        form.append('purpose', parsed.purpose);
        form.append('file', new Blob([buf], { type: 'application/octet-stream' }), filename);

        let res;
        let rawText;
        try {
          res = await fetch(authorization.endpoint, {
            method: 'POST',
            headers: { ...authorization.headers, accept: 'application/json' },
            body: form,
            signal,
          });
          rawText = await res.text();
        } catch (error) {
          if (exec?.signal?.aborted) {
            throw new Error('OCR 请求已取消。注意：文件若已上传并开始识别，DeepSeek 服务端可能仍会继续完成并按成功页数计费。');
          }
          if (controller.signal.aborted) {
            throw new Error('OCR 请求超时（210 秒）。DeepSeek 服务端总时限为 180 秒；可稍后重试或拆分、缩小文件。');
          }
          throw new Error(`无法连接 DeepSeek OCR 服务：${error?.cause?.message ?? error?.message ?? error}`);
        }

        let json = null;
        try {
          json = rawText.trim() ? JSON.parse(rawText.trim()) : null;
        } catch { /* handled below as an unprocessable response */ }
        if (!res.ok || (json && typeof json === 'object' && json.error)) {
          throw new Error(describeOcrError(res.status, json, rawText));
        }
        if (!json || typeof json !== 'object' || !Array.isArray(json.pages)) {
          throw new Error(`DeepSeek OCR 返回了无法解析的响应：${snippet(rawText) || '空响应'}`);
        }

        const value = shapeOcrResult(json, parsed.maxChars);
        if (value.truncated) {
          try {
            value.full_result_path = await saveFullText(json);
          } catch { /* the bounded pages still remain usable */ }
        }
        return value;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** Cordis entry point. */
export function apply(ctx) {
  ctx.tools.register(createTool(ctx));
}

export default { name, inject, apply };

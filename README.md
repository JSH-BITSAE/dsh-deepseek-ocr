# dsh-deepseek-ocr

> 非官方项目，由社区成员独立开发和维护，与 DeepSeek 官方无关。

DeepSeek Harness 的 DeepSeek OCR 插件：把官方 `POST https://api.deepseek.com/v1/tools/ocr` 包装为模型可调用的 `deepseek_ocr` 工具，按页识别文档与图片中的文字。

## 功能

- 支持 PDF、Word（DOC、DOCX）、PowerPoint（PPT、PPTX），以及 PNG、JPEG、WebP、GIF、BMP、TIFF 图片。
- 两种用途：`text_recognition`（默认）与 `rich_layout_recognition`。
- 按页返回 `index`、`text`、`finish_reason`，并附带请求 ID 与 Token 用量（仅供参考，不用于计费）。
- `max_chars` 控制返回给模型的文本量（默认 100000，范围 1000–500000）；超出时截断给模型的文本，并把完整结果写入系统临时目录的 `dsh-deepseek-ocr` 文本文件，通过 `full_result_path` 返回路径。
- 传入路径没有受支持的扩展名时，按文件头补全上传文件名（适用于无扩展名的附件对象路径）。
- 官方返回 400/401/402/408/413/429/500/503/504，或 HTTP 200 但响应体含 `error` 时，映射为中文处理建议，不泄露凭据。

## 文件

| 文件 | 说明 |
| --- | --- |
| `index.js` | Host 插件：`deepseek_ocr` 工具定义、参数校验、上传与结果整形 |
| `cordis.patch.yml` | bundle 的宿主行，插入 `deepseek-ocr` |
| `test/ocr.test.mjs` | 纯函数单测（截断、错误映射、扩展名嗅探、渲染） |
| `README.md` | 使用说明 |
| `LICENSE` | MIT |

## 环境要求

- DSH 0.3.0 或更新（需要宿主 `ctx.deepseekAuth` 服务）。
- DSH 凭据中配置有效的 `DEEPSEEK_API_KEY`；插件不保存、不打印 Key，只以 `Authorization: Bearer` 发往 `/v1/tools/ocr`。
- Node.js 22 或更新（由 DSH 宿主提供）。

## 安装

从 GitHub 安装，并作为 bundle 启用：

```bash
dsh plugin --profile web add "github:JSH-BITSAE/dsh-deepseek-ocr"
```

本地开发使用 `link:` 安装：

```bash
dsh plugin --profile web add "link:/absolute/path/to/dsh-deepseek-ocr"
```

插件由自身 bundle 的 `cordis.patch.yml` 插入 `deepseek-ocr` 行；不需要手工往 profile 的 `cordis.patch.yml` 写 `insert` 行，否则插件页开关会显示关闭而插件仍在运行。

停用：在「插件」页关闭该 bundle，或在 profile 的 `cordis.patch.yml` 写：

```yaml
- id: deepseek-ocr
  disabled: true
```

## 使用

模型可调用的工具名为 `deepseek_ocr`。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `file_path` | string | 是 | 本地文件路径。推荐绝对路径；相对路径按当前会话工作目录解析。 |
| `purpose` | string | 否 | `text_recognition`（默认）或 `rich_layout_recognition`。 |
| `max_chars` | integer | 否 | 返回给模型的文本总字符上限，1000–500000，默认 100000。 |

`purpose` 语义：

- `text_recognition`：不含图片的 Word、PowerPoint 直接提取文字；其他文件逐页识别。
- `rich_layout_recognition`：所有文件都逐页识别，逐页文本保留模型原始输出中的 `<｜ref｜>`、`<｜box｜>` 等版式标记与坐标。

### 返回示例

```text
DeepSeek OCR · text_recognition · 2 page(s) · id ocr-...

=== page 1 (index 0) · finish_reason=stop ===
第一页文本

=== page 2 (index 1) · finish_reason=length ===
第二页文本（截断）
```

- `index` 从 0 开始；渲染标题显示从 1 开始的页码。
- `finish_reason=length` 表示该页模型输出达到上限，文本不完整。
- 工具输出被截断时会附 `[truncated]` 提示与完整结果文件路径；该文件位于系统临时目录的 `dsh-deepseek-ocr` 子目录，可用 `read` 工具读取。
- 原始页面文本不做清理；逐页识别的结果可能包含版面标记与坐标。

## 计费与限制（官方规则）

- 计费：按识别成功的页数，每 1,000 页 1.5 元；失败或超时不计费。客户端断开不会取消已开始的识别，完成的照常计费。
- 文件大小：100 MiB；页数上限 1,000 页。
- 上传：120 秒内完成，中途停顿不超过 30 秒。
- 总时长：从开始上传算起 180 秒。
- 限速：每账号最多同时进行 15 个识别。
- 文件不会存入 Files API，也不会交给对话模型；文件内容会发送到 DeepSeek API。
- 正式规则以官方文档为准：<https://api-docs.deepseek.com/zh-cn/guides/ocr>

## 错误处理

- 400：表单、purpose 不合法，或文件无法处理——检查文件能否解析、格式与 purpose。
- 401：DeepSeek OCR 鉴权失败——检查 DSH 凭据中的 `DEEPSEEK_API_KEY`。
- 402：余额不足——为 DeepSeek API 账户充值后重试；失败请求不计费。
- 408：上传过慢——重试或减小文件。
- 413：文件超过 100 MiB。
- 429：同时进行的识别超过 15 个——稍后重试。
- 500 / 503 / 504：上传失败、服务繁忙或超时——稍后重试或拆分、缩小文件。
- HTTP 200 且响应体含 `error`：展示官方 `error.message`，必要时附超时提示。

## 已知限制

- 返回的是模型原始输出，不做清理；`rich_layout_recognition` 的 `<｜ref｜>`、`<｜box｜>` 标记与坐标需要调用方自行解析。
- 上传与识别总时限 180 秒；大文件或慢网络可能超时。
- 这是一个云端 OCR 工具：文件会发送到 DeepSeek API，不适用于不允许外发的数据。
- 只使用 DSH 凭据中的 API Key 鉴权，不支持 DeepSeek 账号登录态。

## 测试

```bash
node --test test/*.test.mjs
```

测试覆盖结果截断与页结构、错误映射、文件名扩展名嗅探与渲染输出；不访问网络。

## 许可

MIT

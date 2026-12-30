# NEWAPI Q4 — Gemini 音频计费长度近似（实施 + 计费矩阵测试）

- 分支：`migration/q4-gemini-audio-billing-20261203`（仅分支，禁写主头）
- 开工 UTC：2026-12-03T03:56Z
- 实测主头（ls-remote 一次判定，rc=0）：`migration/colab-20261126` = `0066b1071d61234cd634dc70aef58dce008ebfbd`
- Gate0：PASS（自备 credential.helper store → /work/credstage/.git-credentials，凭据不落盘不进报告）
- 取数：`--depth=1 --filter=tree:0` fetch 单 sha + sparse-checkout `/*` 除 node_modules；独占目录 `/work/newapi/r1150-q4`（worktree）
- package.json `test:unit` 链行本刀**不改**，仅在报告登记待入链清单（链行串行纪律）

## 状态
段4 完成（DONE）— 全量回归与入链见 `reports/newapi-q4-audio-billing-relay-20261203.md`

## 段1 上游对照（QuantumNous/new-api @ `185e1e51a0110b09098f466cebbdf4633cea2855`，tag `relaykit/v0.3.8`，tree:0 + sparse 取 relay/service/common/model/dto/relaykit）

上游 sha 说明：任务给的基线 `185e1e5` 上游仓库无同名分支，`ls-remote` 命中 tag `relaykit/v0.3.8` = `185e1e51a011…`，按该 sha 对照（报告中如实登记）。

| 上游证据 | 行为 | 本地差距 | 采用/不采用 |
|---|---|---|---|
| `relay/channel/gemini/relay-gemini.go:148-158` `buildUsageFromGeminiResponse` | 有 `usageMetadata` 走元数据；无则 `ResponseText2Usage(输出文本)` | 本地 `src/gemini.js:522` 同构（`usageFromGeminiResponse`）；但纯音频输出文本为空 → completion=0 → 计费 0 | 采用（同构保留） |
| `relay/channel/gemini/relay-gemini.go:47-72` `patchGeminiZeroCompletionUsage`（注释 43-46） | usageMetadata 可计费但 completion=0 且确有输出时，用本地证据补 completion；`imageCount*1400`（:57） | 本地无该补丁 | **采用钩子**（`withGeminiEstimatedCompletion`），补齐"零 completion 但已交付音频"的漏计 |
| `relay/channel/gemini/relay-gemini.go:160-170` `geminiResponseInlineImageCount` + `:57` `imageCount * 1400` | 每个 `inlineData` part（**含音频**）一律 1400 token | 本地 0 token；但平坦 1400 ≈ 56 s 音频：3 s 片段按 1 min 计、5 min 音频按 3 s 计 → 长度不单调 | **不采用平坦值**（音频路径）；理由：与 Q4"长度单调近似"目标冲突，且大偏差双向错误。1400 仅保留为图像口径（本刀不改图像） |
| `relay/channel/openai/audio.go:82-110` | PCM 时长 = bytes/(24000*2*1)；token = `ceil(duration)/60*1000`；解析失败回退 `ceil(sizeInKB)` (:100-103) | 本地 `src/audio.js` 只按输入文本计价，Gemini 音频输出无长度估算 | **采用结构**：字节→时长→token + ceil 取整 + KB 兜底；速率改用 Gemini 官方口径（见下） |
| `common/audio.go:20-52` `GetAudioDuration` | mp3/wav/flac/ogg/m4a 等容器解析（依赖纯 Go 解码库） | Worker 边界无法带解码器；且 Gemini TTS 主输出是 `audio/L16;codec=pcm` | 采用 WAV 头（轻量、纯字节解析）；mp3/aac 等**不做伪解码**，走 KB 兜底 |
| `relaykit/dto/billing_usage.go:124-158` `NewEstimatedGeminiChatBillingUsage` | 估计值回填到 Gemini 方言 BillingUsage（含 AUDIO modality 明细） | 本地无 BillingUsage 概念，计费走 `computeQuota(completion*ratio*completion_ratio)`；在 `completion_tokens_details.audio_tokens` 保留可观测明细 | 采用语义、不搬结构（本地无方言层） |
| `relaykit/dto/billing_usage.go:425-437` `HasGeminiUsageMetadataTokens` | 全零元数据视为"无 usage" | 本地 `src/gemini.js:457 hasGeminiUsage` 同构 | 采用（已有） |
| 上游 `relay/channel/gemini/constant.go:13` | 模型清单含 `gemini-2.5-{flash,pro}-preview-tts` | 本地 `src/catalog.js` **无** TTS 模型条目 → 未配置 `ModelRatio` 时该模型是 unknown（404/由渠道 wildcard 兜底） | 本刀**不改目录**（属定价目录工作，非长度近似）；测试用 `cfg.maps` 注入官方价做矩阵，报告列为待决项 |

时长→token 速率依据：Google Gemini API 定价页 `https://ai.google.dev/gemini-api/docs/pricing`（2026-12-03 UTC 实测抓取）原文 "Audio tokens correspond to 25 tokens per second of audio"；同页 Standard 档 `gemini-2.5-flash-preview-tts` 输入 $0.50 / 音频输出 $10.00 每 1M token，`gemini-2.5-pro-preview-tts` $1.00 / $20.00。故 `GEMINI_AUDIO_TOKENS_PER_SECOND = 25`，矩阵用 completion_ratio=20 复现官方音频价。

结论：**复用**上游"零 completion 补丁 + PCM 字节→时长 + KB 兜底"三件套；**替换**其平坦 1400（音频路径）为长度单调近似；不新造解码器、不改定价目录。

## 段2 实施（改动面：3 文件新增/改 + 1 测试新增）

1. **新增 `src/gemini_audio.js`（192 行，纯函数，无 fetch/D1）**
   - `parseGeminiAudioMime`：解析 `audio/L16;codec=pcm;rate=…;bits=…;channels=…`（默认 24 kHz/16-bit/mono，非法 rate 回落默认）；识别 `audio/wav`；`audio/mpeg|mp3|aac|ogg|flac` → `unknown`（不臆造码率）。
   - `base64ByteLength`：不做 base64 解码，按长度/填充算字节数（避免大 inlineData 进内存）。
   - `parseWavHeader`：只解 128 字节前缀，走 `RIFF/WAVE` chunk，读 `fmt `（channels/rate/bits/byteRate）与 `data`；`data` 声明 0/0xFFFFFFFF 时用实际字节数。
   - `geminiAudioDuration` / `geminiAudioPartTokens` / `geminiAudioTokensForBytes` / `geminiAudioCompletionTokens`：时长已知 → `ceil(seconds × 25)`；时长不可得 → `ceil(bytes/1000)`（上游 `audio.go:100` 规则）；空负载但声明音频 → 1 token（最小可计费）；非音频 MIME → 0（不做猜测）；单 part 与总量双重上限 `1 h → 90000 token`。
   - 单调性由构造保证：两条分支都是 bytes 的非减函数、ceil 向上取整、下限 1、上限截断。
2. **`src/gemini.js`**
   - `usageFromGeminiResponse`（:522→:525-553）：先算音频估计 `audioTokens`；有 usageMetadata → 经 `withGeminiEstimatedCompletion` 补零 completion；无 usageMetadata → completion = 文本估计 + 音频估计，并在 `completion_tokens_details.audio_tokens` 留明细。
   - 新增 `withGeminiEstimatedCompletion`（:551-581）：镜像上游 `patchGeminiZeroCompletionUsage`，只在 completion=0 时补，provider 已报 completion 时**不重复计**；同步 `total_tokens`。
   - `passthroughGeminiStream`（:664-703）：按 MIME 累加音频字节，**流结束一次性**用累计字节算 token（避免逐帧 ceil 放大），finalize 增加 `audioTokens`。
3. **`src/index.js`**（:8053-8065 + import :278）：SSE 结算回调改用 `withGeminiEstimatedCompletion`（文本 + `audioTokens`），覆盖"usageMetadata 只有 prompt / 流被截断"的音频流。
4. **新增 `tests/test_q4_gemini_audio_billing.mjs`**（33 断言组）。

未改：`package.json`（链行纪律）、`src/catalog.js`（定价目录另议）、图像/视频 inlineData 口径、跨协议 `convertStream` 回退（转换后回复非 Gemini 方言，无 inlineData）。

## 段3 计费矩阵测试

`node tests/test_q4_gemini_audio_billing.mjs` → **33 passed, 0 failed**（实测见段4记录）。

矩阵维度：
- 时长档：0 s（空负载）/1 sample/0.01 s/0.05 s/0.5 s/1 s/2.5 s/10 s/超 1 h 截断档；
- 模型档：`gemini-2.5-flash-preview-tts`（$0.50/$10.00 per 1M）与 `gemini-2.5-pro-preview-tts`（$1.00/$20.00 per 1M），经 `computeQuota` 走真实结算函数；
- 边界：ceil 方向（0.05 s→2、2.5 s→63）、24 kHz/48 kHz stereo/24-bit/8-bit 参数、WAV 头（含 0xFFFFFFFF 流式长度）、非 RIFF→KB 兜底、未知子类型、非音频 MIME=0、缺 mimeType=0、多 part/多 candidate 汇总、单 part 与总量上限、provider 已报 completion 不重复计、图像 inlineData 维持 0、groupRatio 0.5/1/2 单调、流式分片累计（2×0.5 s → 25 token 而非 2×13）。

### 入链清单（本刀**不改** `package.json`，按链行串行纪律登记）
```
node tests/test_q4_gemini_audio_billing.mjs
```
建议插入位置：`test_model_pricing.mjs` 之后、`test_audio.mjs` 之前的音频相关段（或紧随 `test_gemini.mjs`）。合入顺序：Q1/Q5 之后串行插链。

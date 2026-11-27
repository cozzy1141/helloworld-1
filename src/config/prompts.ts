// 版本化提示词的唯一运行时入口。
//
// 文本在编译期通过 Vite `?raw` 内联进产物——运行时不 fetch、不读盘、
// 不依赖网络。prompts/*.md 是对 `public/assets/index-6b43af336f.js` 的逐字抽取，
// 由 `scripts/prompt_extract.mjs check` 保证一致（见 prompts/README.md）。
//
// 命名与 bundle 符号对应：
//   SYSTEM_PROMPT            <- Ug（静态系统基座）
//   COMPACTION_SUMMARY_PROMPT<- __piV49BranchPrompt（压缩/分支摘要指令）
//   TOOL_CALL_FORMAT         <- dg（文本工具调用协议模板）
//
// 注意：本文件只暴露文本与来源元数据，不在这里拼装消息或做插值。
// 消息组装（system 段落拼接、对话包装、工具清单插值）属于后续实现组，
// 必须按 src/contracts/ 的接口消费这些常量。

import systemPromptRaw from "../../prompts/system.md?raw";
import compactionSummaryRaw from "../../prompts/compaction-summary.md?raw";
import toolCallFormatRaw from "../../prompts/tool-call-format.md?raw";

export const SYSTEM_PROMPT: string = systemPromptRaw;

export const COMPACTION_SUMMARY_PROMPT: string = compactionSummaryRaw;

export const TOOL_CALL_FORMAT: string = toolCallFormatRaw;

/**
 * 提示词来源固定信息。任何一次提示词更新都必须同步更新这里的 sha256，
 * 并在 PR 描述里附 `node scripts/prompt_extract.mjs check` 的输出。
 * 完整清单见 prompts/_prompt-manifest.json。
 */
export const PROMPT_PROVENANCE = {
  bundle: "public/assets/index-6b43af336f.js",
  bundleBytes: 953863,
  system: {
    symbol: "Ug",
    bundleOffset: 590124,
    sha256: "b5e08f9585a1bc557ed3c1a28e36fb4d008ad149b2366accfd70a4d8f6dadefa",
  },
  compactionSummary: {
    symbol: "__piV49BranchPrompt",
    bundleOffset: 841255,
    sha256: "76cf34f4204cc5465282460c9a3099301d9c8c0a672eda0e9d48ee7af422cec1",
  },
  toolCallFormat: {
    symbol: "dg",
    bundleOffset: 493973,
    sha256: "d46eeec186bb6e6f1c3c87dd95b2502cbc23f32da0acd7695ad693a5fadef98f",
  },
} as const;
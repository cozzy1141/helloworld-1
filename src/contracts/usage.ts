/**
 * Contract: Usage
 * -----------------------------------------------------------------------------
 * 接口契约（冻结）。后续四组实现只准按本接口**消费**，不得修改字段/签名。
 *
 * 计量口径（仓库既有 usage ledger 约定）：
 *   - input       : 计费输入 token（不含命中缓存的只读部分时由实现决定，见下）
 *   - output      : 输出 token
 *   - cacheRead   : 命中缓存读取的 token
 *   - cacheWrite  : 写入缓存的 token
 *   - cost        : 该次调用的费用（美元），来自 provider 或按价目表估算
 *
 * `totalFromProvider` 是唯一允许的「provider 用量 → 规范 Usage」汇总入口：
 * provider 明确上报的字段**覆盖**基础值；缺失字段回落到 base（默认全 0）。
 * 不同 provider 的字段命名差异（如 cache_read_input_tokens 等）由各自适配层
 * 先映射到 `ProviderUsage`，聚合逻辑只认本契约。
 *
 * 纯类型 + 纯函数模块：不 import 任何运行时依赖。
 */

/** 规范用量。所有字段为非负数值（缺失按 0 计）。 */
export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

/**
 * provider 上报的原始用量（字段可选）。适配层负责把各家字段映射到这里。
 * 只有**明确给出**（!== undefined）的字段才会覆盖 base。
 */
export interface ProviderUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: number;
}

export interface TotalFromProviderOptions {
  /**
   * 已有累计/基础值。provider 给出的字段覆盖它，未给出的字段保留它。
   * 不传则视为全 0。
   */
  base?: Usage;
  /**
   * 当 provider 未上报 cost（undefined）时的兜底计价函数。返回 undefined 表示
   * 仍无成本可用（cost 保持 base.cost 或 0）。
   */
  priceCost?: (usage: Usage) => number | undefined;
  /**
   * 某些 provider 的 input 已包含 cacheRead（命中部分计入 input）。置 true 时，
   * 若 base.input 与 provider.input 均未知，用 cacheRead 从 input 中扣除以免
   * 双计。默认 false（依 provider 适配层已归一）。
   */
  inputIncludesCacheRead?: boolean;
}

export const EMPTY_USAGE: Readonly<Usage> = Object.freeze({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
});

function num(v: number | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fallback;
}

/**
 * 把 provider 用量汇总为规范 Usage。覆盖语义：
 *   result.k = provider.k !== undefined ? provider.k : base.k
 * cost 在 provider 未给且 base 也未给时，尝试 priceCost(usage)。
 */
export function totalFromProvider(
  provider: ProviderUsage,
  opts: TotalFromProviderOptions = {},
): Usage {
  const base = opts.base ?? EMPTY_USAGE;

  const input = num(provider.input, base.input);
  const output = num(provider.output, base.output);
  const cacheRead = num(provider.cacheRead, base.cacheRead);
  const cacheWrite = num(provider.cacheWrite, base.cacheWrite);

  let cost: number;
  if (typeof provider.cost === "number" && Number.isFinite(provider.cost) && provider.cost >= 0) {
    cost = provider.cost;
  } else if (typeof base.cost === "number" && base.cost > 0) {
    cost = base.cost;
  } else if (opts.priceCost) {
    const priced = opts.priceCost({ input, output, cacheRead, cacheWrite, cost: 0 });
    cost = num(priced, 0);
  } else {
    cost = 0;
  }

  const usage: Usage = { input, output, cacheRead, cacheWrite, cost };

  if (opts.inputIncludesCacheRead && provider.input === undefined) {
    usage.input = Math.max(0, input - cacheRead);
  }

  return usage;
}

/** 累加两次用量（用于 ledger 记账）。 */
export function addUsage(a: Usage, b: Usage): Usage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    cost: a.cost + b.cost,
  };
}
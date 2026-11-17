# v38 真实端点证据（deepseek-flash @ jpn.cdn.moxuna.com）

产物：`index-12fa006187.js`；基线：`index-d174332543.js`。
真实 `Um` 循环 + 真实工具 + 真实 IndexedDB；断言只看最终回答与工具调用。

| 场景 | 基线 | v38 | 关键证据 |
|---|---|---|---|
| G1 上下文：两处 `calculateDiscount` 所在函数 | 3 请求 / 2 次 grep / 5359ms | 2 请求 / 1 次 grep（context=2）/ 3270ms | 基线第二次 grep 用 `function\s+\w+` 猜函数边界 |
| G2 计数：300 条 TODO | 2 请求，答 **200**（错） | 2 请求，答 **300**（对） | 基线 prompt_tokens=6309；v38=2962（−53%） |
| G3 长行：15000 字符处 `SECRET_TOKEN` | 2 请求，答「拿不到值」 | 2 请求，答 `abc123` | 基线输出只有行首 300 个 x，无省略标记 |
| G4 文件清单：含 `apiKey` 的文件 | 2 请求，灌全部命中行 | 2 请求，`outputMode=files` | 共享技能文档也会命中，需 path 收窄（遗留） |

汇总：基线 **0/4**，v38 **4/4**。

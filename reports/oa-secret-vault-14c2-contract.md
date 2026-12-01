# OA-P1-14C 第二切片 · 本地密钥/口令加密契约（契约先行）

> 基线：远端 main `1d81a8ccfb24025b77bf0f036c3ef3672b1b038c`。新分支
> `oa-secret-vault-14c2-20261130` **从 main 切出**，不基于尚未合并的
> `oa-capability-snapshot-20261130 @ f06f9ce`（该分支仅按只读方式浅 fetch 后阅读）。
> 本文先于任何实现代码落地。实现：`src/execution/secret-vault.ts`；回测：
> `tests/oa_secret_vault_14c2.test.ts` / `tests/run_oa_secret_vault_14c2.sh`。
>
> 分层照 14C 首切片 `src/execution/capability-snapshot.ts`：纯 TS、可注入前端存储适配器、
> 读取时 fail-closed 校验 schema、无存储时显式抛结构化错误而不是静默降级。

## 1. 威胁模型（后面所有取舍都从这里推）

保护对象：浏览器前端持久化存储（localStorage，或 Worker 注入的 IndexedDB 适配器）里的
本地秘密，例如 API token、回调口令、用户填入的密钥文本。**只做静态加密（at rest）**。

能防：

1. **同源其它脚本读 localStorage**：拿到存储文本的脚本在没有用户口令时只得到随机密文，
   不能还原明文；键名/算法/迭代次数等元数据公开，但不含秘密。
2. **备份文件外泄 / 误上传到网盘**：浏览器配置目录、`localStorage` 导出、调试包被复制出去时，
   没有口令无法离线读出明文；PBKDF2 提高离线猜测成本（不消灭它）。
3. **误提交/误粘贴**：密文与 iv/salt 为随机值，不给仓库或聊天记录直接泄露秘密。
4. **篡改与降级**：AES-GCM tag + AAD 绑定信封版本/KDF 参数/salt/iv/逻辑键名；改 1 字节、
   换信封、换条目、改版本号都会解密失败或被 schema 拒绝，绝不退回旧格式猜一个值。

明确**不防**：

1. **XSS 拿到同源执行权**：同源 JS 可以监听/读取口令输入、在口令驻留内存时调用本模块，
   或直接调用 `put/get`；加密不能替代 origin 隔离与 CSP。
2. **恶意浏览器扩展 / 开发者工具 / 注入的调试器**：同上，具备同源或页面内执行能力。
3. **设备被物理控制 / 被攻陷的操作系统 / 键盘记录器 / 内存转储**：JS 无法保护内存中的明文
   与口令，也无法阻止强制解密。
4. **知道正确口令的攻击者**、弱口令的离线暴力破解、服务端密钥保管/服务端泄露、
   DoS（配额写满、存储被清空）、口令丢失后的恢复。

由此推出硬约束：口令与派生密钥**永不持久化**；错误信息/日志不含明文或空串替代；
一切未知格式或校验失败必须显式报错；元数据尽量少，且不把秘密写进键名。

## 2. 密钥来源：二选一

**采用 A：用户口令经 WebCrypto PBKDF2-HMAC-SHA256 派生 AES-256-GCM 密钥。**

- `createVault({ storage, kdf: { passphrase, iterations? } })`；默认迭代数 310000，
  盐 16 字节随机值，每次 `put`/`rotate` 独立生成；`get` 用信封内的 salt/iterations 重新派生。
- `subtle.importKey("raw", UTF-8(passphrase), "PBKDF2", false, ["deriveKey"])` →
  `subtle.deriveKey({ name: "PBKDF2", salt: SHA-256(salt ‖ UTF-8("oa-secret-vault/14c2/epoch/N")), iterations, hash: "SHA-256" }, baseKey,
  { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])`。
  epoch 混入 salt 使轮换后即使口令不变，旧信封也不会派生出同一把密钥；
  派生出的 AES `CryptoKey` 同样 `extractable:false`；不引入任何 npm 依赖。
- 代价：口令必须每次会话由用户提供（不存盘）；派生有 ~310k 次迭代的延迟；口令遗忘等于
  数据永久丢失；弱口令可被离线穷举（本方案只提高成本，不提供速率限制）；没有硬件绑定，
  也不提供前向安全；备份可移植性的前提是用户另行保存口令。

**不采用 B：不可导出 `CryptoKey`（`extractable:false`）+ IndexedDB 存句柄。**

- 原因：句柄绑定 origin/设备/IndexedDB 可用性，Worker/旧浏览器的结构化克隆支持不一致；
  句柄无法导出意味着备份、迁移、换设备恢复都要另造一套密钥交换机制，反而超出本切片范围；
  一旦句柄被删同样数据全丢。更关键的是 XSS 拿到同源执行权后**仍可直接调用 WebCrypto 用这个
  句柄解密**，在本威胁模型下它并不比 A 多防住第一条；却增加了原子写入与迁移的复杂度。
- 记录：B 在「无需用户输入口令的单设备体验」上更好，但本切片的优先级是可审计的备份/导出
  语义与最小依赖，故不采用。

## 3. 存储格式（版本化信封）

纯前端存储适配器接口（与 14C 一致，可同步可异步）：

```ts
interface VaultStorage {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
  removeItem?(key: string): void | Promise<void>;
}
```

`localStorage` 原生满足；Worker 用 IndexedDB 适配器注入。未提供适配器且 `globalThis.localStorage`
不可用时抛 `NO_STORAGE`，不发请求、不写文件、不静默降级。

规范键：条目 `oa.secret-vault.14c2.v1.entry.<hex(UTF-8(key))>`；
索引 `oa.secret-vault.14c2.v1.index`，值为
`{"v":"oa-secret-vault-index/1","epoch":<正整数>,"keys":["<逻辑键名>",...]}`
（严格校验、无重复；首次 `put` 从 epoch 1 起）。索引只存键名与代次，用于 `listKeys()`、
拒绝孤儿条目和拒绝旧代次信封；`get` 必须同时要求索引存在且条目存在。
仅首次 `put`（索引记录完全不存在）可以创建空索引；已有索引损坏则拒绝，绝不重建。

单个信封是 JSON 字符串，字段**封闭**（多字段、少字段都拒绝）：

| 字段 | 类型 | 语义 |
|---|---|---|
| `v` | `"oa-secret-vault/1"` | 信封格式版本；未知版本直接拒绝，不降级猜测 |
| `kdf` | `"PBKDF2-HMAC-SHA256"` | 封闭 KDF 标识 |
| `hash` | `"SHA-256"` | PBKDF2 的 hash，封闭取值 |
| `epoch` | number | 代次；正整数，与索引 `epoch` 必须相等，参与派生与 AAD；`rotate()` 每次 +1 |
| `iterations` | number | PBKDF2 迭代数；整数且 `1 <= n <= 1_000_000`（默认 310000） |
| `salt` | hex 字符串 | 16 字节随机盐，参与派生与 AAD |
| `iv` | hex 字符串 | 12 字节随机 IV，参与 AES-GCM 与 AAD |
| `ciphertext` | hex 字符串 | AES-GCM 输出（ciphertext ‖ 128-bit tag），非空 |
| `aad` | hex 字符串 | 规范 AAD 的 UTF-8 字节的 hex 表示 |

AAD 参与字段（固定键序、无空格的 `JSON.stringify`，逐字比较原始字节）：

```
{"context":"oa-secret-vault/14c2","v":<v>,"kdf":<kdf>,"hash":<hash>,"epoch":<epoch>,"iterations":<iterations>,"salt":<salt>,"iv":<iv>,"key":<逻辑键名>}
```

- 参与：上下文隔离串、`v`、`kdf`、`hash`、`epoch`、`iterations`、`salt`、`iv`、逻辑键名。
  防的是：换版本降级、改 KDF 参数、换 salt/iv、把 A 条目的密文搬到 B 条目、
  把轮换前的旧信封塞回新 vault（回滚攻击）、跨模块复用。
- 不参与：`ciphertext`（由 GCM tag 本身完整性保护）；`aad` 字段自身存放上述字节的 hex，
  解析时先按信封字段**重算**并逐字节比对，不信任存储里的值。
- 解密流程固定顺序：严格 schema → 版本/KDF 白名单 → epoch 与索引一致 → hex 与长度校验 →
  重算 AAD 并比对 → 派生密钥 → `subtle.decrypt(..., additionalData: aadBytes)`。
  任一环节失败即抛结构化错误。

`listKeys()` 只读索引和各信封元数据，返回 `{ name, v, kdf, hash, iterations }[]`；
**不返回明文、不返回密文**（也不返回 salt/iv/aad/epoch 值）。

`rotate(options?)`：对索引内每个条目用当前口令解密，全部成功后再用**新盐、新 IV 与
新 epoch** 重新加密（可经 `options.passphrase` 换口令，默认沿用原口令）；先写全部条目，
最后写索引 epoch。中途写失败时，把所有条目恢复成**原始信封字符串**、把索引恢复成原字符串，
再回读逐字节校验；恢复或校验失败则抛 `ROLLBACK_FAILED`（不静默宣称成功）。
条目数不变。轮换后把旧信封塞回当前存储会被 `STALE_ENVELOPE` 拒绝，且因 epoch 混入派生
盐，旧信封在**当前代次**下不可解。如实说明：若攻击者同时保留旧口令与旧索引，仍可离线解开
旧代次的备份——轮换不提供前向安全，这是口令不变/备份外泄的固有结果。

## 4. fail-closed 语义

结构化错误：`VaultError extends Error`，带 `code`、`cause?`；封闭码：

| code | 触发 |
|---|---|
| `NO_STORAGE` | 无注入适配器且无 `localStorage` |
| `INVALID_CONFIG` | 口令/键名/迭代数等入参非法、WebCrypto 不可用归 `WEBCRYPTO_UNAVAILABLE` |
| `WEBCRYPTO_UNAVAILABLE` | `globalThis.crypto.subtle` 缺失 |
| `INDEX_CORRUPT` | 读路径（`get`/`listKeys`/`rotate`）索引缺失，或索引版本未知/schema 非法/重复键名；绝不重建为空索引。仅首次 `put` 允许创建空索引 |
| `ENVELOPE_NOT_FOUND` | 索引里没有该键，或条目不存在（包括孤儿条目） |
| `UNKNOWN_VERSION` | 信封 `v` 不是 `oa-secret-vault/1` |
| `INVALID_ENVELOPE` | 字段集合/schema/hex/长度/KDF 白名单非法 |
| `AAD_MISMATCH` | 存储的 `aad` 与按字段重算的不一致 |
| `STALE_ENVELOPE` | 信封 `epoch` 与索引 `epoch` 不一致（轮换前旧信封） |
| `DECRYPT_FAILED` | 口令错误、tag 校验失败、密文被篡改（含 1 字节改动） |
| `STORAGE_FAILURE` | 适配器读/写/删抛错（原始错误仅放 `cause`） |
| `ROLLBACK_FAILED` | rotate 失败后无法把全部条目恢复到旧信封 |

- `get()` 成功只返回解密出的完整字符串；失败**一律 throw**，绝不返回空串、`null`、
  旧明文或猜测值；错误信息只含 code 与不含秘密的说明，不拼明文。
- 未知版本不尝试其它版本解析器；未知 KDF/迭代数越界不"用默认值猜一下"。
- `listKeys()` 遇到损坏条目/损坏索引也 throw，不静默跳过用户数据。
- 无存储/无 WebCrypto 是显式错误，不回退到服务端、不发网络请求、不写仓库文件。

## 5. 范围外

- 不做服务端密钥保管、密钥同步/跨设备恢复、口令重置/托管。
- 不做 UI、不改 `src/ui/**`、`src/app/wave3-app.tsx`、`public/**`、`package.json`。
- 不做写操作回滚（OA-P1-14C 第三项）；本切片的 `rotate()` 回滚只针对加密信封重写。
- 不改 `tests/run_oa_wave3_full_suite.sh` 的既有断言；新写独立 runner。
- 不合 main、不部署、不 force-push。

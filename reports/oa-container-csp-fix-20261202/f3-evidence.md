# F3 真实机验证原始记录（agent-browser / headless Chrome 158.0.8127.91）

环境：Colab 租约执行侧，`wrangler dev --local --port 8787`，页面 `http://127.0.0.1:8787/lab`（真实 Worker 路由，非静态拷贝）。
agent-browser 会话：`cspfix-final`（修复后）、`cspfix-neg`（负向对照）、`cspfix-restore`（还原后）、`pyharness`（Pyodide 回归）。

## 0. 根因拆分（比 1876 多出一个）

1876 只定位到 `frame-src` 缺 `https://stackblitz.com`。本次实测发现是**两个**承重条件：
同一份 HTML/CSP、同一浏览器，只改响应头做二分（本地 node 静态服务，端口见括号）：

| # | CSS 头 | Referrer-Policy | 结果 |
|---|-------|------------------|------|
| 1 | 无 CSP（8899） | 无 | boot ready ~7s |
| 2 | 无 CSP（8909/8910，纯 API 探针页） | 无 | boot ready |
| 3 | 原 CSP（frame-src 无 stackblitz.com） | no-referrer（8897/二手记录） | 挂死（1876 观测） |
| 4 | 原 CSP | no-referrer（8901/8902） | **挂死**（本次复现） |
| 5 | 修后 CSP（frame-src 含 stackblitz.com） | no-referrer（8901 `full`/8902） | **仍挂死** |
| 6 | 修后 CSP | strict-origin-when-cross-origin（8903 nosniff / 8904） | **ready ~7s** |

第 5/6 行是本次新增结论：只补 `frame-src` 不足以修 V3。CDP 网络记录对比（同一 URL）：

```
# 8902（no-referrer）：请求无 Referer，且响应永不返回
status= None referer= None
# 8904（strict-origin-when-cross-origin）：
status= 200 referer= 'http://127.0.0.1:8904/'  responseHeaders=1436B
```

`https://stackblitz.com/headless?...` 这个 iframe 导航在没有 `Referer` 时不返回任何响应（不是 4xx/5xx，是不回包），
`WebContainer.boot()` 因此永远 pending。所以 `/lab`、`/container` 的 `Referrer-Policy: no-referrer` 也要改。

## 1. 修复后：boot 完成 + 状态机诚实（真实路由）

```
$ curl -sD- -o /dev/null http://127.0.0.1:8787/lab | grep -i -e frame-src -e referrer
frame-src https://stackblitz.com https://*.webcontainer.io https://*.stackblitz.io
Referrer-Policy: strict-origin-when-cross-origin
```

点击「启动运行时」后的逐秒采样（`window.__piLabBootState()`）：

```
{"t":2,"st":"booting","badge":"启动中 1s"}
{"t":4,"st":"ready","badge":"就绪"}        <- 只有 boot() resolve 后才出现「就绪」
```

对照 1876 的 V3 现象：同一页面原来在 `WebContainer.boot()` 上挂 ~70s 且徽标撒谎显示「就绪」。

## 2. 容器内执行（真实 WebContainer，非模拟）

在 `/lab` 页面里通过 `window.__piLabRun(...)` 跑三个任务：

```json
{"cat":  {"exit":1,"logs":["cat: /workspace/hello.txt: No such file or directory\r\n"]},
 "ls":   {"exit":2,"logs":["ls: cannot access '/workspace': No such file or directory\r\n"]},
 "node": {"exit":0,"logs":["\u001b[33m42\u001b[39m\r\n"]}}
```

- `node -e 'console.log(6*7)'` → **42，退出码 0** ✅（Node 进程真实执行）
- `mount()` 的文件在 `wc.fs` 可见（`wc.fs.readdir('/')` → `["workspace"]`，`readFile` 内容正确），
  但**进程视角看不到** → 见下节「环境已知限制」，与本次 CSP 修复无关。

### 环境已知限制（不是本次改动引入，亦不由本 lane 修）

在**完全没有任何 CSP 的裸探针页**（`/tmp/wc-probe5.mjs`，端口 8909）里同样是：

```
fs-ls-root:["workspace"]                <- fs API 看得见 mount 结果
fs-read-mounted:mounted-ok
fs-read-written:written-ok
proc-exit=2                             <- 但 ls /workspace 在进程里看不到
```

网络记录里 `https://stackblitz.com/.localservice@preview.shared_worker.343e849c.js`
与 `*.staticblitz.com/filesystem-worker.343e849c.js` 均为 `status=None`（Chrome 不发/不回）——进程 ↔ 文件系统的
桥接 worker 在本租约的 headless 环境里没起来，`spawn()` 的输出流返回 `Failed to fetch`。
换 `coep:'credentialless'`（8909→8911）复测同样现象。

结论：**「文件 IO 在进程内可见」这一项在本环境 BLOCKED**，证据表明与 CSP/Referrer-Policy 无关
（无 CSP 页面照样复现）；fs API 层（mount/readFile/writeFile）本环境是通的。

## 3. console / pageerror / failed-request 计数

清空缓冲后重新加载 `/lab`，点击启动、跑完 `node -e`，然后统计：

```
console msgs: 0
page errors: 0
requests: 20  status>=400: 0  status-less: 10
```

`status-less` 的 10 条全是 `blob:` worker 脚本与 staticblitz 的 worker 脚本（CDP 对 worker 脚本不上报状态码），
其中 `stackblitz.com/headless` 文档请求本次为 **200**；无一失败。→ console/pageerror/failed-request = **0/0/0** ✅

## 4. CSP 负向对照（真实路由，证明修复承重）

从 `CONTAINER_CSP` 的 `frame-src` 里删掉 `https://stackblitz.com`（其余不动），wrangler 热重载后：

```
$ curl -sD- -o /dev/null http://127.0.0.1:8787/lab | grep -io 'frame-src[^;]*'
frame-src https://*.webcontainer.io https://*.stackblitz.io

{"t":4, "st":"booting","badge":"启动中 4s", "viol":["frame-src <- https://stackblitz.com"], "iframes":1}
{"t":9, "st":"booting","badge":"启动中 8s", "viol":[...]}
{"t":26,"st":"booting","badge":"启动中 25s","viol":[...]}
```

→ 期望的挂死复现，且浏览器抛出 `frame-src <- https://stackblitz.com` 违规（截图 `f3-neg-no-frame-src.png`）。

还原后（`frame-src` 含 `https://stackblitz.com`）：

```
frame-src https://stackblitz.com https://*.webcontainer.io https://*.stackblitz.io
{"t":2,"st":"booting","badge":"启动中 1s"}
{"t":4,"st":"ready","badge":"就绪"}
```
→ 恢复（截图 `f3-restored-ready.png`）。

## 4b. 失败态可读性（真实机，短看门狗）

把 `window.__piLabBootTimeoutMs` 设为 6000 并再次删掉 `frame-src` 值（保证挂死），6s 后：

```json
{"state":"failed",
 "reason":"启动超时：6s 内未完成 WebContainer.boot()，检查网络/控制台与 /lab 的 CSP frame-src（boot 需要 https://stackblitz.com iframe）",
 "badgeState":"启动失败：启动超时：6s 内未完成 WebContainer.boot()，检查网络/控制台与 /lab 的 CSP frame-src（boot 需要…"}
"运行时：启动失败"
```

→ 失败态 + 可读原因 + 「运行时：启动失败」，不撒谎（截图 `f2-real-timeout-failed.png`）。
注意 `6s` / `frame-src` 在这次真实机回读里是完整的 —— 早前那次回读出现「60 内」「frame- rc」是本页模板字面量
把 `\s` 吃成 `s` 的正则 bug，已修并加了消融护栏。

## 5. Pyodide 回归（V2 不被带坏）

驱动真实 `/sandbox` 页（iframe + postMessage 协议 `pi-execute`），`print(1+1)`：

```json
{"type":"pi-result","token":"pytest","logs":["2"],"error":null,"files":[],"durationMs":14273,"filesWritten":0}
```

→ **2**，无错误 ✅（运行时 v314.0.7 经 `/proxy/pyodide` 加载）

## 6. 截图（均 ≤200KB，无账号/用户名信息）

| 文件 | 内容 | 大小 |
|------|------|------|
| `f3-lab-initial.png` | 修复后初次打开：徽标「待启动」、运行时「未启动」 | 112 KB |
| `f3-lab-ready.png` | boot 完成：徽标「就绪」 | 117 KB |
| `f3-lab-node-run.png` | 跑完 `node -e 6*7` 的控制台 | 112 KB |
| `f3-lab-verified.png` | 三连跑（cat/ls/node）结束态 | 112 KB |
| `f3-neg-no-frame-src.png` | 负向对照：删掉 frame-src 值后卡在「启动中」 | 116 KB |
| `f3-restored-ready.png` | 还原后恢复「就绪」 | 117 KB |
| `f2-real-timeout-failed.png` | 短看门狗 + 去掉 frame-src：失败态与可读原因 | 132 KB |

页面无登录态/账号栏（`document.body.innerText` 只含运行台文案），截图中不含用户名。

# MANIFEST — OA-WEBCONTAINER-FILEIO-GATES 证据清单

- 生成时间(UTC): `2026-12-02T05:46:43Z`
- 分支: `oa-webcontainer-fileio-gates-20261202`
- 生成时 HEAD: `46980d8ab68a1cf2072927e5af91e45e34206e1a`（= 本 MANIFEST 随该提交落库，收尾 push 后 `ls-remote` 与该提交逐字相等）
- 基线 main: `1048ba020f5e45a29de7d7efb8b4546ba9f6b914`（全程实测未变，无漂移）
- 复现: `bash tests/run_oa_webcontainer_fileio_gates_20261202.sh --port 8904`（租约内需 agent-browser + Chrome）

| # | 文件 | 字节 | sha256 | 内容 |
|---:|---|---:|---|---|
| 1 | `00-KICKOFF.md` | 711 | `f2d87ef73d4a67bd7de2005f0f5ea0eb71341643bd5cef6800031ed94ca6ef0b` | 90 秒检查点：开工自证（UTC + 基线 sha） |
| 2 | `ablation-vfs2.log` | 49513 | `e18b8b0c40cb9c84ebccd57e49a4737ab5438cb8832383ad54289c708d556ce7` | 消融：V-FS-2 的 BLOCKED-ENV 强改 PASS ⇒ 4 条红（含分层用例 not ok 17） |
| 3 | `real/01-lab-idle.png` | 112202 | `e7809fecb3e2270d95377fef6294087859c06dbfb0c19ae2d960d54141d2b6bf` | 截图：/lab 打开、运行时未启动 |
| 4 | `real/02-lab-ready.png` | 76656 | `31b7428b87840f1399c3b4731eb769ffd94914bfb370c7dd37ceb9774629bdc7` | 截图：boot 完成（ready） |
| 5 | `real/03-lab-gates-done.png` | 82473 | `50d2ee0f97a248399dd93c6a870332e2131cc4c7c3e33f0301f4416a57da904c` | 截图：四类探针跑完（6*7=42 + 文件 IO 分层 + 反向断言） |
| 6 | `real/04-app-entry.png` | 89029 | `9c25d4b162055cc0d05abbfcc3bd418339eafef1262ea7b2c74a11dde0b88afa` | 截图：入口页 /（已删入口复核 + console 采样） |
| 7 | `real/browser-selfcheck.txt` | 387 | `3bfa027562176bb3621ee7523eace736cfbd1c245a7af1f628659dd77a7a09ab` | 浏览器自检（which 三连 + agent-browser / Chrome 版本） |
| 8 | `real/collector.log` | 557 | `8aee362413c3b724e5a1fc10252c76c86ea1599849fc7481e56cea94f5195830` | 采集器 stdout（哨兵 token / 闸门摘要） |
| 9 | `real/gate-summary.json` | 293 | `d274d01fd11f21dfd535bcd908b4d15652331064ff1363e5e182be8c3f7d2c1b` | 一键跑机器可读汇总（unit/real/ablation/restore rc） |
| 10 | `real/lab-dom.txt` | 948 | `a83d714a6cc998efcd8c5cfe8284583ec1a2655d0d223d84ae2461f1a1756fd5` | /lab 页面可见文案快照（隔离：已启用 / SAB：可用） |
| 11 | `real/lab-response-headers.txt` | 899 | `d43da863ebdaf516ffebce822c0d0a9eae33c4e74dcc34caf11d0f6e2953e588` | /lab 响应头实测（CSP / COOP / COEP / Referrer-Policy） |
| 12 | `real/ls-remote-final.txt` | 468 | `ab9f8bae6f15737e1eaa6cb42cf6256299351e3c3bf93eff8740babeb9a43c15` | ls-remote 复核输出（main 无漂移；分支头与本地 HEAD 相等） |
| 13 | `real/readable-signals.txt` | 3241 | `2cfb5ff3eb76fa3c42733e67b9f893a1ad07a3c2456b3194b50c63ab60770175` | 真机信号人类可读版（四闸门 / 逐 URL ACAO / IO / console-network / 已删入口） |
| 14 | `real/real-classification.log` | 7291 | `181cf4ee2aef4bf721e4f80ac383fd3b4e5cfd7c21b7df855d9df45564e85858` | 真机信号分类测试全量输出（24/24） |
| 15 | `real/signals.json` | 5404 | `ed37ff8d918004722f52a858e11275828801b923919f2dae5207fe1996a4a417` | 真机信号原始值（schema oa.fileio.gates/signals@1） |
| 16 | `real/verdict.json` | 1606 | `9b7c435075028fab4a02126cde9c3ba822301cd5e81f618f56920edbe91bba88` | 同一模型对真机信号的判定（schema oa.fileio.gates/verdict@1） |
| 17 | `restore.log` | 5236 | `21eeed69413d48a7506fd0336f3094cd3b6fd69210fbf7954df49fe778558d74` | 消融还原：原编译产物复绿 23/23 |
| 18 | `unit.log` | 5239 | `e440dc69f37036deb6082f9c88333806160039626b4c11de705f34cfa2d62d81` | 门禁模型单测 23/23（F1/F2/F3 夹具 + 消融护栏；真机用例在无 signals 时跳过） |

## 复算

```bash
cd reports/oa-webcontainer-fileio-gates-20261202-evidence
find . -type f ! -name MANIFEST.md -print0 | sort -z | xargs -0 sha256sum
```

## 判定文件（摘要）

```json
{
  "schema": "oa.fileio.gates/summary@1",
  "generatedAtUtc": "2026-12-02T05:43:06.214Z",
  "rc": {
    "unit": 0,
    "real": 0,
    "ablation": 0,
    "restore": 0,
    "overall": 0
  },
  "notes": {
    "real": "DONE",
    "ablation": "RED as expected",
    "restore": "GREEN again"
  }
}
```


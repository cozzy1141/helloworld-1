# v23 WebContainer 部署工具 · 回测报告

- 产物: `index-0948cf6b12.js` / `index.js`
- JS SHA256: `0948cf6b12588563880be347cf04a75e5a903b5b6e38860d80adaf1ca49fb789`
- 结果: **23/23 PASS**

## A. 产物完整性

- [x] bundle::deploy 工具唯一
- [x] bundle::白名单#1
- [x] bundle::白名单#2
- [x] bundle::白名单#3
- [x] bundle::白名单#4
- [x] bundle::宿主桥唯一
- [x] bundle::预览卡片渲染
- [x] bundle::提示词已更新
- [x] worker::CSP 放行 webcontainer
- [x] worker::serve 唯一
- [x] worker::serve 消息接线
- [x] worker::stop 消息接线
- [x] worker::serve 导出

## B/C. 行为回放

| 层 | 用例 | 结果 | 关键观测 |
|---|---|---|---|
| 工具 | missing_package | PASS | install=0, deploy=0, iframe=False |
| 工具 | install_fail | PASS | install=1, deploy=0, iframe=False |
| 工具 | success_default | PASS | install=1, deploy=1, iframe=True |
| 工具 | install_false | PASS | install=0, deploy=1, iframe=True |
| 工具 | custom_command | PASS | install=0, deploy=1, iframe=True |
| 工具 | deploy_no_url | PASS | install=1, deploy=1, iframe=False |
| 容器 | server_ready | PASS | url=https://abc.webcontainer.io, error=None |
| 容器 | boot_error | PASS | url=None, error=boot fail |
| 容器 | spawn_error | PASS | url=None, error=spawn fail |
| 容器 | timeout | PASS | url=None, error=server-ready timeout |

## D. oracle 说明

- 工具 oracle 独立复算：先判 package.json，再按 install 开关与安装结果决定是否进入 serve；文件白名单过滤 blob 与 artifacts.md。
- 容器 oracle 独立复算：server-ready 必须回传 URL 且发出 pi-container-server；boot/spawn 失败走 error 分支；无 server-ready 时由定时器回传 timeout。
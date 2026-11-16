# v26 WebContainer 部署预览 · 回测报告

- 产物: `index-a6e0eb2d4b.js` / `index.js`
- JS SHA256: `a6e0eb2d4b830db001f5d9f8a2e0a5baeaf7bee23eb9b4f379849774e6683dde`
- 结果: **45/45 PASS**

## A. 产物完整性

- [x] v25::无容器弹窗跳转
- [x] v25::隐藏 iframe 桥
- [x] v25::桥用 iframe.contentWindow
- [x] v26::内联对话流
- [x] v26::抗重渲染
- [x] v26::默认内联非全屏
- [x] v25::预览小窗
- [x] v25::按钮精简_放大
- [x] v25::按钮精简_关闭
- [x] v25::配色随主题
- [x] worker::主页面 credentialless
- [x] bundle::deploy 工具唯一
- [x] bundle::白名单#1
- [x] bundle::白名单#2
- [x] bundle::白名单#3
- [x] bundle::白名单#4
- [x] bundle::宿主桥唯一
- [x] bundle::部署预览面板
- [x] bundle::面板 open
- [x] bundle::面板 ready
- [x] bundle::面板 error
- [x] bundle::提示词已更新
- [x] worker::CSP 放行 webcontainer
- [x] worker::serve 唯一
- [x] worker::serve 消息接线
- [x] worker::stop 消息接线
- [x] worker::serve 导出
- [x] worker::部署舞台
- [x] worker::预览 iframe
- [x] worker::成功切换到预览
- [x] worker::失败展示错误

## B/C. 行为回放

| 层 | 用例 | 结果 | 关键观测 |
|---|---|---|---|
| 工具 | missing_package | PASS | install=0, deploy=0, iframe=False |
| 工具 | install_fail | PASS | install=1, deploy=0, iframe=False |
| 工具 | success_default | PASS | install=1, deploy=1, iframe=False |
| 工具 | install_false | PASS | install=0, deploy=1, iframe=False |
| 工具 | custom_command | PASS | install=0, deploy=1, iframe=False |
| 工具 | deploy_no_url | PASS | install=1, deploy=1, iframe=False |
| 容器 | server_ready | PASS | url=https://abc.webcontainer.io, error=None |
| 容器 | boot_error | PASS | url=None, error=boot fail |
| 容器 | spawn_error | PASS | url=None, error=spawn fail |
| 容器 | timeout | PASS | url=None, error=server-ready timeout |
| 桥接 | run_ok | PASS | kind=run, url=https://abc.webcontainer.io, err=None |
| 桥接 | run_wrong_source | PASS | kind=run, url=None, err=WebContainer 运行超时（180s） |
| 桥接 | deploy_ok | PASS | kind=serve, url=https://abc.webcontainer.io, err=None |
| 桥接 | deploy_no_reply | PASS | kind=serve, url=None, err=WebContainer 部署超时（180s） |

## D. oracle 说明

- 工具 oracle 独立复算：先判 package.json，再按 install 开关与安装结果决定是否进入 serve；文件白名单过滤 blob 与 artifacts.md。
- 容器 oracle 独立复算：server-ready 必须回传 URL 且发出 pi-container-server；boot/spawn 失败走 error 分支；无 server-ready 时由定时器回传 timeout。
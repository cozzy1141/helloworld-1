# U3 §3.2 executor 镜像预装 Go 工具链 + chromium deps（守卫绿包）

PLAN §3.2 两行 (1448)；executor-executor.md/executor-one-agent.md 无细节。
现 Dockerfile 本地核实：executor=alpine:3.22+apk，build=golang:1.27-alpine，
go.mod go 1.27，lane 继承 executor。

包：check_executor_image.py（fail-first 守卫，stdlib）、executor-image-manifest.json
（go≥1.27/chromium≥120，预算 450/550/合计900MB）、Dockerfile 片段说明、红绿测试。

本地验证 2026-12-25：现 Dockerfile 红 8 FAIL rc=1；打片段+假 rootfs 绿 rc=0；
旧 go/缺失/超预算负例 rc=1；test 脚本全绿。

push 前核：① beta Dockerfile 与核实树一致、片段只进 executor 阶段；
② CNB 构建后回读 go/chromium 实际版本与镜像 delta 对预算；
③ 守卫对构建产物 rootfs PASS 后部署，真 lane 冒烟 go build + chromium headless；
④ unicom 只点名不启用。

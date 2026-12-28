# new8221 部署正典包（2026-12-28 本地，禁 SSH，术语 session）

判定：**GO（正典包备齐+干跑校验过）；落仓/对齐执行待 successor**。基线 migrate-exec sha038ecbea。

## 与既有仓内件对账（勿重复造）
- 正典 compose 已在仓：`deploy/docker/compose.control.yml`（10 常驻+profile，net host，`BRIDGE_CONTROL_IMAGE` 变量插值，relay env_file `/home/collin/.config/bridge/relay.env`，bind mount 与新端现态一致）+ `run-control-compose.sh`。新端直起 4 容器是未用正典的临时形态，对齐窗切 compose 管理，不新写 compose。
- 缺口只三件，本包补：①digest pin 清单 ②流量/磁盘硬限前置机检 ③对齐窗步骤。落仓路径建议 `deploy/docker/new8221/`（pins.env.example + precheck.py + 本 runbook 摘要），CAS 落 beta successor 见下。

## 包内容（hidden_files/new8221-deploy-canon-20261228/）
- `pins.env.example`：control@sha256:a066057a…、relay@sha256:ba1765c1…（89eade4 裸 tag 正典）、codeg@sha256:42087b2a…（latest 禁入正典，digest pin 零拉取）；回滚 pin 0d53f7f 两件（对齐前 inspect 补 digest）；runtime env 只名不值（relay 9 名、cred-broker 1 名，值在宿主 0600 env 文件）。
- `precheck.py`：流量 10G/日（70% 预警、90% NO-GO）+ df≤70%/avail≥12G 机检，调用方供读数；干跑：现态读数（1.70GB/28%/27G+pull760MB）GO 23.29%；构造超限 NO-GO rc1。三判全过才拉镜像/对齐，先算后拉。

## 对齐窗步骤（ssh 班执行）
1. 空闲窗判定：agents=0 双快照（≥60s）+frames Δ0，或批准断 session 窗；live agent 在册不切。
2. precheck.py 供当日流量/df 读数 GO 后继续；NO-GO 停并报数值。
3. 记录现容器 inspect 存档 + 0d53f7f digest 补回滚 pin；mcp-relay mount 面（~collin 全量）收窄复核：改 compose 正典 mount（state/config 两目录），不沿用宽面。
4. 以 pins.env 插值 `docker compose -f deploy/docker/compose.control.yml up -d` 对齐 89eade4（relay 最后切换）；旧直起容器 stop+rename `*-bak-0d53f7f` 保留至 canary PASS。
5. canary（句柄注明 8.221.108.244）：relay healthy、真 session 首帧、agents/frames 双快照 Δ、flag 回读、fatal=0；healthy 单独不 PASS。
6. 回滚：pins 切回 0d53f7f digest 或 bak rename 回，复读 healthy+agents；DB 单写者不变、禁双写。
7. enable claim：deploy close 同事务生成（owner+30min），effect 真行另判。

successor（必填）：①持 push 凭据 session 将本包落仓 `deploy/docker/new8221/` CAS 落 beta（land_beta.py，verify precheck 干跑）→PR/构建；②keeper 点名 ssh 班+空闲窗执行对齐窗步骤 1–7；③DB 切流仍停冻写门（owner/窗未点名，与本包独立）。合并≠部署≠启用，真行 Δ0。

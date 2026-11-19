# v48 Pyodide 沙箱预热 / 阶段化超时回测

- 产物：`public/assets/index-96f833cf00.js`
- 基线：`public/assets/index-3228728831.js`
- 结果：**38/38 PASS**，0 FAIL

| # | 用例 | 结果 | 证据 |
|---|---|---|---|
| 1 | S1 新产物绑定 iframe 身份（__piWarmWin） | ✅ | {"warmWin":true,"warmGen":true,"invalidate":true,"phaseRef":true,"softBoot":true,"busyKill":true,"softBudget":true} |
| 2 | S2 新产物有代际守卫（__piWarmGen） | ✅ |  |
| 3 | S3 Nn() 调用 __piWarmInvalidate() | ✅ |  |
| 4 | S4 da() 支持 pi-phase + phaseRef + softTimeout | ✅ |  |
| 5 | S5 boot/packages 软超时白名单（execute 仍 kill） | ✅ |  |
| 6 | S6 沙箱忙：按阶段决策（加载中保留 / execute 才销毁） | ✅ |  |
| 7 | S11 软超时计数为沙箱级（跨重试生效，非单次调用） | ✅ |  |
| 8 | S7 /sandbox 上报 boot/packages/execute（4 处，含 JS 路径） | ✅ | pi-phase posts=4 |
| 9 | S8 phase=packages 在 loadPackagesFromImports 之前 | ✅ |  |
| 10 | S9 phase=execute 在 runPythonAsync 之前 | ✅ |  |
| 11 | S10 index.html 引用本次新产物 | ✅ | html=index-96f833cf00.js new=index-96f833cf00.js |
| 12 | B1 基线：执行超时 kill 后 warmState 仍为 ready（缺陷） | ✅ | state=ready removed=1 |
| 13 | B2 基线：重试不再发 pi-warmup，且新 iframe 冷启动（越重试越慢） | ✅ | warmMsgs 1->1 coldBoots=0->1 err=执行超时（0 秒），沙箱已终止；请检查代码或加大 timeout 参数 |
| 14 | B3 基线：旧 iframe 的预热结果覆盖新 iframe（无代际守卫） | ✅ | state=failed warmMsgs(新窗口未被预热)=0 |
| 15 | E1a execute 超时仍 kill（原文案不回归） | ✅ | 执行超时（0 秒），沙箱已终止；请检查代码或加大 timeout 参数 removed=1 |
| 16 | E1b kill 后 warmState 回到 idle | ✅ | state=idle |
| 17 | E1c 重试重新发 pi-warmup | ✅ | warmMsgs 1->2 |
| 18 | E1d 重试复用预热（无冷启动） | ✅ | coldBoots=0->0 logs=["ran:python:print(2)"] |
| 19 | E2a 预热完成 state=ready | ✅ | state=ready |
| 20 | E2b Nn() 后 state=idle | ✅ | state=idle |
| 21 | E2c schedule() 重新预热（基线会因 ready 提前返回） | ✅ | ok=true warmMsgs 1->2 |
| 22 | E3a boot 超时文案说明保留沙箱 | ✅ | 沙箱仍在准备 Python 运行时/依赖（0 秒，阶段：运行时加载）；已保留沙箱，请稍候重试——重试会复用已加载的运行时，不会重新下载 |
| 23 | E3b boot 超时不销毁 iframe | ✅ | removed=0 |
| 24 | E3c 软超时可识别（softTimeout 标记） | ✅ | soft=true phase=boot |
| 25 | E3d 加载中重试撞「沙箱忙」→ 不销毁沙箱（加载进度不丢） | ✅ | removed=0 error=沙箱仍在加载 Python 运行时（已等待 0 秒），上一次执行尚未结束；已保留沙箱，请稍候重试（不会重新下载） |
| 26 | E3e 加载完成后重试成功：同一 iframe、无新增冷启动 | ✅ | iframes=1 cold=1 logs=["ran:python:print(3)"] |
| 27 | E4a packages 超时保留沙箱 | ✅ | 沙箱仍在准备 Python 运行时/依赖（0 秒，阶段：依赖安装）；已保留沙箱，请稍候重试——重试会复用已加载的运行时，不会重新下载 removed=0 |
| 28 | E4b 依赖安装中撞「沙箱忙」→ 保留沙箱并如实告知仍在安装 | ✅ | error=沙箱仍在安装依赖包（已等待 0 秒），上一次执行尚未结束；已保留沙箱，请稍候重试（不会重新下载） removed=0 |
| 29 | E4c execute 阶段卡死撞「沙箱忙」→ 销毁陈旧沙箱（不永久卡 busy） | ✅ | r1soft=true error=沙箱忙：上一次执行未结束 removed=1 |
| 30 | E5 execute 超时 kill（语义与基线一致） | ✅ | removed=1 err=执行超时（0 秒），沙箱已终止；请检查代码或加大 timeout 参数 |
| 31 | E6a 第一次软超时保留沙箱，沙箱级计数=1 | ✅ | soft=1 removed=0 count=1 |
| 32 | E6b 连续第二次软超时 kill 兜底（计数跨调用生效） | ✅ | softBefore=1 soft=0 removed=1 err=执行超时（0 秒），沙箱已终止；请检查代码或加大 timeout 参数 |
| 33 | E6c 成功执行后软超时计数清零 | ✅ | soft=0 |
| 34 | E7 旧 iframe 迟到失败不覆盖新 iframe 的 ready（gen 守卫） | ✅ | state=ready gen=1 |
| 35 | E8 pi-progress 不结束 warm 等待（只在 pi-warm 后 ready） | ✅ | ms=39 msg=正在下载 pyodide.asm.wasm（假沙箱） |
| 36 | E9a JS 执行日志原样返回 | ✅ | ["ran:javascript:console.log(1)"] |
| 37 | E9b JS 超时仍 kill 且文案不变 | ✅ | 执行超时（0 秒），沙箱已终止；请检查代码或加大 timeout 参数 removed=1 |
| 38 | E10 shell(python) 把 boot 软超时错误回传给模型（isError） | ✅ | text=错误：沙箱仍在准备 Python 运行时/依赖（1 秒，阶段：运行时加载）；已保留沙箱，请稍候重试——重试会复用已加载的运行时，不会重新下载 |

# u3-executor-volume 守卫
CNB 构建后跑: 归一化基线/当前镜像 JSON -> image_volume_guard.py
--baseline base.json --current cur.json --delta-budget-mb 150 --max-layers 40
rc0 放行 / rc1 超预算(打印瘦身清单) / rc2 输入坏。缺基线 fail-closed。
与 u3-executor-image 静态预算互补, 不重复。unicom 只点名未动。

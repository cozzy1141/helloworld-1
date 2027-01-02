"""ci-merge-ingest-bridge keeper 一行段: ci_probe 观察计数入 REPORT.

ci.ok=True 才绿, False 红, 其余 UNKNOWN 不填 0 冒充; 样本 0 中性段.
生产 caller: keeper.py _kt_ci_merge_ingest_seg 读 ci-probe.json records.
"""

def ci_merge_ingest_seg(records):
    recs = list(records or [])
    green = sum(1 for r in recs if isinstance(r, dict) and r.get("ok") is True)
    red = sum(1 for r in recs if isinstance(r, dict) and r.get("ok") is False)
    unknown = len(recs) - green - red
    return (f"｜ci_merge_ingest_event:样本{len(recs)} "
            f"绿{green} 红{red} 未知{unknown}")

"""PLAN §3.2 evidence.line 写失败 stdout 告警 (参考实现, 待移植 colab-lab bootstrap)。

5249 milestone 新问题: evidence.line 写失败仅 state evidence_line_ok=False,
无 stdout 告警 (异于 evidence.json), 租约日志里看不见失败, units 证据行
缺失只能事后猜。5253 fix @f12fb4b 曾结算待集成批 ancestry 核实; 本包为
本地回归守卫: 主会话 push 前先核 f12fb4b 是否已入 beta/main, 已入则只跑
本验收对仓内实现, 未入则按此规格移植。

规格: 写成功 -> evidence_line_ok=True, 无告警, 内容 line+换行;
写失败 (OSError) -> evidence_line_ok=False, 向 stdout 打一行机器可解析告警
__EVIDENCE_LINE_WRITE_FAILED__ path=<path> error=<repr>, 返回 False 不抛
(bootstrap 不因证据行死); 告警通道自身抛错也不得传播。
"""
import sys

def _default_alert(msg: str) -> None:
    print(msg, flush=True)  # stdout: 租约 bootstrap 日志可见面

def write_evidence_line(path, line, state, alert=None) -> bool:
    try:
        with open(path, "w", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError as e:
        state["evidence_line_ok"] = False
        try:
            (alert or _default_alert)(
                f"__EVIDENCE_LINE_WRITE_FAILED__ path={path} error={e!r}")
        except Exception:
            pass  # 告警失败不掩盖原失败, 更不杀 bootstrap
        return False
    state["evidence_line_ok"] = True
    return True

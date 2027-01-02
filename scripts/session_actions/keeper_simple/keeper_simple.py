"""Minimal keeper-simple routing and REPORT rendering implementation."""

_SEND_FAILURE_LINE = "发送失败 待重试"


def pkg_route(owner, mapped):
    """Route an owner to send/forward without ever guessing a chat_id."""
    if "(main)" in owner:
        return {"action": "forward", "reason": "main"}
    if owner in mapped:
        return {"action": "send", "reason": ""}
    return {"action": "forward", "reason": "unmapped"}


def _forward_line(item):
    if isinstance(item, dict):
        owner = item.get("owner", "")
        reason = item.get("reason", "")
    else:
        owner, reason = item
    return "FORWARD owner=%s reason=%s" % (owner, reason)


def report_block(line, sends, forwards, blocks):
    """Render a neutral REPORT block from keeper state."""
    out = ["===REPORT", line, _SEND_FAILURE_LINE]
    out.extend(sends)
    out.extend(_forward_line(item) for item in forwards)
    out.extend(blocks)
    return "\n".join(out)

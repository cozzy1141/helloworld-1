"""Minimal keeper-simple routing and REPORT rendering implementation."""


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
    out = ["===REPORT", line, "发送失败 待重试"]
    for send in sends:
        out.append(send)
    for item in forwards:
        out.append(_forward_line(item))
    for block in blocks:
        out.append(block)
    return "\n".join(out)

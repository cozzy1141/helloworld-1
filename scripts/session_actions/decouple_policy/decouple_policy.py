"""Frozen judge for decouple-6-policy: digest-not-running cannot false PASS."""

DIGEST_PREFIX_LEN = 19
DIGEST_NOT_RUNNING_REASON = "部署digest未在跑"
SSH_SUCCESSOR = "持ssh部署窗把登记digest部署到新端8.221.108.244后keeper复验"


def _not_running():
    return {"digest_running": False, "reason": DIGEST_NOT_RUNNING_REASON}


def _row(verdict, digest_running, reason, successor):
    return {
        "verdict": verdict,
        "digest_running": digest_running,
        "reason": reason,
        "successor": successor,
    }


def judge_digest(deploy_digest, image, dash_status, relay_status):
    """Match keeper _tr_judge: digest[:19] in image and both services running."""
    if not deploy_digest or not image:
        return _not_running()
    prefix = str(deploy_digest)[:DIGEST_PREFIX_LEN]
    running = (
        bool(prefix)
        and prefix in str(image)
        and dash_status == "running"
        and relay_status == "running"
    )
    if not running:
        return _not_running()
    return {"digest_running": True, "reason": ""}


def judge_true_row(digest_running, keyword_hits, ancestry_ok, page_fail):
    """True-row verdict: digest not running is always FAIL regardless of hits."""
    if not digest_running:
        return _row("FAIL", False, DIGEST_NOT_RUNNING_REASON, SSH_SUCCESSOR)
    if page_fail:
        reason = "page_fail: " + ",".join(str(x) for x in page_fail)
        return _row("FAIL", True, reason, "修复页面失败后keeper复验")
    if keyword_hits and ancestry_ok:
        return _row("PASS", True, "", "")
    return _row("UNKNOWN", True, "keyword_hits缺失或ancestry未确认", "")

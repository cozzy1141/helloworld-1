"""Frozen judge for decouple-6-policy: digest-not-running cannot false PASS."""

DIGEST_PREFIX_LEN = 19
DIGEST_NOT_RUNNING_REASON = "部署digest未在跑"
SSH_SUCCESSOR = "持ssh部署窗把登记digest部署到新端8.221.108.244后keeper复验"


def judge_digest(deploy_digest, image, dash_status, relay_status):
    """Match keeper _tr_judge: digest[:19] in image and both services running."""
    if not deploy_digest or not image:
        return {"digest_running": False, "reason": DIGEST_NOT_RUNNING_REASON}
    prefix = str(deploy_digest)[:DIGEST_PREFIX_LEN]
    if not prefix or prefix not in str(image):
        return {"digest_running": False, "reason": DIGEST_NOT_RUNNING_REASON}
    if dash_status != "running" or relay_status != "running":
        return {"digest_running": False, "reason": DIGEST_NOT_RUNNING_REASON}
    return {"digest_running": True, "reason": ""}


def judge_true_row(digest_running, keyword_hits, ancestry_ok, page_fail):
    """True-row verdict: digest not running is always FAIL regardless of hits."""
    if not digest_running:
        return {
            "verdict": "FAIL",
            "digest_running": False,
            "reason": DIGEST_NOT_RUNNING_REASON,
            "successor": SSH_SUCCESSOR,
        }
    if page_fail:
        return {
            "verdict": "FAIL",
            "digest_running": True,
            "reason": "page_fail: " + ",".join(str(x) for x in page_fail),
            "successor": "修复页面失败后keeper复验",
        }
    if keyword_hits and ancestry_ok:
        return {
            "verdict": "PASS",
            "digest_running": True,
            "reason": "",
            "successor": "",
        }
    return {
        "verdict": "UNKNOWN",
        "digest_running": True,
        "reason": "keyword_hits缺失或ancestry未确认",
        "successor": "",
    }

#!/usr/bin/env python3
"""OA-DELETE-CONFIRM-20261214 · real-browser backtest (desktop 1440 + narrow 540).

Verifies against the freshly built bundle served locally:
  1. deleting a session shows an undo toast whose copy carries the session title,
  2. 撤销 puts the row back (and it survives a reload),
  3. letting the 6s undo window lapse keeps the deletion (gone after reload),
  4. deleting the *active* session lands on an existing session — no auto-created
     row and no 「已新建任务」 toast,
  5. deleting the last session leaves the honest empty state (still undoable).
"""
import json
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

URL = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8899/"
OUT = Path("/tmp/lane-oa-delete-confirm/shots")
OUT.mkdir(parents=True, exist_ok=True)

results = []


def check(name, ok, detail=""):
    results.append({"check": name, "ok": bool(ok), "detail": detail})
    print(("PASS " if ok else "FAIL ") + name + (f" :: {detail}" if detail else ""), flush=True)


def jsonl(sid, text):
    lines = [
        {"opencodeSessionId": sid},
        {"type": "custom", "id": f"{sid}-c0", "parentId": None,
         "customType": "session.created", "data": {"sessionId": sid},
         "timestamp": "2026-12-14T00:00:00.000Z"},
        {"type": "message", "id": f"{sid}-m0", "parentId": None,
         "timestamp": "2026-12-14T00:00:01.000Z",
         "message": {"role": "user", "content": [{"type": "text", "text": text}]}},
    ]
    return "\n".join(json.dumps(line, ensure_ascii=False) for line in lines) + "\n"


def seed(page):
    base = 1_766_000_000_000
    records = [
        {"id": "sess-a", "opencodeSessionId": "sess-a", "title": "删除测试 A", "updatedAt": base + 3000,
         "jsonl": jsonl("sess-a", "A 的内容")},
        {"id": "sess-b", "opencodeSessionId": "sess-b", "title": "删除测试 B", "updatedAt": base + 2000,
         "jsonl": jsonl("sess-b", "B 的内容")},
        {"id": "sess-c", "opencodeSessionId": "sess-c", "title": "保留测试 C", "updatedAt": base + 1000,
         "jsonl": jsonl("sess-c", "C 的内容")},
    ]
    page.evaluate(
        """(records) => {
            localStorage.clear();
            localStorage.setItem('oa.wave3.sessions.v1', JSON.stringify(records));
            localStorage.setItem('oa.wave3.active.v1', 'sess-a');
        }""",
        records,
    )


def rows(page):
    return page.eval_on_selector_all(
        '[data-testid^="recent-task-"]',
        """els => els.map(e => ({
            id: e.getAttribute('data-session-id'),
            title: e.querySelector('.oa-recent-title')?.textContent ?? '',
            active: e.getAttribute('data-active') === 'true',
        }))""",
    )


def row_selector(sid):
    return f'div.oa-recent-row:has(button[data-session-id="{sid}"])'


def ensure_sidebar(page, width):
    if width > 767:
        return
    if page.locator('[data-testid="wave3-app"]').get_attribute("data-drawer-open") != "true":
        page.locator('[data-testid="mobile-hamburger"]').click()
        page.wait_for_timeout(450)


def delete_row(page, width, sid):
    ensure_sidebar(page, width)
    row = page.locator(row_selector(sid))
    row.locator(".oa-recent-more").click()
    page.wait_for_timeout(200)
    row.locator(".oa-recent-menu .oa-menu-danger").click()
    page.wait_for_timeout(350)


def toast_text(page):
    return page.evaluate(
        "() => document.querySelector('[data-testid=\"toast\"]')?.textContent ?? ''"
    )


def wait_toast_contains(page, needle, timeout=12000):
    # Poll from Python instead of page.wait_for_function: the rAF-based waiter
    # stalls in this headless shell once the page has been sitting idle.
    start = time.time()
    deadline = start + timeout / 1000
    while time.time() < deadline:
        if needle in toast_text(page):
            return
        page.wait_for_timeout(100)
    raise AssertionError(f"toast never contained {needle!r}; last={toast_text(page)!r}")


def undo(page):
    page.locator('[data-testid="toast-undo"]').click()
    page.wait_for_timeout(400)


def run(label, width, height):
    with sync_playwright() as p:
        browser = p.chromium.launch(args=["--no-sandbox"])
        page = browser.new_page(viewport={"width": width, "height": height},
                                device_scale_factor=1, has_touch=width <= 600)
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(URL, wait_until="load")
        seed(page)
        page.reload(wait_until="load")
        page.wait_for_selector('[data-testid="wave3-app"]', timeout=60000)
        page.wait_for_timeout(1200)

        listed = rows(page)
        check(f"{label}: three seeded sessions listed", len(listed) == 3,
              json.dumps(listed, ensure_ascii=False))
        check(f"{label}: active session is A",
              [r["id"] for r in listed if r["active"]] == ["sess-a"])
        page.screenshot(path=str(OUT / f"{label}-01-baseline.png"))

        # --- 1/2. delete a non-active session: undo toast carries the title, undo restores
        delete_row(page, width, "sess-b")
        check(f"{label}: row B disappears immediately",
              "sess-b" not in [r["id"] for r in rows(page)])
        text = toast_text(page)
        check(f"{label}: undo toast names the deleted session", "删除测试 B" in text and "撤销" in text,
              text)
        check(f"{label}: undo button is visible",
              page.locator('[data-testid="toast-undo"]').is_visible())
        box = page.locator('[data-testid="toast"]').bounding_box()
        check(f"{label}: toast fits the viewport",
              bool(box) and box["x"] >= 0 and box["x"] + box["width"] <= width + 1,
              json.dumps(box))
        page.screenshot(path=str(OUT / f"{label}-02-delete-undo-toast.png"))
        undo(page)
        check(f"{label}: undo restores the row",
              [r["id"] for r in rows(page)] == ["sess-a", "sess-b", "sess-c"],
              json.dumps(rows(page), ensure_ascii=False))
        check(f"{label}: undo toast is honest", "已恢复会话「删除测试 B」" in toast_text(page),
              toast_text(page))
        page.screenshot(path=str(OUT / f"{label}-03-undone.png"))
        page.reload(wait_until="load")
        page.wait_for_selector('[data-testid="wave3-app"]', timeout=60000)
        page.wait_for_timeout(1000)
        check(f"{label}: undo survives a reload", "sess-b" in [r["id"] for r in rows(page)],
              json.dumps(rows(page), ensure_ascii=False))

        # --- 3. delete again, let the undo window lapse -> deletion stays deleted
        delete_row(page, width, "sess-b")
        wait_toast_contains(page, "删除测试 B")
        page.wait_for_timeout(6800)
        check(f"{label}: undo toast expires after ~6s",
              page.locator('[data-testid="toast"]').count() == 0)
        page.reload(wait_until="load")
        page.wait_for_selector('[data-testid="wave3-app"]', timeout=60000)
        page.wait_for_timeout(1000)
        check(f"{label}: lapsed deletion stays deleted after reload",
              [r["id"] for r in rows(page)] == ["sess-a", "sess-c"],
              json.dumps(rows(page), ensure_ascii=False))

        # --- 4. delete the active session: land on an existing row, no auto-create
        delete_row(page, width, "sess-a")
        wait_toast_contains(page, "删除测试 A")
        page.wait_for_timeout(700)
        remaining = rows(page)
        check(f"{label}: deleting the active session leaves the existing session",
              [r["id"] for r in remaining] == ["sess-c"], json.dumps(remaining, ensure_ascii=False))
        check(f"{label}: the surviving session becomes active",
              [r["id"] for r in remaining if r["active"]] == ["sess-c"])
        gate = toast_text(page)
        check(f"{label}: no 「已新建任务」 toast on delete", "已新建任务" not in gate, gate)
        check(f"{label}: no 「已新建任务」 text anywhere on the page",
              page.get_by_text("已新建任务").count() == 0)
        check(f"{label}: no unnamed auto-created row", "未命名会话" not in [r["title"] for r in remaining],
              json.dumps(remaining, ensure_ascii=False))
        page.screenshot(path=str(OUT / f"{label}-04-delete-active-no-autonew.png"))
        page.reload(wait_until="load")
        page.wait_for_selector('[data-testid="wave3-app"]', timeout=60000)
        page.wait_for_timeout(1000)
        check(f"{label}: active-delete result survives reload",
              [r["id"] for r in rows(page)] == ["sess-c"], json.dumps(rows(page), ensure_ascii=False))

        # --- 5. delete the last session: honest empty state, still undoable
        delete_row(page, width, "sess-c")
        wait_toast_contains(page, "保留测试 C")
        page.wait_for_timeout(700)
        check(f"{label}: deleting the last session shows the empty state",
              page.locator('[data-testid="recent-empty"]').is_visible() and rows(page) == [])
        check(f"{label}: last delete still offers undo",
              page.locator('[data-testid="toast-undo"]').is_visible())
        check(f"{label}: last delete does not say 已新建任务", "已新建任务" not in toast_text(page),
              toast_text(page))
        page.screenshot(path=str(OUT / f"{label}-05-delete-last-empty.png"))
        undo(page)
        page.wait_for_timeout(700)
        check(f"{label}: undo brings the last session back",
              [r["id"] for r in rows(page)] == ["sess-c"], json.dumps(rows(page), ensure_ascii=False))
        check(f"{label}: undo reopens it as the active session",
              [r["id"] for r in rows(page) if r["active"]] == ["sess-c"])
        page.screenshot(path=str(OUT / f"{label}-06-last-undone.png"))
        check(f"{label}: no page errors", not errors, "; ".join(errors[:3]))
        browser.close()


run("desktop-1440", 1440, 900)
run("narrow-540", 540, 900)

report = {"url": URL, "results": results,
          "passed": sum(1 for r in results if r["ok"]), "total": len(results),
          "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
Path("/tmp/lane-oa-delete-confirm/assertions.json").write_text(
    json.dumps(report, ensure_ascii=False, indent=2))
print(f"\n{report['passed']}/{report['total']} checks passed")
sys.exit(0 if report["passed"] == report["total"] else 1)

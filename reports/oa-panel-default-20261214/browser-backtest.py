#!/usr/bin/env python3
"""OA-PANEL-DEFAULT-20261214 · real-browser backtest (desktop + ~540px).

Asserts, against the freshly built bundle served locally:
  1. first screen: the right "模型与网关" panel is collapsed (display:none),
  2. the empty state carries no duplicated step cards (no 新建任务 / 发送消息 /
     three-step onboarding), and exactly one next step,
  3. "导入会话 JSONL" is NOT in the main sidebar, only inside the ⋯ menu,
  4. the user's expand/collapse choice survives a reload.
"""
import json
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

URL = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8877/"
OUT = Path("/tmp/lane-oa-panel-default/shots")
OUT.mkdir(parents=True, exist_ok=True)

results = []


def check(name, ok, detail=""):
    results.append({"check": name, "ok": bool(ok), "detail": detail})
    print(("PASS " if ok else "FAIL ") + name + (f" :: {detail}" if detail else ""))


def run(label, width, height):
    with sync_playwright() as p:
        browser = p.chromium.launch(args=["--no-sandbox"])
        page = browser.new_page(viewport={"width": width, "height": height},
                                device_scale_factor=1, has_touch=width <= 600)
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(URL, wait_until="load")
        page.evaluate("() => localStorage.clear()")
        page.reload(wait_until="load")
        page.wait_for_selector('[data-testid="wave3-app"]', timeout=60000)
        page.wait_for_timeout(1200)

        app = page.locator('[data-testid="wave3-app"]')
        right = page.locator("aside.oa-right")
        toggle = page.locator('[data-testid="right-toggle"]')

        # 1. panel collapsed on the first screen
        check(f"{label}: right panel is not rendered on first screen",
              not right.is_visible(), f"data-right-open={app.get_attribute('data-right-open')}")
        check(f"{label}: '模型与网关' text not visible on first screen",
              page.get_by_text("模型与网关", exact=True).count() == 0
              or not page.get_by_text("模型与网关", exact=True).first.is_visible())
        page.screenshot(path=str(OUT / f"{label}-first-screen.png"), full_page=False)

        # 2. empty state
        empty = page.locator('[data-testid="empty-state"]')
        empty_text = empty.inner_text()
        check(f"{label}: three-step onboarding cards are gone",
              all(k not in empty_text for k in ("1 新建任务", "2 填网关与 key", "3 发送消息")),
              empty_text.replace("\n", " | "))
        check(f"{label}: empty state does not repeat the sidebar/composer entries",
              "新建任务" not in empty_text and "发送消息" not in empty_text)
        check(f"{label}: empty state has no heading paragraph",
              empty.locator("h2").count() == 0)
        example = empty.locator('[data-testid="empty-example"]')
        setup = empty.locator('[data-testid="empty-open-settings"]')
        vault = empty.locator('[data-testid="empty-open-vault"]')
        cta = (1 if example.count() else 0) + (1 if setup.count() else 0) + (1 if vault.count() else 0)
        check(f"{label}: empty state offers exactly one next step", cta == 1,
              f"example={example.count()} config={setup.count()} vault={vault.count()}")
        # Not sendable yet: the single entry must name the step that actually blocks
        # sending (locked vault in the vault deployment, otherwise gateway/key).
        if setup.count() or vault.count():
            check(f"{label}: the one next step names what is actually missing",
                  ("网关与 API key" in empty_text) or ("解锁金库" in empty_text), empty_text)

        # 3. import lives in the ⋯ menu, not in the prime sidebar
        if width <= 767:
            # Narrow screens keep the sidebar as a closed drawer: open it first.
            page.locator('[data-testid="mobile-hamburger"]').click()
            page.wait_for_timeout(450)
            check(f"{label}: sidebar drawer opens under 768px",
                  page.locator('[data-testid="wave3-app"]').get_attribute("data-drawer-open") == "true")
        overflow = page.locator('[data-testid="sidebar-overflow"]')
        menu = page.locator('[data-testid="sidebar-overflow-menu"]')
        import_item = page.locator('[data-testid="session-import"]')
        check(f"{label}: overflow (⋯) trigger exists in the sidebar", overflow.count() == 1)
        check(f"{label}: import is hidden while the menu is closed", not import_item.is_visible())
        top_level = page.locator(
            'button[data-testid="session-import"]:not([data-testid="sidebar-overflow-menu"] *)')
        check(f"{label}: no import button outside the overflow menu",
              top_level.count() == 0, f"count={top_level.count()}")
        overflow.click()
        page.wait_for_timeout(250)
        check(f"{label}: ⋯ opens the overflow menu", menu.is_visible(),
              f"data-open={menu.get_attribute('data-open')}")
        check(f"{label}: '导入会话 JSONL' is inside the menu", import_item.is_visible(),
              import_item.inner_text().strip())
        check(f"{label}: import sits inside the overflow menu element",
              import_item.evaluate("el => !!el.closest('[data-testid=\\'sidebar-overflow-menu\\']')"))
        page.screenshot(path=str(OUT / f"{label}-overflow-menu.png"), full_page=False)

        # 4. preference: explicit open is remembered across a reload
        overflow.click()
        page.wait_for_timeout(150)
        if width <= 767:
            page.locator('[data-testid="sidebar-close"]').click()
            page.wait_for_timeout(350)
            check(f"{label}: drawer closes again",
                  page.locator('[data-testid="wave3-app"]').get_attribute("data-drawer-open") == "false")
        toggle.click()
        page.wait_for_timeout(350)
        check(f"{label}: clicking the header toggle opens the panel", right.is_visible(),
              f"data-right-open={app.get_attribute('data-right-open')}")
        page.screenshot(path=str(OUT / f"{label}-panel-open.png"), full_page=False)
        page.reload(wait_until="load")
        page.wait_for_selector('[data-testid="wave3-app"]', timeout=60000)
        page.wait_for_timeout(800)
        app = page.locator('[data-testid="wave3-app"]')
        right = page.locator("aside.oa-right")
        pref = page.evaluate("() => localStorage.getItem('oa-ui-right-panel-v1')")
        check(f"{label}: explicit open is remembered", pref == "open" and right.is_visible(),
              f"pref={pref}")

        # 5. explicit close is remembered too (back to the default view)
        page.locator('[data-testid="right-close"]').click()
        page.wait_for_timeout(300)
        check(f"{label}: closing stores 'closed'", page.evaluate(
            "() => localStorage.getItem('oa-ui-right-panel-v1')") == "closed")
        page.reload(wait_until="load")
        page.wait_for_selector('[data-testid="wave3-app"]', timeout=60000)
        page.wait_for_timeout(800)
        check(f"{label}: reload after close keeps the panel collapsed",
              page.locator('[data-testid="wave3-app"]').get_attribute("data-right-open") == "false")
        check(f"{label}: no page errors", not errors, "; ".join(errors[:3]))
        page.screenshot(path=str(OUT / f"{label}-after-reload.png"), full_page=False)
        browser.close()


run("desktop-1440", 1440, 900)
run("narrow-540", 540, 900)

report = {"url": URL, "results": results,
          "passed": sum(1 for r in results if r["ok"]), "total": len(results)}
Path("/tmp/lane-oa-panel-default/assertions.json").write_text(json.dumps(report, ensure_ascii=False, indent=2))
print(f"\n{report['passed']}/{report['total']} checks passed")
sys.exit(0 if report["passed"] == report["total"] else 1)

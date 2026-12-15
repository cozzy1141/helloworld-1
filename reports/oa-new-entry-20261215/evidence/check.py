import json
import os
import sys
from playwright.sync_api import sync_playwright

URL = os.environ.get("URL_", "http://127.0.0.1:8942/")
OUT = os.path.dirname(os.path.abspath(__file__))
results = []
errors = []

def check(name, passed, detail=""):
    results.append({"name": name, "pass": bool(passed), "detail": str(detail)})
    print(("PASS " if passed else "FAIL ") + name + ((" — " + str(detail)) if detail else ""))

with sync_playwright() as p:
    browser = p.chromium.launch()
    try:
        for label, viewport in [("desktop", {"width": 1280, "height": 900}), ("narrow", {"width": 540, "height": 900})]:
            ctx = browser.new_context(viewport=viewport, device_scale_factor=1)
            page = ctx.new_page()
            page_errors = []
            page.on("pageerror", lambda e: page_errors.append(str(e)))
            page.add_init_script("""
                try {
                    localStorage.clear();
                    localStorage.setItem('oa.right.open', '0');
                } catch {}
            """)
            page.goto(URL, wait_until="domcontentloaded")
            page.wait_for_selector(".oa-app", timeout=20000)
            page.wait_for_timeout(600)

            root_info = page.evaluate("""() => {
              const isVisible = (el) => {
                const cs = getComputedStyle(el);
                const r = el.getBoundingClientRect();
                return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
              };
              const all = [...document.querySelectorAll('[data-testid="new-task"]')];
              const visible = all.filter(isVisible);
              const newTaskButtons = [...document.querySelectorAll('button')].filter(b => (b.textContent || '').includes('新建任务'));
              const leftovers = [...document.querySelectorAll('[data-testid="plus-new-task"], [data-testid="composer-plus"], [data-testid="composer-plus-menu"]')];
              return {
                totalPrimary: all.length,
                visiblePrimary: visible.length,
                newTaskButtons: newTaskButtons.map(b => b.getAttribute('data-testid')),
                leftovers: leftovers.length,
                overflowItems: document.querySelectorAll('[data-testid="sidebar-overflow-menu"] [role="menuitem"]').length,
                hasComposerPlusLabel: [...document.querySelectorAll('button')].filter(b => b.getAttribute('data-testid') === 'composer-plus').length,
              };
            }""")
            if label == "desktop":
                check(f"{label}: exactly one visible new-task entry", root_info["totalPrimary"] == 1 and root_info["visiblePrimary"] == 1 and root_info["newTaskButtons"] == ["new-task"], json.dumps(root_info, ensure_ascii=False))
                check(f"{label}: no composer more-menu new-task leftovers", root_info["leftovers"] == 0 and root_info["hasComposerPlusLabel"] == 0, json.dumps(root_info, ensure_ascii=False))
            else:
                # Narrow: sidebar is a drawer, so before opening it there is 0 visible sidebar entry;
                # open it below and require the one visible entry inside the drawer.
                check(f"{label}: no duplicate new-task entries in main/composer/header", root_info["totalPrimary"] == 1 and root_info["newTaskButtons"] == ["new-task"] and root_info["leftovers"] == 0, json.dumps(root_info, ensure_ascii=False))

            # Overflow menu never carries a new-task item.
            if label == "narrow":
                page.click('[data-testid="mobile-hamburger"]')
                page.wait_for_timeout(350)
                app_open = page.evaluate("() => document.querySelector('[data-testid=\"wave3-app\"]')?.getAttribute('data-drawer-open')")
                check(f"{label}: hamburger opens sidebar drawer", app_open == "true", f"data-drawer-open={app_open}")
                drawer_new = page.evaluate("""() => {
                  const el = document.querySelector('.oa-sidebar [data-testid="new-task"]');
                  if (!el) return {ok:false};
                  const cs = getComputedStyle(el);
                  const r = el.getBoundingClientRect();
                  const hit = document.elementFromPoint(r.left + r.width/2, r.top + r.height/2);
                  return {ok:true, display: cs.display, visibility: cs.visibility, w: r.width, h: r.height,
                          left: r.left, right: r.right, top: r.top, bottom: r.bottom,
                          inViewport: r.left >= 0 && r.right <= window.innerWidth + 0.5 && r.top >= 0 && r.bottom <= window.innerHeight + 0.5,
                          hit: Boolean(hit && (hit === el || el.contains(hit)))};
                }""")
                check(f"{label}: sidebar new-task is visible/clickable inside drawer", drawer_new.get("ok") and drawer_new.get("inViewport") and drawer_new.get("hit") and drawer_new.get("w", 0) >= 60, json.dumps(drawer_new, ensure_ascii=False))
                page.screenshot(path=os.path.join(OUT, "narrow-drawer-single-entry.png"))
            else:
                page.screenshot(path=os.path.join(OUT, "desktop-single-entry.png"))

            # Open sidebar overflow menu (desktop sidebar always visible; narrow drawer open).
            page.click('[data-testid="sidebar-overflow"]')
            page.wait_for_timeout(200)
            menu_info = page.evaluate("""() => {
              const menu = document.querySelector('[data-testid="sidebar-overflow-menu"]');
              if (!menu) return {ok:false};
              const items = [...menu.querySelectorAll('[role="menuitem"]')].map(x => (x.textContent || '').trim());
              return {ok:true, open: menu.getAttribute('data-open'), items,
                      hasNewTask: items.some(t => t.includes('新建任务')),
                      hasImport: Boolean(menu.querySelector('[data-testid="session-import"]'))};
            }""")
            check(f"{label}: overflow menu has no new-task item", menu_info.get("ok") and menu_info.get("open") == "true" and not menu_info.get("hasNewTask") and menu_info.get("hasImport"), json.dumps(menu_info, ensure_ascii=False))
            page.keyboard.press("Escape")
            page.wait_for_timeout(200)

            if label == "narrow":
                # Reopen drawer for global/new-task actions from the drawer context.
                page.click('[data-testid="mobile-hamburger"]')
                page.wait_for_timeout(250)

            # Global search has no new-task command item; shortcut still works.
            page.keyboard.press("Control+k")
            page.wait_for_selector('[data-testid="global-search-layer"]', timeout=5000)
            search_initial = page.evaluate("""() => {
              const layer = document.querySelector('[data-testid="global-search-layer"]');
              const items = [...layer.querySelectorAll('button, [role="menuitem"], [role="option"]')]
                .map(x => ({testid: x.getAttribute('data-testid'), text: (x.textContent || '').trim()}));
              return {itemCount: items.length,
                      forbidden: items.filter(x => x.text.includes('新建任务') || x.testid === 'plus-new-task'),
                      close: Boolean(layer.querySelector('[data-testid="global-search-close"]'))};
            }""")
            check(f"{label}: Ctrl+K opens global search (shortcut preserved)", search_initial.get("close"), json.dumps(search_initial, ensure_ascii=False))
            check(f"{label}: global search has no new-task item", len(search_initial.get("forbidden", [])) == 0, json.dumps(search_initial.get("forbidden"), ensure_ascii=False))
            page.fill('[data-testid="global-search-input"]', "新建任务")
            page.wait_for_timeout(220)
            search_typed = page.evaluate("""() => {
              const layer = document.querySelector('[data-testid="global-search-layer"]');
              const items = [...layer.querySelectorAll('button, [role="menuitem"], [role="option"]')]
                .map(x => ({testid: x.getAttribute('data-testid'), text: (x.textContent || '').trim()}));
              return {forbidden: items.filter(x => x.text.includes('新建任务') || x.testid === 'plus-new-task'),
                      inputValue: layer.querySelector('[data-testid="global-search-input"]')?.value};
            }""")
            check(f"{label}: typed global search still has no new-task command", len(search_typed.get("forbidden", [])) == 0 and search_typed.get("inputValue") == "新建任务", json.dumps(search_typed, ensure_ascii=False))
            page.keyboard.press("Escape")
            page.wait_for_timeout(200)

            if label == "narrow":
                # Drawer was closed by Esc? ensure open for click.
                open_attr = page.evaluate("() => document.querySelector('[data-testid=\"wave3-app\"]')?.getAttribute('data-drawer-open')")
                if open_attr != "true":
                    page.click('[data-testid="mobile-hamburger"]')
                    page.wait_for_timeout(250)

            before = page.evaluate("() => document.querySelector('[data-testid=\"wave3-app\"]')?.getAttribute('data-session-rev')")
            page.click('.oa-sidebar [data-testid="new-task"]')
            page.wait_for_timeout(250)
            after_info = page.evaluate("""() => ({
              rev: document.querySelector('[data-testid="wave3-app"]')?.getAttribute('data-session-rev'),
              drawer: document.querySelector('[data-testid="wave3-app"]')?.getAttribute('data-drawer-open'),
              recent: Boolean(document.querySelector('[data-testid="recent-task-0"]')),
              toast: (document.querySelector('[data-testid="toast"]')?.textContent || '').trim(),
              newTaskCount: document.querySelectorAll('[data-testid="new-task"]').length,
            })""")
            check(f"{label}: sidebar new-task still creates a real session", after_info.get("rev") != before and after_info.get("recent"), json.dumps({"before": before, **after_info}, ensure_ascii=False))
            if label == "narrow":
                check(f"{label}: drawer closes after starting new task", after_info.get("drawer") == "false", f"data-drawer-open={after_info.get('drawer')}")

            check(f"{label}: no page errors", len(page_errors) == 0, " | ".join(page_errors))
            if page_errors:
                errors.extend(page_errors)
            ctx.close()
    finally:
        browser.close()

failed = [r for r in results if not r["pass"]]
with open(os.path.join(OUT, "browser-verify.json"), "w", encoding="utf-8") as f:
    json.dump({"url": URL, "total": len(results), "passed": len(results) - len(failed), "failed": len(failed), "results": results, "pageErrors": errors}, f, ensure_ascii=False, indent=2)
print(f"RESULT {len(results) - len(failed)}/{len(results)} passed, pageErrors={len(errors)}")
sys.exit(1 if failed else 0)

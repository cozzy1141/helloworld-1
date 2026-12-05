#!/usr/bin/env python3
"""F2/F3 真实浏览器证据（手工脚本，不参与 pytest 收集）。

用途：起一个本地 admin 服务后，驱动 headless Chromium 走完导入表单，断言
  - 422 时页面展示 results[].error（不是只有 "HTTP 422"）
  - 失败路径（单条 / 批量）同样清空口令输入，页面序列化无 token 明文
前置：pip install playwright && python3 -m playwright install chromium
用法：修改 BASE 指向本地服务（默认 127.0.0.1:8791），
      python3 harness/admin_app.py --set-password --password test-password-123
      python3 tests/manual/browser_pool_import_evidence.py
"""
import json, time
from playwright.sync_api import sync_playwright

BASE = "http://127.0.0.1:8791"
FAKE = "faketokenFAKE1234567890abcdef"
MASK = FAKE[:4] + "****" + FAKE[-4:]

with sync_playwright() as pw:
    b = pw.chromium.launch()
    ctx = b.new_context()
    page = ctx.new_page()
    page.goto(BASE + "/", wait_until="load")
    page.fill("#password", "test-password-123")
    page.press("#password", "Enter")
    page.wait_for_selector("#who", timeout=15000)
    page.click("button[data-tab=\"pools\"]")
    page.wait_for_selector("#poolImportProvider", state="visible", timeout=15000)
    time.sleep(1)

    print("A. modelscope 假 token 导入（真实浏览器）")
    page.select_option("#poolImportProvider", "modelscope")
    page.fill("#poolImportSlug", "msfake2")
    page.fill("#poolImportUser", "cn")
    page.fill("#poolImportToken", FAKE)
    page.click("#poolImportBtn")
    page.wait_for_function(
        "() => { const t = document.querySelector('#poolImportResult').textContent;"
        " return t && !t.includes('探针验证中'); }", timeout=60000)
    time.sleep(0.5)
    out = page.inner_text("#poolImportResult")
    tok_val = page.input_value("#poolImportToken")
    toast = page.inner_text("#toast")
    print("   resultText:", json.dumps(out, ensure_ascii=False))
    print("   tokenInputValue:", repr(tok_val), "(应为空)")
    print("   toast:", json.dumps(toast, ensure_ascii=False))

    # 页面序列化里是否有明文
    html = page.content()
    print("   page_html_contains_token:", FAKE in html, "(应为 False)")
    print("   page_html_contains_masked_echo:", MASK in html)

    print("B. kaggle 假 token 导入（真实浏览器）")
    page.select_option("#poolImportProvider", "kaggle")
    page.fill("#poolImportSlug", "kgfake2")
    page.fill("#poolImportUser", "fakeuser")
    page.fill("#poolImportToken", FAKE)
    page.click("#poolImportBtn")
    page.wait_for_function(
        "() => { const t = document.querySelector('#poolImportResult').textContent;"
        " return t && !t.includes('探针验证中'); }", timeout=60000)
    time.sleep(0.5)
    out2 = page.inner_text("#poolImportResult")
    print("   resultText:", json.dumps(out2, ensure_ascii=False))
    print("   tokenInputValue:", repr(page.input_value("#poolImportToken")), "(应为空)")
    print("   page_html_contains_token:", FAKE in page.content(), "(应为 False)")

    print("C. 批量模式失败同样清空")
    page.select_option("#poolImportProvider", "modelscope")
    page.fill("#poolImportBatch", json.dumps({"slug":"msfake3","site":"cn","token":FAKE}))
    page.click("#poolImportBatchBtn")
    page.wait_for_function(
        "() => { const t = document.querySelector('#poolImportResult').textContent;"
        " return t && !t.includes('探针验证中'); }", timeout=60000)
    time.sleep(0.5)
    print("   batchValue:", repr(page.input_value("#poolImportBatch")), "(应为空)")
    print("   resultText:", json.dumps(page.inner_text("#poolImportResult"), ensure_ascii=False))
    print("   page_html_contains_token:", FAKE in page.content(), "(应为 False)")

    b.close()

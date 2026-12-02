/**
 * OA-CSPFIX (`reports/oa-container-csp-fix-20261202.md`).
 *
 * 1876 真机复测（oa-pyodide-shipverify-20261202 @ 367dd71）唯一的 FAIL 是 V3
 * WebContainer：应用内 /lab 70s 停在 `WebContainer.boot()`。根因是 CONTAINER_CSP 的
 * `frame-src` 只放行 `https://*.stackblitz.io`，而 boot 会在页内挂一个 bare
 * `https://stackblitz.com` 的 iframe → 被 CSP 拦掉，boot 永不 resolve。
 * 对照实验：删掉 CSP 同页 12s 完成 boot + 文件 IO + `node -e 6*7` → 42；套回原样 CSP 复挂。
 *
 * 本文件锁两件事：
 *  F1 — `frame-src` 必须含 bare `https://stackblitz.com`，且原有两条不丢；
 *        /lab 复用 CONTAINER_CSP（LAB_CSP = CONTAINER_CSP），因此对两个页面同时生效。
 *  F2 — /lab 的 badge 只说真话：boot 进行中「启动中 Ns」、成功后「就绪」、失败/超时
 *       「启动失败：<可读原因>」；静态 HTML 里不得再出现恒亮的「就绪」。
 *
 * 消融（必须变红）：把 `#b-state` 的初始文案改回「就绪」，或把 `setBootState('ready')`
 * 提到 boot resolve 之前，本文件的 F2 用例即失败。见报告 §F2 消融记录。
 *
 * 运行：tests/run_oa_container_csp_fix_20261202.sh（tsc → {"type":"module"} → node --test）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as {
  JSDOM: new (
    html: string,
    options: { url?: string; runScripts?: string; beforeParse?: (win: any) => void },
  ) => { window: any };
};

const REPO_ROOT = process.env.OA_REPO_ROOT || join(__dirname, "..");
const SRC_PATH = join(REPO_ROOT, "src", "index.js");

function readSrc(): string {
  return readFileSync(SRC_PATH, "utf8");
}

/** Pull `var X = [ ... ].join("; ")` out of src/index.js as a real array. */
function readCspArray(src: string, name: string): string[] {
  const marker = `var ${name} = [`;
  const start = src.indexOf(marker);
  assert.ok(start >= 0, `${name} 定义未找到`);
  const bodyStart = start + marker.length;
  const end = src.indexOf("].join(", bodyStart);
  assert.ok(end >= 0, `${name} 结束标记未找到`);
  const literal = src.slice(bodyStart, end);
  // 只在测试侧求值：字面量数组，无插值/副作用。
  const value = new Function(`return [${literal}];`)();
  assert.ok(Array.isArray(value) && value.length > 0, `${name} 不是非空数组`);
  return value as string[];
}

/** LAB_HTML is a plain template literal (no ${} inside) — evaluate it verbatim. */
function readLabHtml(src: string): string {
  const marker = "var LAB_HTML = `";
  const start = src.indexOf(marker);
  assert.ok(start >= 0, "LAB_HTML 定义未找到");
  const bodyStart = start + marker.length;
  const end = src.indexOf("`;\nfunction labReply", bodyStart);
  assert.ok(end >= 0, "LAB_HTML 结束标记未找到");
  const literal = src.slice(bodyStart, end);
  return new Function("return `" + literal + "`;")() as string;
}

function cspDirective(csp: string[], name: string): string[] {
  const dir = csp.find((d) => d.startsWith(name + " "));
  assert.ok(dir, `${name} 指令缺失`);
  return dir.split(/\s+/).slice(1);
}

// ───────────────────────────── F1 ─────────────────────────────

test("F1: CONTAINER_CSP frame-src 放行 bare https://stackblitz.com（1876 V3 根因）", () => {
  const csp = readCspArray(readSrc(), "CONTAINER_CSP");
  const frameSrc = cspDirective(csp, "frame-src");
  assert.ok(
    frameSrc.includes("https://stackblitz.com"),
    `frame-src 缺 https://stackblitz.com，实际: ${frameSrc.join(" ")}`,
  );
  // 原有放行不得丢（容器页 / 预览 iframe 仍需要）
  assert.ok(frameSrc.includes("https://*.webcontainer.io"), "frame-src 丢了 *.webcontainer.io");
  assert.ok(frameSrc.includes("https://*.stackblitz.io"), "frame-src 丢了 *.stackblitz.io");
});

test("F1: /lab 复用 CONTAINER_CSP，frame-src 修复对 /lab 同时生效", () => {
  const src = readSrc();
  assert.match(src, /var LAB_CSP = CONTAINER_CSP;/, "LAB_CSP 不再复用 CONTAINER_CSP（本测试前提失效）");
  const csp = readCspArray(src, "CONTAINER_CSP").join("; ");
  assert.match(src, /"Content-Security-Policy": CONTAINER_CSP,/, "containerReply 未下发 CONTAINER_CSP");
  assert.match(src, /"Content-Security-Policy": LAB_CSP,/, "labReply 未下发 LAB_CSP");
  assert.match(csp, /frame-src [^;]*https:\/\/stackblitz\.com/);
  // ASSET_CSP 的 wasm-unsafe-eval 与 V2 Pyodide 承重口径不得回退（1876 已验）
  const assetCsp = readCspArray(src, "ASSET_CSP").join("; ");
  assert.match(assetCsp, /'wasm-unsafe-eval'/, "ASSET_CSP 丢了 'wasm-unsafe-eval'（V2 Pyodide 承重）");
});

test("F1b: boot 页不能下发 Referrer-Policy: no-referrer（第二根因，实测承重）", () => {
  const src = readSrc();
  // 实测：同一份 CSP + 同一页面，只要响应头是 no-referrer，stackblitz.com/headless 的
  // iframe 请求就没有 Referer 且永不返回（pending >60s）；改成 strict-origin-when-cross-origin
  // 后 7s boot 完成。所以两个 boot 页都不能再发 no-referrer。
  for (const fn of ["containerReply", "labReply"]) {
    const start = src.indexOf(`function ${fn}() {`);
    assert.ok(start >= 0, `${fn} 未找到`);
    const end = src.indexOf("__name(", start);
    const body = src.slice(start, end);
    assert.doesNotMatch(body, /"Referrer-Policy": "no-referrer"/, `${fn} 又下发 no-referrer：boot 会挂死`);
    assert.match(
      body,
      /"Referrer-Policy": "strict-origin-when-cross-origin"/,
      `${fn} 应下发 strict-origin-when-cross-origin（跨源只发 origin，满足 stackblitz iframe）`,
    );
  }
});

// ───────────────────────────── F2 ─────────────────────────────

interface LabHarness {
  win: any;
  dom: any;
  bootState: () => { state: string; reason: string; booted: boolean; elapsedSec: number; badgeState: string };
  badge: () => string;
  bootBadge: () => string;
  click: (id: string) => void;
  close: () => void;
}

const LAB_HTML = readLabHtml(readSrc());

function makeLab(factory: () => any, opts: { timeoutMs?: number; isolated?: boolean } = {}): LabHarness {
  const dom = new JSDOM(LAB_HTML, {
    url: "https://app.example/lab",
    runScripts: "dangerously",
    beforeParse(win: any) {
      Object.defineProperty(win, "crossOriginIsolated", { value: opts.isolated !== false, configurable: true });
      win.__piWebContainerFactory = factory;
      if (opts.timeoutMs) win.__piLabBootTimeoutMs = opts.timeoutMs;
    },
  });
  const win = dom.window;
  const $ = (id: string) => win.document.getElementById(id);
  return {
    win,
    dom,
    bootState: () => win.__piLabBootState(),
    badge: () => $("b-state").textContent,
    bootBadge: () => $("b-boot").textContent,
    click: (id: string) => $("btn-boot").click(),
    close: () => dom.window.close(),
  };
}

function fakeInstance() {
  const handlers: Record<string, Array<(...a: any[]) => void>> = {};
  return {
    on(ev: string, fn: (...a: any[]) => void) { (handlers[ev] ||= []).push(fn); },
    teardown() {},
    mount: async () => {},
    spawn: async () => ({ exit: Promise.resolve(0), output: { getReader: () => ({ read: async () => ({ done: true }) }) }, kill() {} }),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("F2: 静态 HTML 不再预置恒亮「就绪」（消融护栏）", () => {
  const html = readLabHtml(readSrc());
  assert.doesNotMatch(
    html,
    /id="b-state"[^>]*>\s*就绪/,
    "#b-state 的初始文案又变回「就绪」：boot 挂死时会撒谎，禁止",
  );
  assert.match(html, /id="b-state"[^>]*>\s*待启动/, "#b-state 初始应为「待启动」");
});

test("F2: 初始态=待启动，boot 挂死时显示「启动中 Ns」而不是「就绪」", async () => {
  const h = makeLab(() => ({ boot: () => new Promise(() => {}) })); // boot 永不 resolve（复刻 1876 的 70s 挂死）
  try {
    assert.equal(h.bootState().state, "idle");
    assert.equal(h.badge(), "待启动");
    assert.equal(h.bootBadge(), "运行时：未启动");

    h.click("btn-boot");
    await sleep(30);
    assert.equal(h.bootState().state, "booting");
    assert.match(h.badge(), /^启动中 \d+s$/, `boot 进行中必须显示启动中，实际 ${h.badge()}`);
    assert.equal(h.bootBadge(), "运行时：启动中 ");

    // 挂死期间逐帧取样：任何一帧出现「就绪」都是撒谎
    for (let i = 0; i < 12; i++) {
      await sleep(100);
      assert.notEqual(h.badge(), "就绪", `第 ${i} 帧 badge 撒谎为就绪（boot 未完成）`);
      assert.equal(h.bootState().booted, false);
      assert.equal(h.bootState().state, "booting");
    }
    // 秒表在走（≥1s 时文案带数字）
    assert.match(h.badge(), /^启动中 [1-9]\d*s$/);
  } finally {
    h.close();
  }
});

test("F2: LAB 内联脚本里的正则必须是双反斜杠（模板字面量会吐掉单 \\s）", () => {
  const html = readLabHtml(readSrc());
  // 回归事故：写成 /\s+/g 时，外层模板字面量把它变成 /s+/g，徽标文字里的 “60s”/“frame-src”
  // 会被当成 s 串替换掉（“60 内完成…frame- rc”）。
  assert.ok(html.includes("/\\s+/g"), "shortReason 的正则丢了反斜杠（会被替换成 /s+/g）");
  assert.ok(!html.includes("/s+/g"), "LAB 脚本里出现 /s+/g：模板字面量把 \\s 吃掉了");
});

test("F2: boot 超时 → 失败态 + 可读原因（不再挂死在启动中/就绪）", async () => {
  const h = makeLab(() => ({ boot: () => new Promise(() => {}) }), { timeoutMs: 1000 });
  try {
    h.click("btn-boot");
    await sleep(80);
    assert.equal(h.bootState().state, "booting");
    await sleep(1200);
    const st = h.bootState();
    assert.equal(st.state, "failed");
    assert.match(h.badge(), /^启动失败：启动超时/, `实际 ${h.badge()}`);
    assert.match(st.reason, /启动超时/);
    assert.match(st.reason, /stackblitz\.com/, "失败原因须指向 frame-src（可读、可行动）");
    // 原因里的秒/域名不得被正则吃掉（\s vs s 回归护栏）
    assert.match(h.badge(), /1s 内未完成/, `秒数被吃掉了：${h.badge()}`);
    assert.match(h.badge(), /frame-src/, `frame-src 被吃掉了：${h.badge()}`);
    assert.equal(h.bootBadge(), "运行时：启动失败");
    assert.match(h.win.document.getElementById("b-state").className, /bad/);
    // 超时后允许重试：bootPromise 已释放
    h.win.__piLabBootTimeoutMs = 500;
    h.click("btn-boot");
    await sleep(20);
    assert.equal(h.bootState().state, "booting", "超时后应可重新进入启动中");
  } finally {
    h.close();
  }
});

test("F2: boot 成功 → 才能出现「就绪」", async () => {
  const h = makeLab(() => ({ boot: async () => fakeInstance() }));
  try {
    h.click("btn-boot");
    await sleep(60);
    assert.equal(h.bootState().state, "ready");
    assert.equal(h.bootState().booted, true);
    assert.equal(h.badge(), "就绪");
    assert.match(h.win.document.getElementById("b-state").className, /badge ok/);
    assert.equal(h.bootBadge(), "运行时：就绪");
  } finally {
    h.close();
  }
});

test("F2: boot 失败 → 「启动失败：<原因>」且不显示就绪", async () => {
  const h = makeLab(() => ({
    boot: () => Promise.reject(new Error("WebContainer: frame blocked by CSP (stackblitz.com)")),
  }));
  try {
    h.click("btn-boot");
    await sleep(80);
    const st = h.bootState();
    assert.equal(st.state, "failed");
    assert.equal(st.booted, false);
    assert.match(h.badge(), /^启动失败：WebContainer: frame blocked by CSP/);
    assert.notEqual(h.badge(), "就绪");
    assert.equal(h.bootBadge(), "运行时：启动失败");
  } finally {
    h.close();
  }
});

test("F2: 未跨源隔离 → 立即失败态（不空转、不显示就绪）", async () => {
  const h = makeLab(() => ({ boot: async () => fakeInstance() }), { isolated: false });
  try {
    h.click("btn-boot");
    await sleep(40);
    const st = h.bootState();
    assert.equal(st.state, "failed");
    assert.match(h.badge(), /^启动失败：未跨源隔离/);
    assert.equal(h.bootBadge(), "运行时：启动失败");
  } finally {
    h.close();
  }
});

/**
 * Wave 3 发布入口切换回归（2026-12-12 lane）。
 *
 * 背景：CNB main push 流水线在 `scripts/build-wave3-release.sh` 处确定性失败——
 * 旧逻辑要求 index.html 里已有一行 `src="/assets/wave3-app-...`，而 f47ff0d/7995027
 * 之后入口是 `index-<hash>.js`（93e79cb 是 index-5285dcbc10.js），wave3 行数为 0，
 * 于是 `expected one live wave3 entry, found 0` 直接 SystemExit，后面的 dry-run /
 * seed / deploy / verify 全都不执行，线上一直停在旧包。
 *
 * 现在入口切换由 `scripts/wave3_entry.py` 承接：匹配唯一的
 * `type="module"` + `src="/assets/<任意名>.js"` 行并改写 src。
 * 本测试覆盖：
 *   A. 当前真实形态（index-<hash>.js）输入可成功切到 wave3-app-<hash>.js；
 *   B. 已是 wave3-app-*.js 的输入仍可切换（回归 / 幂等）；
 *   C. 0 个模块入口 -> 非零退出，报 found 0（保留断言强度）；
 *   D. 2 个模块入口 -> 非零退出，报 found 2，且文件不被改写；
 *   E. 非模块（defer）脚本与样式引用不被误改；
 *   F. 静态守卫：build 脚本不再要求预置 wave3 行、verify 脚本不再写死旧资产名。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 全量套件会 tsc 到 /tmp 并把 scripts/ 一起拷过去、导出 OA_REPO_ROOT；
// 直接在本仓库里跑时本文件位于 tests/ 下，两种定位都成立。
const REPO = process.env.OA_REPO_ROOT || path.join(HERE, "..");
const SCRIPT = path.join(REPO, "scripts", "wave3_entry.py");

/** 与 public/index.html 同形的片段：defer 日志脚本 + 单个 module 入口 + 样式。 */
function indexHtml(entries: string[]): string {
  const moduleTags = entries
    .map((e) => `    <script type="module" crossorigin src="/assets/${e}"></script>`)
    .join("\n");
  return [
    "<!doctype html>",
    "<html>",
    "  <head>",
    '    <script defer src="/assets/pi-logger-c5fd8d090d.js"></script>',
    moduleTags,
    '    <link rel="stylesheet" crossorigin href="/assets/index-7282b95bd7.css">',
    "  </head>",
    "  <body><div id=\"app\"></div></body>",
    "</html>",
    "",
  ].join("\n");
}

function tmpIndex(html: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "oa-wave3-entry-"));
  const file = path.join(dir, "index.html");
  writeFileSync(file, html, "utf-8");
  return file;
}

function run(...args: string[]) {
  return spawnSync("python3", [SCRIPT, ...args], { encoding: "utf-8" });
}

function switchTo(file: string, entry: string) {
  return run("switch", "--index", file, "--entry", entry);
}

test("A. 当前 index-<hash>.js 入口可切到 wave3-app-<hash>.js", () => {
  const file = tmpIndex(indexHtml(["index-5285dcbc10.js"]));
  try {
    const r = switchTo(file, "wave3-app-1a2b3c4d5e.js");
    assert.equal(r.status, 0, r.stderr);
    const html = readFileSync(file, "utf-8");
    assert.match(html, /<script type="module" crossorigin src="\/assets\/wave3-app-1a2b3c4d5e\.js"><\/script>/);
    assert.doesNotMatch(html, /index-5285dcbc10\.js/);
    // E. 非模块脚本与样式引用原样保留
    assert.match(html, /<script defer src="\/assets\/pi-logger-c5fd8d090d\.js"><\/script>/);
    assert.match(html, /href="\/assets\/index-7282b95bd7\.css"/);
    assert.equal(run("resolve", "--index", file).stdout.trim(), "wave3-app-1a2b3c4d5e.js");
  } finally {
    rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test("B. 已是 wave3-app-*.js 的入口仍可切换（幂等/回归）", () => {
  const file = tmpIndex(indexHtml(["wave3-app-EFfM59WD.js"]));
  try {
    const r = switchTo(file, "wave3-app-9f8e7d6c5b.js");
    assert.equal(r.status, 0, r.stderr);
    const html = readFileSync(file, "utf-8");
    assert.match(html, /src="\/assets\/wave3-app-9f8e7d6c5b\.js"/);
    assert.doesNotMatch(html, /wave3-app-EFfM59WD\.js/);

    // 切到同名 bundle 时保持幂等（重复执行不改变文件内容）
    const again = switchTo(file, "wave3-app-9f8e7d6c5b.js");
    assert.equal(again.status, 0, again.stderr);
    assert.equal(readFileSync(file, "utf-8"), html);
  } finally {
    rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test("C. 0 个模块入口时报 found 0 并非零退出", () => {
  const file = tmpIndex(indexHtml([]));
  try {
    const before = readFileSync(file, "utf-8");
    const r = switchTo(file, "wave3-app-1a2b3c4d5e.js");
    assert.notEqual(r.status, 0, "没有模块入口必须失败，不能被静默跳过");
    assert.match(r.stderr, /found 0/);
    assert.equal(readFileSync(file, "utf-8"), before);
  } finally {
    rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test("D. 多于 1 个模块入口时报 found 2 并保持文件原样", () => {
  const file = tmpIndex(indexHtml(["index-5285dcbc10.js", "index-ca374d806f.js"]));
  try {
    const before = readFileSync(file, "utf-8");
    const r = switchTo(file, "wave3-app-1a2b3c4d5e.js");
    assert.notEqual(r.status, 0, "多入口必须失败，不能猜");
    assert.match(r.stderr, /found 2/);
    assert.equal(readFileSync(file, "utf-8"), before);
  } finally {
    rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test("F. 真实 public/index.html（若在仓库里）也是唯一模块入口且可切换", () => {
  const real = path.join(REPO, "public", "index.html");
  if (!existsSync(real)) {
    // 全量套件只把 src/ 与 scripts/ 拷到临时目录，没有 public/；此时由 A-D 覆盖。
    return;
  }
  const entry = run("resolve", "--index", real);
  assert.equal(entry.status, 0, entry.stderr);
  const name = entry.stdout.trim();
  assert.match(name, /^[A-Za-z0-9._-]+\.js$/);

  // 在真实文件副本上切换，不动工作区（流水线里 public/index.html 已被 build 切换过，
  // 但 CI 阶段在 build 之后执行本套件，所以这里必须自证两条入口形态都能跑通）。
  const file = tmpIndex(readFileSync(real, "utf-8"));
  try {
    const r = switchTo(file, "wave3-app-deadbeef01.js");
    assert.equal(r.status, 0, r.stderr);
    assert.match(readFileSync(file, "utf-8"), /src="\/assets\/wave3-app-deadbeef01\.js"/);
  } finally {
    rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test("G. 静态守卫：build 不再要求预置 wave3 行，verify 不再写死旧资产", () => {
  const build = readFileSync(path.join(REPO, "scripts", "build-wave3-release.sh"), "utf-8");
  assert.match(build, /wave3_entry\.py switch/);
  assert.doesNotMatch(build, /expected one live wave3 entry/);
  assert.doesNotMatch(build, /needle = 'src="\/assets\/wave3-app-/);

  const verify = readFileSync(path.join(REPO, "scripts", "verify_online.sh"), "utf-8");
  assert.doesNotMatch(verify, /index-ca374d806f\.js/);
  assert.match(verify, /wave3-app-\*\.js/);
  assert.match(verify, /moxuna/);
});

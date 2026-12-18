/**
 * OA-REMOVE-VAULT regression guard (2026-12-18 beta promotion audit).
 *
 * 金库移除已在 beta 源码与 live bundle 落地；本测试只做静态守卫，
 * 防止后续改动把金库入口/文案/模块重新带回 beta。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 全量套件会把 src/scripts 拷到临时 OUT 并导出 OA_REPO_ROOT；public/ 只在仓库根，
// 而套件运行时 cwd 仍是仓库根，所以 public 优先从 cwd 找。
const REPO = process.env.OA_REPO_ROOT && existsSync(path.join(process.env.OA_REPO_ROOT, "src"))
  ? process.env.OA_REPO_ROOT
  : existsSync(path.join(process.cwd(), "src"))
    ? process.cwd()
    : path.join(HERE, "..");
const PUBLIC_ROOT = existsSync(path.join(process.cwd(), "public", "index.html"))
  ? process.cwd()
  : REPO;

const REMOVED_FILES = [
  "src/ui/VaultUnlockPanel.tsx",
  "src/ui/SnapshotStoragePanel.tsx",
  "src/execution/vault-session.ts",
  "src/execution/secret-vault.ts",
  "src/execution/host-credentials.ts",
  "src/execution/vault-snapshot-bridge.ts",
  "src/app/credential-guide.ts",
  "src/app/entry-secret-source.ts",
  "src/app/host-vault-wiring.ts",
  "src/providers/credential.ts",
];

const FORBIDDEN_UI_TOKENS = ["解锁金库", "设置金库", "VaultUnlockPanel", "secret-vault"];
const FORBIDDEN_RUNTIME_TOKEN = "VAULT_LOCKED";

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walkFiles(full, out);
    else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(name)) out.push(full);
  }
  return out;
}

/** 去掉整行注释，避免把解释历史错误码的注释误判为运行时入口。 */
function stripLineComments(source: string): string {
  return source
    .split(/\r?\n/)
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith("//") || t.startsWith("*") || t.startsWith("/*"));
    })
    .join("\n");
}

test("金库相关模块文件已从源码删除", () => {
  for (const rel of REMOVED_FILES) {
    assert.equal(
      existsSync(path.join(REPO, rel)),
      false,
      `旧金库模块不应恢复存在: ${rel}`,
    );
  }
});

test("src 源码不含金库 UI 文案或运行时 VAULT_LOCKED 分支", () => {
  const srcDir = path.join(REPO, "src");
  assert.ok(existsSync(srcDir), "src/ 应存在");
  const files = walkFiles(srcDir);
  assert.ok(files.length > 0, "src/ 应至少有源码文件");
  for (const file of files) {
    const raw = readFileSync(file, "utf8");
    const code = stripLineComments(raw);
    const rel = path.relative(REPO, file);
    for (const token of FORBIDDEN_UI_TOKENS) {
      assert.equal(
        raw.includes(token),
        false,
        `${rel} 不应再出现金库入口/文案: ${token}`,
      );
    }
    assert.equal(
      code.includes(FORBIDDEN_RUNTIME_TOKEN),
      false,
      `${rel} 非注释代码不应再出现运行时分之 ${FORBIDDEN_RUNTIME_TOKEN}`,
    );
  }
});

test("live 入口存在、唯一且 bundle 不含金库残留", () => {
  const indexFile = path.join(PUBLIC_ROOT, "public", "index.html");
  if (!existsSync(indexFile)) {
    // 全量套件可能没有 public/；此时前两项静态守卫已覆盖源码面。
    return;
  }
  const html = readFileSync(indexFile, "utf8");
  const moduleEntries = [...html.matchAll(/<script[^>]*type="module"[^>]*src="\/assets\/([^"]+\.js)"/g)];
  assert.equal(moduleEntries.length, 1, "index.html 必须恰好有一个 type=module 主入口");
  const entry = moduleEntries[0][1];
  const bundlePath = path.join(PUBLIC_ROOT, "public", "assets", entry);
  assert.ok(existsSync(bundlePath), `live 入口文件应存在: public/assets/${entry}`);
  const bundle = readFileSync(bundlePath, "utf8");
  for (const token of [FORBIDDEN_RUNTIME_TOKEN, ...FORBIDDEN_UI_TOKENS]) {
    assert.equal(bundle.includes(token), false, `live bundle ${entry} 不应含金库残留: ${token}`);
  }
});

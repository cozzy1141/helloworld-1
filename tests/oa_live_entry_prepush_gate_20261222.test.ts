/**
 * OA-VERIFY46-LIVE-ENTRY: a merge can bring source changes into beta while
 * public/index.html still points at the previous build. Post-push CI notices
 * it, but by then the stale merge is already on beta. This guards the pre-push
 * gate that refuses to publish a stale live entry to beta/main.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = process.env.OA_REPO_ROOT || path.join(HERE, "..");
const HOOK = path.join(REPO, "scripts", "hooks", "pre-push");

function run(
  cwd: string,
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env
) {
  return spawnSync(cmd, args, { cwd, encoding: "utf-8", env });
}

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  const r = run(cwd, "git", args, env);
  assert.equal(
    r.status,
    0,
    `git ${args.join(" ")}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`
  );
  return r;
}

function setupRepo(): {
  root: string;
  remote: string;
  repo: string;
  env: NodeJS.ProcessEnv;
} {
  const root = mkdtempSync(path.join(tmpdir(), "oa-live-entry-gate-"));
  const remote = path.join(root, "remote.git");
  const repo = path.join(root, "repo");
  const home = path.join(root, "home");
  mkdirSync(home);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"),
    CHECK_LOG: path.join(root, "checks.log"),
  };
  git(root, ["init", "--bare", remote], env);
  git(root, ["init", "-b", "beta", repo], env);
  git(repo, ["config", "user.email", "lane@test"], env);
  git(repo, ["config", "user.name", "lane"], env);

  mkdirSync(path.join(repo, "scripts"), { recursive: true });
  const stub = path.join(repo, "scripts", "build-wave3-release.sh");
  writeFileSync(
    stub,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      'echo "check" >> "$CHECK_LOG"',
      'if [ -f .stale ]; then',
      '  echo "STALE committed bundle: public/index.html -> /assets/wave3-app-old.js" >&2',
      "  exit 1",
      "fi",
      'echo "wave3 bundle fresh: /assets/wave3-app-new.js"',
      "",
    ].join("\n")
  );
  chmodSync(stub, 0o755);
  writeFileSync(path.join(repo, "README.md"), "fixture\n");
  git(repo, ["add", "."], env);
  git(repo, ["commit", "-m", "fixture base"], env);
  git(repo, ["remote", "add", "origin", remote], env);
  // Install the hook only after the baseline push: the gate must not be
  // required for creating the fixture itself.
  git(repo, ["push", "-u", "origin", "beta"], env);
  return { root, remote, repo, env };
}

function installHook(repo: string): void {
  const hooks = path.join(repo, ".git", "hooks");
  mkdirSync(hooks, { recursive: true });
  const dst = path.join(hooks, "pre-push");
  copyFileSync(HOOK, dst);
  chmodSync(dst, 0o755);
}

function checks(root: string): string[] {
  const file = path.join(root, "checks.log");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf-8").trim().split("\n").filter(Boolean);
}

test("pre-push gate blocks a stale live entry on beta and leaves the remote head untouched", () => {
  const { root, remote, repo, env } = setupRepo();
  try {
    installHook(repo);
    const before = git(remote, ["rev-parse", "beta"], env).stdout.trim();

    writeFileSync(path.join(repo, "note.txt"), "source change\n");
    git(repo, ["add", "note.txt"], env);
    git(repo, ["commit", "-m", "source change"], env);
    writeFileSync(path.join(repo, ".stale"), "stale\n");
    git(repo, ["add", ".stale"], env);
    git(repo, ["commit", "-m", "stale live entry"], env);

    const blocked = run(repo, "git", ["push", "origin", "beta"], env);
    assert.notEqual(blocked.status, 0, "stale push must be refused");
    assert.match(blocked.stderr, /STALE committed bundle|live entry/i);
    assert.equal(git(remote, ["rev-parse", "beta"], env).stdout.trim(), before);
    assert.equal(checks(root).length, 1);

    rmSync(path.join(repo, ".stale"));
    git(repo, ["add", "-A"], env);
    git(repo, ["commit", "-m", "rebuild live entry"], env);
    const ok = run(repo, "git", ["push", "origin", "beta"], env);
    assert.equal(ok.status, 0, `stdout:\n${ok.stdout}\nstderr:\n${ok.stderr}`);
    assert.equal(checks(root).length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pre-push gate checks the pushed commit, not uncommitted working-tree files", () => {
  const { root, remote, repo, env } = setupRepo();
  try {
    installHook(repo);
    const before = git(remote, ["rev-parse", "beta"], env).stdout.trim();

    writeFileSync(path.join(repo, ".stale"), "stale\n");
    git(repo, ["add", ".stale"], env);
    git(repo, ["commit", "-m", "committed stale live entry"], env);
    // Local working tree looks fresh after removing the marker, but the commit
    // being pushed still contains the stale live entry.
    rmSync(path.join(repo, ".stale"));

    const blocked = run(repo, "git", ["push", "origin", "beta"], env);
    assert.notEqual(blocked.status, 0, "stale committed tree must be refused");
    assert.match(blocked.stderr, /STALE committed bundle|live entry/i);
    assert.equal(git(remote, ["rev-parse", "beta"], env).stdout.trim(), before);
    assert.equal(checks(root).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pre-push gate does not run for non-live branches", () => {
  const { root, repo, env } = setupRepo();
  try {
    installHook(repo);
    git(repo, ["checkout", "-b", "fix/not-live"], env);
    writeFileSync(path.join(repo, "note.txt"), "fix\n");
    git(repo, ["add", "note.txt"], env);
    git(repo, ["commit", "-m", "fix"], env);

    const r = run(repo, "git", ["push", "origin", "fix/not-live"], env);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(checks(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hook is wired into npm prepare and calls the real freshness check", () => {
  const hook = readFileSync(HOOK, "utf-8");
  assert.match(hook, /build-wave3-release\.sh --check/);
  assert.match(hook, /refs\/heads\/beta/);
  assert.match(hook, /refs\/heads\/main/);

  const pkgPath = path.join(process.cwd(), "package.json");
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
      scripts?: Record<string, string>;
    };
    assert.match(pkg.scripts?.prepare ?? "", /install-git-hooks/);
  }
});

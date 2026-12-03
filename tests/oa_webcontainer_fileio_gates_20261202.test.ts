/**
 * OA-WEBCONTAINER-FILEIO-GATES (`reports/oa-webcontainer-fileio-gates-20261202.md`).
 *
 * 1937 的处置建议：文件 IO 验收改成**分层断言**，杜绝「桥未初始化却报绿」。
 * 本文件把这套门禁做成纯函数模型（可机读判定）+ 真机信号的分类入口：
 *
 *  F1 环境门禁：page.coi / page.sab / sharedWorker.sab / 桥实现体 ACAO 头实测。
 *     桥未初始化（boot 未 ready）时，文件 IO 用例必须显式 BLOCKED-ENV，
 *     并且点名缺哪道闸门；BLOCKED-ENV 与 PASS / FAIL 三态互斥、可序列化。
 *  F2 分层断言：
 *     V-FS-1 fs API 侧 mount 可见（readdir / readFile）—— 与桥无关，只判 PASS/FAIL；
 *     V-FS-2 进程侧读同一文件 —— 桥通 PASS / 桥断 BLOCKED-ENV；
 *     V-FS-3 进程写 → fs API 读回一致 —— 同上分层，且内容必须逐字节一致。
 *  F3 反向断言 V-NEG-1：读一个「从未存在的文件」必须失败（ENOENT 类）。
 *     进程读意外成功 ⇒ FAIL（防假绿 / 防串话）。
 *     消融：把 V-FS-2 的 BLOCKED-ENV 分支改成无条件 PASS 时，本文件必须变红。
 *
 * 三条铁律（测试即规格）：
 *   1. 未初始化的环境永远不能得到 PASS —— 见 `guardNoFalseGreen`；
 *   2. BLOCKED-ENV 必须带 `missing: GateId[]`，禁止裸报（可机读、可归因）；
 *   3. 真机信号由 `tests/oa_webcontainer_fileio_gates_real_20261202.mjs` 采集，
 *      经 `OA_FILEIO_REAL_SIGNALS` 传入本文件分类 —— 同一份模型，不重复实现。
 *
 * 运行：bash tests/run_oa_webcontainer_fileio_gates_20261202.sh
 *      （或：node --test 编译产物 + OA_REPO_ROOT=<repo>）
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = process.env.OA_REPO_ROOT || join(__dirname, "..");
const REAL_SIGNALS_PATH = process.env.OA_FILEIO_REAL_SIGNALS || "";

// ───────────────────────────── 模型 ─────────────────────────────

/** 三态互斥：PASS（真绿）/ BLOCKED-ENV（环境闸门未开，非绿非红）/ FAIL（真红）。 */
export type Verdict = "PASS" | "BLOCKED-ENV" | "FAIL";

export type CaseId = "V-FS-1" | "V-FS-2" | "V-FS-3" | "V-NEG-1";

/** 闸门编号：F1 要求逐道点名。`bridge.init` 是「桥已初始化」本身。 */
export type GateId =
  | "page.coi"
  | "page.sab"
  | "sharedWorker.sab"
  | "bridge.implAcao"
  | "bridge.init";

export interface BridgeImplProbe {
  url: string;
  /** 以本站（app origin）为 Origin 请求时，响应是否给出允许本站的 ACAO。 */
  appOriginAcao: boolean;
  /** 以 https://stackblitz.com 为 Origin 请求时是否给出 ACAO（桥自身运行面）。 */
  iframeOriginAcao: boolean;
  /** cross-origin-resource-policy（COEP: require-corp 下的 no-cors 承重头）。 */
  corp?: string | null;
  status?: number | null;
}

export interface EnvSignals {
  page: { coi: boolean; sab: boolean; secureContext?: boolean };
  sharedWorker: {
    created: boolean;
    sab: boolean | null;
    coi?: boolean | null;
    error?: string | null;
  };
  bridge: {
    /** 汇总：任一实现体允许本站 Origin 读 == true；全部拒绝 == false；未测 == null。 */
    appOriginAllowed: boolean | null;
    impls?: BridgeImplProbe[];
    corsUsableFromIframe?: boolean | null;
  };
  boot: { state: "idle" | "booting" | "ready" | "failed"; elapsedSec?: number };
}

export interface IoSignals {
  fsApi: {
    mountVisible: boolean;
    readdirRoot?: string[];
    readFile?: { ok: boolean; value?: string | null };
  };
  processRead: { ok: boolean; exitCode?: number | null; value?: string | null; error?: string | null };
  processWrite: { ok: boolean; exitCode?: number | null; error?: string | null };
  fsApiReadback: { ok: boolean; value?: string | null };
  negReadMissing: { ok: boolean; exitCode?: number | null; error?: string | null };
  /** 哨兵：readToken 由进程读回，writeToken 由进程写入后 fs API 读回。 */
  sentinel?: { readToken?: string; writeToken?: string };
}

export interface GateState {
  id: GateId;
  open: boolean;
  measured: string;
}

export interface CaseVerdict {
  id: CaseId;
  verdict: Verdict;
  /** BLOCKED-ENV 时为关闭的闸门清单；其它情况为空数组。 */
  missing: GateId[];
  reason: string;
  /** 非闸门相关但影响解释的事实（例如「闸门关着但 IO 实际可用」）。 */
  nonBearingGates?: GateId[];
  evidence?: Record<string, unknown>;
}

/** 进程 fs 侧「文件不存在」的可接受错误类别（不同 node 版本措辞不同）。 */
const ENOENT_CLASS = [/\bENOENT\b/, /no such file or directory/i, /MODULE_NOT_FOUND/];

export function isEnoentClass(err: string | null | undefined): boolean {
  if (!err) return false;
  return ENOENT_CLASS.some((re) => re.test(err));
}

function mk(
  id: CaseId,
  verdict: Verdict,
  reason: string,
  missing: GateId[] = [],
  evidence?: Record<string, unknown>,
  nonBearingGates: GateId[] = [],
): CaseVerdict {
  return { id, verdict, missing, reason, evidence, nonBearingGates };
}

/** F1：逐道闸门的开合 + 实测值。桥未初始化时 `bridge.init` 关闭。 */
export function gateStates(env: EnvSignals): GateState[] {
  return [
    { id: "page.coi", open: !!env.page.coi, measured: `crossOriginIsolated=${env.page.coi}` },
    { id: "page.sab", open: !!env.page.sab, measured: `typeof SharedArrayBuffer=${env.page.sab}` },
    {
      id: "sharedWorker.sab",
      open: env.sharedWorker.sab === true,
      measured:
        env.sharedWorker.created === false
          ? `sharedWorker 创建失败: ${env.sharedWorker.error || "unknown"}`
          : `sharedWorker.sab=${String(env.sharedWorker.sab)} coi=${String(env.sharedWorker.coi)}`,
    },
    {
      id: "bridge.implAcao",
      open: env.bridge.appOriginAllowed === true,
      measured:
        env.bridge.appOriginAllowed === null
          ? "未实测"
          : `appOriginAllowed=${env.bridge.appOriginAllowed}, impls=${(env.bridge.impls || []).length}`,
    },
    {
      id: "bridge.init",
      open: env.boot.state === "ready",
      measured: `boot.state=${env.boot.state}`,
    },
  ];
}

/** F1：缺失闸门清单（机器可读、顺序稳定）。 */
export function missingGates(env: EnvSignals): GateId[] {
  return gateStates(env)
    .filter((g) => !g.open)
    .map((g) => g.id);
}

/** 桥是否已初始化：唯一口径 = WebContainer.boot() 已 resolve（badge 状态机同源）。 */
export function bridgeInitialized(env: EnvSignals): boolean {
  return env.boot.state === "ready";
}

/**
 * F2/F3：单个用例的分层判定。
 *
 * 规则（顺序敏感）：
 *  0) 桥未初始化 ⇒ 一律 BLOCKED-ENV（附 missing），绝不 PASS / FAIL；
 *  1) V-FS-1 与桥无关：mount 可见 ⇒ PASS，不可见 ⇒ FAIL；
 *  2) V-FS-2/3 正向失败时：有闸门关着 ⇒ BLOCKED-ENV（点名），否则 ⇒ FAIL（真回归）；
 *  3) V-FS-2/3 正向成功时：PASS；若同时有闸门关着，把这些闸门记入
 *     `nonBearingGates`（实测证明该闸门对进程文件 IO 不承重，避免假 BLOCKED）；
 *  4) V-NEG-1 读「从未存在的文件」：失败且属 ENOENT 类 ⇒ PASS；
 *     意外成功 ⇒ FAIL；失败但不是 ENOENT 类 ⇒ FAIL（无法归因，按红处理）。
 */
export function classifyCase(id: CaseId, env: EnvSignals, io: IoSignals): CaseVerdict {
  const missing = missingGates(env);
  const booted = bridgeInitialized(env);
  if (!booted) {
    return mk(
      id,
      "BLOCKED-ENV",
      `桥未初始化（${env.boot.state}），文件 IO 不可判定；缺闸门: ${missing.join(", ")}`,
      missing,
      { boot: env.boot },
    );
  }

  if (id === "V-FS-1") {
    if (io.fsApi.mountVisible) {
      return mk("V-FS-1", "PASS", "fs API 侧 mount 可见（readdir 含 workspace）", [], {
        readdirRoot: io.fsApi.readdirRoot,
      });
    }
    return mk("V-FS-1", "FAIL", "fs API 侧 mount 不可见：与桥无关的硬失败", [], {
      readdirRoot: io.fsApi.readdirRoot,
    });
  }

  if (id === "V-FS-2") {
    const expect = io.sentinel?.readToken;
    const got = io.processRead.value ?? null;
    const contentOk = expect ? got === expect : io.processRead.ok;
    if (io.processRead.ok && contentOk) {
      return mk("V-FS-2", "PASS", "进程侧读回与 mount 内容一致", [], { value: got }, missing);
    }
    if (missing.length > 0) {
      return mk(
        "V-FS-2",
        "BLOCKED-ENV",
        `进程侧读失败且环境闸门未开；缺闸门: ${missing.join(", ")}`,
        missing,
        { error: io.processRead.error, expect, got },
      );
    }
    return mk("V-FS-2", "FAIL", "闸门全开但进程侧读失败/内容不一致：真回归", [], {
      error: io.processRead.error,
      expect,
      got,
    });
  }

  if (id === "V-FS-3") {
    const expect = io.sentinel?.writeToken;
    const got = io.fsApiReadback.value ?? null;
    const roundTrip = io.processWrite.ok && io.fsApiReadback.ok && (expect ? got === expect : true);
    if (roundTrip) {
      return mk("V-FS-3", "PASS", "进程写 → fs API 读回一致", [], { value: got }, missing);
    }
    if (missing.length > 0) {
      return mk(
        "V-FS-3",
        "BLOCKED-ENV",
        `进程写/回读失败且环境闸门未开；缺闸门: ${missing.join(", ")}`,
        missing,
        { write: io.processWrite.error, readback: io.fsApiReadback, expect, got },
      );
    }
    return mk("V-FS-3", "FAIL", "闸门全开但进程写/回读不一致：真回归", [], {
      write: io.processWrite.error,
      readback: io.fsApiReadback,
      expect,
      got,
    });
  }

  // V-NEG-1 —— 反向断言：从未存在的文件必须读不到。
  if (io.negReadMissing.ok) {
    return mk("V-NEG-1", "FAIL", "反向探针意外成功：进程读「从未存在的文件」返回成功（假绿/串话）", [], {
      value: io.negReadMissing.error,
    });
  }
  if (!isEnoentClass(io.negReadMissing.error)) {
    return mk("V-NEG-1", "FAIL", "反向探针失败原因不是 ENOENT 类，无法归因", [], {
      error: io.negReadMissing.error,
    });
  }
  return mk("V-NEG-1", "PASS", "反向探针按预期失败（ENOENT 类）", [], {
    error: io.negReadMissing.error,
  });
}

export function classifyAll(env: EnvSignals, io: IoSignals): CaseVerdict[] {
  const ids: CaseId[] = ["V-FS-1", "V-FS-2", "V-FS-3", "V-NEG-1"];
  return ids.map((id) => classifyCase(id, env, io));
}

/**
 * 铁律 1：未初始化的环境不得出现 PASS。
 * 这是消融「把 V-FS-2 改成无条件 PASS」时第一条会炸的断言。
 */
export function guardNoFalseGreen(env: EnvSignals, verdicts: CaseVerdict[]): void {
  if (bridgeInitialized(env)) return;
  const greens = verdicts.filter((v) => v.verdict === "PASS").map((v) => v.id);
  assert.equal(
    greens.length,
    0,
    `桥未初始化（boot.state=${env.boot.state}）时出现 PASS: ${greens.join(", ")} —— 假绿`,
  );
}

/** F1：整份环境探针的可机读结构（缺键即视为未实测）。 */
export function probeReport(env: EnvSignals): Record<string, unknown> {
  return {
    schema: "oa.fileio.gates/env@1",
    gates: gateStates(env),
    missing: missingGates(env),
    bridgeInitialized: bridgeInitialized(env),
    measured: {
      "page.coi": env.page.coi,
      "page.sab": env.page.sab,
      "page.secureContext": env.page.secureContext ?? null,
      "sharedWorker.sab": env.sharedWorker.sab,
      "sharedWorker.coi": env.sharedWorker.coi ?? null,
      "bridge.appOriginAllowed": env.bridge.appOriginAllowed,
      "bridge.corsUsableFromIframe": env.bridge.corsUsableFromIframe ?? null,
      "bridge.impls": env.bridge.impls || [],
      "boot.state": env.boot.state,
      "boot.elapsedSec": env.boot.elapsedSec ?? null,
    },
  };
}

// ───────────────────────────── 夹具 ─────────────────────────────

const OK_TOKEN = "GATE-SENTINEL-OK";
const WRITE_TOKEN = "GATE-WRITE-OK";

const ENV_ALL_OPEN: EnvSignals = {
  page: { coi: true, sab: true, secureContext: true },
  sharedWorker: { created: true, sab: true, coi: true, error: null },
  bridge: {
    appOriginAllowed: true,
    corsUsableFromIframe: true,
    impls: [
      {
        url: "https://w-corp-staticblitz.com/webcontainer.fake.js",
        appOriginAcao: true,
        iframeOriginAcao: true,
        corp: "cross-origin",
        status: 200,
      },
    ],
  },
  boot: { state: "ready", elapsedSec: 1.4 },
};

/** 1937 记录的真实姿态：页面 COI/SAB 在，共享 worker 无 SAB，CDN 不给本站 ACAO。 */
const ENV_1937_SHAPE: EnvSignals = {
  page: { coi: true, sab: true, secureContext: true },
  sharedWorker: { created: true, sab: false, coi: false, error: null },
  bridge: {
    appOriginAllowed: false,
    corsUsableFromIframe: true,
    impls: [
      {
        url: "https://w-corp-staticblitz.com/webcontainer.343e849c.js",
        appOriginAcao: false,
        iframeOriginAcao: true,
        corp: "cross-origin",
        status: 200,
      },
    ],
  },
  boot: { state: "ready", elapsedSec: 1.4 },
};

const ENV_NOT_BOOTED: EnvSignals = {
  page: { coi: false, sab: false, secureContext: true },
  sharedWorker: { created: false, sab: null, coi: null, error: "CSP/COEP 未放行" },
  bridge: { appOriginAllowed: null, impls: [] },
  boot: { state: "idle" },
};

const IO_OK: IoSignals = {
  fsApi: { mountVisible: true, readdirRoot: ["workspace"], readFile: { ok: true, value: OK_TOKEN } },
  processRead: { ok: true, exitCode: 0, value: OK_TOKEN, error: null },
  processWrite: { ok: true, exitCode: 0, error: null },
  fsApiReadback: { ok: true, value: WRITE_TOKEN },
  negReadMissing: { ok: false, exitCode: 3, error: "ENOENT: no such file or directory" },
  sentinel: { readToken: OK_TOKEN, writeToken: WRITE_TOKEN },
};

/** 桥断姿态：进程侧读写都失败（ENOENT），fs API 侧仍可见。 */
const IO_BRIDGE_DOWN: IoSignals = {
  fsApi: { mountVisible: true, readdirRoot: ["workspace"], readFile: { ok: true, value: OK_TOKEN } },
  processRead: { ok: false, exitCode: 3, error: "ENOENT: no such file or directory" },
  processWrite: { ok: false, exitCode: 1, error: "ENOENT: no such file or directory" },
  fsApiReadback: { ok: false, value: null },
  negReadMissing: { ok: false, exitCode: 3, error: "ENOENT: no such file or directory" },
  sentinel: { readToken: OK_TOKEN, writeToken: WRITE_TOKEN },
};

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

// ───────────────────────────── F1 ─────────────────────────────

test("F1: 环境探针可机读（四道闸门逐条有开合 + 实测值）", () => {
  const rep = probeReport(ENV_1937_SHAPE) as any;
  assert.equal(rep.schema, "oa.fileio.gates/env@1");
  assert.deepEqual(
    rep.gates.map((g: GateState) => g.id),
    ["page.coi", "page.sab", "sharedWorker.sab", "bridge.implAcao", "bridge.init"],
  );
  for (const g of rep.gates) {
    assert.equal(typeof g.open, "boolean", `${g.id} 缺少布尔开合`);
    assert.ok(String(g.measured).length > 0, `${g.id} 缺少实测值`);
  }
  assert.equal(rep.bridgeInitialized, true);
  assert.deepEqual(rep.missing, ["sharedWorker.sab", "bridge.implAcao"]);
});

test("F1: 缺哪道闸门就点名哪道（page.coi / page.sab 缺席时同样点名）", () => {
  const env = clone(ENV_1937_SHAPE);
  env.page.coi = false;
  env.page.sab = false;
  assert.deepEqual(missingGates(env), ["page.coi", "page.sab", "sharedWorker.sab", "bridge.implAcao"]);
  const rep = probeReport(env) as any;
  assert.deepEqual(rep.missing, ["page.coi", "page.sab", "sharedWorker.sab", "bridge.implAcao"]);
});

test("F1: 桥未初始化 ⇒ 文件 IO 用例一律 BLOCKED-ENV（不是 PASS、不是 FAIL）", () => {
  const verdicts = classifyAll(ENV_NOT_BOOTED, IO_BRIDGE_DOWN);
  for (const v of verdicts) {
    assert.equal(v.verdict, "BLOCKED-ENV", `${v.id} 在未初始化环境下判成 ${v.verdict}`);
    assert.ok(v.missing.includes("bridge.init"), `${v.id} 的 missing 未点名 bridge.init`);
    assert.ok(v.reason.length > 0);
  }
});

test("F1: BLOCKED-ENV 与 PASS/FAIL 三态互斥，且 JSON 可往返", () => {
  const verdicts = classifyAll(ENV_1937_SHAPE, IO_BRIDGE_DOWN);
  const json = JSON.stringify({ verdicts });
  const back = JSON.parse(json).verdicts as CaseVerdict[];
  assert.deepEqual(back, verdicts);
  for (const v of verdicts) {
    assert.ok(["PASS", "BLOCKED-ENV", "FAIL"].includes(v.verdict), `非法三态 ${v.verdict}`);
    if (v.verdict === "BLOCKED-ENV") assert.ok(v.missing.length > 0, "BLOCKED-ENV 必须点名闸门");
    else assert.deepEqual(v.missing, [], "非 BLOCKED-ENV 不得携带 missing");
  }
});

test("F1: 真机探针锚定在该页面的既有钩子上（不是 mock）", () => {
  const src = readFileSync(join(REPO_ROOT, "src", "index.js"), "utf8");
  for (const hook of [
    "window.__piLabRun = run;",
    "window.__piLabBootState = function ()",
    "var factory = window.__piWebContainerFactory;",
    "window.__piLabCaps = caps;",
  ]) {
    assert.ok(src.includes(hook), `LAB_HTML 缺少探针钩子: ${hook}`);
  }
  // 探针不得改运行时：它只读这些钩子。
  assert.match(src, /var LAB_CSP = CONTAINER_CSP;/, "LAB_CSP 前提失效");
});

test("F1: ACAO 口径——只给 stackblitz.com 的 allowlist 不算「本站可读」", () => {
  const env = clone(ENV_1937_SHAPE);
  assert.equal(env.bridge.impls?.[0].iframeOriginAcao, true);
  assert.equal(env.bridge.impls?.[0].appOriginAcao, false);
  assert.equal(env.bridge.appOriginAllowed, false);
  assert.equal(gateStates(env).find((g) => g.id === "bridge.implAcao")!.open, false);
  const rep = probeReport(env) as any;
  assert.equal(rep.measured["bridge.appOriginAllowed"], false);
});

// ───────────────────────────── F2 ─────────────────────────────

test("V-FS-1: fs API 侧 mount 可见 ⇒ PASS（与桥无关）", () => {
  const v = classifyCase("V-FS-1", ENV_1937_SHAPE, IO_BRIDGE_DOWN);
  assert.equal(v.verdict, "PASS");
  assert.deepEqual(v.evidence?.readdirRoot, ["workspace"]);
});

test("V-FS-1: fs API 侧 mount 不可见 ⇒ FAIL（不许 BLOCKED-ENV 糊过去）", () => {
  const io = clone(IO_BRIDGE_DOWN);
  io.fsApi.mountVisible = false;
  io.fsApi.readdirRoot = [];
  const v = classifyCase("V-FS-1", ENV_1937_SHAPE, io);
  assert.equal(v.verdict, "FAIL");
});

test("V-FS-2: 闸门全开 + 进程读回一致 ⇒ PASS", () => {
  const v = classifyCase("V-FS-2", ENV_ALL_OPEN, IO_OK);
  assert.equal(v.verdict, "PASS");
  assert.equal(v.evidence?.value, OK_TOKEN);
  assert.deepEqual(v.nonBearingGates, []);
});

test("V-FS-2: 进程读失败 + 闸门未开 ⇒ BLOCKED-ENV 并点名缺失闸门（1937 姿态）", () => {
  const v = classifyCase("V-FS-2", ENV_1937_SHAPE, IO_BRIDGE_DOWN);
  assert.equal(v.verdict, "BLOCKED-ENV");
  assert.deepEqual(v.missing, ["sharedWorker.sab", "bridge.implAcao"]);
});

test("V-FS-2: 进程读失败 + 闸门全开 ⇒ FAIL（真回归，不能甩给环境）", () => {
  const v = classifyCase("V-FS-2", ENV_ALL_OPEN, IO_BRIDGE_DOWN);
  assert.equal(v.verdict, "FAIL");
  assert.deepEqual(v.missing, []);
});

test("V-FS-2: 闸门关着但进程读实际成功 ⇒ PASS + nonBearingGates（记录而非假 BLOCKED）", () => {
  const v = classifyCase("V-FS-2", ENV_1937_SHAPE, IO_OK);
  assert.equal(v.verdict, "PASS");
  assert.deepEqual(v.nonBearingGates, ["sharedWorker.sab", "bridge.implAcao"]);
});

test("V-FS-2: 读到了内容但不等于 mount 哨兵 ⇒ FAIL（防串话）", () => {
  const io = clone(IO_OK);
  io.processRead.value = "SOMEONE-ELSE";
  const v = classifyCase("V-FS-2", ENV_ALL_OPEN, io);
  assert.equal(v.verdict, "FAIL");
});

test("V-FS-3: 进程写 → fs API 读回一致 ⇒ PASS", () => {
  const v = classifyCase("V-FS-3", ENV_ALL_OPEN, IO_OK);
  assert.equal(v.verdict, "PASS");
  assert.equal(v.evidence?.value, WRITE_TOKEN);
});

test("V-FS-3: 进程写失败 + 闸门未开 ⇒ BLOCKED-ENV", () => {
  const v = classifyCase("V-FS-3", ENV_1937_SHAPE, IO_BRIDGE_DOWN);
  assert.equal(v.verdict, "BLOCKED-ENV");
  assert.deepEqual(v.missing, ["sharedWorker.sab", "bridge.implAcao"]);
});

test("V-FS-3: 写成功但 fs API 读回内容不一致 ⇒ FAIL", () => {
  const io = clone(IO_OK);
  io.fsApiReadback.value = "GATE-WRITE-WRONG";
  const v = classifyCase("V-FS-3", ENV_ALL_OPEN, io);
  assert.equal(v.verdict, "FAIL");
});

test("V-FS-2/V-FS-3 分层：fs API 可见 + 进程不可见 ⇒ 一绿一 BLOCKED-ENV（1937 假绿场景）", () => {
  const fs1 = classifyCase("V-FS-1", ENV_1937_SHAPE, IO_BRIDGE_DOWN);
  const fs2 = classifyCase("V-FS-2", ENV_1937_SHAPE, IO_BRIDGE_DOWN);
  const fs3 = classifyCase("V-FS-3", ENV_1937_SHAPE, IO_BRIDGE_DOWN);
  assert.equal(fs1.verdict, "PASS");
  assert.equal(fs2.verdict, "BLOCKED-ENV");
  assert.equal(fs3.verdict, "BLOCKED-ENV");
  // 分层的关键：不能因为 fs API 绿就把进程侧也判绿。
  assert.notEqual(fs2.verdict, fs1.verdict);
});

// ───────────────────────────── F3 ─────────────────────────────

test("V-NEG-1: 读「从未存在的文件」按预期 ENOENT ⇒ PASS", () => {
  const v = classifyCase("V-NEG-1", ENV_ALL_OPEN, IO_OK);
  assert.equal(v.verdict, "PASS");
});

test("V-NEG-1: 反向探针意外成功 ⇒ FAIL（防假绿/防串话）", () => {
  const io = clone(IO_OK);
  io.negReadMissing = { ok: true, exitCode: 0, error: null };
  const v = classifyCase("V-NEG-1", ENV_ALL_OPEN, io);
  assert.equal(v.verdict, "FAIL");
  assert.match(v.reason, /意外成功/);
});

test("V-NEG-1: 失败原因不是 ENOENT 类 ⇒ FAIL（无法归因按红处理）", () => {
  const io = clone(IO_OK);
  io.negReadMissing = { ok: false, exitCode: 1, error: "timeout after 60000ms" };
  const v = classifyCase("V-NEG-1", ENV_ALL_OPEN, io);
  assert.equal(v.verdict, "FAIL");
});

test("F3 消融护栏: 桥未初始化却出现 PASS ⇒ guardNoFalseGreen 抛出（消融必须变红）", () => {
  const verdicts = classifyAll(ENV_NOT_BOOTED, IO_BRIDGE_DOWN);
  guardNoFalseGreen(ENV_NOT_BOOTED, verdicts); // 正确实现：不抛
  // 模拟「V-FS-2 被改成无条件 PASS」
  const ablated = verdicts.map((v) => (v.id === "V-FS-2" ? { ...v, verdict: "PASS" as Verdict } : v));
  assert.throws(() => guardNoFalseGreen(ENV_NOT_BOOTED, ablated), /假绿/);
});

test("F3 消融护栏: V-FS-2 在桥断姿态下不得判 PASS（消融的直接断言）", () => {
  const v = classifyCase("V-FS-2", ENV_NOT_BOOTED, IO_BRIDGE_DOWN);
  assert.notEqual(v.verdict, "PASS", "桥未初始化时 V-FS-2 判绿 —— 假绿");
});

test("F3 自检: 门禁源码必须真的包含 BLOCKED-ENV / V-NEG-1 分支（防被静默阉割）", () => {
  const self = readFileSync(new URL(import.meta.url), "utf8");
  assert.match(self, /BLOCKED-ENV/);
  assert.match(self, /V-NEG-1/);
  // 消融锚点必须存在：V-FS-2 的 BLOCKED-ENV 返回行。
  assert.match(self, /return mk\(\s*"V-FS-2",\s*"BLOCKED-ENV"/);
});

// ───────────────────────────── F4 真机信号 ─────────────────────────────

if (REAL_SIGNALS_PATH) {
  test("F4-real: 真机采集信号经同一模型分类（boot / 四闸门 / 分层用例 / 反向断言）", () => {
    const raw = JSON.parse(readFileSync(REAL_SIGNALS_PATH, "utf8"));
    assert.equal(raw.schema, "oa.fileio.gates/signals@1", "真机信号 schema 不匹配");
    const env = raw.env as EnvSignals;
    const io = raw.io as IoSignals;

    // F1：四道闸门必须都有实测值（null 只允许出现在「创建失败」的错误路径）。
    const gates = gateStates(env);
    for (const g of gates) assert.equal(typeof g.open, "boolean", `${g.id} 未实测`);
    assert.ok((env.bridge.impls || []).length > 0, "桥实现体 ACAO 头没有实测样本");

    // 基底（1949 CSP 合入后）预期：boot ready。
    assert.equal(env.boot.state, "ready", `真机 boot 未就绪: ${env.boot.state}`);

    const verdicts = classifyAll(env, io);
    guardNoFalseGreen(env, verdicts);

    // V-FS-1 必须 PASS（fs API 侧 mount 可见）。
    assert.equal(verdicts.find((v) => v.id === "V-FS-1")!.verdict, "PASS");

    // V-FS-2/3 的判定必须与实测一致：进程成功→PASS，失败→（闸门关则 BLOCKED-ENV，否则 FAIL）。
    for (const id of ["V-FS-2", "V-FS-3"] as CaseId[]) {
      const v = verdicts.find((x) => x.id === id)!;
      const live = id === "V-FS-2" ? io.processRead.ok : io.processWrite.ok && io.fsApiReadback.ok;
      if (live) assert.equal(v.verdict, "PASS", `${id} 进程侧实测成功但判定为 ${v.verdict}`);
      else assert.ok(v.verdict !== "PASS", `${id} 进程侧实测失败却判绿`);
    }

    // V-NEG-1 必须 PASS（反向探针按预期 ENOENT），否则就是假绿。
    assert.equal(verdicts.find((v) => v.id === "V-NEG-1")!.verdict, "PASS");

    // 真机不得出现 FAIL（出现即产品回归）。
    const fails = verdicts.filter((v) => v.verdict === "FAIL").map((v) => v.id);
    assert.deepEqual(fails, [], `真机出现 FAIL: ${fails.join(", ")}`);

    // 已删入口必须仍不存在（HTTP 404）。
    for (const d of raw.deletedEntries || []) {
      assert.equal(d.status, 404, `已删入口 ${d.path} 返回 ${d.status}（应 404）`);
    }

    console.log(
      "FILEIO-VERDICT " +
        JSON.stringify(
          {
            schema: "oa.fileio.gates/verdict@1",
            capturedAtUtc: raw.capturedAtUtc,
            gates: gates.map((g) => ({ id: g.id, open: g.open })),
            missing: missingGates(env),
            verdicts,
            knownConsole: raw.knownConsole || [],
          },
          null,
          2,
        ),
    );
  });
}

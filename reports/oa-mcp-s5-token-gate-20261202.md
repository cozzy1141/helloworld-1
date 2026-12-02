# OA-MCP S5=A — gateway token gate on the credential-attach step only

- Lane: one-agent execution lane (Colab lease, remote origin)
- Branch: `oa-mcp-s5-token-gate-20261202`
- Base: `oa-mcp-auth-b-failopen-20261201` @ `9db5943` (1577, model B + fail-open rewrite)
- Target main: `1048ba0`
- Started: 2026-12-02T06:0xZ

## 0. 开工自证 (self-attestation, pushed before any code change)

| item | value |
|---|---|
| branch created from | `9db5943` (`oa-mcp-auth-b-failopen-20261201`) |
| main at start | `1048ba0` |
| clone filter | `tree:0` partial clone + sparse checkout (`/*`, `!/*/`, then explicit dirs) — **no `blob:none`** |
| node/pnpm | recorded in §1 |

### Scope (user ruling 13:43 #11, S5=A, revised C2)

Only the **credential-attach** step requires the gateway token. Everything else keeps the
model-B fail-open behaviour (browser talks to the server directly with its own auth).
`1528`'s fail-closed branch `oa-mcp-auth-gate-20261201` @ `77eced1c` must **not** be merged
as-is.

Discipline:
1. 90s checkpoint: branch + this commit pushed before implementation.
2. Rebase `9db5943` onto `main 1048ba0` first; log every conflict; do not roll back the
   sealed S3+S4 surfaces. Run the full baseline **before** changing code.
3. Tokens handed to the browser are not secrets: short-lived + least-privilege design only.
   No long-lived key in code or report. No credential content in any output.

(to be filled: rebase log, baseline, F1–F4, gates)

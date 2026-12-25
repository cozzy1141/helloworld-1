# spawn-credpres 2026-12-25

marker: SPAWN-CREDPRES-DONE

cred 五键 env presence-only 真行核法件：`scripts/spawn-cred-presence.py`。

- 五键 `BRIDGE_CRED_{TOKEN,ID,LANE,URL,LEASE}`（与 spawn-credenv 口径一致），
  只迭代 `os.environ.keys()` 取键名，绝不读值/打印值/长度/哈希。
- 判定：齐 `injection_ok` PASS exit0；全缺 `injection_missing` FAIL exit1；
  部分缺 `injection_partial` FAIL exit1；presence 未知 `injection_unknown`
  UNKNOWN exit3（keys/missing 为 null，不填 0）。
- `--present K1,K2` 核外部键名清单（只收键名不收值）；清单缺失判 UNKNOWN 不猜全缺。
- fail-first：脚本缺失红 rc=2 → `--selftest` 7/7 PASS rc=0
  （齐/全缺/部分/未知/无关键不充数/sentinel 值零泄漏/子进程全缺 exit1），
  三态实跑 exit 0/1/3 核实。
- 真行核法：真 session 内跑默认模式，五键齐 PASS 且无 cred 拒绝才算注入真行；
  本件为核法件，包绿不算真行。合并≠部署≠启用。

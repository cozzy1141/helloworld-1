#!/usr/bin/env python3
"""wire6 tolerant apply: anchor-insert fake+supply increments.
Idempotent (marker present -> skip). Missing/ambiguous anchor -> exit 2
explicit, no partial write (all anchors validated before any write)."""
import pathlib, sys
ROOT = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else ".")
# (file, anchor_line_substr, insert_after_text, marker)
EDITS = [
 ("cmd/bridge/reconciler_owner.go", "\tstreakEpochMS     int64\n",
  "\tmaterializeSupply bool\n\tspawnGuardAgents  int\n", "materializeSupply bool"),
 ("cmd/bridge/reconciler_owner.go", '"materialize-spawn-streak"',
  '\tfs.BoolVar(&f.materializeSupply, "materialize-spawn-supply", envBool("BRIDGE_OWNER_SPAWN_SUPPLY", true), "materialize spawn supply probe rows (env BRIDGE_OWNER_SPAWN_SUPPLY; agents/frames via BRIDGE_SPAWN_SUPPLY_AGENTS/FRAMES)")\n', "materialize-spawn-supply"),
 ("cmd/bridge/reconciler_owner.go", '"spawn-streak-epoch-ms"',
  '\tfs.IntVar(&f.spawnGuardAgents, "spawn-guard-agents", -1, "live executor agents for fake true-row intercept; -1 unknown/env BRIDGE_SPAWN_GUARD_AGENTS")\n', "spawn-guard-agents"),
 ("cmd/bridge/reconciler_owner.go", "MaterializeSpawnStreak:   f.materializeStreak,\n",
  "\t\tMaterializeSpawnSupply:   f.materializeSupply,\n", "MaterializeSpawnSupply:"),
 ("cmd/bridge/reconciler_owner.go", "SpawnStreakEpochMS:       f.streakEpochMS,\n",
  "\t\tSpawnGuardAgents:         spawnGuardAgentsPtr(f.spawnGuardAgents),\n", "spawnGuardAgentsPtr(f."),
 ("internal/lanelledger/reconcile.go", "\tSpawnStreakTarget  int\n",
  "\tMaterializeSpawnSupply bool\n\tSupplyAgents           *int\n\tSupplyFrames           *int\n\tSpawnGuardAgents *int\n", "MaterializeSpawnSupply bool"),
 ("internal/lanelledger/reconcile.go", "SpawnStreak *StreakVerdict",
  "\tSpawnSupply *SupplyVerdict    `json:\"spawn_supply,omitempty\"`\n", "SpawnSupply *SupplyVerdict"),
 ("internal/lanelledger/reconcile.go", "if opts.MaterializeSpawnGuard && !spawnGuardDisabled() {",
  None, "MaterializeSpawnSupply(ctx"),  # insert BEFORE anchor
 ("internal/lanelledger/reconcile.go", "guard = ApplyStreakVerdict(guard, *streakVerdict)",
  None, "ApplyFakeTrueRowGuard"),  # special block after closing brace
]
SUPPLY_BLOCK = ("\tif opts.MaterializeSpawnSupply && !spawnSupplyDisabled() {\n"
 "\t\tif v, verr := l.MaterializeSpawnSupply(ctx, opts.SupplyAgents, opts.SupplyFrames, opts.Now.UnixMilli()); verr != nil {\n"
 "\t\t\tres.Errors = append(res.Errors, \"spawn supply: \"+verr.Error())\n"
 "\t\t} else {\n\t\t\tres.SpawnSupply = &v\n\t\t}\n\t}\n")
GUARD_BLOCK = ("\t\tif res.SpawnSupply != nil {\n"
 "\t\t\tguard = ApplySupplyEvidence(guard, *res.SpawnSupply)\n\t\t}\n"
 "\t\tguard = ApplyFakeTrueRowGuard(guard, ResolveSpawnGuardAgents(opts.SpawnGuardAgents))\n")
HELPER = ("\nfunc spawnGuardAgentsPtr(n int) *int {\n\tif n < 0 {\n\t\treturn nil\n\t}\n\treturn &n\n}\n")

def main():
    files = {}
    for rel, anchor, ins, marker in EDITS:
        p = ROOT / rel
        if rel not in files:
            if not p.exists():
                print(f"ANCHOR-MISSING file {rel}"); return 2
            files[rel] = p.read_text()
        if marker in files[rel]:
            print(f"skip present {marker}"); continue
        n = files[rel].count(anchor)
        if n != 1:
            print(f"ANCHOR-{'MISSING' if n==0 else 'AMBIGUOUS'} {rel}: {anchor.strip()!r} count={n}")
            return 2
    # all validated -> apply in memory
    for rel, anchor, ins, marker in EDITS:
        if marker in files[rel]:
            continue
        if marker == "MaterializeSpawnSupply(ctx":
            i = files[rel].index(anchor); ls = files[rel].rindex("\n", 0, i) + 1
            files[rel] = files[rel][:ls] + SUPPLY_BLOCK + files[rel][ls:]
        elif marker == "ApplyFakeTrueRowGuard":
            i = files[rel].index(anchor); le = files[rel].index("\n", i) + 1
            # next line is closing brace of if streakVerdict
            le2 = files[rel].index("\n", le) + 1
            files[rel] = files[rel][:le2] + GUARD_BLOCK + files[rel][le2:]
        else:
            i = files[rel].index(anchor); le = files[rel].index("\n", i) + 1
            files[rel] = files[rel][:le] + ins + files[rel][le:]
        print(f"applied {marker}")
    owner = "cmd/bridge/reconciler_owner.go"
    if "func spawnGuardAgentsPtr" not in files[owner]:
        files[owner] += HELPER; print("applied helper")
    for rel, text in files.items():
        (ROOT / rel).write_text(text)
    print("WIRE6-APPLY-OK"); return 0

if __name__ == "__main__":
    sys.exit(main())

import assert from "node:assert/strict";
import {
  SNAPSHOT_SCHEMA_VERSION,
  SNAPSHOT_STORAGE_KEY,
  diffSnapshots,
  isCapabilitySnapshot,
  loadSnapshot,
  saveSnapshot,
  takeCapabilitySnapshot,
} from "/tmp/oa-promoteverify-11b55cf0/full-suite/src/execution/capability-snapshot.js";

const data = new Map();
const storage = {
  getItem: (k) => data.get(k) ?? null,
  setItem: (k, v) => { data.set(k, v); },
};
const now = 1797974000000;
const snap = takeCapabilitySnapshot({ clock: () => now });
assert.equal(snap.schemaVersion, SNAPSHOT_SCHEMA_VERSION);
assert.equal(loadSnapshot(storage), null);
saveSnapshot(snap, storage);
assert.ok(data.has(SNAPSHOT_STORAGE_KEY));
const loaded = loadSnapshot(storage);
assert.deepEqual(loaded, snap);
const diff = diffSnapshots(loaded, loaded);
assert.equal(diff.length, 0);
const bad = JSON.parse(JSON.stringify(snap));
bad.capabilities["native.process"].status = "available";
bad.capabilities["native.process"].supported = true;
bad.capabilities["native.process"].reasonCode = null;
assert.equal(isCapabilitySnapshot(bad), false);
data.set(SNAPSHOT_STORAGE_KEY, JSON.stringify(bad));
assert.equal(loadSnapshot(storage), null);
console.log(JSON.stringify({ok:true, schema:SNAPSHOT_SCHEMA_VERSION, capabilities:Object.keys(snap.capabilities).length, roundtrip:true, tamperedRejected:true}));

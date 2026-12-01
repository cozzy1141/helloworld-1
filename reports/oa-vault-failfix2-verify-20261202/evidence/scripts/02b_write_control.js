(() => {
  // Control: prove that the origin's storage is genuinely saturated *right now*
  // for a write of settings-payload size. This does not touch app keys.
  const SIZE = 4096;
  let threw = null;
  try { localStorage.setItem("vv-write-control", "z".repeat(SIZE)); }
  catch (e) { threw = { name: e && e.name, code: e && e.code }; }
  if (!threw) localStorage.removeItem("vv-write-control");
  // Also measure the slack: biggest chunk that still fits.
  let slack = 0;
  try {
    for (let i = 0; i < 64; i++) { localStorage.setItem("vv-slack-" + i, "s".repeat(1024)); slack += 1024; }
  } catch (e) { /* stopped */ }
  return JSON.stringify({ controlWriteName: threw ? threw.name : null, controlWriteFailed: !!threw, slackBytes: slack });
})()

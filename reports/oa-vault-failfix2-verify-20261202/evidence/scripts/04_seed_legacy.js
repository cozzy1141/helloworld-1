(() => {
  // Legacy (pre-contract) payload: the plaintext key lives inside localStorage.
  // This is what a build before the write-side contract left behind.
  const legacy = {
    provider: "deepseek",
    modelId: "deepseek-flash",
    baseUrl: "https://jpn.cdn.moxuna.com/v1",
    apiKey: "TESTKEY-VAULTVERIFY-NOT-A-REAL-KEY-0001"
  };
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem("oa-wave3-settings-v1", JSON.stringify(legacy));
  return JSON.stringify({ seeded: true, raw: localStorage.getItem("oa-wave3-settings-v1") });
})()

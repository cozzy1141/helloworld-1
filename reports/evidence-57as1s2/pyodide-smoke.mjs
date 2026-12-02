const { loadPyodide } = await import("/tmp/pydir/pyodide.mjs");
const indexURL = process.env.INDEX_URL ?? "/tmp/pydir/";
const py = await loadPyodide({ indexURL });
const out = py.runPython("print(1+1)\n4*10+2");
console.log("runPython_result:", out);
console.log("version:", py.version);

// runInChild 的测试替身：按 request.mode 演不同剧本
const signal = { aborted: false };
process.on("message", async (m) => {
  if (m.type === "abort") { signal.aborted = true; return; }
  if (m.type !== "run") return;
  const { mode } = m.request;
  if (mode === "ok") {
    for (let i = 1; i <= 3; i++) process.send({ type: "progress", p: { done: i, total: 3 } });
    process.send({ type: "result", value: { echo: m.request, map: new Map([["k", 1]]) } });
  } else if (mode === "slow") {
    for (let i = 1; ; i++) {
      if (signal.aborted) { process.send({ type: "aborted", done: i - 1, total: 1000 }); return; }
      process.send({ type: "progress", p: { done: i, total: 1000 } });
      await new Promise(r => setTimeout(r, 20));
    }
  } else if (mode === "stuck") {
    // 收到 abort 也不理，逼父进程硬杀
    setInterval(() => {}, 1000);
  } else if (mode === "error") {
    process.send({ type: "error", message: "回测失败：炸了" });
  } else if (mode === "crash") {
    process.stderr.write("boom stack\n");
    process.exit(3);
  }
});

import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
const term = new Terminal({ cursorBlink: true, fontSize: 14, theme: { background: "#0d1117", foreground: "#e6edf3" } });
const fit = new FitAddon();
term.loadAddon(fit);
term.open(document.getElementById("terminal"));
fit.fit();
window.addEventListener("resize", () => fit.fit());
const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
let reqId = 1;
let exitCode = 0;
let line = "";
const pending = new Map();
const prompt = () => term.write(`\r\n[ashutosh@os:${exitCode}]$ `);
worker.onmessage = (e) => {
    const m = e.data;
    if (m.type === "ready") {
        term.write(String(m.bootLog ?? "").replace(/\n/g, "\r\n"));
        prompt();
        return;
    }
    if (m.type === "init_error") {
        term.write(`\r\nWASM load failed: ${String(m.error)}\r\n`);
        return;
    }
    const fn = pending.get(Number(m.id));
    if (fn) {
        pending.delete(Number(m.id));
        fn({ code: Number(m.code ?? 1), output: String(m.output ?? "") });
    }
};
term.onData(async (ch) => {
    if (ch === "\r") {
        term.write("\r\n");
        const cmd = line.trim();
        line = "";
        if (cmd === "clear") {
            term.clear();
            exitCode = 0;
            prompt();
            return;
        }
        if (cmd) {
            const id = reqId++;
            const res = await new Promise((resolve) => {
                pending.set(id, resolve);
                worker.postMessage({ type: "exec", id, cmd });
            });
            exitCode = res.code;
            term.write(res.output.replace(/\n/g, "\r\n"));
        }
        prompt();
    }
    else if (ch === "\u007f") {
        if (line.length > 0) {
            line = line.slice(0, -1);
            term.write("\b \b");
        }
    }
    else if (ch >= " ") {
        line += ch;
        term.write(ch);
    }
});
document.getElementById("btn-reset").addEventListener("click", () => {
    term.clear();
    worker.postMessage({ type: "init", wasmUrl: `${import.meta.env.BASE_URL}ashutosh_kernel.wasm` });
});
worker.postMessage({ type: "init", wasmUrl: `${import.meta.env.BASE_URL}ashutosh_kernel.wasm` });

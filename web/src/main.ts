import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { OsSnapshot } from "./idb";
import type { WorkerResponse } from "./worker";

const BASE_URL =
  (import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/";
const WASM_URL = `${BASE_URL.endsWith("/") ? BASE_URL : `${BASE_URL}/`}ashutosh_kernel.wasm`;

const app = document.querySelector<HTMLDivElement>("#app") ?? document.body;
app.innerHTML = `
  <div style="display:flex;flex-direction:column;height:100vh;background:#0d1117;color:#e6edf3;font-family:monospace;">
    <div style="display:flex;gap:8px;padding:8px 12px;border-bottom:1px solid #30363d;background:#161b22;">
      <button id="btn-reset" type="button">Reset FS</button>
      <button id="btn-export" type="button">Export Snapshot</button>
      <button id="btn-import" type="button">Import Snapshot</button>
      <input id="file-import" type="file" accept="application/json" style="display:none;" />
    </div>
    <div id="terminal" style="flex:1;padding:8px;"></div>
  </div>
`;

const term = new Terminal({
  cursorBlink: true,
  convertEol: true,
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
  fontSize: 14,
});

const terminalEl = document.querySelector<HTMLDivElement>("#terminal")!;
term.open(terminalEl);

const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });

let lineBuffer = "";
let promptPrefix = "[ashutosh@os:0]$ ";

function writePrompt(): void {
  term.write(`\r\n${promptPrefix}`);
}

function downloadSnapshot(snapshot: OsSnapshot): void {
  const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `ashutosh-os-snapshot-${Date.now()}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
  const msg = event.data;
  if (msg.type === "ready") {
    term.clear();
    term.write(msg.output);
    term.write(promptPrefix);
    return;
  }
  if (msg.type === "output") {
    if (msg.output) {
      term.write(msg.output);
    }
    writePrompt();
    return;
  }
  if (msg.type === "snapshot-exported") {
    downloadSnapshot(msg.snapshot);
    term.write(`\r\n[idb] exported snapshot (${msg.snapshot.history.length} cmds)`);
    writePrompt();
    return;
  }
  if (msg.type === "snapshot-imported") {
    term.write(`\r\n[idb] snapshot saved to IndexedDB`);
    writePrompt();
    return;
  }
  if (msg.type === "snapshot-cleared") {
    term.write(`\r\n[idb] snapshot cleared`);
    writePrompt();
    return;
  }
  if (msg.type === "error") {
    term.write(`\r\n[error] ${msg.message}`);
    writePrompt();
  }
};

term.onData((data) => {
  if (data === "\r") {
    const cmd = lineBuffer;
    lineBuffer = "";
    term.write("\r\n");
    worker.postMessage({ type: "exec", cmd });
    return;
  }
  if (data === "\u007f") {
    if (lineBuffer.length > 0) {
      lineBuffer = lineBuffer.slice(0, -1);
      term.write("\b \b");
    }
    return;
  }
  lineBuffer += data;
  term.write(data);
});

const btnReset = document.querySelector<HTMLButtonElement>("#btn-reset")!;
const btnExport = document.querySelector<HTMLButtonElement>("#btn-export")!;
const btnImport = document.querySelector<HTMLButtonElement>("#btn-import")!;
const fileImport = document.querySelector<HTMLInputElement>("#file-import")!;

btnReset.addEventListener("click", () => {
  lineBuffer = "";
  worker.postMessage({ type: "reset" });
});

btnExport.addEventListener("click", () => {
  worker.postMessage({ type: "export-snapshot" });
});

btnImport.addEventListener("click", () => {
  fileImport.value = "";
  fileImport.click();
});

fileImport.addEventListener("change", async () => {
  const file = fileImport.files?.[0];
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text()) as OsSnapshot;
    if (!parsed || parsed.version !== 1) {
      term.write("\r\n[error] invalid snapshot JSON (version must be 1)");
      writePrompt();
      return;
    }
    worker.postMessage({ type: "import-snapshot", snapshot: parsed });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    term.write(`\r\n[error] import failed: ${message}`);
    writePrompt();
  }
});

worker.postMessage({ type: "init", wasmUrl: WASM_URL });

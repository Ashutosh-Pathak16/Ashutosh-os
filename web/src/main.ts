import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { OsSnapshot } from "./idb";
import type { WorkerResponse } from "./worker";

const BASE_URL =
  (import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/";
const WASM_URL = `${BASE_URL.endsWith("/") ? BASE_URL : `${BASE_URL}/`}ashutosh_kernel.wasm`;

const COMMANDS = [
  "help",
  "dmesg",
  "sysinfo",
  "echo",
  "echo $?",
  "ps",
  "spawn",
  "kill",
  "pwd",
  "cd",
  "mkdir",
  "touch",
  "ls",
  "ls -l",
  "cat",
  "write",
  "cp",
  "mv",
  "rm",
  "history",
  "clear",
];

const app = document.querySelector<HTMLDivElement>("#app") ?? document.body;
app.innerHTML = `
  <div style="display:flex;flex-direction:column;height:100vh;background:#0d1117;color:#e6edf3;font-family:monospace;">
    <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px 12px;border-bottom:1px solid #30363d;background:#161b22;">
      <button id="btn-reset" type="button">Reset FS</button>
      <button id="btn-export" type="button">Export Snapshot</button>
      <button id="btn-import" type="button">Import Snapshot</button>`r`n      <button id="btn-paste" type="button">Paste</button>
      <input id="file-import" type="file" accept="application/json" style="display:none;" />
      <span style="color:#8b949e;">|</span>
      <button class="quick-cmd" data-cmd="help" type="button">help</button>
      <button class="quick-cmd" data-cmd="pwd" type="button">pwd</button>
      <button class="quick-cmd" data-cmd="ls -l" type="button">ls -l</button>
      <button class="quick-cmd" data-cmd="ps" type="button">ps</button>
      <button class="quick-cmd" data-cmd="sysinfo" type="button">sysinfo</button>
      <button class="quick-cmd" data-cmd="spawn worker" type="button">spawn worker</button>
      <span id="status-pill" style="margin-left:auto;font-size:12px;color:#8b949e;">booting...</span>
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
const statusPill = document.querySelector<HTMLSpanElement>("#status-pill")!;
term.open(terminalEl);

const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });

let lineBuffer = "";
let history: string[] = [];
let historyIdx = -1;
let knownPaths: string[] = [];
let cwd = "/";
let cmdCount = 0;
let lastExitCode = 0;

function promptText(): string {
  return `[ashutosh@os:${cwd}:${cmdCount}]$ `;
}

function renderStatus(label?: string): void {
  const filesCount = knownPaths.filter((p) => p !== "/").length;
  const codeColor = lastExitCode === 0 ? "#3fb950" : "#f85149";
  statusPill.innerHTML =
    `${label ? `${label} · ` : ""}cwd ${cwd} · files ${filesCount} · cmds ${cmdCount} · ` +
    `<span style="color:${codeColor};font-weight:600;">exit ${lastExitCode}</span>`;
}

function updateStatus(snap: OsSnapshot, exitCode = lastExitCode, label?: string): void {
  history = [...snap.history];
  historyIdx = history.length;
  cwd = snap.cwd ?? "/";
  knownPaths = Array.from(new Set([...(snap.dirs ?? ["/"]), ...Object.keys(snap.files)])).sort();
  cmdCount = history.length;
  lastExitCode = exitCode;
  renderStatus(label);
}

function replaceLine(next: string): void {
  while (lineBuffer.length > 0) {
    term.write("\b \b");
    lineBuffer = lineBuffer.slice(0, -1);
  }
  lineBuffer = next;
  if (next) term.write(next);
}

function runCommand(cmd: string): void {
  lineBuffer = "";
  term.write(`\r\n${promptText()}${cmd}\r\n`);
  worker.postMessage({ type: "exec", cmd });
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

async function importSnapshotFile(file: File): Promise<void> {
  const parsed = JSON.parse(await file.text()) as unknown;
  worker.postMessage({ type: "import-snapshot", snapshot: parsed });
}

worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
  const msg = event.data;
  if (msg.type === "ready") {
    updateStatus(msg.snapshot, msg.lastExitCode, "ready");
    term.clear();
    if (msg.warning) term.write(`[WARN] ${msg.warning}\r\n`);
    term.write(msg.output);
    term.write(promptText());
    return;
  }
  if (msg.type === "output") {
    updateStatus(msg.snapshot, msg.lastExitCode);
    if (msg.clearScreen) {
      term.clear();
      term.write(promptText());
      return;
    }
    if (msg.output) term.write(msg.output);
    term.write(promptText());
    return;
  }
  if (msg.type === "snapshot-exported") {
    renderStatus("exported");
    downloadSnapshot(msg.snapshot);
    term.write(`\r\n[idb] exported snapshot (${msg.snapshot.history.length} cmds)\r\n${promptText()}`);
    return;
  }
  if (msg.type === "snapshot-imported") {
    renderStatus("imported");
    return;
  }
  if (msg.type === "snapshot-cleared") {
    renderStatus("cleared");
    return;
  }
  if (msg.type === "error") {
    if (typeof msg.lastExitCode === "number") {
      lastExitCode = msg.lastExitCode;
      renderStatus("error");
    }
    term.write(`\r\n[error] ${msg.message}\r\n${promptText()}`);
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
  if (data === "\t") {
    const parts = lineBuffer.split(" ");
    if (parts.length === 1) {
      const matches = COMMANDS.filter((c) => c.startsWith(parts[0]));
      if (matches.length === 1) replaceLine(matches[0]);
    } else if (["cat", "rm", "cd", "cp", "mv", "ls", "touch"].includes(parts[0])) {
      const prefix = parts.slice(1).join(" ");
      const matches = knownPaths.filter((p) => p.startsWith(prefix));
      if (matches.length === 1) replaceLine(`${parts[0]} ${matches[0]}`);
    }
    return;
  }
  if (data === "\u001b[A") {
    if (history.length > 0 && historyIdx > 0) {
      historyIdx -= 1;
      replaceLine(history[historyIdx]);
    }
    return;
  }
  if (data === "\u001b[B") {
    if (historyIdx < history.length - 1) {
      historyIdx += 1;
      replaceLine(history[historyIdx]);
    } else {
      historyIdx = history.length;
      replaceLine("");
    }
    return;
  }
  lineBuffer += data;
  term.write(data);
});

document.querySelectorAll<HTMLButtonElement>(".quick-cmd").forEach((btn) => {
  btn.addEventListener("click", () => {
    const cmd = btn.dataset.cmd;
    if (cmd) runCommand(cmd);
  });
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
    await importSnapshotFile(file);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    term.write(`\r\n[error] import failed: ${message}\r\n${promptText()}`);
  }
});

terminalEl.addEventListener("dragover", (e) => e.preventDefault());
terminalEl.addEventListener("drop", async (e) => {
  e.preventDefault();
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  try {
    await importSnapshotFile(file);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    term.write(`\r\n[error] drop import failed: ${message}\r\n${promptText()}`);
  }
});

async function pasteIntoTerminal(): Promise<void> {
  try {
    const text = await navigator.clipboard.readText();
    if (!text) return;
    const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const lines = normalized.split("\n");
    if (lines.length === 1) {
      lineBuffer += lines[0];
      term.write(lines[0]);
      return;
    }
    for (let i = 0; i < lines.length; i += 1) {
      const part = lines[i];
      if (part) {
        lineBuffer += part;
        term.write(part);
      }
      if (i < lines.length - 1) {
        const cmd = lineBuffer;
        lineBuffer = "";
        term.write("\r\n");
        worker.postMessage({ type: "exec", cmd });
      }
    }
  } catch {
    term.write(`\r\n[paste] clipboard blocked; use Ctrl+V / Cmd+V or right-click\r\n${promptText()}`);
  }
}

const btnPaste = document.querySelector<HTMLButtonElement>("#btn-paste");
btnPaste?.addEventListener("click", () => {
  void pasteIntoTerminal();
});

term.attachCustomKeyEventHandler((ev) => {
  if (ev.type === "keydown" && (ev.ctrlKey || ev.metaKey) && !ev.altKey && ev.key.toLowerCase() === "v") {
    void pasteIntoTerminal();
    return false;
  }
  return true;
});

worker.postMessage({ type: "init", wasmUrl: WASM_URL });


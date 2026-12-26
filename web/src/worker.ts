import {
  attachChecksum,
  clearSnapshot,
  loadSnapshot,
  saveSnapshot,
  verifySnapshot,
  type OsSnapshot,
} from "./idb";

export type WorkerRequest =
  | { type: "init"; wasmUrl: string }
  | { type: "exec"; cmd: string }
  | { type: "reset" }
  | { type: "export-snapshot" }
  | { type: "import-snapshot"; snapshot: unknown }
  | { type: "clear-snapshot" };

export type WorkerResponse =
  | { type: "ready"; output: string; snapshot: OsSnapshot; warning?: string }
  | { type: "output"; output: string; code: number; snapshot: OsSnapshot; clearScreen?: boolean }
  | { type: "error"; message: string }
  | { type: "snapshot-exported"; snapshot: OsSnapshot }
  | { type: "snapshot-imported"; snapshot: OsSnapshot }
  | { type: "snapshot-cleared"; snapshot: OsSnapshot };

interface KernelExports {
  memory: WebAssembly.Memory;
  os_init: () => number;
  os_alloc: (len: number) => number;
  os_dealloc: (ptr: number, len: number) => void;
  os_exec: (cmdPtr: number, cmdLen: number) => number;
  os_out_ptr: () => number;
  os_out_len: () => number;
}

let exportsObj: KernelExports | null = null;
let currentWasmUrl = "./ashutosh_kernel.wasm";
let history: string[] = [];
let files: Record<string, string> = {};
let arenaOffset = 0;

function makeSnapshot(): OsSnapshot {
  return attachChecksum({
    version: 1,
    savedAt: new Date().toISOString(),
    arenaOffset,
    history: [...history],
    files: { ...files },
  });
}

function readKernelOutput(): string {
  if (!exportsObj) return "";
  const ptr = exportsObj.os_out_ptr();
  const len = exportsObj.os_out_len();
  if (len <= 0) return "";
  const bytes = new Uint8Array(exportsObj.memory.buffer, ptr, len);
  return new TextDecoder().decode(bytes);
}

function execInKernel(cmd: string): { output: string; code: number } {
  if (!exportsObj) {
    return { output: "kernel not initialized\n", code: 1 };
  }
  const encoded = new TextEncoder().encode(cmd);
  const ptr = exportsObj.os_alloc(encoded.length || 1);
  if (!ptr) {
    return { output: "os_alloc failed\n", code: 1 };
  }
  try {
    const view = new Uint8Array(exportsObj.memory.buffer, ptr, encoded.length);
    view.set(encoded);
    const code = exportsObj.os_exec(ptr, encoded.length);
    const output = readKernelOutput();
    return { output, code };
  } finally {
    exportsObj.os_dealloc(ptr, encoded.length || 1);
  }
}

function execVfsCommand(trimmed: string): { output: string; code: number } | null {
  if (trimmed === "ls" || trimmed === "ls -l") {
    const names = Object.keys(files).sort();
    if (names.length === 0) return { output: "(empty)\n", code: 0 };
    if (trimmed === "ls -l") {
      const lines = names.map((n) => `${String(files[n].length).padStart(6, " ")}  ${n}`);
      return { output: `${lines.join("\n")}\n`, code: 0 };
    }
    return { output: `${names.join("  ")}\n`, code: 0 };
  }

  if (trimmed.startsWith("cat ")) {
    const name = trimmed.slice(4).trim();
    if (!name) return { output: "usage: cat <filename>\n", code: 2 };
    if (!(name in files)) return { output: `cat: ${name}: No such file\n`, code: 1 };
    return { output: `${files[name]}\n`, code: 0 };
  }

  if (trimmed.startsWith("write ")) {
    const rest = trimmed.slice(6).trimStart();
    const spaceIdx = rest.indexOf(" ");
    if (spaceIdx <= 0) return { output: "usage: write <filename> <text>\n", code: 2 };
    const name = rest.slice(0, spaceIdx).trim();
    const content = rest.slice(spaceIdx + 1);
    files[name] = content;
    return { output: `wrote ${content.length} bytes -> ${name}\n`, code: 0 };
  }

  if (trimmed.startsWith("rm ")) {
    const name = trimmed.slice(3).trim();
    if (!name) return { output: "usage: rm <filename>\n", code: 2 };
    if (!(name in files)) return { output: `rm: ${name}: No such file\n`, code: 1 };
    delete files[name];
    return { output: `removed ${name}\n`, code: 0 };
  }

  if (trimmed === "history") {
    if (history.length === 0) return { output: "(no history)\n", code: 0 };
    const lines = history.map((cmd, idx) => `${String(idx + 1).padStart(3, " ")}  ${cmd}`);
    return { output: `${lines.join("\n")}\n`, code: 0 };
  }

  return null;
}

async function initKernel(wasmUrl: string, restoreSaved = true): Promise<{ output: string; warning?: string }> {
  currentWasmUrl = wasmUrl;
  const response = await fetch(wasmUrl);
  if (!response.ok) {
    throw new Error(`WASM load failed (${response.status}) for ${wasmUrl}`);
  }
  const bytes = await response.arrayBuffer();
  const { instance } = await WebAssembly.instantiate(bytes, {});
  exportsObj = instance.exports as unknown as KernelExports;

  exportsObj.os_init();
  let bootLog = readKernelOutput();
  let warning: string | undefined;

  if (restoreSaved) {
    const loaded = await loadSnapshot();
    warning = loaded.warning;
    if (loaded.snapshot) {
      history = [...loaded.snapshot.history];
      files = { ...loaded.snapshot.files };
      arenaOffset = loaded.snapshot.arenaOffset;
      bootLog += `[OK] restored verified snapshot (${Object.keys(files).length} files, ${history.length} cmds)\n`;
    } else if (warning) {
      history = [];
      files = {};
      arenaOffset = 0;
      bootLog += `[WARN] ${warning}\n`;
    }
  } else {
    history = [];
    files = {};
    arenaOffset = 0;
  }

  return { output: bootLog, warning };
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  try {
    if (msg.type === "init") {
      const { output, warning } = await initKernel(msg.wasmUrl, true);
      const snap = makeSnapshot();
      self.postMessage({ type: "ready", output, snapshot: snap, warning } satisfies WorkerResponse);
      return;
    }

    if (msg.type === "exec") {
      const trimmed = msg.cmd.trim();
      let clearScreen = false;
      let result: { output: string; code: number };

      if (!trimmed) {
        result = { output: "", code: 0 };
      } else if (trimmed === "clear") {
        clearScreen = true;
        result = { output: "", code: 0 };
      } else if (trimmed === "help") {
        const kernelRes = execInKernel(trimmed);
        result = {
          output:
            `${kernelRes.output.trimEnd()}\n` +
            `vfs:     ls, ls -l, cat <file>, write <file> <text>, rm <file>\n` +
            `shell:   history, clear (Up/Down history, Tab autocomplete)\n`,
          code: 0,
        };
      } else {
        const vfsRes = execVfsCommand(trimmed);
        if (vfsRes) {
          result = vfsRes;
          if (result.code === 0 && trimmed !== "history") {
            history.push(trimmed);
            arenaOffset += trimmed.length;
          }
        } else {
          result = execInKernel(trimmed);
          history.push(trimmed);
          arenaOffset += trimmed.length;
        }
      }

      const snap =
        trimmed && trimmed !== "clear" && trimmed !== "history"
          ? await saveSnapshot(makeSnapshot())
          : makeSnapshot();

      self.postMessage({
        type: "output",
        output: result.output,
        code: result.code,
        snapshot: snap,
        clearScreen,
      } satisfies WorkerResponse);
      return;
    }

    if (msg.type === "reset") {
      await clearSnapshot();
      const { output } = await initKernel(currentWasmUrl, false);
      const snap = makeSnapshot();
      self.postMessage({ type: "ready", output, snapshot: snap } satisfies WorkerResponse);
      return;
    }

    if (msg.type === "export-snapshot") {
      const snap = await saveSnapshot(makeSnapshot());
      self.postMessage({ type: "snapshot-exported", snapshot: snap } satisfies WorkerResponse);
      return;
    }

    if (msg.type === "import-snapshot") {
      const checked = verifySnapshot(msg.snapshot);
      if (!checked.ok) {
        throw new Error(`Snapshot rejected (live state unchanged): ${checked.reason}`);
      }
      const { output } = await initKernel(currentWasmUrl, false);
      history = [...checked.snapshot.history];
      files = { ...checked.snapshot.files };
      arenaOffset = checked.snapshot.arenaOffset;
      const saved = await saveSnapshot(makeSnapshot());
      self.postMessage({
        type: "ready",
        output: `${output}[OK] imported verified snapshot (${Object.keys(files).length} files)\n`,
        snapshot: saved,
      } satisfies WorkerResponse);
      self.postMessage({ type: "snapshot-imported", snapshot: saved } satisfies WorkerResponse);
      return;
    }

    if (msg.type === "clear-snapshot") {
      await clearSnapshot();
      const { output } = await initKernel(currentWasmUrl, false);
      const fresh = makeSnapshot();
      self.postMessage({ type: "ready", output, snapshot: fresh } satisfies WorkerResponse);
      self.postMessage({ type: "snapshot-cleared", snapshot: fresh } satisfies WorkerResponse);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    self.postMessage({ type: "error", message } satisfies WorkerResponse);
  }
};

import { clearSnapshot, loadSnapshot, saveSnapshot, type OsSnapshot } from "./idb";

export type WorkerRequest =
  | { type: "init"; wasmUrl: string }
  | { type: "exec"; cmd: string }
  | { type: "reset" }
  | { type: "export-snapshot" }
  | { type: "import-snapshot"; snapshot: OsSnapshot }
  | { type: "clear-snapshot" };

export type WorkerResponse =
  | { type: "ready"; output: string; snapshot: OsSnapshot }
  | { type: "output"; output: string; code: number }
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
  return {
    version: 1,
    savedAt: new Date().toISOString(),
    arenaOffset,
    history: [...history],
    files: { ...files },
  };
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

async function initKernel(wasmUrl: string, restoreSaved = true): Promise<string> {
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

  if (restoreSaved) {
    const saved = await loadSnapshot();
    if (saved && saved.version === 1) {
      history = [...saved.history];
      files = { ...saved.files };
      arenaOffset = saved.arenaOffset;
      for (const cmd of history) {
        execInKernel(cmd);
      }
      bootLog += `[OK] restored snapshot (${saved.savedAt})\n`;
    }
  } else {
    history = [];
    files = {};
    arenaOffset = 0;
  }

  return bootLog;
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  try {
    if (msg.type === "init") {
      const output = await initKernel(msg.wasmUrl, true);
      const res: WorkerResponse = { type: "ready", output, snapshot: makeSnapshot() };
      self.postMessage(res);
      return;
    }

    if (msg.type === "exec") {
      const trimmed = msg.cmd.trim();
      if (trimmed) {
        history.push(trimmed);
        arenaOffset += trimmed.length;
      }
      const { output, code } = execInKernel(trimmed);
      await saveSnapshot(makeSnapshot());
      const res: WorkerResponse = { type: "output", output, code };
      self.postMessage(res);
      return;
    }

    if (msg.type === "reset") {
      await clearSnapshot();
      const output = await initKernel(currentWasmUrl, false);
      const res: WorkerResponse = { type: "ready", output, snapshot: makeSnapshot() };
      self.postMessage(res);
      return;
    }

    if (msg.type === "export-snapshot") {
      const snap = makeSnapshot();
      await saveSnapshot(snap);
      const res: WorkerResponse = { type: "snapshot-exported", snapshot: snap };
      self.postMessage(res);
      return;
    }

    if (msg.type === "import-snapshot") {
      if (!msg.snapshot || msg.snapshot.version !== 1) {
        throw new Error("Invalid snapshot format (expected version 1)");
      }
      const output = await initKernel(currentWasmUrl, false);
      history = Array.isArray(msg.snapshot.history) ? [...msg.snapshot.history] : [];
      files = msg.snapshot.files && typeof msg.snapshot.files === "object" ? { ...msg.snapshot.files } : {};
      arenaOffset = typeof msg.snapshot.arenaOffset === "number" ? msg.snapshot.arenaOffset : 0;
      for (const cmd of history) {
        execInKernel(cmd);
      }
      const saved: OsSnapshot = {
        version: 1,
        savedAt: new Date().toISOString(),
        arenaOffset,
        history: [...history],
        files: { ...files },
      };
      await saveSnapshot(saved);
      const res: WorkerResponse = { type: "snapshot-imported", snapshot: saved };
      self.postMessage({ type: "ready", output: `${output}[OK] imported snapshot\n`, snapshot: saved });
      self.postMessage(res);
      return;
    }

    if (msg.type === "clear-snapshot") {
      await clearSnapshot();
      const output = await initKernel(currentWasmUrl, false);
      const fresh = makeSnapshot();
      const res: WorkerResponse = { type: "snapshot-cleared", snapshot: fresh };
      self.postMessage({ type: "ready", output, snapshot: fresh });
      self.postMessage(res);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const res: WorkerResponse = { type: "error", message };
    self.postMessage(res);
  }
};

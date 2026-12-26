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
  | { type: "ready"; output: string; snapshot: OsSnapshot; lastExitCode: number; warning?: string }
  | {
      type: "output";
      output: string;
      code: number;
      lastExitCode: number;
      snapshot: OsSnapshot;
      clearScreen?: boolean;
    }
  | { type: "error"; message: string; lastExitCode?: number }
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
let dirs: Set<string> = new Set(["/"]);
let cwd = "/";
let arenaOffset = 0;
let lastExitCode = 0;

function resolvePath(input: string): string {
  const base = input.startsWith("/") ? "/" : cwd;
  const segments = [...base.split("/"), ...input.split("/")];
  const stack: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return "/" + stack.join("/");
}

function parentDir(path: string): string {
  if (path === "/") return "/";
  const idx = path.lastIndexOf("/");
  return idx <= 0 ? "/" : path.slice(0, idx);
}

function ensureParentDirs(path: string): void {
  const parent = parentDir(path);
  const parts = parent.split("/").filter(Boolean);
  let cur = "";
  dirs.add("/");
  for (const p of parts) {
    cur += "/" + p;
    dirs.add(cur);
  }
}

function parseArgv(input: string): { argv: string[]; error?: string } {
  const argv: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (escaping) {
      cur += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        argv.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }

  if (escaping) return { argv: [], error: "trailing escape character" };
  if (quote) return { argv: [], error: `unterminated ${quote} quote` };
  if (cur.length > 0) argv.push(cur);
  return { argv };
}

function makeSnapshot(): OsSnapshot {
  return attachChecksum({
    version: 1,
    savedAt: new Date().toISOString(),
    arenaOffset,
    history: [...history],
    files: { ...files },
    cwd,
    dirs: Array.from(dirs).sort(),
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

function formatTableBlock(label: string, body: string): string {
  const clean = body.replace(/\r\n/g, "\n").trimEnd();
  if (!clean) return `[${label}] (empty)\n`;
  const lines = clean.split("\n").map((line) => `  ${line}`);
  return `[${label}]\n${lines.join("\n")}\n`;
}

function execVfsCommand(argv: string[], rawTrimmed: string): { output: string; code: number } | null {
  const cmd = argv[0];

  if (cmd === "echo" && argv.length === 2 && argv[1] === "$?") {
    return { output: `${lastExitCode}\n`, code: 0 };
  }

  if (cmd === "pwd") {
    return { output: `${cwd}\n`, code: 0 };
  }

  if (cmd === "cd") {
    const target = resolvePath(argv[1] ?? "/");
    if (!dirs.has(target)) {
      return { output: `cd: ${target}: No such directory\n`, code: 1 };
    }
    cwd = target;
    return { output: "", code: 0 };
  }

  if (cmd === "mkdir") {
    const recursive = argv.includes("-p");
    const targets = argv.filter((a, i) => i > 0 && a !== "-p");
    if (targets.length === 0) return { output: "usage: mkdir [-p] <dir>\n", code: 2 };
    for (const rawTarget of targets) {
      const target = resolvePath(rawTarget);
      if (files[target] !== undefined) {
        return { output: `mkdir: ${target}: File exists\n`, code: 1 };
      }
      const parent = parentDir(target);
      if (!recursive && !dirs.has(parent)) {
        return { output: `mkdir: ${target}: No such parent directory (use -p)\n`, code: 1 };
      }
      if (recursive) {
        ensureParentDirs(`${target}/x`);
      }
      dirs.add(target);
    }
    return { output: "", code: 0 };
  }

  if (cmd === "touch") {
    const targetArg = argv[1];
    if (!targetArg) return { output: "usage: touch <path>\n", code: 2 };
    const target = resolvePath(targetArg);
    if (dirs.has(target)) return { output: `touch: ${target}: Is a directory\n`, code: 1 };
    if (!dirs.has(parentDir(target))) {
      return { output: `touch: ${target}: No such parent directory\n`, code: 1 };
    }
    if (!(target in files)) files[target] = "";
    return { output: "", code: 0 };
  }

  if (cmd === "ls") {
    const longFmt = argv.includes("-l");
    const pathArg = argv.find((a, i) => i > 0 && !a.startsWith("-"));
    const target = resolvePath(pathArg ?? cwd);

    if (target in files) {
      const line = longFmt ? `${String(files[target].length).padStart(6, " ")}  ${target}` : target;
      return { output: `${line}\n`, code: 0 };
    }
    if (!dirs.has(target)) {
      return { output: `ls: ${target}: No such file or directory\n`, code: 1 };
    }

    const prefix = target === "/" ? "/" : `${target}/`;
    const entries: { name: string; isDir: boolean; size: number }[] = [];

    for (const d of dirs) {
      if (d === target || !d.startsWith(prefix)) continue;
      const rest = d.slice(prefix.length);
      if (rest && !rest.includes("/")) {
        entries.push({ name: `${rest}/`, isDir: true, size: 0 });
      }
    }
    for (const [f, content] of Object.entries(files)) {
      if (!f.startsWith(prefix)) continue;
      const rest = f.slice(prefix.length);
      if (rest && !rest.includes("/")) {
        entries.push({ name: rest, isDir: false, size: content.length });
      }
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    if (entries.length === 0) return { output: "(empty)\n", code: 0 };
    if (longFmt) {
      const lines = entries.map(
        (e) => `${e.isDir ? "d" : "-"} ${String(e.size).padStart(6, " ")}  ${e.name}`
      );
      return { output: `${lines.join("\n")}\n`, code: 0 };
    }
    return { output: `${entries.map((e) => e.name).join("  ")}\n`, code: 0 };
  }

  if (cmd === "cat") {
    const targetArg = argv[1];
    if (!targetArg) return { output: "usage: cat <path>\n", code: 2 };
    const target = resolvePath(targetArg);
    if (dirs.has(target)) return { output: `cat: ${target}: Is a directory\n`, code: 1 };
    if (!(target in files)) return { output: `cat: ${target}: No such file\n`, code: 1 };
    return { output: `${files[target]}\n`, code: 0 };
  }

  if (cmd === "write") {
    const targetArg = argv[1];
    if (!targetArg || argv.length < 3) return { output: "usage: write <path> <text>\n", code: 2 };
    const target = resolvePath(targetArg);
    if (dirs.has(target)) return { output: `write: ${target}: Is a directory\n`, code: 1 };
    if (!dirs.has(parentDir(target))) {
      return { output: `write: ${target}: No such parent directory\n`, code: 1 };
    }
    const content = argv.slice(2).join(" ");
    files[target] = content;
    return { output: `wrote ${content.length} bytes -> ${target}\n`, code: 0 };
  }

  if (cmd === "rm") {
    const recursive = argv.includes("-r") || argv.includes("-rf");
    const targetArg = argv.find((a, i) => i > 0 && !a.startsWith("-"));
    if (!targetArg) return { output: "usage: rm [-r] <path>\n", code: 2 };
    const target = resolvePath(targetArg);

    if (target in files) {
      delete files[target];
      return { output: `removed ${target}\n`, code: 0 };
    }
    if (dirs.has(target)) {
      if (target === "/") return { output: "rm: /: cannot remove root\n", code: 1 };
      const prefix = `${target}/`;
      const hasChildren =
        Object.keys(files).some((f) => f.startsWith(prefix)) ||
        Array.from(dirs).some((d) => d.startsWith(prefix));
      if (hasChildren && !recursive) {
        return { output: `rm: ${target}: Directory not empty (use -r)\n`, code: 1 };
      }
      for (const f of Object.keys(files)) {
        if (f.startsWith(prefix)) delete files[f];
      }
      for (const d of Array.from(dirs)) {
        if (d === target || d.startsWith(prefix)) dirs.delete(d);
      }
      if (cwd === target || cwd.startsWith(prefix)) cwd = "/";
      return { output: `removed ${target}\n`, code: 0 };
    }
    return { output: `rm: ${target}: No such file or directory\n`, code: 1 };
  }

  if (cmd === "cp") {
    if (argv.length < 3) return { output: "usage: cp <src> <dst>\n", code: 2 };
    const src = resolvePath(argv[1]);
    let dst = resolvePath(argv[2]);
    if (!(src in files)) return { output: `cp: ${src}: No such file\n`, code: 1 };
    if (dirs.has(dst)) {
      const base = src.slice(src.lastIndexOf("/") + 1);
      dst = dst === "/" ? `/${base}` : `${dst}/${base}`;
    }
    if (!dirs.has(parentDir(dst))) {
      return { output: `cp: ${dst}: No such parent directory\n`, code: 1 };
    }
    files[dst] = files[src];
    return { output: "", code: 0 };
  }

  if (cmd === "mv") {
    if (argv.length < 3) return { output: "usage: mv <src> <dst>\n", code: 2 };
    const src = resolvePath(argv[1]);
    let dst = resolvePath(argv[2]);
    if (src in files) {
      if (dirs.has(dst)) {
        const base = src.slice(src.lastIndexOf("/") + 1);
        dst = dst === "/" ? `/${base}` : `${dst}/${base}`;
      }
      if (!dirs.has(parentDir(dst))) {
        return { output: `mv: ${dst}: No such parent directory\n`, code: 1 };
      }
      files[dst] = files[src];
      delete files[src];
      return { output: "", code: 0 };
    }
    if (dirs.has(src)) {
      if (src === "/") return { output: "mv: /: cannot move root\n", code: 1 };
      if (dirs.has(dst)) {
        const base = src.slice(src.lastIndexOf("/") + 1);
        dst = dst === "/" ? `/${base}` : `${dst}/${base}`;
      }
      const prefix = `${src}/`;
      const dstPrefix = `${dst}/`;
      dirs.delete(src);
      dirs.add(dst);
      for (const d of Array.from(dirs)) {
        if (d.startsWith(prefix)) {
          dirs.delete(d);
          dirs.add(dstPrefix + d.slice(prefix.length));
        }
      }
      for (const f of Object.keys(files)) {
        if (f.startsWith(prefix)) {
          files[dstPrefix + f.slice(prefix.length)] = files[f];
          delete files[f];
        }
      }
      if (cwd === src) cwd = dst;
      else if (cwd.startsWith(prefix)) cwd = dstPrefix + cwd.slice(prefix.length);
      return { output: "", code: 0 };
    }
    return { output: `mv: ${src}: No such file or directory\n`, code: 1 };
  }

  if (cmd === "history") {
    if (history.length === 0) return { output: "(no history)\n", code: 0 };
    const lines = history.map((h, idx) => `${String(idx + 1).padStart(3, " ")}  ${h}`);
    return { output: `${lines.join("\n")}\n`, code: 0 };
  }

  if (rawTrimmed === "help") {
    const kernelRes = execInKernel(rawTrimmed);
    return {
      output:
        `${kernelRes.output.trimEnd()}\n` +
        `vfs:     pwd, cd <dir>, mkdir [-p] <dir>, touch <file>, ls [-l] [path]\n` +
        `         cat <file>, write <file> <text>, cp <src> <dst>, mv <src> <dst>, rm [-r] <path>\n` +
        `shell:   history, clear, echo $? (quotes supported, Up/Down history, Tab autocomplete)\n`,
      code: 0,
    };
  }

  if (cmd === "sysinfo") {
    const kernelRes = execInKernel("sysinfo");
    const vfsSummary = `vfs_files=${Object.keys(files).length} vfs_dirs=${dirs.size} cwd=${cwd}`;
    return {
      output: formatTableBlock("kernel:sysinfo", `${kernelRes.output.trimEnd()}\n${vfsSummary}`),
      code: kernelRes.code,
    };
  }

  if (cmd === "ps") {
    const kernelRes = execInKernel("ps");
    return {
      output: formatTableBlock("kernel:ps", kernelRes.output),
      code: kernelRes.code,
    };
  }

  return null;
}

function applySnapshotState(snap: OsSnapshot): void {
  history = [...snap.history];
  files = { ...snap.files };
  cwd = snap.cwd && snap.cwd.startsWith("/") ? snap.cwd : "/";
  dirs = new Set<string>(["/", ...(snap.dirs ?? [])]);
  arenaOffset = snap.arenaOffset;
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
  lastExitCode = 0;

  if (restoreSaved) {
    const loaded = await loadSnapshot();
    warning = loaded.warning;
    if (loaded.snapshot) {
      applySnapshotState(loaded.snapshot);
      bootLog += `[OK] restored verified snapshot (${Object.keys(files).length} files, ${dirs.size} dirs, cwd=${cwd})\n`;
    } else if (warning) {
      history = [];
      files = {};
      dirs = new Set(["/"]);
      cwd = "/";
      arenaOffset = 0;
      bootLog += `[WARN] ${warning}\n`;
    }
  } else {
    history = [];
    files = {};
    dirs = new Set(["/"]);
    cwd = "/";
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
      self.postMessage({
        type: "ready",
        output,
        snapshot: snap,
        lastExitCode,
        warning,
      } satisfies WorkerResponse);
      return;
    }

    if (msg.type === "exec") {
      const trimmed = msg.cmd.trim();
      let clearScreen = false;
      let result: { output: string; code: number };

      if (!trimmed) {
        result = { output: "", code: lastExitCode };
      } else if (trimmed === "clear") {
        clearScreen = true;
        result = { output: "", code: 0 };
      } else {
        const parsed = parseArgv(trimmed);
        if (parsed.error) {
          result = { output: `parse error: ${parsed.error}\n`, code: 2 };
        } else {
          const vfsRes = execVfsCommand(parsed.argv, trimmed);
          if (vfsRes) {
            result = vfsRes;
            if (result.code === 0 && parsed.argv[0] !== "history" && trimmed !== "help") {
              history.push(trimmed);
              arenaOffset += trimmed.length;
            }
          } else {
            result = execInKernel(trimmed);
            history.push(trimmed);
            arenaOffset += trimmed.length;
          }
        }
      }

      if (trimmed) {
        lastExitCode = result.code;
      }

      const shouldSave = trimmed && trimmed !== "clear" && !trimmed.startsWith("history") && trimmed !== "help";
      const snap = shouldSave ? await saveSnapshot(makeSnapshot()) : makeSnapshot();

      self.postMessage({
        type: "output",
        output: result.output,
        code: result.code,
        lastExitCode,
        snapshot: snap,
        clearScreen,
      } satisfies WorkerResponse);
      return;
    }

    if (msg.type === "reset") {
      await clearSnapshot();
      const { output } = await initKernel(currentWasmUrl, false);
      const snap = makeSnapshot();
      self.postMessage({ type: "ready", output, snapshot: snap, lastExitCode } satisfies WorkerResponse);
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
      applySnapshotState(checked.snapshot);
      const saved = await saveSnapshot(makeSnapshot());
      self.postMessage({
        type: "ready",
        output: `${output}[OK] imported verified snapshot (${Object.keys(files).length} files, cwd=${cwd})\n`,
        snapshot: saved,
        lastExitCode,
      } satisfies WorkerResponse);
      self.postMessage({ type: "snapshot-imported", snapshot: saved } satisfies WorkerResponse);
      return;
    }

    if (msg.type === "clear-snapshot") {
      await clearSnapshot();
      const { output } = await initKernel(currentWasmUrl, false);
      const fresh = makeSnapshot();
      self.postMessage({ type: "ready", output, snapshot: fresh, lastExitCode } satisfies WorkerResponse);
      self.postMessage({ type: "snapshot-cleared", snapshot: fresh } satisfies WorkerResponse);
    }
  } catch (err) {
    lastExitCode = 1;
    const message = err instanceof Error ? err.message : String(err);
    self.postMessage({ type: "error", message, lastExitCode } satisfies WorkerResponse);
  }
};

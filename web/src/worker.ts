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

type SnapshotWithEnv = OsSnapshot & { env?: Record<string, string> };

interface KernelExports {
  memory: WebAssembly.Memory;
  os_init: () => number;
  os_alloc: (len: number) => number;
  os_dealloc: (ptr: number, len: number) => void;
  os_exec: (cmdPtr: number, cmdLen: number) => number;
  os_out_ptr: () => number;
  os_out_len: () => number;
}

const DEFAULT_ENV: Record<string, string> = {
  USER: "ashutosh",
  HOME: "/",
  PWD: "/",
  PATH: "/bin",
  OS: "AshutoshOS",
};

let exportsObj: KernelExports | null = null;
let currentWasmUrl = "./ashutosh_kernel.wasm";
let history: string[] = [];
let files: Record<string, string> = {};
let dirs: Set<string> = new Set(["/"]);
let cwd = "/";
let arenaOffset = 0;
let lastExitCode = 0;
let envVars: Record<string, string> = { ...DEFAULT_ENV };

function isValidEnvName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

function syncPwdEnv(): void {
  envVars.PWD = cwd;
}

function resolvePath(input: string): string {
  const base = input.startsWith("/") ? "/" : cwd;
  const segments = [...base.split("/"), ...input.split("/")];
  const stack: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") stack.pop();
    else stack.push(seg);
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

function expandDollarAt(source: string, startIndex: number): { value: string; nextIndex: number } {
  const rest = source.slice(startIndex + 1);
  if (rest.startsWith("?")) {
    return { value: String(lastExitCode), nextIndex: startIndex + 2 };
  }
  if (rest.startsWith("{")) {
    const closeIdx = rest.indexOf("}");
    if (closeIdx === -1) {
      return { value: "$", nextIndex: startIndex + 1 };
    }
    const name = rest.slice(1, closeIdx);
    if (!isValidEnvName(name)) {
      return { value: "", nextIndex: startIndex + closeIdx + 2 };
    }
    return { value: envVars[name] ?? "", nextIndex: startIndex + closeIdx + 2 };
  }
  const match = rest.match(/^[A-Za-z_][A-Za-z0-9_]*/);
  if (!match) {
    return { value: "$", nextIndex: startIndex + 1 };
  }
  const name = match[0];
  return { value: envVars[name] ?? "", nextIndex: startIndex + 1 + name.length };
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
        continue;
      }
      if (quote === '"' && ch === "$") {
        const exp = expandDollarAt(input, i);
        cur += exp.value;
        i = exp.nextIndex - 1;
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "$") {
      const exp = expandDollarAt(input, i);
      cur += exp.value;
      i = exp.nextIndex - 1;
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

function splitPipeline(input: string): { stages: string[]; error?: string } {
  const stages: string[] = [];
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
      cur += ch;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "|") {
      const part = cur.trim();
      if (!part) return { stages: [], error: "empty pipeline stage" };
      stages.push(part);
      cur = "";
      continue;
    }
    cur += ch;
  }

  if (quote) return { stages: [], error: `unterminated ${quote} quote` };
  const last = cur.trim();
  if (!last && stages.length > 0) return { stages: [], error: "trailing pipe '|'" };
  if (last) stages.push(last);
  return { stages };
}

function parseRedirection(argv: string[]): {
  argv: string[];
  redirect?: { mode: "overwrite" | "append"; target: string };
  error?: string;
} {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === ">" || argv[i] === ">>") {
      const target = argv[i + 1];
      if (!target) return { argv: [], error: `missing file after '${argv[i]}'` };
      return {
        argv: argv.slice(0, i),
        redirect: { mode: argv[i] === ">>" ? "append" : "overwrite", target },
      };
    }
  }
  return { argv };
}

function formatEnvLines(): string {
  const keys = Object.keys(envVars).sort((a, b) => a.localeCompare(b));
  if (keys.length === 0) return "";
  return `${keys.map((k) => `${k}=${envVars[k]}`).join("\n")}\n`;
}

function makeSnapshot(): SnapshotWithEnv {
  syncPwdEnv();
  const base = attachChecksum({
    version: 1,
    savedAt: new Date().toISOString(),
    arenaOffset,
    history: [...history],
    files: { ...files },
    cwd,
    dirs: Array.from(dirs).sort(),
  });
  return { ...base, env: { ...envVars } };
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
  if (!exportsObj) return { output: "kernel not initialized\n", code: 1 };
  const encoded = new TextEncoder().encode(cmd);
  const ptr = exportsObj.os_alloc(encoded.length || 1);
  if (!ptr) return { output: "os_alloc failed\n", code: 1 };
  try {
    const view = new Uint8Array(exportsObj.memory.buffer, ptr, encoded.length);
    view.set(encoded);
    const code = exportsObj.os_exec(ptr, encoded.length);
    return { output: readKernelOutput(), code };
  } finally {
    exportsObj.os_dealloc(ptr, encoded.length || 1);
  }
}

function formatTableBlock(label: string, body: string): string {
  const clean = body.replace(/\r\n/g, "\n").trimEnd();
  if (!clean) return `[${label}] (empty)\n`;
  return `[${label}]\n${clean.split("\n").map((l) => `  ${l}`).join("\n")}\n`;
}

function execSingleStage(rawStage: string, stdin: string | null): { output: string; code: number } {
  const parsed = parseArgv(rawStage);
  if (parsed.error) return { output: `parse error: ${parsed.error}\n`, code: 2 };
  const redir = parseRedirection(parsed.argv);
  if (redir.error) return { output: `syntax error: ${redir.error}\n`, code: 2 };
  const argv = redir.argv;
  const cmd = argv[0];
  if (!cmd) return { output: "", code: 0 };

  let res: { output: string; code: number } | null = null;

  if (cmd === "echo") {
    res = { output: `${argv.slice(1).join(" ")}\n`, code: 0 };
  } else if (cmd === "env") {
    res = { output: formatEnvLines(), code: 0 };
  } else if (cmd === "export") {
    if (argv.length === 1) {
      res = { output: formatEnvLines(), code: 0 };
    } else {
      res = { output: "", code: 0 };
      for (const spec of argv.slice(1)) {
        const eqIdx = spec.indexOf("=");
        if (eqIdx === -1) {
          if (!isValidEnvName(spec)) {
            res = { output: `export: '${spec}': not a valid identifier\n`, code: 1 };
            break;
          }
          if (!(spec in envVars)) envVars[spec] = "";
        } else {
          const name = spec.slice(0, eqIdx);
          const value = spec.slice(eqIdx + 1);
          if (!isValidEnvName(name)) {
            res = { output: `export: '${name}': not a valid identifier\n`, code: 1 };
            break;
          }
          envVars[name] = value;
          if (name === "PWD") {
            const target = resolvePath(value);
            if (dirs.has(target)) cwd = target;
          }
        }
      }
    }
  } else if (cmd === "unset") {
    if (argv.length < 2) {
      res = { output: "usage: unset <VAR> [VAR...]\n", code: 2 };
    } else {
      res = { output: "", code: 0 };
      for (const name of argv.slice(1)) {
        if (!isValidEnvName(name)) {
          res = { output: `unset: '${name}': not a valid identifier\n`, code: 1 };
          break;
        }
        delete envVars[name];
      }
    }
  } else if (cmd === "pwd") {
    syncPwdEnv();
    res = { output: `${cwd}\n`, code: 0 };
  } else if (cmd === "cd") {
    const target = resolvePath(argv[1] ?? envVars.HOME ?? "/");
    res = dirs.has(target)
      ? ((cwd = target), syncPwdEnv(), { output: "", code: 0 })
      : { output: `cd: ${target}: No such directory\n`, code: 1 };
  } else if (cmd === "mkdir") {
    const recursive = argv.includes("-p");
    const targets = argv.filter((a, i) => i > 0 && a !== "-p");
    if (targets.length === 0) res = { output: "usage: mkdir [-p] <dir>\n", code: 2 };
    else {
      res = { output: "", code: 0 };
      for (const rawTarget of targets) {
        const target = resolvePath(rawTarget);
        if (files[target] !== undefined) {
          res = { output: `mkdir: ${target}: File exists\n`, code: 1 };
          break;
        }
        const parent = parentDir(target);
        if (!recursive && !dirs.has(parent)) {
          res = { output: `mkdir: ${target}: No such parent directory (use -p)\n`, code: 1 };
          break;
        }
        if (recursive) ensureParentDirs(`${target}/x`);
        dirs.add(target);
      }
    }
  } else if (cmd === "touch") {
    const targetArg = argv[1];
    if (!targetArg) res = { output: "usage: touch <path>\n", code: 2 };
    else {
      const target = resolvePath(targetArg);
      if (dirs.has(target)) res = { output: `touch: ${target}: Is a directory\n`, code: 1 };
      else if (!dirs.has(parentDir(target))) res = { output: `touch: ${target}: No such parent directory\n`, code: 1 };
      else {
        if (!(target in files)) files[target] = "";
        res = { output: "", code: 0 };
      }
    }
  } else if (cmd === "ls") {
    const longFmt = argv.includes("-l");
    const pathArg = argv.find((a, i) => i > 0 && !a.startsWith("-"));
    const target = resolvePath(pathArg ?? cwd);
    if (target in files) {
      res = {
        output: `${longFmt ? `${String(files[target].length).padStart(6, " ")}  ${target}` : target}\n`,
        code: 0,
      };
    } else if (!dirs.has(target)) {
      res = { output: `ls: ${target}: No such file or directory\n`, code: 1 };
    } else {
      const prefix = target === "/" ? "/" : `${target}/`;
      const entries: { name: string; isDir: boolean; size: number }[] = [];
      for (const d of dirs) {
        if (d === target || !d.startsWith(prefix)) continue;
        const rest = d.slice(prefix.length);
        if (rest && !rest.includes("/")) entries.push({ name: `${rest}/`, isDir: true, size: 0 });
      }
      for (const [f, content] of Object.entries(files)) {
        if (!f.startsWith(prefix)) continue;
        const rest = f.slice(prefix.length);
        if (rest && !rest.includes("/")) entries.push({ name: rest, isDir: false, size: content.length });
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      if (entries.length === 0) res = { output: "(empty)\n", code: 0 };
      else if (longFmt) {
        res = {
          output: `${entries.map((e) => `${e.isDir ? "d" : "-"} ${String(e.size).padStart(6, " ")}  ${e.name}`).join("\n")}\n`,
          code: 0,
        };
      } else {
        res = { output: `${entries.map((e) => e.name).join("  ")}\n`, code: 0 };
      }
    }
  } else if (cmd === "cat") {
    if (!argv[1] && stdin !== null) res = { output: stdin, code: 0 };
    else if (!argv[1]) res = { output: "usage: cat <path>\n", code: 2 };
    else {
      const target = resolvePath(argv[1]);
      if (dirs.has(target)) res = { output: `cat: ${target}: Is a directory\n`, code: 1 };
      else if (!(target in files)) res = { output: `cat: ${target}: No such file\n`, code: 1 };
      else res = { output: `${files[target]}\n`, code: 0 };
    }
  } else if (cmd === "write") {
    const targetArg = argv[1];
    if (!targetArg || argv.length < 3) res = { output: "usage: write <path> <text>\n", code: 2 };
    else {
      const target = resolvePath(targetArg);
      if (dirs.has(target)) res = { output: `write: ${target}: Is a directory\n`, code: 1 };
      else if (!dirs.has(parentDir(target))) res = { output: `write: ${target}: No such parent directory\n`, code: 1 };
      else {
        const content = argv.slice(2).join(" ");
        files[target] = content;
        res = { output: `wrote ${content.length} bytes -> ${target}\n`, code: 0 };
      }
    }
  } else if (cmd === "rm") {
    const recursive = argv.includes("-r") || argv.includes("-rf");
    const targetArg = argv.find((a, i) => i > 0 && !a.startsWith("-"));
    if (!targetArg) res = { output: "usage: rm [-r] <path>\n", code: 2 };
    else {
      const target = resolvePath(targetArg);
      if (target in files) {
        delete files[target];
        res = { output: `removed ${target}\n`, code: 0 };
      } else if (dirs.has(target)) {
        if (target === "/") res = { output: "rm: /: cannot remove root\n", code: 1 };
        else {
          const prefix = `${target}/`;
          const hasChildren =
            Object.keys(files).some((f) => f.startsWith(prefix)) ||
            Array.from(dirs).some((d) => d.startsWith(prefix));
          if (hasChildren && !recursive) res = { output: `rm: ${target}: Directory not empty (use -r)\n`, code: 1 };
          else {
            for (const f of Object.keys(files)) if (f.startsWith(prefix)) delete files[f];
            for (const d of Array.from(dirs)) if (d === target || d.startsWith(prefix)) dirs.delete(d);
            if (cwd === target || cwd.startsWith(prefix)) {
              cwd = "/";
              syncPwdEnv();
            }
            res = { output: `removed ${target}\n`, code: 0 };
          }
        }
      } else {
        res = { output: `rm: ${target}: No such file or directory\n`, code: 1 };
      }
    }
  } else if (cmd === "cp") {
    if (argv.length < 3) res = { output: "usage: cp <src> <dst>\n", code: 2 };
    else {
      const src = resolvePath(argv[1]);
      let dst = resolvePath(argv[2]);
      if (!(src in files)) res = { output: `cp: ${src}: No such file\n`, code: 1 };
      else {
        if (dirs.has(dst)) {
          dst = dst === "/" ? `/${src.slice(src.lastIndexOf("/") + 1)}` : `${dst}/${src.slice(src.lastIndexOf("/") + 1)}`;
        }
        if (!dirs.has(parentDir(dst))) res = { output: `cp: ${dst}: No such parent directory\n`, code: 1 };
        else {
          files[dst] = files[src];
          res = { output: "", code: 0 };
        }
      }
    }
  } else if (cmd === "mv") {
    if (argv.length < 3) res = { output: "usage: mv <src> <dst>\n", code: 2 };
    else {
      const src = resolvePath(argv[1]);
      let dst = resolvePath(argv[2]);
      if (src in files) {
        if (dirs.has(dst)) {
          dst = dst === "/" ? `/${src.slice(src.lastIndexOf("/") + 1)}` : `${dst}/${src.slice(src.lastIndexOf("/") + 1)}`;
        }
        if (!dirs.has(parentDir(dst))) res = { output: `mv: ${dst}: No such parent directory\n`, code: 1 };
        else {
          files[dst] = files[src];
          delete files[src];
          res = { output: "", code: 0 };
        }
      } else if (dirs.has(src)) {
        if (src === "/") res = { output: "mv: /: cannot move root\n", code: 1 };
        else {
          if (dirs.has(dst)) {
            dst = dst === "/" ? `/${src.slice(src.lastIndexOf("/") + 1)}` : `${dst}/${src.slice(src.lastIndexOf("/") + 1)}`;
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
          syncPwdEnv();
          res = { output: "", code: 0 };
        }
      } else {
        res = { output: `mv: ${src}: No such file or directory\n`, code: 1 };
      }
    }
  } else if (cmd === "grep") {
    const pattern = argv[1];
    if (!pattern) res = { output: "usage: grep <pattern> [file]\n", code: 2 };
    else {
      let sourceText: string | null = stdin;
      if (argv[2]) {
        const target = resolvePath(argv[2]);
        if (!(target in files)) return { output: `grep: ${target}: No such file\n`, code: 1 };
        sourceText = files[target];
      }
      if (sourceText === null) res = { output: "usage: grep <pattern> <file>\n", code: 2 };
      else {
        const matches = sourceText.split("\n").filter((l) => l.includes(pattern));
        res = { output: matches.length ? `${matches.join("\n")}\n` : "", code: matches.length ? 0 : 1 };
      }
    }
  } else if (cmd === "wc") {
    const countLines = argv.includes("-l");
    const fileArg = argv.find((a, i) => i > 0 && !a.startsWith("-"));
    let text: string | null = stdin;
    if (fileArg) {
      const target = resolvePath(fileArg);
      if (!(target in files)) return { output: `wc: ${target}: No such file\n`, code: 1 };
      text = files[target];
    }
    if (text === null) res = { output: "usage: wc [-l] <file>\n", code: 2 };
    else {
      const clean = text.replace(/\n$/, "");
      const lines = clean.length === 0 ? 0 : clean.split("\n").length;
      const words = clean.trim().length === 0 ? 0 : clean.trim().split(/\s+/).length;
      const bytes = text.length;
      res = {
        output: countLines ? `${lines}\n` : `${lines} ${words} ${bytes}\n`,
        code: 0,
      };
    }
  } else if (cmd === "head" || cmd === "tail") {
    const nIdx = argv.indexOf("-n");
    const limit = nIdx >= 0 && argv[nIdx + 1] ? Math.max(0, Number(argv[nIdx + 1]) || 0) : 10;
    const fileArg = argv.find((a, i) => i > 0 && a !== "-n" && i !== nIdx + 1);
    let text: string | null = stdin;
    if (fileArg) {
      const target = resolvePath(fileArg);
      if (!(target in files)) return { output: `${cmd}: ${target}: No such file\n`, code: 1 };
      text = files[target];
    }
    if (text === null) res = { output: `usage: ${cmd} [-n N] <file>\n`, code: 2 };
    else {
      const rows = text.replace(/\n$/, "").split("\n");
      const sliced = cmd === "head" ? rows.slice(0, limit) : rows.slice(-limit);
      res = { output: `${sliced.join("\n")}\n`, code: 0 };
    }
  } else if (cmd === "history") {
    res =
      history.length === 0
        ? { output: "(no history)\n", code: 0 }
        : { output: `${history.map((h, i) => `${String(i + 1).padStart(3, " ")}  ${h}`).join("\n")}\n`, code: 0 };
  } else if (cmd === "help") {
    const kernelRes = execInKernel("help");
    res = {
      output:
        `${kernelRes.output.trimEnd()}\n` +
        `vfs:     pwd, cd, mkdir [-p], touch, ls [-l], cat, write, cp, mv, rm [-r]\n` +
        `text:    grep <pat> [file], wc [-l] [file], head/tail [-n N] [file]\n` +
        `env:     env, export [K[=V]], unset <K>, $VAR, \${VAR}, $?\n` +
        `shell:   history, clear, pipes (|), redirect (>, >>)\n`,
      code: 0,
    };
  } else if (cmd === "sysinfo") {
    const kernelRes = execInKernel("sysinfo");
    const vfsSummary = `vfs_files=${Object.keys(files).length} vfs_dirs=${dirs.size} cwd=${cwd} env_vars=${Object.keys(envVars).length}`;
    res = {
      output: formatTableBlock("kernel:sysinfo", `${kernelRes.output.trimEnd()}\n${vfsSummary}`),
      code: kernelRes.code,
    };
  } else if (cmd === "ps") {
    const kernelRes = execInKernel("ps");
    res = { output: formatTableBlock("kernel:ps", kernelRes.output), code: kernelRes.code };
  } else {
    res = execInKernel(argv.join(" "));
  }

  if (redir.redirect) {
    const target = resolvePath(redir.redirect.target);
    if (dirs.has(target)) return { output: `${redir.redirect.target}: Is a directory\n`, code: 1 };
    if (!dirs.has(parentDir(target))) return { output: `${redir.redirect.target}: No such parent directory\n`, code: 1 };
    const cleanOut = res.output.replace(/\n$/, "");
    if (redir.redirect.mode === "append" && target in files) {
      files[target] = files[target] ? `${files[target]}\n${cleanOut}` : cleanOut;
    } else {
      files[target] = cleanOut;
    }
    return { output: "", code: res.code };
  }

  return res;
}

function execLine(trimmed: string): { output: string; code: number } {
  const pipeline = splitPipeline(trimmed);
  if (pipeline.error) return { output: `syntax error: ${pipeline.error}\n`, code: 2 };
  let stdin: string | null = null;
  let last = { output: "", code: 0 };
  for (const stage of pipeline.stages) {
    last = execSingleStage(stage, stdin);
    stdin = last.output;
  }
  return last;
}

function applySnapshotState(snap: SnapshotWithEnv): void {
  history = [...snap.history];
  files = { ...snap.files };
  cwd = snap.cwd && snap.cwd.startsWith("/") ? snap.cwd : "/";
  dirs = new Set<string>(["/", ...(snap.dirs ?? [])]);
  arenaOffset = snap.arenaOffset;
  envVars = { ...DEFAULT_ENV, ...(snap.env ?? {}) };
  syncPwdEnv();
}

async function initKernel(wasmUrl: string, restoreSaved = true): Promise<{ output: string; warning?: string }> {
  currentWasmUrl = wasmUrl;
  const response = await fetch(wasmUrl);
  if (!response.ok) throw new Error(`WASM load failed (${response.status}) for ${wasmUrl}`);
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
      envVars = { ...DEFAULT_ENV };
      bootLog += `[WARN] ${warning}\n`;
    }
  } else {
    history = [];
    files = {};
    dirs = new Set(["/"]);
    cwd = "/";
    arenaOffset = 0;
    envVars = { ...DEFAULT_ENV };
  }
  return { output: bootLog, warning };
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  try {
    if (msg.type === "init") {
      const { output, warning } = await initKernel(msg.wasmUrl, true);
      self.postMessage({ type: "ready", output, snapshot: makeSnapshot(), lastExitCode, warning } satisfies WorkerResponse);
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
        result = execLine(trimmed);
        if (trimmed !== "history" && trimmed !== "help") {
          history.push(trimmed);
          arenaOffset += trimmed.length;
        }
      }

      if (trimmed) lastExitCode = result.code;

      const shouldSave = trimmed && trimmed !== "clear" && trimmed !== "history" && trimmed !== "help";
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
      self.postMessage({ type: "ready", output, snapshot: makeSnapshot(), lastExitCode } satisfies WorkerResponse);
      return;
    }

    if (msg.type === "export-snapshot") {
      const snap = await saveSnapshot(makeSnapshot());
      self.postMessage({ type: "snapshot-exported", snapshot: snap } satisfies WorkerResponse);
      return;
    }

    if (msg.type === "import-snapshot") {
      const checked = verifySnapshot(msg.snapshot);
      if (!checked.ok) throw new Error(`Snapshot rejected (live state unchanged): ${checked.reason}`);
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

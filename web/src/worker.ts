interface KernelExports {
memory: WebAssembly.Memory;
os_init: () => number;
os_alloc: (len: number) => number;
os_dealloc: (ptr: number, len: number) => void;
os_exec: (cmdPtr: number, cmdLen: number) => number;
os_out_ptr: () => number;
os_out_len: () => number;
}

let exportsRef: KernelExports | null = null;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function readOutput(): string {
if (!exportsRef) return "";
const ptr = exportsRef.os_out_ptr();
const len = exportsRef.os_out_len();
if (len === 0) return "";
return decoder.decode(new Uint8Array(exportsRef.memory.buffer, ptr, len));
}

self.onmessage = async (event: MessageEvent<{ type: string; wasmUrl?: string; id?: number; cmd?: string }>) => {
const msg = event.data;
if (msg.type === "init" && msg.wasmUrl) {
try {
  const bytes = await (await fetch(msg.wasmUrl)).arrayBuffer();
  const { instance } = await WebAssembly.instantiate(bytes, {});
  exportsRef = instance.exports as unknown as KernelExports;
  const code = exportsRef.os_init();
  self.postMessage({ type: "ready", code, bootLog: readOutput() });
} catch (err) {
  self.postMessage({ type: "init_error", error: String(err) });
}
return;
}
if (msg.type === "exec" && exportsRef) {
const encoded = encoder.encode(msg.cmd ?? "");
const ptr = exportsRef.os_alloc(encoded.length || 1);
new Uint8Array(exportsRef.memory.buffer, ptr, encoded.length).set(encoded);
const code = exportsRef.os_exec(ptr, encoded.length);
exportsRef.os_dealloc(ptr, encoded.length);
self.postMessage({ type: "exec_result", id: msg.id, code, output: readOutput() });
}
};

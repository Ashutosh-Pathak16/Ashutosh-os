"use strict";
let exportsRef = null;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
function readOutput() {
    if (!exportsRef)
        return "";
    const ptr = exportsRef.os_out_ptr();
    const len = exportsRef.os_out_len();
    if (len === 0)
        return "";
    return decoder.decode(new Uint8Array(exportsRef.memory.buffer, ptr, len));
}
self.onmessage = async (event) => {
    const msg = event.data;
    if (msg.type === "init" && msg.wasmUrl) {
        try {
            const bytes = await (await fetch(msg.wasmUrl)).arrayBuffer();
            const { instance } = await WebAssembly.instantiate(bytes, {});
            exportsRef = instance.exports;
            const code = exportsRef.os_init();
            self.postMessage({ type: "ready", code, bootLog: readOutput() });
        }
        catch (err) {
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

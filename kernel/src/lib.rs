#![no_std]

use core::alloc::{GlobalAlloc, Layout};
use core::ptr::addr_of_mut;
use core::slice;
use core::str;

const ARENA_SIZE: usize = 64 * 1024;
const OUT_CAP: usize = 8 * 1024;
const MAX_ARGS: usize = 16;

struct BumpArena {
    buf: [u8; ARENA_SIZE],
    offset: usize,
}

static mut ARENA: BumpArena = BumpArena {
    buf: [0; ARENA_SIZE],
    offset: 0,
};

struct ArenaAllocator;

unsafe impl GlobalAlloc for ArenaAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let align = layout.align().max(1);
        let size = layout.size();
        unsafe {
            let base = addr_of_mut!(ARENA.buf).cast::<u8>() as usize;
            let current = base + ARENA.offset;
            let aligned = (current + align - 1) & !(align - 1);
            let next_offset = (aligned - base).saturating_add(size);
            if next_offset > ARENA_SIZE {
                return core::ptr::null_mut();
            }
            ARENA.offset = next_offset;
            aligned as *mut u8
        }
    }

    unsafe fn dealloc(&self, _ptr: *mut u8, _layout: Layout) {}
}

#[global_allocator]
static ALLOCATOR: ArenaAllocator = ArenaAllocator;

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    loop {
        core::hint::spin_loop();
    }
}

static mut OUT_BUF: [u8; OUT_CAP] = [0; OUT_CAP];
static mut OUT_LEN: usize = 0;

fn out_clear() {
    unsafe {
        OUT_LEN = 0;
    }
}

fn out_write(s: &str) {
    unsafe {
        let bytes = s.as_bytes();
        let avail = OUT_CAP.saturating_sub(OUT_LEN);
        let n = bytes.len().min(avail);
        if n > 0 {
            let dst = addr_of_mut!(OUT_BUF).cast::<u8>().add(OUT_LEN);
            core::ptr::copy_nonoverlapping(bytes.as_ptr(), dst, n);
            OUT_LEN += n;
        }
    }
}

fn split_args<'a>(input: &'a str, out: &mut [&'a str; MAX_ARGS]) -> Result<usize, &'static str> {
    let mut count = 0;
    let mut cur_start: Option<usize> = None;
    let mut in_quotes = false;
    let bytes = input.as_bytes();

    for (i, &b) in bytes.iter().enumerate() {
        if b == b'"' {
            in_quotes = !in_quotes;
            if cur_start.is_none() {
                cur_start = Some(i + 1);
            }
            continue;
        }
        if b == b' ' && !in_quotes {
            if let Some(start) = cur_start.take() {
                let end = if i > start && bytes[i - 1] == b'"' { i - 1 } else { i };
                if count >= MAX_ARGS {
                    return Err("too many arguments\n");
                }
                out[count] = &input[start..end];
                count += 1;
            }
        } else if cur_start.is_none() {
            cur_start = Some(i);
        }
    }

    if in_quotes {
        return Err("unterminated quote\n");
    }

    if let Some(start) = cur_start {
        let end = if bytes.len() > start && bytes[bytes.len() - 1] == b'"' {
            bytes.len() - 1
        } else {
            bytes.len()
        };
        if count >= MAX_ARGS {
            return Err("too many arguments\n");
        }
        out[count] = &input[start..end];
        count += 1;
    }

    Ok(count)
}

#[no_mangle]
pub extern "C" fn os_init() -> i32 {
    unsafe {
        ARENA.offset = 0;
    }
    out_clear();
    out_write("[OK] mm\n[OK] vfs\n[OK] pcb\n[OK] shell\n");
    0
}

#[no_mangle]
pub extern "C" fn os_alloc(len: usize) -> *mut u8 {
    let layout = match Layout::from_size_align(len.max(1), 1) {
        Ok(l) => l,
        Err(_) => return core::ptr::null_mut(),
    };
    unsafe { ALLOCATOR.alloc(layout) }
}

#[no_mangle]
pub extern "C" fn os_dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len.max(1), 1) {
        unsafe { ALLOCATOR.dealloc(ptr, layout) };
    }
}

#[no_mangle]
pub extern "C" fn os_exec(cmd_ptr: *const u8, cmd_len: usize) -> i32 {
    out_clear();
    if cmd_ptr.is_null() || cmd_len == 0 {
        return 0;
    }
    let raw = unsafe { slice::from_raw_parts(cmd_ptr, cmd_len) };
    let cmd = match str::from_utf8(raw) {
        Ok(s) => s.trim(),
        Err(_) => {
            out_write("invalid utf-8\n");
            return 1;
        }
    };
    if cmd.is_empty() {
        return 0;
    }

    let mut argv = [""; MAX_ARGS];
    let argc = match split_args(cmd, &mut argv) {
        Ok(n) => n,
        Err(msg) => {
            out_write(msg);
            return 2;
        }
    };

    if argc == 0 {
        return 0;
    }

    match argv[0] {
        "help" => {
            out_write("commands: help, dmesg, sysinfo, echo, ps\n");
            0
        }
        "dmesg" | "sysinfo" => {
            out_write("AshutoshOS v0.1 (wasm32-unknown-unknown, bump arena)\n");
            0
        }
        "echo" => {
            for (i, arg) in argv[1..argc].iter().enumerate() {
                if i > 0 {
                    out_write(" ");
                }
                out_write(arg);
            }
            out_write("\n");
            0
        }
        "ps" => {
            out_write("PID  STATE    CMD\n  1  RUNNING  shell\n");
            0
        }
        _ => {
            out_write("unknown command\n");
            127
        }
    }
}

#[no_mangle]
pub extern "C" fn os_out_ptr() -> *const u8 {
    addr_of_mut!(OUT_BUF).cast::<u8>()
}

#[no_mangle]
pub extern "C" fn os_out_len() -> usize {
    unsafe { OUT_LEN }
}

#![no_std]

use core::slice;

#[cfg(all(not(test), target_arch = "wasm32"))]
#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

#[cfg(all(test, not(target_arch = "wasm32")))]
#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    loop {}
}

const ARENA_CAP: usize = 64 * 1024;
const OUT_CAP: usize = 4 * 1024;
const MAX_PROCS: usize = 16;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ProcState {
    Unused,
    Running,
    Ready,
    Exited,
}

#[derive(Clone, Copy)]
pub struct PcbEntry {
    pub pid: u32,
    pub state: ProcState,
    pub ticks: u64,
    pub cmd_len: usize,
    pub cmd: [u8; 32],
}

impl PcbEntry {
    const fn empty() -> Self {
        Self {
            pid: 0,
            state: ProcState::Unused,
            ticks: 0,
            cmd_len: 0,
            cmd: [0; 32],
        }
    }
}

struct KernelState {
    arena: [u8; ARENA_CAP],
    arena_offset: usize,
    alloc_count: u64,
    out_buf: [u8; OUT_CAP],
    out_len: usize,
    next_pid: u32,
    procs: [PcbEntry; MAX_PROCS],
}

impl KernelState {
    const fn new() -> Self {
        Self {
            arena: [0; ARENA_CAP],
            arena_offset: 0,
            alloc_count: 0,
            out_buf: [0; OUT_CAP],
            out_len: 0,
            next_pid: 1,
            procs: [PcbEntry::empty(); MAX_PROCS],
        }
    }

    fn clear_out(&mut self) {
        self.out_len = 0;
    }

    fn push_bytes(&mut self, bytes: &[u8]) {
        for &b in bytes {
            if self.out_len >= OUT_CAP {
                break;
            }
            self.out_buf[self.out_len] = b;
            self.out_len += 1;
        }
    }

    fn push_str(&mut self, s: &str) {
        self.push_bytes(s.as_bytes());
    }

    fn push_u64(&mut self, mut n: u64) {
        let mut buf = [0u8; 20];
        let mut i = 0;
        if n == 0 {
            self.push_bytes(b"0");
            return;
        }
        while n > 0 && i < buf.len() {
            buf[i] = b'0' + (n % 10) as u8;
            n /= 10;
            i += 1;
        }
        while i > 0 {
            i -= 1;
            self.push_bytes(&[buf[i]]);
        }
    }

    fn spawn_proc(&mut self, cmd: &[u8], state: ProcState) -> Option<u32> {
        for slot in self.procs.iter_mut() {
            if slot.state == ProcState::Unused || slot.state == ProcState::Exited {
                let pid = self.next_pid;
                self.next_pid += 1;
                slot.pid = pid;
                slot.state = state;
                slot.ticks = 1;
                let copy_len = cmd.len().min(slot.cmd.len());
                slot.cmd = [0; 32];
                slot.cmd[..copy_len].copy_from_slice(&cmd[..copy_len]);
                slot.cmd_len = copy_len;
                return Some(pid);
            }
        }
        None
    }

    fn kill_proc(&mut self, pid: u32) -> bool {
        for slot in self.procs.iter_mut() {
            if slot.pid == pid && slot.state != ProcState::Unused && slot.state != ProcState::Exited {
                slot.state = ProcState::Exited;
                return true;
            }
        }
        false
    }

    fn tick_active(&mut self) {
        for slot in self.procs.iter_mut() {
            if slot.state == ProcState::Running || slot.state == ProcState::Ready {
                slot.ticks += 1;
            }
        }
    }

    fn init(&mut self) {
        self.arena_offset = 0;
        self.alloc_count = 0;
        self.next_pid = 1;
        self.procs = [PcbEntry::empty(); MAX_PROCS];
        let _ = self.spawn_proc(b"init", ProcState::Running);
        let _ = self.spawn_proc(b"kworker/vfs", ProcState::Ready);

        self.clear_out();
        self.push_str("[OK] mm arena (64KiB)\n[OK] pcb table\n[OK] shell abi\n");
    }

    fn alloc(&mut self, len: usize) -> usize {
        let align = (8 - (self.arena_offset % 8)) % 8;
        let start = self.arena_offset.saturating_add(align);
        let end = start.saturating_add(len);
        if end > ARENA_CAP {
            return 0;
        }
        self.arena_offset = end;
        self.alloc_count += 1;
        self.arena.as_ptr() as usize + start
    }

    fn exec(&mut self, cmd_bytes: &[u8]) -> i32 {
        self.clear_out();
        self.tick_active();

        let cmd = core::str::from_utf8(cmd_bytes).unwrap_or("").trim();
        if cmd.is_empty() {
            return 0;
        }
        if cmd == "help" {
            self.push_str("kernel: help, dmesg, sysinfo, ps, spawn <cmd>, kill <pid>, echo <text>\n");
            return 0;
        }
        if cmd == "dmesg" {
            self.push_str("ashutosh-kernel 0.1.0 (wasm32-unknown-unknown, no_std)\nallocs=");
            self.push_u64(self.alloc_count);
            self.push_str(" arena_used=");
            self.push_u64(self.arena_offset as u64);
            self.push_str("\n");
            return 0;
        }
        if cmd == "sysinfo" {
            let mut active = 0u64;
            for p in self.procs.iter() {
                if p.state == ProcState::Running || p.state == ProcState::Ready {
                    active += 1;
                }
            }
            self.push_str("arena_used=");
            self.push_u64(self.arena_offset as u64);
            self.push_str("/");
            self.push_u64(ARENA_CAP as u64);
            self.push_str("B active_procs=");
            self.push_u64(active);
            self.push_str("\n");
            return 0;
        }
        if cmd == "ps" {
            self.push_str("PID  STATE    TICKS  CMD\n");
            let mut i = 0usize;
            while i < MAX_PROCS {
                let p = self.procs[i];
                i += 1;
                if p.state == ProcState::Unused {
                    continue;
                }
                self.push_u64(p.pid as u64);
                self.push_str("    ");
                match p.state {
                    ProcState::Running => self.push_str("RUNNING  "),
                    ProcState::Ready => self.push_str("READY    "),
                    ProcState::Exited => self.push_str("EXITED   "),
                    ProcState::Unused => {}
                }
                self.push_u64(p.ticks);
                self.push_str("      ");
                self.push_bytes(&p.cmd[..p.cmd_len]);
                self.push_str("\n");
            }
            return 0;
        }
        if let Some(rest) = cmd.strip_prefix("spawn ") {
            let name = rest.trim().as_bytes();
            if name.is_empty() {
                self.push_str("usage: spawn <cmd>\n");
                return 2;
            }
            match self.spawn_proc(name, ProcState::Ready) {
                Some(pid) => {
                    self.push_str("spawned pid=");
                    self.push_u64(pid as u64);
                    self.push_str("\n");
                    return 0;
                }
                None => {
                    self.push_str("spawn: PCB table full\n");
                    return 1;
                }
            }
        }
        if let Some(rest) = cmd.strip_prefix("kill ") {
            let pid_str = rest.trim();
            let mut pid: u32 = 0;
            if pid_str.is_empty() || !pid_str.bytes().all(|b| b.is_ascii_digit()) {
                self.push_str("usage: kill <pid>\n");
                return 2;
            }
            for b in pid_str.bytes() {
                pid = pid.saturating_mul(10).saturating_add((b - b'0') as u32);
            }
            if self.kill_proc(pid) {
                self.push_str("killed pid=");
                self.push_u64(pid as u64);
                self.push_str("\n");
                return 0;
            }
            self.push_str("kill: no such active pid\n");
            return 1;
        }
        if let Some(rest) = cmd.strip_prefix("echo ") {
            self.push_str(rest);
            self.push_str("\n");
            return 0;
        }

        self.push_str("unknown command: ");
        self.push_str(cmd);
        self.push_str("\n");
        127
    }
}

static mut KERNEL: KernelState = KernelState::new();

#[no_mangle]
pub extern "C" fn os_init() -> i32 {
    unsafe {
        (&raw mut KERNEL).as_mut().unwrap().init();
    }
    0
}

#[no_mangle]
pub extern "C" fn os_alloc(len: usize) -> usize {
    unsafe { (&raw mut KERNEL).as_mut().unwrap().alloc(len) }
}

#[no_mangle]
pub extern "C" fn os_dealloc(_ptr: usize, _len: usize) {}

#[no_mangle]
pub extern "C" fn os_exec(cmd_ptr: usize, cmd_len: usize) -> i32 {
    unsafe {
        let bytes = if cmd_ptr == 0 || cmd_len == 0 {
            &[]
        } else {
            slice::from_raw_parts(cmd_ptr as *const u8, cmd_len)
        };
        (&raw mut KERNEL).as_mut().unwrap().exec(bytes)
    }
}

#[no_mangle]
pub extern "C" fn os_out_ptr() -> usize {
    unsafe { (&raw const (*(&raw const KERNEL)).out_buf).cast::<u8>() as usize }
}

#[no_mangle]
pub extern "C" fn os_out_len() -> usize {
    unsafe { (*(&raw const KERNEL)).out_len }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pcb_spawn_and_kill_lifecycle() {
        let mut k = KernelState::new();
        k.init();
        assert_eq!(k.spawn_proc(b"worker", ProcState::Ready), Some(3));
        assert!(k.kill_proc(3));
        assert!(!k.kill_proc(3));
        assert_eq!(k.exec(b"kill abc"), 2);
        assert_eq!(k.exec(b"bogus"), 127);
    }

    #[test]
    fn arena_alloc_respects_capacity() {
        let mut k = KernelState::new();
        k.init();
        let ptr = k.alloc(128);
        assert_ne!(ptr, 0);
        assert!(k.arena_offset >= 128);
        assert_eq!(k.alloc(ARENA_CAP), 0);
    }
}

use std::{
    ffi::c_void,
    io,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
};

// PROCESSENTRY32W from tlhelp32.h. A process snapshot needs no access to
// command lines, environment variables or the contents of another process.
#[repr(C)]
struct Entry {
    size: u32,
    usage: u32,
    pid: u32,
    heap: usize,
    module: u32,
    threads: u32,
    parent: u32,
    priority: i32,
    flags: u32,
    name: [u16; 260],
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> *mut c_void;
    fn Process32FirstW(snapshot: *mut c_void, entry: *mut Entry) -> i32;
    fn Process32NextW(snapshot: *mut c_void, entry: *mut Entry) -> i32;
}

/// A live branch of the shell's process tree starts with an immediate
/// child. For cmd the only expected child is our exact waiting helper.
pub(super) fn idle(shell: u32, waiter: Option<u32>) -> bool {
    const TH32CS_SNAPPROCESS: u32 = 2;
    const ERROR_NO_MORE_FILES: i32 = 18;
    // SAFETY: this flag takes a system process snapshot and ignores pid.
    let handle = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if handle as isize == -1 || handle.is_null() {
        return false;
    }
    // SAFETY: the snapshot is owned here and all fields in Entry admit zero.
    let snapshot = unsafe { OwnedHandle::from_raw_handle(handle) };
    let mut entry: Entry = unsafe { std::mem::zeroed() };
    entry.size = size_of::<Entry>() as u32;
    let mut found = false;
    let mut waiting = waiter.is_none();
    // SAFETY: the sized entry and the snapshot remain valid through enumeration.
    if unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) } == 0 {
        return false;
    }
    loop {
        found |= entry.pid == shell;
        if entry.parent == shell {
            if Some(entry.pid) != waiter {
                return false;
            }
            waiting = true;
        }
        // SAFETY: same buffer and handle as Process32FirstW.
        if unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) } == 0 {
            return io::Error::last_os_error().raw_os_error() == Some(ERROR_NO_MORE_FILES)
                && found
                && waiting;
        }
    }
}

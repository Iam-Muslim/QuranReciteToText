//! Freezes and continues a running process together with its children.

/// Freezes or thaws every thread in the running alignment worker.
///
/// Pausing at the OS level is the only way to stop the engine at *any* point
/// (VAD, ASR, CTC alignment, Quran matching or model warm-up) without losing
/// partial state: the Python process keeps its memory, models and in-flight
/// computations untouched, and simply continues when resumed.
///
/// On Windows `python.exe` inside a virtual environment is only a launcher: the
/// real interpreter is its child process. The whole process tree is therefore
/// frozen, otherwise a "paused" alignment would keep running at full speed.
#[cfg(target_os = "windows")]
pub(super) fn set_process_suspended(pid: u32, suspend: bool) -> Result<(), String> {
    let tree = windows_process::process_tree(pid);
    if !suspend {
        // A helper may have exited while frozen; only the worker itself matters.
        for &child in tree.iter().skip(1) {
            let _ = windows_process::set_suspended(child, false);
        }
        return windows_process::set_suspended(pid, false);
    }

    for (index, &target) in tree.iter().enumerate() {
        if let Err(error) = windows_process::set_suspended(target, true) {
            if index > 0 && !windows_process::is_running(target) {
                continue;
            }
            for &frozen in &tree[..index] {
                let _ = windows_process::set_suspended(frozen, false);
            }
            return Err(error);
        }
    }
    Ok(())
}

/// `root` followed by every process started below it.
/// `processes` holds `(process id, parent id)`; `is_child` confirms a pair,
/// because Windows reuses process ids of parents that have already exited.
#[cfg(any(target_os = "windows", test))]
fn collect_process_tree(
    root: u32,
    processes: &[(u32, u32)],
    is_child: impl Fn(u32, u32) -> bool,
) -> Vec<u32> {
    let mut tree = vec![root];
    let mut index = 0;
    while index < tree.len() {
        let parent = tree[index];
        for &(pid, parent_pid) in processes {
            if parent_pid == parent && !tree.contains(&pid) && is_child(pid, parent) {
                tree.push(pid);
            }
        }
        index += 1;
    }
    tree
}

#[cfg(target_os = "windows")]
mod windows_process {
    use std::ffi::c_void;

    type Handle = *mut c_void;
    const INVALID_HANDLE: isize = -1;
    const PROCESS_SUSPEND_RESUME: u32 = 0x0800;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    const STILL_ACTIVE: u32 = 259;

    #[repr(C)]
    struct ProcessEntry {
        size: u32,
        usage: u32,
        process_id: u32,
        default_heap_id: usize,
        module_id: u32,
        threads: u32,
        parent_process_id: u32,
        base_priority: i32,
        flags: u32,
        exe_file: [u16; 260],
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(desired_access: u32, inherit_handle: i32, process_id: u32) -> Handle;
        fn CloseHandle(handle: Handle) -> i32;
        fn GetExitCodeProcess(process: Handle, exit_code: *mut u32) -> i32;
        /// Each FILETIME is two little-endian u32 values, read here as one u64.
        fn GetProcessTimes(
            process: Handle,
            creation: *mut [u32; 2],
            exit: *mut [u32; 2],
            kernel: *mut [u32; 2],
            user: *mut [u32; 2],
        ) -> i32;
        fn CreateToolhelp32Snapshot(flags: u32, process_id: u32) -> Handle;
        fn Process32FirstW(snapshot: Handle, entry: *mut ProcessEntry) -> i32;
        fn Process32NextW(snapshot: Handle, entry: *mut ProcessEntry) -> i32;
    }

    #[link(name = "ntdll")]
    extern "system" {
        fn NtSuspendProcess(process_handle: Handle) -> i32;
        fn NtResumeProcess(process_handle: Handle) -> i32;
    }

    pub fn set_suspended(pid: u32, suspend: bool) -> Result<(), String> {
        unsafe {
            let handle = OpenProcess(PROCESS_SUSPEND_RESUME, 0, pid);
            if handle.is_null() {
                return Err(format!(
                    "Could not open the alignment process (PID {}): {}",
                    pid,
                    std::io::Error::last_os_error()
                ));
            }
            let status = if suspend {
                NtSuspendProcess(handle)
            } else {
                NtResumeProcess(handle)
            };
            let _ = CloseHandle(handle);
            if status < 0 {
                return Err(format!(
                    "Could not {} the alignment process (NTSTATUS 0x{:08X}).",
                    if suspend { "pause" } else { "resume" },
                    status as u32
                ));
            }
            Ok(())
        }
    }

    pub fn is_running(pid: u32) -> bool {
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return false;
            }
            let mut code = 0u32;
            let ok = GetExitCodeProcess(handle, &mut code);
            let _ = CloseHandle(handle);
            ok != 0 && code == STILL_ACTIVE
        }
    }

    fn creation_time(pid: u32) -> Option<u64> {
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return None;
            }
            let (mut creation, mut exit) = ([0u32; 2], [0u32; 2]);
            let (mut kernel, mut user) = ([0u32; 2], [0u32; 2]);
            let ok = GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user);
            let _ = CloseHandle(handle);
            (ok != 0).then(|| (u64::from(creation[1]) << 32) | u64::from(creation[0]))
        }
    }

    /// Running `(process id, parent id)` pairs. Console hosts are left out: they
    /// only draw a window and must stay responsive.
    fn running_processes() -> Vec<(u32, u32)> {
        let mut processes = Vec::new();
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snapshot.is_null() || snapshot as isize == INVALID_HANDLE {
                return processes;
            }
            let mut entry: ProcessEntry = std::mem::zeroed();
            entry.size = std::mem::size_of::<ProcessEntry>() as u32;
            let mut more = Process32FirstW(snapshot, &mut entry) != 0;
            while more {
                let end = entry.exe_file.iter().position(|&c| c == 0).unwrap_or(entry.exe_file.len());
                let name = String::from_utf16_lossy(&entry.exe_file[..end]);
                if !name.eq_ignore_ascii_case("conhost.exe") {
                    processes.push((entry.process_id, entry.parent_process_id));
                }
                more = Process32NextW(snapshot, &mut entry) != 0;
            }
            let _ = CloseHandle(snapshot);
        }
        processes
    }

    pub fn process_tree(root: u32) -> Vec<u32> {
        super::collect_process_tree(root, &running_processes(), |child, parent| {
            matches!(
                (creation_time(child), creation_time(parent)),
                (Some(child), Some(parent)) if child >= parent
            )
        })
    }
}

#[cfg(unix)]
pub(super) fn set_process_suspended(pid: u32, suspend: bool) -> Result<(), String> {
    let signal = if suspend {
        libc::SIGSTOP
    } else {
        libc::SIGCONT
    };
    let result = unsafe { libc::kill(pid as libc::pid_t, signal) };
    if result != 0 {
        return Err(format!(
            "Could not {} the alignment process (PID {}): {}",
            if suspend { "pause" } else { "resume" },
            pid,
            std::io::Error::last_os_error()
        ));
    }
    Ok(())
}

#[cfg(not(any(target_os = "windows", unix)))]
pub(super) fn set_process_suspended(_pid: u32, _suspend: bool) -> Result<(), String> {
    Err("Pause and resume are not supported on this platform.".to_string())
}

#[cfg(test)]
mod tests {
    #[test]
    fn process_tree_includes_grandchildren_but_not_reused_ids() {
        // 10 → 20 → 30; 40 only looks like a child of 10 (its parent id was reused).
        let processes = [(10, 1), (20, 10), (30, 20), (40, 10), (50, 2)];
        let tree = super::collect_process_tree(10, &processes, |child, _| child != 40);
        assert_eq!(tree, vec![10, 20, 30]);
    }

    /// The same shape as a virtual-environment Python: a launcher whose child does the work.
    #[cfg(target_os = "windows")]
    #[test]
    fn suspending_a_launcher_freezes_the_child_that_does_the_work() {
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};

        let mut launcher = Command::new("cmd")
            .args(["/C", "ping -n 4 127.0.0.1"])
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let pid = launcher.id();
        let started = Instant::now();
        while super::windows_process::process_tree(pid).len() < 2
            && started.elapsed() < Duration::from_secs(5)
        {
            std::thread::sleep(Duration::from_millis(50));
        }
        let tree = super::windows_process::process_tree(pid);
        assert!(tree.len() >= 2, "expected the launcher and its child, got {tree:?}");

        super::set_process_suspended(pid, true).unwrap();
        // The command needs about three seconds, so a frozen one is still there later.
        std::thread::sleep(Duration::from_secs(5));
        let child_still_there = super::windows_process::is_running(tree[1]);
        super::set_process_suspended(pid, false).unwrap();
        let finished = launcher.wait().unwrap();

        assert!(child_still_there, "the child kept running while paused");
        assert!(finished.success());
    }
}

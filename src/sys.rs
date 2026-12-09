//! wamt's own footprint, shown on the page so its cost is visible.

use std::time::Instant;

pub struct Sys {
    last_cpu: f64,
    last_wall: Instant,
    pub started: Instant,
    pub cpu_pct: f64,
}

#[cfg(not(windows))]
fn cpu_seconds() -> f64 {
    // SAFETY: getrusage fills a struct we own.
    unsafe {
        let mut ru: libc::rusage = std::mem::zeroed();
        if libc::getrusage(libc::RUSAGE_SELF, &mut ru) != 0 {
            return 0.0;
        }
        let t = |tv: libc::timeval| tv.tv_sec as f64 + tv.tv_usec as f64 / 1e6;
        t(ru.ru_utime) + t(ru.ru_stime)
    }
}

#[cfg(windows)]
mod win {
    /// `FILETIME` from the Windows headers: 100 ns units since 1601.
    #[repr(C)]
    #[derive(Default)]
    pub struct FileTime {
        pub lo: u32,
        pub hi: u32,
    }
    impl FileTime {
        pub fn ticks(&self) -> u64 {
            ((self.hi as u64) << 32) | self.lo as u64
        }
    }
    extern "system" {
        pub fn GetCurrentProcess() -> *mut std::ffi::c_void;
        pub fn GetProcessTimes(
            process: *mut std::ffi::c_void,
            creation: *mut FileTime,
            exit: *mut FileTime,
            kernel: *mut FileTime,
            user: *mut FileTime,
        ) -> i32;
    }
    /// `PROCESS_MEMORY_COUNTERS` from psapi.h (the size field comes first).
    #[repr(C)]
    #[derive(Default)]
    pub struct MemCounters {
        pub cb: u32,
        pub page_faults: u32,
        pub peak_working_set: usize,
        pub working_set: usize,
        pub quota_peak_paged: usize,
        pub quota_paged: usize,
        pub quota_peak_nonpaged: usize,
        pub quota_nonpaged: usize,
        pub pagefile: usize,
        pub peak_pagefile: usize,
    }
    #[link(name = "psapi")]
    extern "system" {
        pub fn GetProcessMemoryInfo(process: *mut std::ffi::c_void, counters: *mut MemCounters, size: u32) -> i32;
    }
}

#[cfg(windows)]
fn cpu_seconds() -> f64 {
    // SAFETY: GetProcessTimes fills structs we own; the pseudo-handle from
    // GetCurrentProcess needs no closing.
    unsafe {
        let mut kernel = win::FileTime::default();
        let mut user = win::FileTime::default();
        // GetProcessTimes writes through all four pointers unconditionally.
        let mut creation = win::FileTime::default();
        let mut exit = win::FileTime::default();
        let ok = win::GetProcessTimes(
            win::GetCurrentProcess(),
            &mut creation,
            &mut exit,
            &mut kernel,
            &mut user,
        );
        if ok == 0 {
            return 0.0;
        }
        (kernel.ticks() + user.ticks()) as f64 / 1e7
    }
}

#[cfg(target_os = "macos")]
mod mac {
    /// `struct rusage_info_v2` from <sys/resource.h>.
    #[repr(C)]
    #[derive(Default)]
    pub struct RusageInfoV2 {
        pub ri_uuid: [u8; 16],
        pub ri_user_time: u64,
        pub ri_system_time: u64,
        pub ri_pkg_idle_wkups: u64,
        pub ri_interrupt_wkups: u64,
        pub ri_pageins: u64,
        pub ri_wired_size: u64,
        pub ri_resident_size: u64,
        pub ri_phys_footprint: u64,
        pub ri_proc_start_abstime: u64,
        pub ri_proc_exit_abstime: u64,
        pub ri_child_user_time: u64,
        pub ri_child_system_time: u64,
        pub ri_child_pkg_idle_wkups: u64,
        pub ri_child_interrupt_wkups: u64,
        pub ri_child_pageins: u64,
        pub ri_child_elapsed_abstime: u64,
        pub ri_diskio_bytesread: u64,
        pub ri_diskio_byteswritten: u64,
    }
    pub const RUSAGE_INFO_V2: i32 = 2;
    extern "C" {
        pub fn proc_pid_rusage(pid: i32, flavor: i32, buffer: *mut RusageInfoV2) -> i32;
    }
}

/// Memory as Activity Monitor counts it (physical footprint) on macOS,
/// resident set size elsewhere. Bytes.
pub fn memory_bytes() -> u64 {
    #[cfg(target_os = "macos")]
    {
        let mut info = mac::RusageInfoV2::default();
        // SAFETY: the kernel fills a struct of the requested flavor we own.
        let rc = unsafe { mac::proc_pid_rusage(std::process::id() as i32, mac::RUSAGE_INFO_V2, &mut info) };
        if rc == 0 {
            return info.ri_phys_footprint;
        }
        0
    }
    #[cfg(windows)]
    {
        // Resident set (working set), the closest match to VmRSS.
        let mut counters = win::MemCounters::default();
        counters.cb = std::mem::size_of::<win::MemCounters>() as u32;
        // SAFETY: we pass a struct we own, sized via its cb field.
        let rc = unsafe { win::GetProcessMemoryInfo(win::GetCurrentProcess(), &mut counters, counters.cb) };
        if rc != 0 { counters.working_set as u64 } else { 0 }
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        std::fs::read_to_string("/proc/self/status")
            .ok()
            .and_then(|s| {
                s.lines()
                    .find(|l| l.starts_with("VmRSS:"))
                    .and_then(|l| l.split_whitespace().nth(1))
                    .and_then(|v| v.parse::<u64>().ok())
            })
            .map(|kb| kb * 1024)
            .unwrap_or(0)
    }
}

/// Hands memory that malloc is holding but not using back to the OS. After
/// a large read (the first backfill parses hundreds of MB), macOS otherwise
/// keeps those freed pages charged to the process. Returns bytes released.
pub fn release_free_memory() -> usize {
    #[cfg(target_os = "macos")]
    {
        extern "C" {
            fn malloc_zone_pressure_relief(zone: *mut libc::c_void, goal: usize) -> usize;
        }
        // SAFETY: a null zone means "all zones"; goal 0 means "as much as possible".
        unsafe { malloc_zone_pressure_relief(std::ptr::null_mut(), 0) }
    }
    #[cfg(not(target_os = "macos"))]
    {
        0
    }
}

impl Sys {
    pub fn new() -> Self {
        Sys { last_cpu: cpu_seconds(), last_wall: Instant::now(), started: Instant::now(), cpu_pct: 0.0 }
    }

    /// Updates the CPU percentage at most every 5 seconds.
    pub fn sample(&mut self) {
        let wall = self.last_wall.elapsed().as_secs_f64();
        if wall < 5.0 {
            return;
        }
        let cpu = cpu_seconds();
        self.cpu_pct = ((cpu - self.last_cpu) / wall * 100.0).max(0.0);
        self.last_cpu = cpu;
        self.last_wall = Instant::now();
    }
}

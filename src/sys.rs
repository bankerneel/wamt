//! wamt's own footprint, shown on the page so its cost is visible.

use std::collections::VecDeque;
use std::time::Instant;

struct CpuSample {
    end: Instant,
    elapsed: f64,
    machine_pct: f64,
}

pub struct Sys {
    last_cpu: f64,
    last_wall: Instant,
    pub started: Instant,
    pub cpu_pct: f64,
    pub cpu_machine_pct: f64,
    pub cpu_minute_pct: f64,
    pub cpu_peak_pct: f64,
    processors: u32,
    samples: VecDeque<CpuSample>,
}

fn machine_percent(core_percent: f64, processors: u32) -> f64 {
    core_percent / f64::from(processors.max(1))
}

#[cfg(windows)]
fn processor_count() -> u32 {
    // SAFETY: the API takes a processor group number and writes no memory.
    unsafe { win::GetActiveProcessorCount(u16::MAX) }.max(1)
}

#[cfg(not(windows))]
fn processor_count() -> u32 {
    std::thread::available_parallelism().map_or(1, |count| count.get() as u32)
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
        pub fn GetActiveProcessorCount(group: u16) -> u32;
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
        let cb = std::mem::size_of::<win::MemCounters>() as u32;
        let mut counters = win::MemCounters { cb, ..Default::default() };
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
        let started = Instant::now();
        Sys {
            last_cpu: cpu_seconds(),
            last_wall: started,
            started,
            cpu_pct: 0.0,
            cpu_machine_pct: 0.0,
            cpu_minute_pct: 0.0,
            cpu_peak_pct: 0.0,
            processors: processor_count(),
            samples: VecDeque::with_capacity(13),
        }
    }

    /// Updates the CPU percentage at most every 5 seconds.
    pub fn sample(&mut self) {
        let now = Instant::now();
        let wall = now.duration_since(self.last_wall).as_secs_f64();
        if wall < 5.0 {
            return;
        }
        self.record(now, wall, cpu_seconds());
    }

    /// Folds one reading of total process CPU time, taken `wall` seconds
    /// after the previous one, into the current, one-minute and peak figures.
    fn record(&mut self, now: Instant, wall: f64, cpu: f64) {
        self.cpu_pct = ((cpu - self.last_cpu) / wall * 100.0).max(0.0);
        self.cpu_machine_pct = machine_percent(self.cpu_pct, self.processors);
        self.last_cpu = cpu;
        self.last_wall = now;
        self.samples.push_back(CpuSample { end: now, elapsed: wall, machine_pct: self.cpu_machine_pct });
        while self.samples.front().is_some_and(|sample| now.duration_since(sample.end).as_secs_f64() >= 60.0) {
            self.samples.pop_front();
        }
        let mut total = 0.0;
        let mut seconds = 0.0;
        self.cpu_peak_pct = 0.0;
        for sample in &self.samples {
            let overlap = sample.elapsed.min(60.0 - now.duration_since(sample.end).as_secs_f64());
            total += sample.machine_pct * overlap;
            seconds += overlap;
            self.cpu_peak_pct = self.cpu_peak_pct.max(sample.machine_pct);
        }
        self.cpu_minute_pct = total / seconds;
    }
}

/// Fills `buf` from the system's secure random source.
#[cfg(not(windows))]
pub fn random(buf: &mut [u8]) -> std::io::Result<()> {
    use std::io::Read;
    std::fs::File::open("/dev/urandom")?.read_exact(buf)
}

#[cfg(windows)]
pub fn random(buf: &mut [u8]) -> std::io::Result<()> {
    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(algorithm: *mut std::ffi::c_void, buffer: *mut u8, len: u32, flags: u32) -> i32;
    }
    /// BCRYPT_USE_SYSTEM_PREFERRED_RNG
    const SYSTEM_RNG: u32 = 2;
    let len = u32::try_from(buf.len()).map_err(std::io::Error::other)?;
    // SAFETY: the pointer and length describe a buffer we own.
    match unsafe { BCryptGenRandom(std::ptr::null_mut(), buf.as_mut_ptr(), len, SYSTEM_RNG) } {
        0 => Ok(()),
        status => Err(std::io::Error::other(format!("BCryptGenRandom failed ({status:#x})"))),
    }
}

#[cfg(test)]
mod tests {
    use super::{machine_percent, random, Sys};
    use std::time::{Duration, Instant};

    #[test]
    fn random_fills_the_buffer_differently_each_time() {
        let (mut a, mut b) = ([0u8; 32], [0u8; 32]);
        random(&mut a).unwrap();
        random(&mut b).unwrap();
        assert!(a != b && a != [0; 32]);
    }

    #[test]
    fn cpu_percentage_uses_the_whole_machine() {
        assert!((machine_percent(35.1, 22) - 1.59545).abs() < 0.00001);
        assert_eq!(machine_percent(2200.0, 22), 100.0);
        assert_eq!(machine_percent(50.0, 0), 50.0);
    }

    /// A four-processor sampler with no CPU used yet, fed synthetic readings.
    fn sampler() -> Sys {
        let mut sys = Sys::new();
        sys.processors = 4;
        sys.last_cpu = 0.0;
        sys
    }

    fn close(actual: f64, expected: f64) {
        assert!((actual - expected).abs() < 1e-9, "{actual} != {expected}");
    }

    #[test]
    fn minute_average_weights_samples_by_length_and_keeps_the_peak() {
        let mut sys = sampler();
        let start = Instant::now();
        // 2 CPU seconds in 10 s: 20% of a core, 5% of the machine.
        sys.record(start, 10.0, 2.0);
        close(sys.cpu_pct, 20.0);
        close(sys.cpu_machine_pct, 5.0);
        close(sys.cpu_minute_pct, 5.0);
        close(sys.cpu_peak_pct, 5.0);
        // 12 more in 30 s: 10% of the machine, three times the weight.
        sys.record(start + Duration::from_secs(30), 30.0, 14.0);
        close(sys.cpu_machine_pct, 10.0);
        close(sys.cpu_minute_pct, 8.75);
        close(sys.cpu_peak_pct, 10.0);
        // An idle reading lowers the average and leaves the peak.
        sys.record(start + Duration::from_secs(40), 10.0, 14.0);
        close(sys.cpu_machine_pct, 0.0);
        close(sys.cpu_minute_pct, 7.0);
        close(sys.cpu_peak_pct, 10.0);
    }

    #[test]
    fn only_the_last_minute_counts_towards_the_average_and_peak() {
        let mut sys = sampler();
        let start = Instant::now();
        sys.record(start, 40.0, 160.0);
        close(sys.cpu_peak_pct, 100.0);
        // 30 s later only 30 of the busy sample's 40 s are inside the window.
        sys.record(start + Duration::from_secs(30), 30.0, 160.0);
        close(sys.cpu_minute_pct, 50.0);
        close(sys.cpu_peak_pct, 100.0);
        // At exactly 60 s the busy sample is gone, from the peak too.
        sys.record(start + Duration::from_secs(60), 30.0, 160.0);
        close(sys.cpu_minute_pct, 0.0);
        close(sys.cpu_peak_pct, 0.0);
        assert_eq!(sys.samples.len(), 2);
    }

    #[test]
    fn a_cpu_clock_that_goes_backwards_reads_as_idle() {
        let mut sys = sampler();
        sys.last_cpu = 5.0;
        sys.record(Instant::now(), 5.0, 0.0);
        close(sys.cpu_pct, 0.0);
        close(sys.cpu_minute_pct, 0.0);
    }
}

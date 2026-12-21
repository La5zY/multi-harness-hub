//! [ZH] 严格有界内存环形 LRU 缓存与 macOS Mach 内核实时常驻物理内存（RSS）遥测
//! [EN] Strictly bounded byte-budget LRU cache & macOS Mach kernel resident memory (RSS) telemetry.

use std::collections::VecDeque;

pub struct BoundedByteCache<K: Eq + Clone, V: Clone> {
    max_entries: usize,
    max_bytes: usize,
    used_bytes: usize,
    entries: VecDeque<(K, V, usize)>,
}

impl<K: Eq + Clone, V: Clone> BoundedByteCache<K, V> {
    pub fn new(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            max_entries: max_entries.max(1),
            max_bytes: max_bytes.max(64),
            used_bytes: 0,
            entries: VecDeque::with_capacity(max_entries.min(64)),
        }
    }

    pub fn get(&mut self, key: &K) -> Option<V> {
        let pos = self.entries.iter().position(|(k, _, _)| k == key)?;
        let item = self.entries.remove(pos)?;
        let val = item.1.clone();
        self.entries.push_back(item);
        Some(val)
    }

    pub fn insert(&mut self, key: K, val: V, est_bytes: usize) {
        if est_bytes > self.max_bytes / 2 {
            // 单条超大载荷不进入常驻缓存，彻底杜绝大文件吃内存
            return;
        }
        if let Some(pos) = self.entries.iter().position(|(k, _, _)| k == &key) {
            if let Some((_, _, old_sz)) = self.entries.remove(pos) {
                self.used_bytes = self.used_bytes.saturating_sub(old_sz);
            }
        }
        while self.entries.len() >= self.max_entries
            || (self.used_bytes + est_bytes > self.max_bytes && !self.entries.is_empty())
        {
            if let Some((_, _, evicted_sz)) = self.entries.pop_front() {
                self.used_bytes = self.used_bytes.saturating_sub(evicted_sz);
            }
        }
        self.used_bytes += est_bytes;
        self.entries.push_back((key, val, est_bytes));
    }

    pub fn clear(&mut self) {
        self.entries.clear();
        self.used_bytes = 0;
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn used_bytes(&self) -> usize {
        self.used_bytes
    }
}

#[cfg(target_os = "macos")]
mod mach_rss {
    use std::os::raw::{c_int, c_uint};

    #[repr(C)]
    struct MachTaskBasicInfo {
        virtual_size: u64,
        resident_size: u64,
        resident_size_max: u64,
        user_time: [u32; 2],
        system_time: [u32; 2],
        policy: c_int,
        suspend_count: c_int,
    }

    const MACH_TASK_BASIC_INFO: c_uint = 20;
    const MACH_TASK_BASIC_INFO_COUNT: c_uint =
        (std::mem::size_of::<MachTaskBasicInfo>() / std::mem::size_of::<u32>()) as c_uint;

    extern "C" {
        static mach_task_self_: c_uint;
        fn task_info(
            target_task: c_uint,
            flavor: c_uint,
            task_info_out: *mut MachTaskBasicInfo,
            task_info_outCnt: *mut c_uint,
        ) -> c_int;
    }

    pub fn current_rss_bytes() -> u64 {
        unsafe {
            let mut info: MachTaskBasicInfo = std::mem::zeroed();
            let mut count: c_uint = MACH_TASK_BASIC_INFO_COUNT;
            let kr = task_info(
                mach_task_self_,
                MACH_TASK_BASIC_INFO,
                &mut info as *mut MachTaskBasicInfo,
                &mut count as *mut c_uint,
            );
            if kr == 0 {
                info.resident_size
            } else {
                0
            }
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod mach_rss {
    pub fn current_rss_bytes() -> u64 {
        if let Ok(statm) = std::fs::read_to_string("/proc/self/statm") {
            if let Some(pages_str) = statm.split_whitespace().nth(1) {
                if let Ok(pages) = pages_str.parse::<u64>() {
                    return pages * 4096;
                }
            }
        }
        0
    }
}

pub fn query_process_rss_bytes() -> u64 {
    mach_rss::current_rss_bytes()
}

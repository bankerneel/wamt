//! Latest JSON payloads plus a condition variable that wakes SSE clients.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use crate::lineage::LineageErr;
use crate::lineage_cache::LineageCache;

const FEED_KEEP: usize = 400;

/// Cheap 64-bit FNV-1a over the payload bytes. Used only as a filter before
/// deciding a freshly composed payload is byte-identical to the stored one.
fn json_hash(s: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in s.as_bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100_0000_01b3);
    }
    h
}

/// Length plus hash; collisions at 64 bits are negligible for this use, and a
/// false positive would only hold back one harmless refresh.
fn same_json(a: &str, b: &str) -> bool {
    a.len() == b.len() && json_hash(a) == json_hash(b)
}

#[derive(Default)]
struct State {
    live: Arc<String>,
    live_v: u64,
    /// When the stored payloads were composed; an older one never replaces
    /// a newer one (two workers and a reconnecting client compose at once).
    live_at: i64,
    days: Arc<String>,
    days_v: u64,
    days_at: i64,
    feed: VecDeque<(u64, String, Arc<String>)>,
    feed_v: u64,
    lineage: Option<Arc<LineageCache>>,
    lineage_v: u64,
    lineage_dirty: bool,
    lineage_requested: bool,
    lineage_waiters: usize,
}

#[derive(Default)]
pub struct Hub {
    st: Mutex<State>,
    cv: Condvar,
    /// Open event streams. With none, the workers skip building the live
    /// and days JSON (they only mark it stale) and a new client rebuilds it.
    clients: AtomicUsize,
    stale: AtomicBool,
}

/// Counts one open event stream for as long as it lives.
pub struct ClientGuard<'a>(&'a Hub);

impl Drop for ClientGuard<'_> {
    fn drop(&mut self) {
        self.0.clients.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Versions a client has already seen.
#[derive(Clone, Copy, Default, Debug)]
pub struct Seen {
    pub live: u64,
    pub days: u64,
    pub feed: u64,
    pub lineage: u64,
}

pub struct Update {
    pub live: Option<Arc<String>>,
    pub days: Option<Arc<String>>,
    pub feed: Vec<Arc<String>>,
    pub lineage: Option<u64>,
    pub seen: Seen,
}

impl Hub {
    pub fn new() -> Arc<Hub> {
        let h = Hub::default();
        {
            let mut s = h.st.lock().unwrap();
            s.live = Arc::new("{}".into());
            s.days = Arc::new("{}".into());
        }
        Arc::new(h)
    }

    pub fn client(&self) -> ClientGuard<'_> {
        self.clients.fetch_add(1, Ordering::Relaxed);
        ClientGuard(self)
    }

    /// True when no event stream is open: building payloads can wait.
    /// Marks them stale so the next reader rebuilds them first.
    pub fn idle(&self) -> bool {
        let idle = self.clients.load(Ordering::Relaxed) == 0;
        if idle {
            self.stale.store(true, Ordering::Relaxed);
        }
        idle
    }

    pub fn take_stale(&self) -> bool {
        self.stale.swap(false, Ordering::Relaxed)
    }

    /// Records changes even while idle so the next viewer gets fresh data.
    pub fn lineage_due(&self, changed: bool) -> bool {
        let mut s = self.st.lock().unwrap();
        s.lineage_dirty |= changed;
        (s.lineage_dirty || s.lineage_v == 0)
            && (s.lineage_requested || s.lineage_waiters != 0 || self.clients.load(Ordering::Relaxed) != 0)
    }

    /// Publishes a worker revision and wakes streams only after it is ready.
    pub fn set_lineage(&self, lineage: Option<LineageCache>) {
        let mut s = self.st.lock().unwrap();
        if lineage.is_some() || s.lineage.is_some() || s.lineage_v == 0 {
            s.lineage_v += 1;
        }
        let previous = std::mem::replace(&mut s.lineage, lineage.map(Arc::new));
        s.lineage_dirty = false;
        s.lineage_requested = false;
        self.cv.notify_all();
        drop(s);
        drop(previous);
    }

    /// Serve the last completed revision while the worker prepares its replacement.
    /// A GET without a stream can also request a build.
    pub fn lineage(&self, timeout: Duration) -> Result<Arc<LineageCache>, LineageErr> {
        let mut s = self.st.lock().unwrap();
        if let Some(cached) = s.lineage.clone() {
            s.lineage_requested |= s.lineage_dirty;
            return Ok(cached);
        }
        if s.lineage_dirty || s.lineage_v == 0 {
            s.lineage_waiters += 1;
            (s, _) = self.cv.wait_timeout_while(s, timeout, |s| {
                s.lineage.is_none() && (s.lineage_dirty || s.lineage_v == 0)
            }).unwrap();
            s.lineage_waiters -= 1;
        }
        s.lineage.clone().ok_or(LineageErr::Db)
    }

    #[cfg(test)]
    pub fn set_live(&self, json: String) {
        self.set_live_at(json, i64::MAX);
    }

    /// Stores a live payload composed at `at`, unless a newer one is stored
    /// or the bytes are unchanged (in which case no client is woken).
    pub fn set_live_at(&self, json: String, at: i64) {
        let mut s = self.st.lock().unwrap();
        if at != i64::MAX && at < s.live_at {
            return;
        }
        if same_json(&json, &s.live) {
            // Identical bytes: keep the existing Arc and version. Still move
            // the timestamp forward so an older payload cannot slip in later.
            if at != i64::MAX {
                s.live_at = at;
            }
            return;
        }
        if at != i64::MAX {
            s.live_at = at;
        }
        s.live = Arc::new(json);
        s.live_v += 1;
        self.cv.notify_all();
    }

    pub fn set_days_at(&self, json: String, at: i64) {
        let mut s = self.st.lock().unwrap();
        if at != i64::MAX && at < s.days_at {
            return;
        }
        if same_json(&json, &s.days) {
            if at != i64::MAX {
                s.days_at = at;
            }
            return;
        }
        if at != i64::MAX {
            s.days_at = at;
        }
        s.days = Arc::new(json);
        s.days_v += 1;
        self.cv.notify_all();
    }

    /// Adds or replaces feed items by id.
    pub fn push_feed(&self, items: Vec<(String, String)>) {
        if items.is_empty() {
            return;
        }
        let mut s = self.st.lock().unwrap();
        for (id, json) in items {
            s.feed.retain(|x| x.1 != id);
            s.feed_v += 1;
            let v = s.feed_v;
            s.feed.push_back((v, id, Arc::new(json)));
            while s.feed.len() > FEED_KEEP {
                s.feed.pop_front();
            }
        }
        self.cv.notify_all();
    }

    /// Everything, as one JSON object: `{"live":..,"days":..,"feed":[..]}`.
    pub fn snapshot(&self) -> (String, Seen) {
        let s = self.st.lock().unwrap();
        let mut out = String::with_capacity(s.live.len() + s.days.len() + s.feed.len() * 200 + 64);
        out.push_str("{\"live\":");
        out.push_str(&s.live);
        out.push_str(",\"days\":");
        out.push_str(&s.days);
        out.push_str(",\"feed\":[");
        for (i, (_, _, j)) in s.feed.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str(j);
        }
        out.push_str("]}");
        (out, Seen { live: s.live_v, days: s.days_v, feed: s.feed_v, lineage: s.lineage_v })
    }

    /// Waits up to `timeout` for anything newer than `seen`.
    pub fn wait(&self, seen: Seen, timeout: Duration) -> Update {
        let s = self.st.lock().unwrap();
        let (s, _) = self
            .cv
            .wait_timeout_while(s, timeout, |s| {
                s.live_v == seen.live && s.days_v == seen.days && s.feed_v == seen.feed && s.lineage_v == seen.lineage
            })
            .unwrap();
        Update {
            live: (s.live_v != seen.live).then(|| s.live.clone()),
            days: (s.days_v != seen.days).then(|| s.days.clone()),
            feed: s.feed.iter().filter(|x| x.0 > seen.feed).map(|x| x.2.clone()).collect(),
            lineage: (s.lineage_v != seen.lineage).then_some(s.lineage_v),
            seen: Seen { live: s.live_v, days: s.days_v, feed: s.feed_v, lineage: s.lineage_v },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_older_payload_never_replaces_a_newer_one() {
        let h = Hub::new();
        h.set_live_at("new".into(), 200);
        h.set_live_at("old".into(), 100);
        assert_eq!(h.snapshot().0.contains("new"), true);
        h.set_days_at("d2".into(), 50);
        h.set_days_at("d1".into(), 40);
        assert!(h.snapshot().0.contains("d2"));
    }

    #[test]
    fn idle_marks_stale_until_a_client_connects() {
        let h = Hub::new();
        assert!(h.idle());
        assert!(h.take_stale());
        assert!(!h.take_stale());
        {
            let _g = h.client();
            assert!(!h.idle());
            assert!(!h.take_stale());
        }
        assert!(h.idle());
    }

    #[test]
    fn identical_json_does_not_bump_version() {
        let h = Hub::new();
        h.set_live_at("{\"a\":1}".into(), 100);
        let before = h.snapshot().1.live;
        h.set_live_at("{\"a\":1}".into(), 200);
        assert_eq!(h.snapshot().1.live, before, "identical live JSON must not bump the version");
        // A genuinely different payload still bumps exactly once.
        h.set_live_at("{\"a\":2}".into(), 300);
        assert_eq!(h.snapshot().1.live, before + 1);
        // Same rule for the days payload.
        h.set_days_at("{\"d\":1}".into(), 100);
        let dbefore = h.snapshot().1.days;
        h.set_days_at("{\"d\":1}".into(), 200);
        assert_eq!(h.snapshot().1.days, dbefore, "identical days JSON must not bump the version");
    }

    #[test]
    fn feed_upserts_and_wait_returns_changes() {
        let h = Hub::new();
        h.push_feed(vec![("a".into(), "{\"id\":\"a\",\"v\":1}".into())]);
        h.push_feed(vec![("a".into(), "{\"id\":\"a\",\"v\":2}".into())]);
        let (snap, seen) = h.snapshot();
        assert!(snap.contains("\"v\":2") && !snap.contains("\"v\":1"));
        let none = h.wait(seen, Duration::from_millis(10));
        assert!(none.live.is_none() && none.feed.is_empty());
        h.set_live("{\"x\":1}".into());
        let up = h.wait(seen, Duration::from_millis(10));
        assert_eq!(up.live.as_deref().map(String::as_str), Some("{\"x\":1}"));
    }

    #[test]
    fn lineage_changes_wait_for_a_viewer_and_publish_once() {
        let hub = Hub::new();
        let (_, first) = hub.snapshot();
        assert!(!hub.lineage_due(true));
        assert!(hub.wait(first, Duration::ZERO).lineage.is_none());
        let _viewer = hub.client();
        assert!(hub.lineage_due(false));
        hub.set_lineage(None);
        let published = hub.wait(first, Duration::ZERO);
        assert_eq!(published.lineage, Some(1));
        assert!(!hub.lineage_due(false));
        assert!(matches!(hub.lineage(Duration::ZERO), Err(LineageErr::Db)));
        hub.set_lineage(None);
        assert!(hub.wait(published.seen, Duration::ZERO).lineage.is_none());
    }

    #[test]
    fn a_lineage_request_waiting_without_a_stream_can_trigger_a_build() {
        let hub = Hub::new();
        let request_hub = hub.clone();
        let request = std::thread::spawn(move || request_hub.lineage(Duration::from_secs(2)));
        let deadline = std::time::Instant::now() + Duration::from_secs(1);
        while !hub.lineage_due(false) {
            assert!(std::time::Instant::now() < deadline);
            std::thread::yield_now();
        }
        hub.set_lineage(None);
        assert!(matches!(request.join().unwrap(), Err(LineageErr::Db)));
        assert!(!hub.lineage_due(false));
    }

    #[test]
    fn a_dirty_revision_survives_a_failed_refresh_until_replaced_or_cleared() {
        let hub = Hub::new();
        hub.set_lineage(Some(LineageCache::new(crate::lineage::Prepared::default())));
        let (_, published) = hub.snapshot();
        let original = hub.lineage(Duration::ZERO).ok().unwrap();

        assert!(!hub.lineage_due(true));
        let during_refresh = hub.lineage(Duration::ZERO).ok().unwrap();
        assert!(Arc::ptr_eq(&during_refresh, &original));
        assert!(hub.lineage_due(false), "the GET requests a refresh without an SSE viewer");
        // A read error leaves the worker's dirty revision pending for retry.
        assert!(hub.wait(published, Duration::ZERO).lineage.is_none());
        assert!(Arc::ptr_eq(&hub.lineage(Duration::ZERO).ok().unwrap(), &original));

        hub.set_lineage(Some(LineageCache::new(crate::lineage::Prepared::default())));
        let recovered = hub.wait(published, Duration::ZERO);
        assert_eq!(recovered.lineage, Some(published.lineage + 1));
        assert!(!Arc::ptr_eq(&hub.lineage(Duration::ZERO).ok().unwrap(), &original));
        assert!(!hub.lineage_due(false));

        hub.set_lineage(None);
        assert_eq!(hub.wait(recovered.seen, Duration::ZERO).lineage, Some(recovered.seen.lineage + 1));
        assert!(matches!(hub.lineage(Duration::ZERO), Err(LineageErr::Db)));
    }
}

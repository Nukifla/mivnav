// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Counts degenerate geometry results and keeps the latest messages for the
//! backend to show. Opt-in, see [`install`].

use std::sync::Mutex;

/// How many recent messages to keep.
pub const RECENT_CAP: usize = 32;

#[derive(Debug, Default, Clone)]
pub struct GeomLog {
    pub debug: usize,
    pub warnings: usize,
    pub failures: usize,
    /// Most recent messages, newest last, capped at [`RECENT_CAP`].
    pub recent: Vec<String>,
}

static LOG: Mutex<Option<GeomLog>> = Mutex::new(None);

/// Begin counting degenerate geometry ops. Idempotent. Until it is called,
/// [`note`] is a no-op and [`captured`] returns `None`.
pub fn install() {
    let mut guard = LOG.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_none() {
        *guard = Some(GeomLog::default());
    }
}

/// Record one message. No-op until [`install`].
pub fn record(msg: &str) {
    let mut guard = LOG.lock().unwrap_or_else(|e| e.into_inner());
    let Some(log) = guard.as_mut() else { return };
    log.failures += 1;
    if log.recent.len() == RECENT_CAP {
        log.recent.remove(0);
    }
    log.recent.push(msg.to_owned());
}

/// Pass a geometry op's result through, counting a `None` as degenerate and
/// keeping `msg`.
pub fn note<T>(r: Option<T>, msg: &str) -> Option<T> {
    if r.is_none() {
        record(msg);
    }
    r
}

/// What the geometry engine has produced nothing on since [`install`], or
/// `None` if it was never called.
pub fn captured() -> Option<GeomLog> {
    LOG.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Once installed, a degenerate op is counted and its message kept.
    #[test]
    fn a_degenerate_op_is_captured_not_lost() {
        install();
        let before = captured().expect("installed").failures;
        // as the mask records when a feature's clipped rings dissolve to empty
        let _ = note::<()>(None, "dissolve produced nothing usable");
        let after = captured().expect("installed");
        assert!(
            after.failures > before,
            "a degenerate op must still be counted, not swallowed"
        );
        assert!(
            after.recent.iter().any(|m| m.contains("nothing usable")),
            "and must still be readable by a human: {:?}",
            after.recent
        );
    }

    /// `recent` is bounded: it must not grow without limit on a long-running
    /// server.
    #[test]
    fn recent_is_bounded() {
        install();
        for _ in 0..(RECENT_CAP + 20) {
            let _ = note::<()>(None, "degenerate");
        }
        let log = captured().expect("installed");
        assert!(log.recent.len() <= RECENT_CAP, "{}", log.recent.len());
        assert!(log.failures >= RECENT_CAP + 20);
    }
}

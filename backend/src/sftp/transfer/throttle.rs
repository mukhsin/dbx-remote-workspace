// Transfer progress event time-window throttle, ported verbatim from
// jinpy666/dbx-plugin-ssh backend/src/progress_throttle.rs (114 lines, MIT,
// Copyright (c) 2026 jinpy.he). Modified from original: the emit interval is
// 250 ms (our NFR-2.3 policy) where the reference is 100 ms; the
// first/last-event semantics are unchanged — the first frame of a task always
// emits, the final frame (received reaching the declared total, or eof)
// always emits and advances the window, intermediate frames inside the window
// are dropped. Terminal events (completed/error/cancelled) bypass this
// throttle entirely: the caller emits them unconditionally.

use std::time::{Duration, Instant};

#[derive(Debug, Clone)]
pub(crate) struct ProgressThrottle {
    interval: Duration,
    last_emit: Option<Instant>,
}

impl ProgressThrottle {
    pub(crate) const DEFAULT_INTERVAL: Duration = Duration::from_millis(250);

    pub(crate) fn new() -> Self {
        Self {
            interval: Self::DEFAULT_INTERVAL,
            last_emit: None,
        }
    }

    /// Whether this progress frame emits. `final_frame` (the current chunk
    /// reached the declared total or eof) always emits and advances the
    /// window to `now`, so the last data chunk's progress is visible.
    pub(crate) fn should_emit_at(&mut self, now: Instant, final_frame: bool) -> bool {
        if final_frame {
            self.last_emit = Some(now);
            return true;
        }
        match self.last_emit {
            None => {
                self.last_emit = Some(now);
                true
            }
            Some(last) if now.duration_since(last) >= self.interval => {
                self.last_emit = Some(now);
                true
            }
            Some(_) => false,
        }
    }

    pub(crate) fn should_emit(&mut self, final_frame: bool) -> bool {
        self.should_emit_at(Instant::now(), final_frame)
    }
}

impl Default for ProgressThrottle {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_frame_always_emits() {
        let mut throttle = ProgressThrottle::new();
        assert!(throttle.should_emit_at(Instant::now(), false));
    }

    #[test]
    fn frames_within_window_are_dropped() {
        let mut throttle = ProgressThrottle::new();
        let t0 = Instant::now();
        assert!(throttle.should_emit_at(t0, false));
        assert!(!throttle.should_emit_at(t0 + Duration::from_millis(100), false));
        assert!(!throttle.should_emit_at(t0 + Duration::from_millis(249), false));
    }

    #[test]
    fn window_boundary_emits_again() {
        let mut throttle = ProgressThrottle::new();
        let t0 = Instant::now();
        assert!(throttle.should_emit_at(t0, false));
        assert!(throttle.should_emit_at(t0 + Duration::from_millis(250), false));
    }

    #[test]
    fn final_frame_always_emits_even_inside_window() {
        let mut throttle = ProgressThrottle::new();
        let t0 = Instant::now();
        assert!(throttle.should_emit_at(t0, false));
        assert!(throttle.should_emit_at(t0 + Duration::from_millis(1), true));
    }

    #[test]
    fn final_frame_advances_the_window() {
        let mut throttle = ProgressThrottle::new();
        let t0 = Instant::now();
        assert!(throttle.should_emit_at(t0, false));
        // The final frame pushes last_emit to t0+1ms: the window counts from
        // the final frame on.
        assert!(throttle.should_emit_at(t0 + Duration::from_millis(1), true));
        assert!(!throttle.should_emit_at(t0 + Duration::from_millis(100), false));
        assert!(throttle.should_emit_at(t0 + Duration::from_millis(251), false));
    }

    #[test]
    fn per_task_throttles_are_independent() {
        let mut a = ProgressThrottle::new();
        let mut b = ProgressThrottle::new();
        let t0 = Instant::now();
        assert!(a.should_emit_at(t0, false));
        // Another task's first progress at the same instant still emits; one
        // task's window never starves another's.
        assert!(b.should_emit_at(t0, false));
        assert!(!a.should_emit_at(t0 + Duration::from_millis(10), false));
    }
}

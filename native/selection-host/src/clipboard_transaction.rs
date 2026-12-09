//! The indivisible clipboard save / copy / read / restore transaction.
//!
//! Ported from `vendor/selection-hook/src/windows/lib/clipboard_transaction.cc`.
//! The fallback is only transparent if every backupable clipboard format comes
//! back exactly as it was; the restore is authorized under the *same*
//! `OpenClipboard` lock that compares the clipboard state, so there is no
//! check-then-open race that could overwrite a newer user copy.

use windows::Win32::Foundation::HWND;
use windows::Win32::System::DataExchange::EmptyClipboard;
use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

use crate::clipboard::{self, ClipboardBackup};
use crate::clipboard_policy::{ClipboardStamp, RestorePolicy};
use crate::transient::{
    input_serial, record, CoordinatorSnapshot, TransientEvent, TransientLease,
};

struct ClipboardCloseGuard;

impl Drop for ClipboardCloseGuard {
    fn drop(&mut self) {
        clipboard::close_clipboard();
    }
}

/// Debug diagnostics only; enabled by the same trace switch as the host.
fn trace(message: &str) {
    static ENABLED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    if *ENABLED.get_or_init(|| std::env::var_os("HIGHLIGHTER_SELECTION_HOST_TRACE").is_some()) {
        static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
        let elapsed = START.get_or_init(std::time::Instant::now).elapsed().as_micros();
        eprintln!("clipboard-transaction: [{elapsed}us] {message}");
    }
}

/// One guarded clipboard fallback transaction. `ready()` is false when any
/// precondition failed; the caller must not inject a copy shortcut in that case.
pub struct ClipboardTransaction<'a> {
    target: HWND,
    target_pid: u32,
    input: u64,
    initial_sequence: u32,
    strict: bool,
    stopping: &'a dyn Fn() -> bool,
    lease: TransientLease,
    backup: Option<ClipboardBackup>,
    policy: RestorePolicy,
    owner: Option<HWND>,
    cleared: bool,
    finished: bool,
    anchors: [u32; 5],
}

impl<'a> ClipboardTransaction<'a> {
    pub fn new(
        target: HWND,
        snapshot: CoordinatorSnapshot,
        may_wait: bool,
        stopping: &'a dyn Fn() -> bool,
    ) -> Self {
        let input = input_serial();
        let target_pid = clipboard::window_process_id(target);
        let before = clipboard::clipboard_sequence();
        let strict = snapshot.required;
        let policy =
            RestorePolicy::new(before, input, target_pid, clipboard::current_process_id());
        let lease = TransientLease::new(snapshot, may_wait);
        let mut transaction = ClipboardTransaction {
            target,
            target_pid,
            input,
            initial_sequence: before,
            strict,
            stopping,
            lease,
            backup: None,
            policy,
            owner: None,
            cleared: false,
            finished: false,
            anchors: [0; 5],
        };
        transaction.begin();
        transaction
    }

    fn begin(&mut self) {
        trace(&format!(
            "begin: input={} initialSequence={} targetPid={}",
            self.input, self.initial_sequence, self.target_pid
        ));
        if !self.current() {
            trace("begin: not current (focus/lease/input)");
            return;
        }
        // A message-only owner avoids the documented OpenClipboard(NULL) +
        // EmptyClipboard() + SetClipboardData() failure.
        let Some(owner) = clipboard::create_owner_window() else { return };
        self.owner = Some(owner);
        if !clipboard::open_clipboard_retry(Some(owner), 20) {
            return;
        }
        let _close = ClipboardCloseGuard;

        if !self.current() || !self.policy.may_clear(clipboard::clipboard_sequence(), input_serial()) {
            return;
        }
        match clipboard::backup(true) {
            Ok(backup) => self.backup = Some(backup),
            Err(_) => {
                record(TransientEvent::BackupRejected);
                return;
            }
        }
        // Delayed rendering may block or change the sequence during the backup.
        // Recheck while still holding the same OpenClipboard interval.
        if !self.current() || !self.policy.may_clear(clipboard::clipboard_sequence(), input_serial()) {
            return;
        }
        self.anchors[0] = clipboard::clipboard_sequence();
        if unsafe { EmptyClipboard() }.is_err() {
            return;
        }
        self.anchors[1] = clipboard::clipboard_sequence();
        self.policy.cleared(self.anchors[1]);
        self.cleared = true;
        trace(&format!(
            "begin: backup ok anchors=[{},{},0,0,0] cleared",
            self.anchors[0], self.anchors[1]
        ));
    }

    fn current(&self) -> bool {
        self.target_pid != 0
            && !(self.stopping)()
            && self.lease.valid()
            && input_serial() == self.input
            && unsafe { GetForegroundWindow() } == self.target
    }

    pub fn ready(&self) -> bool {
        self.cleared && self.current()
    }

    /// Record the first publication observed while polling for the copy.
    pub fn observe(&mut self, sequence: u32) {
        self.policy.observe_publication(sequence);
    }

    fn stamp(&self) -> ClipboardStamp {
        ClipboardStamp {
            sequence: clipboard::clipboard_sequence(),
            owner_pid: clipboard::owner_process_id(),
            input: input_serial(),
        }
    }

    /// Read the selection text from the clipboard. Returns `None` for the empty
    /// transaction value, a foreign write, or an ambiguous interleaving. The
    /// post-read stamp is captured *after* the clipboard is closed: closing can
    /// materialize synthesized formats and advance the sequence.
    pub fn read(&mut self) -> Option<String> {
        if !self.ready() {
            return None;
        }
        let owner = self.owner?;
        let before;
        let text;
        {
            if !clipboard::open_clipboard_retry(Some(owner), 20) {
                return None;
            }
            let _close = ClipboardCloseGuard;
            before = self.stamp();
            let accepted = self.current() && self.policy.read(before, self.strict);
            trace(&format!(
                "read: before={before:?} strict={} accepted={accepted}",
                self.strict
            ));
            if !accepted {
                return None;
            }
            text = clipboard::read_text(true);
        }
        let after = self.stamp();
        self.anchors[2] = after.sequence;
        trace(&format!("read: after={after:?} text={:?}", text.as_ref().map(String::len)));
        if !self.current()
            || before.sequence != after.sequence
            || before.owner_pid != after.owner_pid
            || before.input != after.input
        {
            trace("read: stamp changed during read; ambiguous");
            self.policy.ambiguous();
            return None;
        }
        // Closing the clipboard can publish the synthesized text variants of the
        // same selection; accept that stable stamp for the restore comparison.
        self.policy.observe_after_read(after);
        text.filter(|value| !value.is_empty())
    }

    pub fn complete(&mut self) {
        self.finish();
    }

    fn finish(&mut self) {
        if self.finished {
            return;
        }
        trace(&format!("finish: enter thread={:?}", std::thread::current().id()));
        self.finished = true;
        let mut outcome = 2u32; // interrupted / no mutation
        if self.cleared {
            if input_serial() != self.input {
                record(TransientEvent::InputInterrupted);
            }
            outcome = 3; // unknown interleaving until proven safe
            if self.lease.valid() {
                if let Some(owner) = self.owner {
                    let opened = clipboard::open_clipboard_retry(Some(owner), 20);
                    trace(&format!(
                        "finish: leaseValid={} opened={opened} foreground={:?} target={:?} inputSerial={} expectedInput={}",
                        self.lease.valid(),
                        unsafe { GetForegroundWindow() },
                        self.target,
                        input_serial(),
                        self.input
                    ));
                    {
                        if opened {
                            let _close = ClipboardCloseGuard;
                            let before = self.stamp();
                            self.anchors[3] = before.sequence;
                            let may_restore = self.policy.may_restore(before);
                            trace(&format!(
                                "finish: before={before:?} mayRestore={may_restore} inputSerial={} expectedInput={}",
                                input_serial(),
                                self.input
                            ));
                            // Authoritative comparison under the same lock as
                            // EmptyClipboard/SetClipboardData: no check-then-open race.
                            if may_restore
                                && (before.owner_pid == clipboard::current_process_id()
                                    || unsafe { GetForegroundWindow() } == self.target)
                            {
                                let lease = &self.lease;
                                let mut may_write = || lease.valid() && input_serial() == before.input;
                                let restored = match self.backup.as_ref() {
                                    Some(backup) => clipboard::restore(backup, true, &mut may_write),
                                    None => false,
                                };
                                outcome = if restored { 1 } else { 3 };
                                trace(&format!("finish: restore restored={restored}"));
                                record(if restored {
                                    TransientEvent::Restored
                                } else {
                                    TransientEvent::RestoreFailed
                                });
                            }
                        }
                    }
                    // The final anchor observes the clipboard after CloseClipboard:
                    // closing can publish synthesized formats and advance the
                    // sequence, and the server compares anchors[4] with the
                    // sequence it reads when the end packet arrives.
                    self.anchors[4] = clipboard::clipboard_sequence();
                }
            }
        }
        if outcome == 3 {
            record(TransientEvent::Ambiguous);
        }
        let lease_ok = self.lease.finish(self.anchors, outcome);
        trace(&format!(
            "finish: outcome={outcome} anchors={:?} leaseFinish={lease_ok} sequenceAfterLease={} ownerAfterLease={}",
            self.anchors,
            clipboard::clipboard_sequence(),
            clipboard::owner_process_id()
        ));
    }
}

impl Drop for ClipboardTransaction<'_> {
    fn drop(&mut self) {
        trace(&format!(
            "drop: finished={} thread={:?} sequence={}",
            self.finished,
            std::thread::current().id(),
            clipboard::clipboard_sequence()
        ));
        self.finish();
        if let Some(owner) = self.owner.take() {
            clipboard::destroy_owner_window(owner);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transient::Coordinator;

    #[test]
    fn a_null_target_never_reaches_the_clipboard() {
        let coordinator = Coordinator::new();
        let mut transaction = ClipboardTransaction::new(
            HWND::default(),
            coordinator.snapshot(),
            true,
            &|| false,
        );
        assert!(!transaction.ready());
        assert!(transaction.read().is_none());
        // Dropping completes the transaction without touching the clipboard.
        transaction.complete();
    }

    #[test]
    fn a_stopping_host_aborts_the_transaction() {
        let coordinator = Coordinator::new();
        let transaction = ClipboardTransaction::new(
            HWND(std::ptr::dangling_mut::<std::ffi::c_void>()),
            coordinator.snapshot(),
            true,
            &|| true,
        );
        assert!(!transaction.ready());
    }
}

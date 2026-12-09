//! Restore policy for the clipboard copy fallback.
//!
//! Ported from `vendor/selection-hook/src/windows/lib/clipboard_policy.h`. The
//! fallback must never overwrite a newer user copy: every comparison is an
//! exact-equality observation, never a sequence *range*, because Windows
//! sequence numbers wrap and skip values.
//!
//! This module is pure (no Win32 calls) so the interleaving rules stay
//! unit-testable without touching the real clipboard.

/// One exact observation of the clipboard state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ClipboardStamp {
    pub sequence: u32,
    pub owner_pid: u32,
    pub input: u64,
}

/// Tracks one clipboard transaction from the pre-clear snapshot to the
/// authoritative restore comparison under the same clipboard lock.
#[derive(Debug)]
pub struct RestorePolicy {
    initial_sequence: u32,
    input: u64,
    target: u32,
    this_process: u32,
    first_publication: u32,
    expected: ClipboardStamp,
    cleared: bool,
    ambiguous: bool,
    observed: bool,
}

impl RestorePolicy {
    pub fn new(sequence: u32, input: u64, target: u32, this_process: u32) -> Self {
        RestorePolicy {
            initial_sequence: sequence,
            input,
            target,
            this_process,
            first_publication: 0,
            expected: ClipboardStamp::default(),
            cleared: false,
            ambiguous: false,
            observed: false,
        }
    }

    /// The clipboard may be cleared only when the sequence and the input serial
    /// are exactly the values observed when the transaction began.
    pub fn may_clear(&self, sequence: u32, input: u64) -> bool {
        sequence == self.initial_sequence && input == self.input
    }

    /// Record the sequence observed right after `EmptyClipboard` succeeded.
    pub fn cleared(&mut self, sequence: u32) {
        self.expected = ClipboardStamp { sequence, owner_pid: self.this_process, input: self.input };
        self.cleared = true;
    }

    /// Record the first sequence change observed while polling for the
    /// application's own publication. Strict transactions (coordinated ones)
    /// accept only that exact publication.
    pub fn observe_publication(&mut self, sequence: u32) {
        if !self.observed {
            self.first_publication = sequence;
            self.observed = true;
        }
    }

    /// Decide whether the clipboard now holds the application's copy of the
    /// selection (and not the empty transaction value or a foreign write).
    pub fn read(&mut self, stamp: ClipboardStamp, strict: bool) -> bool {
        if !self.cleared
            || stamp.input != self.input
            || stamp.owner_pid == 0
            || stamp.owner_pid != self.target
            || stamp.sequence == self.expected.sequence
            || (strict && self.observed && self.first_publication != stamp.sequence)
        {
            self.ambiguous = true;
            return false;
        }
        self.expected = stamp;
        true
    }

    pub fn ambiguous(&mut self) {
        self.ambiguous = true;
    }

    /// Accept the stable post-close observation of the same publication.
    ///
    /// Closing the clipboard can publish the synthesized `CF_TEXT`/`CF_OEMTEXT`/
    /// `CF_LOCALE` variants of the copied `CF_UNICODETEXT`, advancing the
    /// sequence without changing who owns the data. The restore comparison must
    /// use that stable state, otherwise a read that just succeeded would race
    /// the close and refuse to restore.
    pub fn observe_after_read(&mut self, after: ClipboardStamp) {
        if self.cleared
            && !self.ambiguous
            && after.owner_pid == self.expected.owner_pid
            && after.input == self.input
        {
            self.expected = after;
        }
    }

    /// Authoritative comparison performed while holding `OpenClipboard`: only
    /// restore when the clipboard is exactly the state this transaction left
    /// behind (or a same-process publication of it).
    pub fn may_restore(&self, current: ClipboardStamp) -> bool {
        self.cleared
            && !self.ambiguous
            && (current.input == self.input || self.expected.owner_pid == self.this_process)
            && current.sequence == self.expected.sequence
            && current.owner_pid != 0
            && current.owner_pid == self.expected.owner_pid
    }

    #[cfg(test)]
    pub fn is_ambiguous(&self) -> bool {
        self.ambiguous
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const INPUT: u64 = 7;

    fn stamp(sequence: u32, owner: u32, input: u64) -> ClipboardStamp {
        ClipboardStamp { sequence, owner_pid: owner, input }
    }

    fn cleared_policy() -> RestorePolicy {
        let mut policy = RestorePolicy::new(10, INPUT, 42, 99);
        assert!(policy.may_clear(10, INPUT));
        policy.cleared(11);
        policy
    }

    #[test]
    fn clear_requires_the_exact_initial_observation() {
        let policy = RestorePolicy::new(10, INPUT, 42, 99);
        assert!(policy.may_clear(10, INPUT));
        // Any other sequence or input serial means someone else already acted.
        assert!(!policy.may_clear(11, INPUT));
        assert!(!policy.may_clear(10, INPUT + 1));
    }

    #[test]
    fn normal_copy_model_is_restored() {
        let mut policy = cleared_policy();
        policy.observe_publication(12);
        assert!(policy.read(stamp(12, 42, INPUT), true));
        assert!(policy.may_restore(stamp(12, 42, INPUT)));
    }

    #[test]
    fn empty_transaction_value_is_never_read_as_the_selection() {
        let mut policy = cleared_policy();
        // Sequence is still the post-clear value and the owner is us.
        assert!(!policy.read(stamp(11, 99, INPUT), true));
        assert!(policy.is_ambiguous());
        assert!(!policy.may_restore(stamp(11, 99, INPUT)));
    }

    #[test]
    fn foreign_writer_blocks_the_read_and_the_restore() {
        let mut policy = cleared_policy();
        // Owner is neither the target application nor this process.
        assert!(!policy.read(stamp(12, 7, INPUT), true));
        assert!(!policy.may_restore(stamp(12, 7, INPUT)));
    }

    #[test]
    fn strict_mode_rejects_a_second_publication() {
        let mut policy = cleared_policy();
        policy.observe_publication(12);
        // A delayed-list application publishes several times; strict mode keeps
        // the first publication and refuses the later one instead of guessing.
        assert!(!policy.read(stamp(13, 42, INPUT), true));
        assert!(policy.is_ambiguous());
    }

    #[test]
    fn non_strict_mode_accepts_the_latest_publication() {
        let mut policy = cleared_policy();
        policy.observe_publication(12);
        assert!(policy.read(stamp(13, 42, INPUT), false));
        assert!(policy.may_restore(stamp(13, 42, INPUT)));
    }

    #[test]
    fn restore_requires_the_exact_expected_state() {
        let mut policy = cleared_policy();
        policy.observe_publication(12);
        assert!(policy.read(stamp(12, 42, INPUT), true));
        // A newer user copy after the read must survive.
        assert!(!policy.may_restore(stamp(13, 42, INPUT)));
        // An unknown owner must survive too.
        assert!(!policy.may_restore(stamp(12, 0, INPUT)));
        // An intervening physical input invalidates the restore unless the
        // expected owner is this process (the documented same-process escape).
        assert!(!policy.may_restore(stamp(12, 42, INPUT + 1)));
    }

    #[test]
    fn same_process_publication_may_restore_after_an_input_serial_change() {
        let mut policy = cleared_policy();
        policy.observe_publication(12);
        assert!(policy.read(stamp(12, 42, INPUT), true));
        // expected.owner_pid == this_process after read? It is the target here,
        // so the escape does not apply. Build the same-process case explicitly.
        let mut same_process = RestorePolicy::new(10, INPUT, 42, 99);
        same_process.cleared(11);
        same_process.expected = ClipboardStamp { sequence: 11, owner_pid: 99, input: INPUT };
        assert!(same_process.may_restore(stamp(11, 99, INPUT + 1)));
    }

    #[test]
    fn ambiguous_flag_survives_and_blocks_restore() {
        let mut policy = cleared_policy();
        policy.ambiguous();
        assert!(!policy.may_restore(stamp(11, 99, INPUT)));
    }
}

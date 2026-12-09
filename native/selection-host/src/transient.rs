//! HLC1 clipboard lease client and input-serial observation.
//!
//! Ported from `vendor/selection-hook/src/windows/lib/transient.cc`. The
//! clipboard history sidecar (`native/clipboard/src/coordinator.rs`) is the
//! server: it grants a short lease while the selection host backs up, clears,
//! copies, reads and restores the user's clipboard, so the history listener can
//! invalidate anything it observed in between. Only fixed-size metadata crosses
//! the private named pipe; clipboard contents never do.
//!
//! This module also owns the process-wide input serial. It is incremented for
//! every physical key-down by the hook thread *before* retrieval-event filtering,
//! and ignores only this process's own injected copy shortcut (matched by
//! `dwExtraInfo`). A serial change during a transaction means the user pressed a
//! key, so the transaction must not restore the backup over whatever happened.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use windows::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_IO_PENDING, ERROR_PIPE_BUSY, HANDLE, INVALID_HANDLE_VALUE,
    WAIT_OBJECT_0,
};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, FILE_FLAG_OVERLAPPED, FILE_SHARE_MODE, OPEN_EXISTING, SECURITY_IDENTIFICATION,
    SECURITY_SQOS_PRESENT,
};
use windows::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
use windows::Win32::System::Pipes::{
    GetNamedPipeServerProcessId, PeekNamedPipe, SetNamedPipeHandleState, PIPE_READMODE_MESSAGE,
};
use windows::Win32::System::SystemInformation::GetTickCount64;
use windows::Win32::System::Threading::{CreateEventW, Sleep, WaitForSingleObject};
use windows::Win32::UI::WindowsAndMessaging::{
    KBDLLHOOKSTRUCT_FLAGS, LLKHF_INJECTED, WM_KEYDOWN, WM_SYSKEYDOWN,
};

/// Lease duration the server grants; the client uses a shorter local deadline.
pub const LEASE_MS: u32 = 2000;
/// Connection + grant budget for one begin exchange.
const BEGIN_BUDGET_MS: u64 = 100;
/// Local write validity after a grant (shorter than the server's lease).
const CLIENT_LEASE_MS: u64 = 1500;
const REQUEST_BYTES: usize = 128;
const REPLY_BYTES: usize = 32;

// ---------------------------------------------------------------------------
// Input serial
// ---------------------------------------------------------------------------

static INPUT_SERIAL: AtomicU64 = AtomicU64::new(0);

/// Monotonic count of physical key-downs observed by the hook thread.
pub fn input_serial() -> u64 {
    INPUT_SERIAL.load(Ordering::Acquire)
}

/// Private tag written into injected input so the host can recognize its own
/// synthesized copy shortcut. Other tools' injected input counts as user input.
pub fn input_tag() -> usize {
    &INPUT_SERIAL as *const AtomicU64 as usize
}

/// Observe one keyboard hook event. Called from the low-level hook callback for
/// every event, including injected ones, before any event filtering.
pub fn observe_input(message: u32, flags: KBDLLHOOKSTRUCT_FLAGS, extra_info: usize) {
    if message != WM_KEYDOWN && message != WM_SYSKEYDOWN {
        return;
    }
    if flags.contains(LLKHF_INJECTED) && extra_info == input_tag() {
        return;
    }
    INPUT_SERIAL.fetch_add(1, Ordering::AcqRel);
}

// ---------------------------------------------------------------------------
// Diagnostics counters (the six names the Node bridge validates)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransientEvent {
    LeaseDenied = 0,
    BackupRejected = 1,
    InputInterrupted = 2,
    Ambiguous = 3,
    Restored = 4,
    RestoreFailed = 5,
}

static COUNTERS: LazyLock<[AtomicU64; 6]> = LazyLock::new(|| {
    [
        AtomicU64::new(0),
        AtomicU64::new(0),
        AtomicU64::new(0),
        AtomicU64::new(0),
        AtomicU64::new(0),
        AtomicU64::new(0),
    ]
});

pub fn record(event: TransientEvent) {
    COUNTERS[event as usize].fetch_add(1, Ordering::Relaxed);
}

pub fn diagnostics() -> [u64; 6] {
    let mut values = [0u64; 6];
    for (index, counter) in COUNTERS.iter().enumerate() {
        values[index] = counter.load(Ordering::Relaxed);
    }
    values
}

/// JSON shape consumed by `coordinatorCounters()` in
/// `main/services/selection-hook-service.js`.
pub fn diagnostics_json(required: bool) -> serde_json::Value {
    let values = diagnostics();
    serde_json::json!({
        "required": required,
        "leaseDenied": values[0],
        "backupRejected": values[1],
        "inputInterrupted": values[2],
        "ambiguousInterleaving": values[3],
        "restored": values[4],
        "restoreFailed": values[5],
    })
}

// ---------------------------------------------------------------------------
// Coordinator configuration
// ---------------------------------------------------------------------------

/// One validated endpoint returned by the clipboard sidecar over the parent's
/// private stdio channel. Credentials never reach logs or settings.
#[derive(Clone, PartialEq, Eq)]
pub struct Endpoint {
    /// Full `\\.\pipe\Highlighter.Clipboard.<64 hex>` name, without the NUL.
    pub pipe_name: Vec<u16>,
    pub nonce: [u8; 32],
    pub host_epoch: [u8; 32],
    pub server_pid: u32,
}

impl std::fmt::Debug for Endpoint {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never print credentials, not even in a debug assertion failure.
        formatter
            .debug_struct("Endpoint")
            .field("server_pid", &self.server_pid)
            .finish_non_exhaustive()
    }
}

const PIPE_PREFIX: &str = "\\\\.\\pipe\\Highlighter.Clipboard.";

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        _ => None,
    }
}

fn decode_hex(text: &str) -> Option<[u8; 32]> {
    let bytes = text.as_bytes();
    if bytes.len() != 64 {
        return None;
    }
    let mut decoded = [0u8; 32];
    for (index, slot) in decoded.iter_mut().enumerate() {
        let high = hex_nibble(bytes[index * 2])?;
        let low = hex_nibble(bytes[index * 2 + 1])?;
        *slot = (high << 4) | low;
    }
    Some(decoded)
}

impl Endpoint {
    /// Validate the private endpoint object sent by the parent. Mirrors the
    /// legacy addon's `SetClipboardCoordinator` checks: exactly five fields, a
    /// pipe name under the Highlighter prefix with 64 lowercase hex characters,
    /// 256-bit credentials, this process's PID and a plausible server PID.
    pub fn from_json(value: &serde_json::Value, expected_host_pid: u32) -> Option<Self> {
        let object = value.as_object()?;
        if object.len() != 5 {
            return None;
        }
        let pipe = object.get("pipeName")?.as_str()?;
        let nonce = decode_hex(object.get("nonce")?.as_str()?)?;
        let host_epoch = decode_hex(object.get("hostEpoch")?.as_str()?)?;
        let host_pid = object.get("hostPid")?.as_u64()?;
        let server_pid = object.get("serverPid")?.as_u64()?;
        if host_pid != u64::from(expected_host_pid) || server_pid == 0 || server_pid > u64::from(u32::MAX) {
            return None;
        }
        let suffix = pipe.strip_prefix(PIPE_PREFIX)?;
        if suffix.len() != 64 || !suffix.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)) {
            return None;
        }
        let mut pipe_name: Vec<u16> = pipe.encode_utf16().collect();
        pipe_name.push(0);
        Some(Endpoint { pipe_name, nonce, host_epoch, server_pid: server_pid as u32 })
    }
}

#[derive(Default)]
struct CoordinatorState {
    required: bool,
    endpoint: Option<Endpoint>,
}

/// Process-wide coordinator configuration shared by the UI thread (which applies
/// `set-clipboard-coordinator`), the health worker and the acquisition thread.
pub struct Coordinator {
    revision: AtomicU64,
    state: Mutex<CoordinatorState>,
}

impl Coordinator {
    pub fn new() -> Arc<Self> {
        Arc::new(Coordinator { revision: AtomicU64::new(1), state: Mutex::new(CoordinatorState::default()) })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, CoordinatorState> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn bump(&self, state: &mut CoordinatorState, required: bool, endpoint: Option<Endpoint>) {
        state.required = required;
        state.endpoint = endpoint;
        // Release so a lease that observed the new revision also observes the
        // state that revision describes.
        self.revision.fetch_add(1, Ordering::AcqRel);
    }

    /// Fail closed when coordination is required but no endpoint has been
    /// configured yet. Existing endpoints are preserved across option updates.
    pub fn set_required(&self, required: bool) {
        let mut state = self.lock();
        if required {
            if !state.required {
                self.bump(&mut state, true, None);
            }
        } else if state.required || state.endpoint.is_some() {
            self.bump(&mut state, false, None);
        }
    }

    /// Apply a validated endpoint, or clear the configuration for `None`.
    pub fn set_endpoint(&self, endpoint: Option<Endpoint>) {
        let mut state = self.lock();
        let required = endpoint.is_some();
        self.bump(&mut state, required, endpoint);
    }

    pub fn required(&self) -> bool {
        self.lock().required
    }

    /// Snapshot used by one lease: the revision pins the configuration the
    /// lease is allowed to operate under.
    pub fn snapshot(self: &Arc<Self>) -> CoordinatorSnapshot {
        let revision = self.revision.load(Ordering::Acquire);
        let state = self.lock();
        CoordinatorSnapshot {
            coordinator: Arc::clone(self),
            expected_revision: revision,
            required: state.required,
            endpoint: state.endpoint.clone(),
        }
    }
}

#[derive(Clone)]
pub struct CoordinatorSnapshot {
    coordinator: Arc<Coordinator>,
    expected_revision: u64,
    pub required: bool,
    pub endpoint: Option<Endpoint>,
}

impl CoordinatorSnapshot {
    /// False once any `set-clipboard-coordinator` replaced the configuration.
    pub fn current(&self) -> bool {
        self.coordinator.revision.load(Ordering::Acquire) == self.expected_revision
    }
}

impl std::fmt::Debug for CoordinatorSnapshot {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("CoordinatorSnapshot")
            .field("required", &self.required)
            .field("has_endpoint", &self.endpoint.is_some())
            .finish()
    }
}

// ---------------------------------------------------------------------------
// Fixed packet protocol
// ---------------------------------------------------------------------------

fn put_u32(packet: &mut [u8; REQUEST_BYTES], offset: usize, value: u32) {
    packet[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
}

fn put_u64(packet: &mut [u8; REQUEST_BYTES], offset: usize, value: u64) {
    packet[offset..offset + 8].copy_from_slice(&value.to_le_bytes());
}

fn get_u32(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(bytes[offset..offset + 4].try_into().expect("fixed packet"))
}

fn get_u64(bytes: &[u8], offset: usize) -> u64 {
    u64::from_le_bytes(bytes[offset..offset + 8].try_into().expect("fixed packet"))
}

/// Build the fixed 128-byte request. `method` is 1 (begin) or 2 (end).
pub fn request_packet(
    method: u32,
    transaction: u64,
    nonce: &[u8; 32],
    host_epoch: &[u8; 32],
    generation: u64,
    anchors: [u32; 5],
    outcome: u32,
) -> [u8; REQUEST_BYTES] {
    let mut packet = [0u8; REQUEST_BYTES];
    packet[..4].copy_from_slice(b"HLC1");
    put_u32(&mut packet, 4, method);
    put_u64(&mut packet, 8, transaction);
    packet[16..48].copy_from_slice(nonce);
    packet[48..80].copy_from_slice(host_epoch);
    if method != 1 {
        put_u64(&mut packet, 80, generation);
    }
    for (index, anchor) in anchors.iter().enumerate() {
        put_u32(&mut packet, 88 + index * 4, *anchor);
    }
    if method == 2 {
        put_u32(&mut packet, 108, outcome);
    }
    packet
}

/// Parse a 32-byte reply. Returns `(generation, lease_ms)` only when the frame is
/// authentic, successful, matches the transaction and has a zero reserved field.
pub fn parse_reply(reply: &[u8; REPLY_BYTES], transaction: u64) -> Option<(u64, u32)> {
    if &reply[..4] != b"HLC1" || get_u32(reply, 4) != 0 || get_u64(reply, 8) != transaction {
        return None;
    }
    if get_u32(reply, 28) != 0 {
        return None;
    }
    Some((get_u64(reply, 16), get_u32(reply, 24)))
}

// ---------------------------------------------------------------------------
// Lease
// ---------------------------------------------------------------------------

struct OwnedHandle(HANDLE);
impl OwnedHandle {
    fn raw(&self) -> HANDLE {
        self.0
    }
}
// Kernel handles may be closed from any thread; this wrapper owns the only copy.
unsafe impl Send for OwnedHandle {}
impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_invalid() && self.0 != INVALID_HANDLE_VALUE {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

/// One HLC1 lease. Dropping an ungranted lease while coordination is required
/// counts a `leaseDenied` diagnostic, matching the legacy addon.
pub struct TransientLease {
    snapshot: CoordinatorSnapshot,
    pipe: Option<OwnedHandle>,
    granted: bool,
    ever_granted: bool,
    transaction: u64,
    generation: u64,
    deadline: u64,
}

static NEXT_TRANSACTION: LazyLock<AtomicU64> =
    LazyLock::new(|| AtomicU64::new(unsafe { GetTickCount64() } << 16));

impl TransientLease {
    /// Begin a lease. `may_wait` is false for paths that must never block (the
    /// legacy main-thread clipboard API); the acquisition and health paths pass
    /// true. Returns an invalid lease instead of failing so callers can treat a
    /// missing grant as "do not touch the clipboard".
    pub fn new(snapshot: CoordinatorSnapshot, may_wait: bool) -> Self {
        let mut lease = TransientLease {
            snapshot,
            pipe: None,
            granted: false,
            ever_granted: false,
            transaction: 0,
            generation: 0,
            deadline: 0,
        };
        if !lease.snapshot.current() {
            return lease;
        }
        if !lease.snapshot.required {
            lease.granted = true;
            lease.ever_granted = true;
            return lease;
        }
        let Some(endpoint) = lease.snapshot.endpoint.clone() else { return lease };
        if !may_wait {
            return lease;
        }

        let begin_deadline = unsafe { GetTickCount64() } + BEGIN_BUDGET_MS;
        let pipe = match connect(&endpoint, begin_deadline) {
            Some(pipe) => pipe,
            None => return lease,
        };
        lease.pipe = Some(pipe);
        lease.transaction = NEXT_TRANSACTION.fetch_add(1, Ordering::AcqRel) + 1;

        let begin = request_packet(1, lease.transaction, &endpoint.nonce, &endpoint.host_epoch, 0, [0; 5], 0);
        let mut reply = [0u8; REPLY_BYTES];
        if !lease.exchange(&begin, &mut reply, begin_deadline) {
            return lease;
        }
        let Some((generation, lease_ms)) = parse_reply(&reply, lease.transaction) else { return lease };
        if generation == 0 || lease_ms < 1500 {
            return lease;
        }
        lease.generation = generation;
        // Shorter than the server's 2 s lease, including the whole handshake.
        lease.deadline = begin_deadline.saturating_sub(BEGIN_BUDGET_MS) + CLIENT_LEASE_MS;
        lease.granted = true;
        lease.ever_granted = true;
        lease
    }

    pub fn valid(&self) -> bool {
        if !self.granted || !self.snapshot.current() {
            return false;
        }
        if !self.snapshot.required {
            return true;
        }
        if unsafe { GetTickCount64() } >= self.deadline {
            return false;
        }
        let Some(pipe) = self.pipe.as_ref() else { return false };
        unsafe { PeekNamedPipe(pipe.raw(), None, 0, None, None, None).is_ok() }
    }

    /// End the lease with the five clipboard sequence anchors and the outcome
    /// (1 restored, 2 interrupted/no mutation, 3 ambiguous). Returns false when
    /// the server refused the end or the connection is gone.
    pub fn finish(&mut self, anchors: [u32; 5], outcome: u32) -> bool {
        if !self.granted {
            return false;
        }
        self.granted = false;
        if !self.snapshot.required {
            return true;
        }
        let Some(endpoint) = self.snapshot.endpoint.clone() else { return false };
        let packet = request_packet(2, self.transaction, &endpoint.nonce, &endpoint.host_epoch, self.generation, anchors, outcome);
        let mut reply = [0u8; REPLY_BYTES];
        let deadline = unsafe { GetTickCount64() } + BEGIN_BUDGET_MS;
        if !self.exchange(&packet, &mut reply, deadline) {
            return false;
        }
        parse_reply(&reply, self.transaction).is_some_and(|(generation, _)| generation == self.generation)
    }

    fn exchange(&self, request: &[u8; REQUEST_BYTES], reply: &mut [u8; REPLY_BYTES], deadline: u64) -> bool {
        let Some(pipe) = self.pipe.as_ref() else { return false };
        let handle = pipe.raw();
        let event = match unsafe { CreateEventW(None, true, false, None) } {
            Ok(event) => OwnedHandle(event),
            Err(_) => return false,
        };
        // Write.
        let mut operation = OVERLAPPED { hEvent: event.raw(), ..Default::default() };
        let started = unsafe { windows::Win32::Storage::FileSystem::WriteFile(handle, Some(request), None, Some(&mut operation)) };
        if !complete(handle, event.raw(), &mut operation, started, deadline, REQUEST_BYTES) {
            return false;
        }
        // Read.
        let mut operation = OVERLAPPED { hEvent: event.raw(), ..Default::default() };
        let started = unsafe { windows::Win32::Storage::FileSystem::ReadFile(handle, Some(reply), None, Some(&mut operation)) };
        complete(handle, event.raw(), &mut operation, started, deadline, REPLY_BYTES)
    }
}

impl Drop for TransientLease {
    fn drop(&mut self) {
        if self.snapshot.required && !self.ever_granted {
            record(TransientEvent::LeaseDenied);
        }
    }
}

impl std::fmt::Debug for TransientLease {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("TransientLease")
            .field("required", &self.snapshot.required)
            .field("granted", &self.granted)
            .finish_non_exhaustive()
    }
}

/// Connect to the server pipe within the begin budget. `ERROR_PIPE_BUSY` is
/// retried (1 ms sleeps); every other failure fails closed immediately.
fn connect(endpoint: &Endpoint, deadline: u64) -> Option<OwnedHandle> {
    let name = windows::core::PCWSTR(endpoint.pipe_name.as_ptr());
    loop {
        let handle = unsafe {
            CreateFileW(
                name,
                0x8000_0000 | 0x4000_0000, // GENERIC_READ | GENERIC_WRITE
                FILE_SHARE_MODE(0),
                None,
                OPEN_EXISTING,
                FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                None,
            )
        };
        match handle {
            Ok(handle) => {
                let pipe = OwnedHandle(handle);
                let mut server_pid = 0u32;
                if unsafe { GetNamedPipeServerProcessId(pipe.raw(), &mut server_pid) }.is_err()
                    || server_pid != endpoint.server_pid
                {
                    return None;
                }
                if unsafe { SetNamedPipeHandleState(pipe.raw(), Some(&PIPE_READMODE_MESSAGE), None, None) }.is_err() {
                    return None;
                }
                return Some(pipe);
            }
            Err(error) if error.code() == ERROR_PIPE_BUSY.to_hresult() => {
                if unsafe { GetTickCount64() } >= deadline {
                    return None;
                }
                unsafe { Sleep(1) };
            }
            Err(_) => {
                let _ = unsafe { GetLastError() };
                return None;
            }
        }
    }
}

/// Wait for an overlapped operation within `deadline`, then report whether
/// exactly `expected` bytes transferred. The OVERLAPPED and buffer outlive
/// kernel completion even on the timeout path.
fn complete(
    pipe: HANDLE,
    event: HANDLE,
    operation: &mut OVERLAPPED,
    started: windows::core::Result<()>,
    deadline: u64,
    expected: usize,
) -> bool {
    match started {
        Ok(()) => {}
        Err(error) if error.code() == ERROR_IO_PENDING.to_hresult() => {
            let now = unsafe { GetTickCount64() };
            let remaining = if deadline > now { (deadline - now).min(100) as u32 } else { 0 };
            if unsafe { WaitForSingleObject(event, remaining) } != WAIT_OBJECT_0 {
                let _ = unsafe { CancelIoEx(pipe, Some(operation)) };
                let mut transferred = 0;
                // Waiting completion is required: the buffers must not die with
                // an operation the kernel still owns.
                let _ = unsafe { GetOverlappedResult(pipe, operation, &mut transferred, true) };
                return false;
            }
        }
        Err(_) => return false,
    }
    let mut transferred = 0u32;
    unsafe { GetOverlappedResult(pipe, operation, &mut transferred, false) }.is_ok()
        && transferred as usize == expected
}

#[cfg(test)]
mod tests {
    use super::*;

    fn endpoint() -> Endpoint {
        let mut pipe_name: Vec<u16> = "\\\\.\\pipe\\Highlighter.Clipboard.".encode_utf16().collect();
        pipe_name.extend(std::iter::repeat_n('a' as u16, 64));
        Endpoint { pipe_name, nonce: [1; 32], host_epoch: [2; 32], server_pid: 1234 }
    }

    #[test]
    fn begin_packet_matches_the_wire_layout() {
        let packet = request_packet(1, 0x1122_3344_5566_7788, &[3; 32], &[4; 32], 0, [0; 5], 0);
        assert_eq!(&packet[..4], b"HLC1");
        assert_eq!(get_u32(&packet, 4), 1);
        assert_eq!(get_u64(&packet, 8), 0x1122_3344_5566_7788);
        assert_eq!(&packet[16..48], &[3u8; 32]);
        assert_eq!(&packet[48..80], &[4u8; 32]);
        // Begin carries no generation/anchors/outcome; the reserved tail is zero.
        assert!(packet[80..].iter().all(|byte| *byte == 0));
    }

    #[test]
    fn end_packet_carries_generation_anchors_and_outcome() {
        let packet = request_packet(2, 9, &[3; 32], &[4; 32], 77, [11, 12, 13, 14, 15], 1);
        assert_eq!(get_u32(&packet, 4), 2);
        assert_eq!(get_u64(&packet, 80), 77);
        for (index, anchor) in [11u32, 12, 13, 14, 15].iter().enumerate() {
            assert_eq!(get_u32(&packet, 88 + index * 4), *anchor);
        }
        assert_eq!(get_u32(&packet, 108), 1);
        assert!(packet[112..].iter().all(|byte| *byte == 0));
    }

    #[test]
    fn reply_parser_rejects_wrong_transaction_and_reserved_fields() {
        let mut reply = [0u8; REPLY_BYTES];
        reply[..4].copy_from_slice(b"HLC1");
        reply[8..16].copy_from_slice(&5u64.to_le_bytes());
        reply[16..24].copy_from_slice(&42u64.to_le_bytes());
        reply[24..28].copy_from_slice(&LEASE_MS.to_le_bytes());
        assert_eq!(parse_reply(&reply, 5), Some((42, LEASE_MS)));
        assert_eq!(parse_reply(&reply, 6), None);
        reply[28] = 1;
        assert_eq!(parse_reply(&reply, 5), None);
        reply[28] = 0;
        reply[4] = 1; // refused
        assert_eq!(parse_reply(&reply, 5), None);
        reply[4] = 0;
        reply[..4].copy_from_slice(b"HLC2");
        assert_eq!(parse_reply(&reply, 5), None);
    }

    #[test]
    fn configuration_snapshots_invalidate_on_every_change() {
        let coordinator = Coordinator::new();
        assert!(!coordinator.required());
        let initial = coordinator.snapshot();
        assert!(!initial.required);
        assert!(initial.current());

        // Coordination becomes required but no endpoint exists: fail closed.
        coordinator.set_required(true);
        assert!(coordinator.required());
        assert!(!initial.current());
        let pending = coordinator.snapshot();
        assert!(pending.required);
        assert!(pending.endpoint.is_none());

        coordinator.set_endpoint(Some(endpoint()));
        assert!(!pending.current());
        let configured = coordinator.snapshot();
        assert!(configured.required);
        assert_eq!(configured.endpoint.as_ref().unwrap().server_pid, 1234);

        // Re-applying the same endpoint is a new revision, so an in-flight lease
        // from the old configuration fails closed instead of reusing it.
        coordinator.set_endpoint(Some(endpoint()));
        assert!(!configured.current());

        coordinator.set_endpoint(None);
        assert!(!coordinator.required());
        let cleared = coordinator.snapshot();
        assert!(!cleared.required);
        assert!(cleared.current());
    }

    #[test]
    fn diagnostics_are_the_six_bridge_fields() {
        record(TransientEvent::Restored);
        record(TransientEvent::LeaseDenied);
        let value = diagnostics_json(true);
        assert_eq!(value["required"], true);
        for key in ["leaseDenied", "backupRejected", "inputInterrupted", "ambiguousInterleaving", "restored", "restoreFailed"] {
            assert!(value[key].as_u64().is_some(), "{key} must be a non-negative integer");
        }
        assert!(value["restored"].as_u64().unwrap() >= 1);
    }

    #[test]
    fn endpoint_debug_never_prints_credentials() {
        let text = format!("{:?}", endpoint());
        assert!(!text.contains("6361"), "hex pipe suffix must not leak: {text}");
        assert!(text.contains("1234"));
    }

    fn endpoint_json(host_pid: u32) -> serde_json::Value {
        serde_json::json!({
            "pipeName": format!("\\\\.\\pipe\\Highlighter.Clipboard.{}", "a".repeat(64)),
            "nonce": "11".repeat(32),
            "hostEpoch": "22".repeat(32),
            "hostPid": host_pid,
            "serverPid": 1234,
        })
    }

    #[test]
    fn endpoint_validation_matches_the_private_protocol() {
        let pid = 4321;
        let parsed = Endpoint::from_json(&endpoint_json(pid), pid).expect("valid endpoint");
        assert_eq!(parsed.nonce, [0x11; 32]);
        assert_eq!(parsed.host_epoch, [0x22; 32]);
        assert_eq!(parsed.server_pid, 1234);
        assert_eq!(*parsed.pipe_name.last().unwrap(), 0, "PCWSTR must be NUL-terminated");

        assert!(Endpoint::from_json(&endpoint_json(pid + 1), pid).is_none(), "host pid mismatch");

        let mut wrong_prefix = endpoint_json(pid);
        wrong_prefix["pipeName"] =
            serde_json::json!(format!("\\\\.\\pipe\\Other.{}", "a".repeat(64)));
        assert!(Endpoint::from_json(&wrong_prefix, pid).is_none());

        let mut uppercase = endpoint_json(pid);
        uppercase["pipeName"] =
            serde_json::json!(format!("\\\\.\\pipe\\Highlighter.Clipboard.{}", "A".repeat(64)));
        assert!(Endpoint::from_json(&uppercase, pid).is_none());

        let mut extra = endpoint_json(pid);
        extra["extra"] = serde_json::json!(1);
        assert!(Endpoint::from_json(&extra, pid).is_none(), "exactly five fields");

        let mut bad_nonce = endpoint_json(pid);
        bad_nonce["nonce"] = serde_json::json!("0".repeat(63));
        assert!(Endpoint::from_json(&bad_nonce, pid).is_none());

        let mut fractional = endpoint_json(pid);
        fractional["serverPid"] = serde_json::json!(12.5);
        assert!(Endpoint::from_json(&fractional, pid).is_none());

        let mut zero_server = endpoint_json(pid);
        zero_server["serverPid"] = serde_json::json!(0);
        assert!(Endpoint::from_json(&zero_server, pid).is_none());
    }
}

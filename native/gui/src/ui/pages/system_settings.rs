//! 系统与数据 (System & data) settings page.
//!
//! Mirrors `config/routes/settings.js`: app data directory, local backup,
//! software update, the translation proxy, startup/tray switches, the native
//! entry rollback, local diagnostics and the two-step reset. Every action is a
//! real bridge call; the result of each call is rendered in the page itself so
//! the user never has to chase a transient toast.

use std::time::{Duration, Instant};

use egui::{
    Align, CornerRadius, FontFamily, FontId, Frame, Label, Margin, Response, RichText, Sense,
    Stroke, TextEdit, TextWrapMode, Ui, Vec2,
};
use serde_json::{json, Value};

use crate::bridge::Reply;
use crate::data::settings::Settings;
use crate::data::Workspace;
use crate::i18n::{pick, t, Language};
use crate::theme::{blend, display_font, Palette};
use crate::ui::widgets::{self, ButtonKind};
use crate::ui::{PageCtx, Route};

/// Modules the main process can package, in manifest order.
const BACKUP_MODULES: [&str; 6] = [
    "history",
    "clipboard",
    "recordings",
    "conversations",
    "usage",
    "settings",
];

/// The WebView page pre-selects these four modules.
const BACKUP_DEFAULT_MODULES: [&str; 4] = ["history", "clipboard", "recordings", "settings"];

/// While an update action is running the page re-reads `update.status` so the
/// progress bar tracks the service instead of waiting for the RPC to return.
const UPDATE_POLL_INTERVAL: Duration = Duration::from_millis(600);

/// Waiting on a bridge reply: keep the frame clock ticking.
const REPAINT_INTERVAL: Duration = Duration::from_millis(60);

#[derive(Default)]
pub struct SystemSettingsState {
    draft: Option<SystemDraft>,
    pending: Vec<PendingRequest>,
    data: DataCard,
    backup: BackupCard,
    update: UpdateCard,
    proxy: ProxyCard,
    startup: StartupCard,
    entry: EntryCard,
    diagnostics: DiagnosticsCard,
    reset: ResetCard,
    rebuild_draft: bool,
    reset_watch: Option<String>,
}

/// Editable copy of the settings this page owns. Every change is written
/// through immediately; the draft keeps the widgets responsive while the main
/// process reloads `config.json`.
struct SystemDraft {
    auto_start: bool,
    enable_tray: bool,
    run_log: bool,
    game_mode: bool,
    native_gui_main: bool,
    update_channel: String,
    auto_check_updates: bool,
    proxy_auto_start: bool,
    proxy_port: String,
    proxy_host: String,
    proxy_api_base: String,
}

impl SystemDraft {
    fn from_settings(settings: &Settings) -> Self {
        Self {
            auto_start: settings.system.auto_start,
            enable_tray: settings.system.enable_tray,
            run_log: settings.system.run_log,
            game_mode: settings.system.game_mode,
            native_gui_main: settings.system.native_gui_main,
            update_channel: if settings.system.update_channel == "beta" {
                "beta".to_owned()
            } else {
                "stable".to_owned()
            },
            auto_check_updates: settings.system.auto_check_updates,
            proxy_auto_start: settings.proxy.auto_start,
            proxy_port: settings.proxy.port.clamp(1, 65_535).to_string(),
            proxy_host: if settings.proxy.host == "0.0.0.0" {
                "0.0.0.0".to_owned()
            } else {
                "127.0.0.1".to_owned()
            },
            proxy_api_base: settings.proxy.api_base.clone(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Op {
    RootGet,
    RootOpen,
    RootChange,
    ChooseBackupTarget,
    ChooseBackupSource,
    ChooseRestoreTarget,
    BackupCreate,
    BackupInspect,
    BackupRestore,
    BackupDelete,
    UpdateStatus,
    UpdateCheck,
    UpdateDownload,
    UpdateInstall,
    UpdateOpenPage,
    AppInfo,
    OpenData,
    OpenLogs,
    Reset,
}

struct PendingRequest {
    id: u64,
    op: Op,
}

#[derive(Default)]
struct Feedback {
    error: Option<String>,
    info: Option<String>,
}

impl Feedback {
    fn ok(&mut self, text: impl Into<String>) {
        self.info = Some(text.into());
        self.error = None;
    }

    fn fail(&mut self, text: impl Into<String>) {
        self.error = Some(text.into());
        self.info = None;
    }

    fn clear(&mut self) {
        self.error = None;
        self.info = None;
    }

    fn is_empty(&self) -> bool {
        self.error.is_none() && self.info.is_none()
    }
}

#[derive(Default)]
struct DataCard {
    requested: bool,
    info: Option<RootInfo>,
    feedback: Feedback,
}

struct RootInfo {
    path: String,
    portable: bool,
    customized: bool,
}

#[derive(Default)]
struct BackupCard {
    initialized: bool,
    modules: [bool; BACKUP_MODULES.len()],
    target: String,
    source: String,
    restore_target: String,
    manifest: Option<Manifest>,
    confirm: Option<Confirm>,
    feedback: Feedback,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Confirm {
    Restore,
    Delete,
}

struct Manifest {
    directory: String,
    version: String,
    format_version: u64,
    total_bytes: u64,
    total_files: u64,
    checksum: String,
    modules: Vec<ModuleRow>,
    contains_sensitive: bool,
    external_ref_count: u64,
    warnings: Vec<String>,
    history_index_missing: bool,
}

struct ModuleRow {
    id: String,
    files: u64,
    bytes: u64,
    sensitive: bool,
}

#[derive(Default)]
struct UpdateCard {
    initial_requested: bool,
    status: Option<UpdateStatus>,
    feedback: Feedback,
    next_poll: Option<Instant>,
}

struct UpdateStatus {
    status: String,
    current_version: String,
    install_type: String,
    portable: bool,
    channel: String,
    version: String,
    release_date: String,
    release_notes: String,
    size: u64,
    percent: f32,
    transferred: u64,
    total: u64,
    bytes_per_second: u64,
    error: Option<UpdateError>,
    install_blocked: String,
    last_checked_at: String,
}

struct UpdateError {
    code: String,
    message: String,
    action: String,
}

impl UpdateStatus {
    fn from_value(value: &Value) -> Option<Self> {
        let status = value.get("status").and_then(Value::as_str)?;
        let progress = value.get("progress").filter(|progress| !progress.is_null());
        let error = value
            .get("error")
            .filter(|error| !error.is_null())
            .map(|error| UpdateError {
                code: text_of(error, "code"),
                message: text_of(error, "message"),
                action: text_of(error, "action"),
            });
        Some(Self {
            status: status.to_owned(),
            current_version: text_of(value, "currentVersion"),
            install_type: text_of(value, "installType"),
            portable: value
                .get("portable")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            channel: text_of(value, "channel"),
            version: text_of(value, "version"),
            release_date: text_of(value, "releaseDate"),
            release_notes: text_of(value, "releaseNotes"),
            size: value.get("size").and_then(Value::as_u64).unwrap_or(0),
            percent: progress
                .and_then(|progress| progress.get("percent"))
                .and_then(Value::as_f64)
                .unwrap_or(0.0) as f32,
            transferred: progress
                .and_then(|progress| progress.get("transferred"))
                .and_then(Value::as_u64)
                .unwrap_or(0),
            total: progress
                .and_then(|progress| progress.get("total"))
                .and_then(Value::as_u64)
                .unwrap_or(0),
            bytes_per_second: progress
                .and_then(|progress| progress.get("bytesPerSecond"))
                .and_then(Value::as_u64)
                .unwrap_or(0),
            error,
            install_blocked: text_of(value, "installBlocked"),
            last_checked_at: text_of(value, "lastCheckedAt"),
        })
    }

    /// Portable and unpacked builds cannot replace themselves in place; the
    /// WebView page routes the primary action to the release page for them.
    fn needs_download_page(&self) -> bool {
        self.portable || (!self.install_type.is_empty() && self.install_type != "nsis")
    }
}

#[derive(Default)]
struct ProxyCard {
    feedback: Feedback,
}

#[derive(Default)]
struct StartupCard {
    feedback: Feedback,
}

#[derive(Default)]
struct EntryCard {
    probed: bool,
    info: Option<AppInfo>,
    feedback: Feedback,
}

struct AppInfo {
    version: String,
    platform: String,
    install_type: String,
    data_directory: String,
}

#[derive(Default)]
struct DiagnosticsCard {
    feedback: Feedback,
}

#[derive(Default)]
struct ResetCard {
    confirm: bool,
    feedback: Feedback,
}

#[derive(Clone, Copy)]
struct PageFacts<'a> {
    root: Option<&'a RootInfo>,
    app: Option<&'a AppInfo>,
}

pub fn render(ui: &mut Ui, data: &Workspace, state: &mut SystemSettingsState, ctx: &mut PageCtx) {
    poll_requests(state, data, ctx);
    if state.rebuild_draft || reset_reloaded(state, data) {
        state.draft = None;
        state.rebuild_draft = false;
    }
    ensure_initial_requests(state, ctx);
    update_poll_tick(ui, state, ctx);

    let lang = ctx.lang;
    let palette = ctx.palette;

    widgets::page_header(
        ui,
        palette,
        Route::SettingsSystem.title(lang),
        Route::SettingsSystem.description(lang),
        |_ui| {},
    );

    if ctx.bridge.endpoint().is_none() {
        note_box(
            ui,
            palette,
            pick(
                lang,
                "未连接 Highlighter 主进程（只读模式）：设置只在本窗口生效，数据与更新操作会返回错误。",
                "Highlighter's main process is not connected (read-only): settings only affect this window and data or update actions return errors.",
            ),
            NoteTone::Warn,
        );
        ui.add_space(14.0);
    }

    let draft = state
        .draft
        .get_or_insert_with(|| SystemDraft::from_settings(&data.settings));

    data_section(ui, palette, &mut state.data, &mut state.pending, ctx);
    ui.add_space(widgets::SECTION_GAP);
    backup_section(ui, palette, &mut state.backup, &mut state.pending, ctx);
    ui.add_space(widgets::SECTION_GAP);
    update_section(
        ui,
        palette,
        draft,
        &mut state.update,
        &mut state.pending,
        ctx,
    );
    ui.add_space(widgets::SECTION_GAP);
    proxy_section(ui, palette, draft, &mut state.proxy, ctx);
    ui.add_space(widgets::SECTION_GAP);
    startup_section(ui, palette, draft, &mut state.startup, ctx);
    ui.add_space(widgets::SECTION_GAP);
    entry_section(
        ui,
        palette,
        draft,
        &mut state.entry,
        &mut state.pending,
        ctx,
    );
    ui.add_space(widgets::SECTION_GAP);

    let facts = PageFacts {
        root: state.data.info.as_ref(),
        app: state.entry.info.as_ref(),
    };
    diagnostics_section(
        ui,
        palette,
        facts,
        &mut state.diagnostics,
        &mut state.pending,
        ctx,
    );
    ui.add_space(widgets::SECTION_GAP);
    reset_section(ui, palette, &mut state.reset, &mut state.pending, ctx);

    if !state.pending.is_empty() || state.update.next_poll.is_some() {
        ui.ctx().request_repaint_after(REPAINT_INTERVAL);
    }
}

// ---------------------------------------------------------------------------
// Bridge bookkeeping
// ---------------------------------------------------------------------------

fn ensure_initial_requests(state: &mut SystemSettingsState, ctx: &mut PageCtx) {
    if !state.data.requested && !has_op(&state.pending, Op::RootGet) {
        state.data.requested = true;
        request(
            ctx,
            &mut state.pending,
            Op::RootGet,
            "data-root.get",
            json!({}),
        );
    }
    if !state.update.initial_requested && !has_op(&state.pending, Op::UpdateStatus) {
        state.update.initial_requested = true;
        request(
            ctx,
            &mut state.pending,
            Op::UpdateStatus,
            "update.status",
            json!({}),
        );
    }
    if !state.entry.probed && !has_op(&state.pending, Op::AppInfo) {
        state.entry.probed = true;
        request(ctx, &mut state.pending, Op::AppInfo, "app.info", json!({}));
    }
}

fn update_poll_tick(ui: &Ui, state: &mut SystemSettingsState, ctx: &mut PageCtx) {
    let now = Instant::now();
    let downloading = state
        .update
        .status
        .as_ref()
        .is_some_and(|status| status.status == "downloading");
    let action_in_flight = state.pending.iter().any(|request| {
        matches!(
            request.op,
            Op::UpdateCheck | Op::UpdateDownload | Op::UpdateInstall
        )
    });
    let status_in_flight = has_op(&state.pending, Op::UpdateStatus);
    let scheduled = state.update.next_poll.is_some();
    let due = state
        .update
        .next_poll
        .is_none_or(|deadline| now >= deadline);
    let want_poll = downloading || action_in_flight || scheduled;
    if want_poll && due && !status_in_flight {
        let id = ctx.bridge.call("update.status", json!({}));
        state.pending.push(PendingRequest {
            id,
            op: Op::UpdateStatus,
        });
        state.update.next_poll = Some(now + UPDATE_POLL_INTERVAL);
    }
    if want_poll {
        ui.ctx().request_repaint_after(REPAINT_INTERVAL);
    }
}

fn poll_requests(state: &mut SystemSettingsState, data: &Workspace, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    let mut remaining = Vec::new();
    for request in std::mem::take(&mut state.pending) {
        match ctx.bridge.take(request.id) {
            Some(Reply::Err(message)) => handle_failure(state, lang, request.op, &message),
            Some(Reply::Ok(value)) => handle_success(state, data, lang, request.op, value),
            None => remaining.push(request),
        }
    }
    state.pending = remaining;
}

fn handle_failure(state: &mut SystemSettingsState, lang: Language, op: Op, message: &str) {
    let update_error = || {
        format!(
            "{} {message}",
            pick(lang, "更新服务不可用：", "Update service unavailable:")
        )
    };
    match op {
        Op::RootGet => state.data.feedback.fail(format!(
            "{} {message}",
            pick(
                lang,
                "读取数据目录失败：",
                "Could not read the data directory:"
            )
        )),
        Op::RootOpen => state.data.feedback.fail(format!(
            "{} {message}",
            t(lang, "config.settings-system.open-data-root-failed")
        )),
        Op::RootChange => state.data.feedback.fail(format!(
            "{} {message}",
            t(lang, "config.settings-system.data-root-migration-failed")
        )),
        Op::ChooseBackupTarget | Op::ChooseBackupSource | Op::ChooseRestoreTarget => {
            state.backup.feedback.fail(format!(
                "{} {message}",
                pick(lang, "无法选择目录：", "Could not choose a folder:")
            ));
        }
        Op::BackupCreate => state.backup.feedback.fail(format!(
            "{} {message}",
            t(lang, "config.settings-system.backup-create-failed")
        )),
        Op::BackupInspect => state.backup.feedback.fail(format!(
            "{} {message}",
            t(lang, "config.settings-system.backup-preview-failed")
        )),
        Op::BackupRestore => state.backup.feedback.fail(format!(
            "{} {message} {}",
            t(lang, "config.settings-system.backup-restore-failed"),
            t(lang, "config.settings-system.backup-restore-safe")
        )),
        Op::BackupDelete => state.backup.feedback.fail(format!(
            "{} {message}",
            t(lang, "config.settings-system.backup-delete-failed")
        )),
        Op::UpdateStatus
        | Op::UpdateCheck
        | Op::UpdateDownload
        | Op::UpdateInstall
        | Op::UpdateOpenPage => {
            state.update.feedback.fail(update_error());
            state.update.next_poll = None;
        }
        Op::AppInfo => state.entry.feedback.fail(format!(
            "{} {message}",
            pick(
                lang,
                "无法连接主进程：",
                "Could not reach the main process:"
            )
        )),
        Op::OpenData => state.diagnostics.feedback.fail(format!(
            "{} {message}",
            t(lang, "config.settings-system.open-data-root-failed")
        )),
        Op::OpenLogs => state.diagnostics.feedback.fail(format!(
            "{} {message}",
            pick(lang, "无法打开日志目录：", "Could not open the log folder:")
        )),
        Op::Reset => state.reset.feedback.fail(format!(
            "{} {message}",
            pick(
                lang,
                "恢复默认设置失败：",
                "Could not restore the defaults:"
            )
        )),
    }
}

fn handle_success(
    state: &mut SystemSettingsState,
    data: &Workspace,
    lang: Language,
    op: Op,
    value: Value,
) {
    match op {
        Op::RootGet => {
            state.data.info = Some(RootInfo {
                path: text_of(&value, "path"),
                portable: value
                    .get("portable")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                customized: value
                    .get("customized")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            });
            state.data.feedback.clear();
        }
        Op::RootOpen => {
            report_shell_open(
                &mut state.data.feedback,
                &value,
                t(lang, "config.settings-system.open-data-root-failed"),
                pick(lang, "已打开数据目录。", "Opened the app data directory."),
            );
        }
        Op::RootChange => {
            if value.get("canceled").and_then(Value::as_bool) == Some(true) {
                state.data.feedback.ok(pick(
                    lang,
                    "已取消更改数据目录。",
                    "Changing the data directory was cancelled.",
                ));
            } else if value.get("unchanged").and_then(Value::as_bool) == Some(true) {
                state.data.feedback.ok(pick(
                    lang,
                    "数据目录没有改变。",
                    "The data directory is unchanged.",
                ));
            } else if value.get("restarting").and_then(Value::as_bool) == Some(true) {
                state
                    .data
                    .feedback
                    .ok(t(lang, "config.settings-system.data-root-migrated"));
            } else {
                state.data.feedback.ok(pick(
                    lang,
                    "数据目录请求已提交。",
                    "The data directory request was submitted.",
                ));
            }
        }
        Op::ChooseBackupTarget | Op::ChooseBackupSource | Op::ChooseRestoreTarget => {
            let directory = value.as_str().unwrap_or_default().trim().to_owned();
            if directory.is_empty() {
                state.backup.feedback.ok(pick(
                    lang,
                    "已取消选择目录。",
                    "Folder selection was cancelled.",
                ));
            } else {
                match op {
                    Op::ChooseBackupTarget => state.backup.target = directory,
                    Op::ChooseBackupSource => state.backup.source = directory,
                    _ => state.backup.restore_target = directory,
                }
                state.backup.feedback.clear();
            }
        }
        Op::BackupCreate | Op::BackupInspect | Op::BackupRestore | Op::BackupDelete => {
            backup_success(lang, &mut state.backup, op, &value);
        }
        Op::UpdateStatus
        | Op::UpdateCheck
        | Op::UpdateDownload
        | Op::UpdateInstall
        | Op::UpdateOpenPage => {
            if let Some(status) = UpdateStatus::from_value(&value) {
                let downloading = status.status == "downloading";
                state.update.status = Some(status);
                state.update.feedback.clear();
                state.update.next_poll = if downloading {
                    Some(Instant::now() + UPDATE_POLL_INTERVAL)
                } else {
                    None
                };
            } else {
                state.update.feedback.ok(pick(
                    lang,
                    "更新请求已完成。",
                    "The update request completed.",
                ));
            }
        }
        Op::AppInfo => {
            state.entry.info = Some(AppInfo {
                version: text_of(&value, "version"),
                platform: text_of(&value, "platform"),
                install_type: text_of(&value, "installType"),
                data_directory: text_of(&value, "dataDirectory"),
            });
            state.entry.feedback.clear();
        }
        Op::OpenData => {
            report_shell_open(
                &mut state.diagnostics.feedback,
                &value,
                t(lang, "config.settings-system.open-data-root-failed"),
                pick(lang, "已打开数据目录。", "Opened the app data directory."),
            );
        }
        Op::OpenLogs => {
            let directory = text_of(&value, "directory");
            if directory.is_empty() {
                state.diagnostics.feedback.ok(pick(
                    lang,
                    "已打开日志目录。",
                    "Opened the log folder.",
                ));
            } else {
                state.diagnostics.feedback.ok(format!(
                    "{} {directory}",
                    pick(lang, "已打开日志目录：", "Opened the log folder:")
                ));
            }
        }
        Op::Reset => {
            state.reset.confirm = false;
            state
                .reset
                .feedback
                .ok(t(lang, "config.settings-system.reset-done"));
            state.rebuild_draft = true;
            state.reset_watch = Some(settings_fingerprint(data));
        }
    }
}

/// `data-root.open` and `app.open-data-directory` resolve to the `shell.openPath`
/// error string (empty on success) instead of an object.
fn report_shell_open(feedback: &mut Feedback, value: &Value, failure: &str, success: &str) {
    if let Some(error) = value.as_str().filter(|text| !text.trim().is_empty()) {
        feedback.fail(format!("{failure} {error}"));
    } else {
        feedback.ok(success.to_owned());
    }
}

fn backup_success(lang: Language, card: &mut BackupCard, op: Op, value: &Value) {
    if value.get("ok").and_then(Value::as_bool) != Some(true) {
        let mut message = backup_failure_text(lang, value);
        if op == Op::BackupRestore {
            message.push(' ');
            message.push_str(t(lang, "config.settings-system.backup-restore-safe"));
        }
        card.feedback.fail(message);
        card.confirm = None;
        return;
    }
    match op {
        Op::BackupCreate => {
            let directory = text_of(value, "directory");
            card.source = directory.clone();
            card.manifest = Manifest::from_value(value);
            card.confirm = None;
            card.feedback
                .ok(t(lang, "config.settings-system.backup-created").replace("{path}", &directory));
        }
        Op::BackupInspect => {
            if let Some(manifest) = Manifest::from_value(value) {
                card.source = manifest.directory.clone();
                card.manifest = Some(manifest);
            }
            card.confirm = None;
            card.feedback
                .ok(pick(lang, "备份包已读取。", "Backup package inspected."));
        }
        Op::BackupRestore => {
            card.manifest = None;
            card.confirm = None;
            card.feedback
                .ok(t(lang, "config.settings-system.backup-restored"));
        }
        Op::BackupDelete => {
            card.manifest = None;
            card.confirm = None;
            card.feedback
                .ok(t(lang, "config.settings-system.backup-deleted"));
        }
        _ => {}
    }
}

fn backup_failure_text(lang: Language, value: &Value) -> String {
    let code = value.get("code").and_then(Value::as_str).unwrap_or("");
    if code == "insufficient-space" {
        let required = value
            .get("requiredBytes")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let free = value.get("freeBytes").and_then(Value::as_u64).unwrap_or(0);
        return format!(
            "{} {}",
            t(lang, "config.settings-system.backup-error-no-space"),
            t(lang, "config.settings-system.backup-error-no-space-detail")
                .replace("{required}", &widgets::format_bytes(required))
                .replace("{free}", &widgets::format_bytes(free))
        );
    }
    if let Some(key) = backup_error_key(code) {
        return t(lang, key).to_owned();
    }
    let message = text_of(value, "message");
    if message.trim().is_empty() {
        t(lang, "config.settings-system.backup-error-io-error").to_owned()
    } else {
        message
    }
}

fn backup_error_key(code: &str) -> Option<&'static str> {
    Some(match code {
        "not-backup" => "config.settings-system.backup-error-not-backup",
        "incomplete" => "config.settings-system.backup-error-incomplete",
        "corrupt-manifest" => "config.settings-system.backup-error-corrupt",
        "future-schema" => "config.settings-system.backup-error-future",
        "unsupported-schema" => "config.settings-system.backup-error-unsupported",
        "checksum-mismatch" => "config.settings-system.backup-error-checksum",
        "missing-file" => "config.settings-system.backup-error-corrupt",
        "target-not-empty" => "config.settings-system.backup-error-target-not-empty",
        "migration-required" => "config.settings-system.backup-error-migration-required",
        "unsupported-version" => "config.settings-system.backup-error-unsupported-version",
        "permission-denied" => "config.settings-system.backup-error-permission",
        "copy-failed" => "config.settings-system.backup-error-copy-failed",
        "publish-failed" => "config.settings-system.backup-error-restore-failed",
        "restore-failed" => "config.settings-system.backup-error-restore-failed",
        "verification-failed" => "config.settings-system.backup-error-verification-failed",
        "migration-failed" => "config.settings-system.backup-error-migration-failed",
        "unsupported-link" => "config.settings-system.backup-error-unsupported-link",
        "not-incomplete" => "config.settings-system.backup-error-not-incomplete",
        "invalid-request" => "config.settings-system.backup-error-invalid-request",
        "invalid-target" => "config.settings-system.backup-error-invalid-target",
        "io-error" => "config.settings-system.backup-error-io-error",
        "backup-failed" => "config.settings-system.backup-error-backup-failed",
        "quiesce-failed" => "config.settings-system.backup-error-quiesce-failed",
        "activity-in-progress" => "config.settings-system.backup-error-quiesce-failed",
        _ => return None,
    })
}

fn request(
    ctx: &mut PageCtx,
    pending: &mut Vec<PendingRequest>,
    op: Op,
    method: &str,
    params: Value,
) {
    let id = ctx.bridge.call(method, params);
    pending.push(PendingRequest { id, op });
}

fn has_op(pending: &[PendingRequest], op: Op) -> bool {
    pending.iter().any(|request| request.op == op)
}

fn has_any(pending: &[PendingRequest], ops: &[Op]) -> bool {
    pending.iter().any(|request| ops.contains(&request.op))
}

fn settings_fingerprint(data: &Workspace) -> String {
    format!("{:?}|{:?}", data.settings.system, data.settings.proxy)
}

fn reset_reloaded(state: &mut SystemSettingsState, data: &Workspace) -> bool {
    let Some(watch) = state.reset_watch.as_ref() else {
        return false;
    };
    if *watch == settings_fingerprint(data) {
        return false;
    }
    state.reset_watch = None;
    true
}

// ---------------------------------------------------------------------------
// App data
// ---------------------------------------------------------------------------

fn data_section(
    ui: &mut Ui,
    palette: &Palette,
    card: &mut DataCard,
    pending: &mut Vec<PendingRequest>,
    ctx: &mut PageCtx,
) {
    let lang = ctx.lang;
    widgets::section_title(ui, palette, t(lang, "config.settings-system.data-section"));
    widgets::card(ui, palette, |ui| {
        ui.add_space(14.0);
        padded(ui, |ui| {
            ui.label(
                RichText::new(t(lang, "config.settings-system.data-root"))
                    .size(14.0)
                    .color(palette.ink),
            );
            ui.add_space(2.0);
            widgets::section_note(
                ui,
                palette,
                t(lang, "config.settings-system.data-root-hint"),
            );
            ui.add_space(8.0);
            let path = card
                .info
                .as_ref()
                .map(|info| info.path.as_str())
                .unwrap_or("");
            let text = if path.is_empty() {
                if card.requested {
                    pick(
                        lang,
                        "未读取到数据目录",
                        "The data directory is unavailable",
                    )
                } else {
                    pick(lang, "正在读取…", "Reading…")
                }
            } else {
                path
            };
            Frame::new()
                .fill(palette.surface_3)
                .stroke(Stroke::new(1.0_f32, palette.line_2))
                .corner_radius(CornerRadius::same(palette.radius_sm))
                .inner_margin(Margin::symmetric(10, 7))
                .show(ui, |ui| {
                    ui.set_width(ui.available_width());
                    let response = ui.add(
                        Label::new(
                            RichText::new(text)
                                .size(12.0)
                                .family(FontFamily::Monospace)
                                .color(if path.is_empty() {
                                    palette.muted
                                } else {
                                    palette.ink
                                }),
                        )
                        .truncate(),
                    );
                    if !path.is_empty() {
                        response.on_hover_text(path);
                    }
                });
            ui.add_space(8.0);
            ui.horizontal(|ui| {
                let busy = has_any(pending, &[Op::RootOpen, Op::RootChange]);
                if action_button(
                    ui,
                    palette,
                    t(lang, "config.settings-system.open"),
                    ButtonKind::Default,
                    !busy,
                ) {
                    card.feedback.clear();
                    request(ctx, pending, Op::RootOpen, "data-root.open", json!({}));
                }
                if action_button(
                    ui,
                    palette,
                    t(lang, "config.settings-system.change"),
                    ButtonKind::Primary,
                    !busy,
                ) {
                    card.feedback.clear();
                    request(ctx, pending, Op::RootChange, "data-root.change", json!({}));
                }
                if let Some(info) = &card.info {
                    if info.portable {
                        let _ = widgets::pill(
                            ui,
                            palette,
                            pick(lang, "便携版", "Portable"),
                            widgets::PillTone::Accent,
                        );
                    }
                    if info.customized {
                        let _ = widgets::pill(
                            ui,
                            palette,
                            pick(lang, "自定义目录", "Custom folder"),
                            widgets::PillTone::Neutral,
                        );
                    }
                }
            });
            if !card.feedback.is_empty() {
                ui.add_space(8.0);
                show_feedback(ui, palette, &card.feedback);
            }
        });
        ui.add_space(14.0);
    });
}

// ---------------------------------------------------------------------------
// Local backup
// ---------------------------------------------------------------------------

fn backup_section(
    ui: &mut Ui,
    palette: &Palette,
    card: &mut BackupCard,
    pending: &mut Vec<PendingRequest>,
    ctx: &mut PageCtx,
) {
    let lang = ctx.lang;
    ensure_backup_defaults(card);
    widgets::section_title(
        ui,
        palette,
        t(lang, "config.settings-system.backup-section"),
    );
    widgets::card(ui, palette, |ui| {
        ui.add_space(14.0);
        padded(ui, |ui| {
            ui.label(
                RichText::new(t(lang, "config.settings-system.backup-modules"))
                    .size(14.0)
                    .color(palette.ink),
            );
            ui.add_space(2.0);
            widgets::section_note(
                ui,
                palette,
                t(lang, "config.settings-system.backup-modules-hint"),
            );
            ui.add_space(6.0);
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing = Vec2::new(16.0, 6.0);
                for (index, id) in BACKUP_MODULES.iter().enumerate() {
                    ui.add(egui::Checkbox::new(
                        &mut card.modules[index],
                        RichText::new(module_label(lang, id))
                            .size(13.0)
                            .color(palette.ink),
                    ));
                }
            });
        });
        widgets::divider(ui, palette);
        let busy = backup_busy(pending);
        widgets::form_row(
            ui,
            palette,
            t(lang, "config.settings-system.backup-target"),
            Some(t(lang, "config.settings-system.backup-target-hint")),
            |ui| {
                path_input(
                    ui,
                    palette,
                    &mut card.target,
                    pick(lang, r"D:\Backups", r"D:\Backups"),
                    300.0,
                );
                if action_button(
                    ui,
                    palette,
                    t(lang, "config.settings-system.choose"),
                    ButtonKind::Subtle,
                    !busy,
                ) {
                    card.feedback.clear();
                    request(
                        ctx,
                        pending,
                        Op::ChooseBackupTarget,
                        "app.choose-directory",
                        json!({}),
                    );
                }
            },
        );
        widgets::form_row(
            ui,
            palette,
            t(lang, "config.settings-system.backup-source"),
            Some(t(lang, "config.settings-system.backup-source-hint")),
            |ui| {
                path_input(
                    ui,
                    palette,
                    &mut card.source,
                    pick(
                        lang,
                        r"D:\Backups\highlighter-backup-…",
                        r"D:\Backups\highlighter-backup-…",
                    ),
                    300.0,
                );
                if action_button(
                    ui,
                    palette,
                    t(lang, "config.settings-system.choose"),
                    ButtonKind::Subtle,
                    !busy,
                ) {
                    card.feedback.clear();
                    request(
                        ctx,
                        pending,
                        Op::ChooseBackupSource,
                        "app.choose-directory",
                        json!({}),
                    );
                }
            },
        );
        widgets::form_row(
            ui,
            palette,
            pick(lang, "恢复目标目录", "Restore target folder"),
            Some(pick(
                lang,
                "恢复会写入这个新目录，绝不在当前数据目录上覆盖。",
                "A restore writes into this new folder and never overwrites the live data directory.",
            )),
            |ui| {
                path_input(
                    ui,
                    palette,
                    &mut card.restore_target,
                    pick(lang, r"D:\Highlighter-restored", r"D:\Highlighter-restored"),
                    300.0,
                );
                if action_button(
                    ui,
                    palette,
                    t(lang, "config.settings-system.choose"),
                    ButtonKind::Subtle,
                    !busy,
                ) {
                    card.feedback.clear();
                    request(
                        ctx,
                        pending,
                        Op::ChooseRestoreTarget,
                        "app.choose-directory",
                        json!({}),
                    );
                }
            },
        );
        padded(ui, |ui| {
            ui.add_space(10.0);
            widgets::action_row(ui, |ui| {
                if action_button(
                    ui,
                    palette,
                    t(lang, "config.settings-system.backup-create"),
                    ButtonKind::Primary,
                    !busy,
                ) {
                    create_backup(card, pending, ctx);
                }
                if action_button(
                    ui,
                    palette,
                    t(lang, "config.settings-system.backup-preview"),
                    ButtonKind::Default,
                    !busy,
                ) {
                    inspect_backup(card, pending, ctx);
                }
                if action_button(
                    ui,
                    palette,
                    t(lang, "config.settings-system.backup-restore"),
                    ButtonKind::Default,
                    !busy,
                ) {
                    card.feedback.clear();
                    if card.source.trim().is_empty() {
                        card.feedback
                            .fail(t(lang, "config.settings-system.backup-choose-source"));
                    } else if card.restore_target.trim().is_empty() {
                        card.feedback.fail(pick(
                            lang,
                            "请先选择恢复目标目录",
                            "Choose a restore target folder first",
                        ));
                    } else {
                        card.confirm = Some(Confirm::Restore);
                    }
                }
                if action_button(
                    ui,
                    palette,
                    t(lang, "config.settings-system.backup-delete-incomplete"),
                    ButtonKind::Danger,
                    !busy,
                ) {
                    card.feedback.clear();
                    if card.source.trim().is_empty() {
                        card.feedback
                            .fail(t(lang, "config.settings-system.backup-choose-source"));
                    } else {
                        card.confirm = Some(Confirm::Delete);
                    }
                }
            });
            if card.feedback.is_empty() {
                ui.add_space(2.0);
                widgets::section_note(
                    ui,
                    palette,
                    t(lang, "config.settings-system.backup-key-hint"),
                );
            }
            if let Some(confirm) = card.confirm {
                ui.add_space(8.0);
                match confirm {
                    Confirm::Restore => note_box(
                        ui,
                        palette,
                        pick(
                            lang,
                            "将把备份恢复到上方的新目录，完成后 Highlighter 会重启；当前数据目录保持不变。",
                            "The backup will be restored into the new folder above and Highlighter will restart; the live data directory is left untouched.",
                        ),
                        NoteTone::Warn,
                    ),
                    Confirm::Delete => note_box(
                        ui,
                        palette,
                        t(lang, "config.settings-system.backup-delete-confirm"),
                        NoteTone::Warn,
                    ),
                }
                ui.add_space(6.0);
                widgets::action_row(ui, |ui| {
                    let confirm_label = match confirm {
                        Confirm::Restore => pick(lang, "确认恢复", "Restore now"),
                        Confirm::Delete => pick(lang, "确认删除", "Delete now"),
                    };
                    if action_button(ui, palette, confirm_label, ButtonKind::Danger, !busy) {
                        card.confirm = None;
                        match confirm {
                            Confirm::Restore => request(
                                ctx,
                                pending,
                                Op::BackupRestore,
                                "data-root.backup-restore",
                                json!({
                                    "backupDirectory": card.source.trim(),
                                    "targetRoot": card.restore_target.trim(),
                                }),
                            ),
                            Confirm::Delete => request(
                                ctx,
                                pending,
                                Op::BackupDelete,
                                "data-root.backup-delete",
                                json!({ "directory": card.source.trim() }),
                            ),
                        }
                    }
                    if action_button(
                        ui,
                        palette,
                        pick(lang, "取消", "Cancel"),
                        ButtonKind::Subtle,
                        true,
                    ) {
                        card.confirm = None;
                    }
                });
            }
            if !card.feedback.is_empty() {
                ui.add_space(8.0);
                show_feedback(ui, palette, &card.feedback);
            }
            ui.add_space(4.0);
        });
        ui.add_space(10.0);
    });
    if let Some(manifest) = card.manifest.as_ref() {
        ui.add_space(10.0);
        manifest_card(ui, palette, lang, manifest);
    }
}

fn ensure_backup_defaults(card: &mut BackupCard) {
    if card.initialized {
        return;
    }
    card.initialized = true;
    for (index, id) in BACKUP_MODULES.iter().enumerate() {
        card.modules[index] = BACKUP_DEFAULT_MODULES.contains(id);
    }
}

fn backup_busy(pending: &[PendingRequest]) -> bool {
    has_any(
        pending,
        &[
            Op::ChooseBackupTarget,
            Op::ChooseBackupSource,
            Op::ChooseRestoreTarget,
            Op::BackupCreate,
            Op::BackupInspect,
            Op::BackupRestore,
            Op::BackupDelete,
        ],
    )
}

fn selected_modules(card: &BackupCard) -> Vec<&'static str> {
    BACKUP_MODULES
        .iter()
        .enumerate()
        .filter(|(index, _id)| card.modules[*index])
        .map(|(_index, id)| *id)
        .collect()
}

fn create_backup(card: &mut BackupCard, pending: &mut Vec<PendingRequest>, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    card.feedback.clear();
    card.confirm = None;
    let modules = selected_modules(card);
    if modules.is_empty() {
        card.feedback
            .fail(t(lang, "config.settings-system.backup-select-module"));
        return;
    }
    if card.target.trim().is_empty() {
        card.feedback
            .fail(t(lang, "config.settings-system.backup-choose-target"));
        return;
    }
    request(
        ctx,
        pending,
        Op::BackupCreate,
        "data-root.backup-create",
        json!({
            "modules": modules,
            "targetDirectory": card.target.trim(),
        }),
    );
}

fn inspect_backup(card: &mut BackupCard, pending: &mut Vec<PendingRequest>, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    card.feedback.clear();
    card.confirm = None;
    if card.source.trim().is_empty() {
        card.feedback
            .fail(t(lang, "config.settings-system.backup-choose-source"));
        return;
    }
    request(
        ctx,
        pending,
        Op::BackupInspect,
        "data-root.backup-inspect",
        json!({ "directory": card.source.trim() }),
    );
}

impl Manifest {
    fn from_value(value: &Value) -> Option<Self> {
        if value.get("ok").and_then(Value::as_bool) != Some(true) {
            return None;
        }
        let modules = value.get("modules").and_then(Value::as_object)?;
        let mut rows = Vec::new();
        if let Some(order) = value.get("moduleOrder").and_then(Value::as_array) {
            for id in order.iter().filter_map(Value::as_str) {
                if let Some(entry) = modules.get(id) {
                    rows.push(ModuleRow {
                        id: id.to_owned(),
                        files: entry.get("fileCount").and_then(Value::as_u64).unwrap_or(0),
                        bytes: entry.get("bytes").and_then(Value::as_u64).unwrap_or(0),
                        sensitive: entry
                            .get("sensitive")
                            .and_then(Value::as_bool)
                            .unwrap_or(false),
                    });
                }
            }
        }
        Some(Self {
            directory: text_of(value, "directory"),
            version: text_of(value, "version"),
            format_version: value
                .get("formatVersion")
                .and_then(Value::as_u64)
                .unwrap_or(0),
            total_bytes: value.get("totalBytes").and_then(Value::as_u64).unwrap_or(0),
            total_files: value.get("totalFiles").and_then(Value::as_u64).unwrap_or(0),
            checksum: text_of(value, "checksum"),
            modules: rows,
            contains_sensitive: value
                .get("containsSensitive")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            external_ref_count: value
                .get("externalRefCount")
                .and_then(Value::as_u64)
                .unwrap_or(0),
            warnings: value
                .get("warnings")
                .and_then(Value::as_array)
                .map(|warnings| {
                    warnings
                        .iter()
                        .filter_map(|warning| warning.get("code").and_then(Value::as_str))
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default(),
            history_index_missing: value
                .get("historyIndex")
                .and_then(|index| index.get("available"))
                .and_then(Value::as_bool)
                == Some(false),
        })
    }
}

fn manifest_card(ui: &mut Ui, palette: &Palette, lang: Language, manifest: &Manifest) {
    widgets::card(ui, palette, |ui| {
        ui.add_space(14.0);
        padded(ui, |ui| {
            ui.horizontal(|ui| {
                ui.label(
                    RichText::new(t(lang, "config.settings-system.backup-preview-title"))
                        .font(display_font(15.0))
                        .color(palette.ink),
                );
                if manifest.contains_sensitive {
                    let _ = widgets::pill(
                        ui,
                        palette,
                        t(lang, "config.settings-system.backup-sensitive"),
                        widgets::PillTone::Warn,
                    );
                }
            });
            ui.add_space(6.0);
            key_value(
                ui,
                palette,
                t(lang, "config.settings-system.backup-version"),
                &manifest.version,
            );
            key_value(
                ui,
                palette,
                t(lang, "config.settings-system.backup-format-version"),
                &manifest.format_version.to_string(),
            );
            key_value(
                ui,
                palette,
                t(lang, "config.settings-system.backup-size"),
                &widgets::format_bytes(manifest.total_bytes),
            );
            key_value(
                ui,
                palette,
                t(lang, "config.settings-system.backup-files"),
                &manifest.total_files.to_string(),
            );
            let checksum: String = manifest.checksum.chars().take(16).collect();
            key_value(
                ui,
                palette,
                t(lang, "config.settings-system.backup-checksum"),
                &checksum,
            );
            for module in &manifest.modules {
                let mut line = t(lang, "config.settings-system.backup-module-line")
                    .replace("{files}", &module.files.to_string())
                    .replace("{size}", &widgets::format_bytes(module.bytes));
                if module.sensitive {
                    line.push_str(" · ");
                    line.push_str(t(lang, "config.settings-system.backup-module-sensitive"));
                }
                key_value(ui, palette, module_label(lang, &module.id), &line);
            }
            let external = if manifest.external_ref_count == 0 {
                t(lang, "config.settings-system.backup-external-refs-none").to_owned()
            } else {
                t(lang, "config.settings-system.backup-external-refs-value")
                    .replace("{count}", &manifest.external_ref_count.to_string())
            };
            key_value(
                ui,
                palette,
                t(lang, "config.settings-system.backup-external-refs"),
                &external,
            );
            if manifest.contains_sensitive {
                ui.add_space(6.0);
                note_box(
                    ui,
                    palette,
                    &format!(
                        "{} · {}",
                        t(lang, "config.settings-system.backup-sensitive"),
                        t(lang, "config.settings-system.backup-sensitive-hint")
                    ),
                    NoteTone::Warn,
                );
            } else {
                ui.add_space(4.0);
                widgets::section_note(
                    ui,
                    palette,
                    t(lang, "config.settings-system.backup-not-sensitive"),
                );
            }
            if manifest
                .warnings
                .iter()
                .any(|code| code == "external-ref-unavailable")
            {
                ui.add_space(6.0);
                note_box(
                    ui,
                    palette,
                    t(lang, "config.settings-system.backup-external-missing"),
                    NoteTone::Warn,
                );
            }
            if manifest
                .warnings
                .iter()
                .any(|code| code == "settings-carries-history")
            {
                ui.add_space(6.0);
                note_box(
                    ui,
                    palette,
                    t(
                        lang,
                        "config.settings-system.backup-settings-carries-history",
                    ),
                    NoteTone::Warn,
                );
            }
            if manifest.history_index_missing {
                ui.add_space(6.0);
                note_box(
                    ui,
                    palette,
                    t(lang, "config.settings-system.backup-history-index-missing"),
                    NoteTone::Warn,
                );
            }
            if !manifest.directory.is_empty() {
                ui.add_space(6.0);
                widgets::section_note(ui, palette, &manifest.directory);
            }
        });
        ui.add_space(14.0);
    });
}

fn module_label(lang: Language, id: &str) -> &'static str {
    match id {
        "history" => t(lang, "config.settings-system.backup-module-history"),
        "clipboard" => t(lang, "config.settings-system.backup-module-clipboard"),
        "recordings" => t(lang, "config.settings-system.backup-module-recordings"),
        "conversations" => t(lang, "config.settings-system.backup-module-conversations"),
        "usage" => t(lang, "config.settings-system.backup-module-usage"),
        "settings" => t(lang, "config.settings-system.backup-module-settings"),
        _ => "—",
    }
}

// ---------------------------------------------------------------------------
// Software update
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum UpdateAction {
    Check,
    Download,
    Install,
    OpenPage,
}

fn update_section(
    ui: &mut Ui,
    palette: &Palette,
    draft: &mut SystemDraft,
    card: &mut UpdateCard,
    pending: &mut Vec<PendingRequest>,
    ctx: &mut PageCtx,
) {
    let lang = ctx.lang;
    widgets::section_title(ui, palette, t(lang, "config.about.update-section"));
    let busy = has_any(
        pending,
        &[
            Op::UpdateStatus,
            Op::UpdateCheck,
            Op::UpdateDownload,
            Op::UpdateInstall,
        ],
    ) || card.status.as_ref().is_some_and(|status| {
        matches!(
            status.status.as_str(),
            "checking" | "downloading" | "installing"
        )
    });
    let action = update_primary_action(card.status.as_ref());
    let label = update_primary_label(lang, action, card.status.as_ref());

    widgets::card(ui, palette, |ui| {
        ui.add_space(14.0);
        padded(ui, |ui| {
            ui.label(
                RichText::new(update_status_text(lang, card.status.as_ref()))
                    .font(display_font(15.0))
                    .color(palette.ink),
            );
            ui.add_space(4.0);
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing = Vec2::new(8.0, 6.0);
                if let Some(status) = card.status.as_ref() {
                    if !status.current_version.is_empty() {
                        let _ = widgets::pill(
                            ui,
                            palette,
                            &format!("v{}", status.current_version),
                            widgets::PillTone::Neutral,
                        );
                    }
                    if !status.install_type.is_empty() {
                        let _ = widgets::pill(
                            ui,
                            palette,
                            install_type_label(lang, &status.install_type),
                            widgets::PillTone::Muted,
                        );
                    }
                    if status.channel == "beta" {
                        let _ = widgets::pill(
                            ui,
                            palette,
                            t(lang, "config.about.channel-beta"),
                            widgets::PillTone::Warn,
                        );
                    }
                }
            });
            if let Some(status) = card.status.as_ref() {
                if status.status == "downloading" {
                    ui.add_space(8.0);
                    progress_bar(ui, palette, status.percent);
                    ui.add_space(4.0);
                    widgets::section_note(
                        ui,
                        palette,
                        &format!(
                            "{:.0}% · {} / {} · {}/s",
                            status.percent,
                            widgets::format_bytes(status.transferred),
                            widgets::format_bytes(status.total),
                            widgets::format_bytes(status.bytes_per_second)
                        ),
                    );
                }
                if !status.version.is_empty() {
                    ui.add_space(6.0);
                    let mut line = status.version.clone();
                    if !status.release_date.is_empty() {
                        line.push_str(" · ");
                        line.push_str(&short_date(&status.release_date));
                    }
                    if status.size > 0 {
                        line.push_str(" · ");
                        line.push_str(&widgets::format_bytes(status.size));
                    }
                    widgets::section_note(ui, palette, &line);
                }
                if !status.release_notes.is_empty() {
                    ui.add_space(6.0);
                    widgets::section_note(ui, palette, &truncated(&status.release_notes, 700));
                }
                if let Some(error) = status.error.as_ref() {
                    ui.add_space(8.0);
                    let mut text = error.message.clone();
                    if text.trim().is_empty() {
                        text = t(lang, "config.about.update-failed").to_owned();
                    }
                    if !error.code.is_empty() {
                        text.push_str(&format!(" ({})", error.code));
                    }
                    note_box(ui, palette, &text, NoteTone::Danger);
                    if !error.action.is_empty() {
                        ui.add_space(6.0);
                        note_box(ui, palette, &error.action, NoteTone::Warn);
                    }
                }
                if !status.install_blocked.is_empty() {
                    ui.add_space(8.0);
                    note_box(ui, palette, &status.install_blocked, NoteTone::Warn);
                }
                if status.portable {
                    ui.add_space(8.0);
                    widgets::section_note(ui, palette, t(lang, "config.about.portable-note"));
                } else if !status.install_type.is_empty() && status.install_type != "nsis" {
                    ui.add_space(8.0);
                    widgets::section_note(ui, palette, t(lang, "config.about.unsupported-note"));
                }
            } else if card.feedback.is_empty() {
                ui.add_space(8.0);
                widgets::section_note(
                    ui,
                    palette,
                    pick(
                        lang,
                        "首次进入会读取更新状态；离线时只显示错误，不联网。",
                        "Entering this page reads the update status; offline it only shows the error and never goes online.",
                    ),
                );
            }
            ui.add_space(10.0);
            widgets::action_row(ui, |ui| {
                if action_button(ui, palette, label, ButtonKind::Primary, !busy) {
                    card.feedback.clear();
                    match action {
                        UpdateAction::Check => {
                            queue_update(ctx, pending, card, Op::UpdateCheck, "update.check")
                        }
                        UpdateAction::Download => {
                            queue_update(ctx, pending, card, Op::UpdateDownload, "update.download")
                        }
                        UpdateAction::Install => {
                            queue_update(ctx, pending, card, Op::UpdateInstall, "update.install")
                        }
                        UpdateAction::OpenPage => queue_update(
                            ctx,
                            pending,
                            card,
                            Op::UpdateOpenPage,
                            "update.open-download-page",
                        ),
                    }
                }
                if action_button(
                    ui,
                    palette,
                    t(lang, "config.about.release-page"),
                    ButtonKind::Default,
                    !busy,
                ) {
                    card.feedback.clear();
                    queue_update(
                        ctx,
                        pending,
                        card,
                        Op::UpdateOpenPage,
                        "update.open-download-page",
                    );
                }
                if action_button(
                    ui,
                    palette,
                    pick(lang, "刷新状态", "Refresh status"),
                    ButtonKind::Subtle,
                    !has_op(pending, Op::UpdateStatus),
                ) {
                    card.feedback.clear();
                    card.next_poll = None;
                    request(ctx, pending, Op::UpdateStatus, "update.status", json!({}));
                }
            });
            if !card.feedback.is_empty() {
                ui.add_space(8.0);
                show_feedback(ui, palette, &card.feedback);
            }
        });
        widgets::divider(ui, palette);
        widgets::form_row(
            ui,
            palette,
            t(lang, "config.about.update-channel"),
            None,
            |ui| {
                let stable = t(lang, "config.about.channel-stable");
                let beta = t(lang, "config.about.channel-beta");
                let current = if draft.update_channel == "beta" {
                    beta
                } else {
                    stable
                };
                if let Some(index) = widgets::select_box(
                    ui,
                    palette,
                    180.0,
                    current,
                    &[stable, beta],
                    "system-update-channel",
                ) {
                    draft.update_channel = if index == 1 { "beta" } else { "stable" }.to_owned();
                    ctx.save_settings(json!({
                        "system": { "updateChannel": draft.update_channel }
                    }));
                    card.next_poll = Some(Instant::now() + Duration::from_millis(700));
                    card.feedback
                        .ok(pick(lang, "更新通道已保存。", "Update channel saved."));
                }
            },
        );
        if draft.update_channel == "beta" {
            padded(ui, |ui| {
                ui.add_space(6.0);
                note_box(
                    ui,
                    palette,
                    t(lang, "config.about.beta-warning"),
                    NoteTone::Warn,
                );
                ui.add_space(4.0);
            });
        }
        let mut auto_check = draft.auto_check_updates;
        if switch_row(
            ui,
            palette,
            t(lang, "config.about.auto-check-updates"),
            Some(t(lang, "config.about.auto-check-updates-hint")),
            &mut auto_check,
        ) {
            draft.auto_check_updates = auto_check;
            ctx.save_settings(json!({ "system": { "autoCheckUpdates": auto_check } }));
            card.feedback.ok(pick(
                lang,
                "自动检查更新设置已保存。",
                "Automatic update checks saved.",
            ));
        }
        padded(ui, |ui| {
            ui.add_space(4.0);
            widgets::section_note(
                ui,
                palette,
                pick(
                    lang,
                    "关闭自动检查时不会创建定时器；手动检查每次只发起一次请求。",
                    "With automatic checks off no timer exists; a manual check makes exactly one request.",
                ),
            );
            ui.add_space(6.0);
        });
    });
}

fn queue_update(
    ctx: &mut PageCtx,
    pending: &mut Vec<PendingRequest>,
    card: &mut UpdateCard,
    op: Op,
    method: &str,
) {
    card.next_poll = Some(Instant::now());
    request(ctx, pending, op, method, json!({}));
}

fn update_primary_action(status: Option<&UpdateStatus>) -> UpdateAction {
    let Some(status) = status else {
        return UpdateAction::Check;
    };
    if status.needs_download_page() {
        UpdateAction::OpenPage
    } else if status.status == "available" {
        UpdateAction::Download
    } else if status.status == "downloaded" {
        UpdateAction::Install
    } else {
        UpdateAction::Check
    }
}

fn update_primary_label(
    lang: Language,
    action: UpdateAction,
    status: Option<&UpdateStatus>,
) -> &'static str {
    if let Some(status) = status {
        match status.status.as_str() {
            "checking" => return pick(lang, "正在检查…", "Checking…"),
            "downloading" => return pick(lang, "正在下载…", "Downloading…"),
            "installing" => return pick(lang, "正在安装…", "Installing…"),
            _ => {}
        }
    }
    match action {
        UpdateAction::Check => t(lang, "config.about.check-update"),
        UpdateAction::Download => t(lang, "config.about.download-update"),
        UpdateAction::Install => t(lang, "config.about.install-update"),
        UpdateAction::OpenPage => t(lang, "config.about.open-download-page"),
    }
}

fn update_status_text(lang: Language, status: Option<&UpdateStatus>) -> String {
    let Some(status) = status else {
        return pick(
            lang,
            "尚未读取更新状态",
            "Update status has not been read yet",
        )
        .to_owned();
    };
    match status.status.as_str() {
        "idle" => {
            if status.last_checked_at.is_empty() {
                t(lang, "config.about.update-idle").to_owned()
            } else {
                t(lang, "config.about.update-idle-current").to_owned()
            }
        }
        "checking" => t(lang, "config.about.update-checking").to_owned(),
        "available" => {
            t(lang, "config.about.update-available").replace("{version}", &status.version)
        }
        "downloading" => t(lang, "config.about.update-downloading")
            .replace("{percent}", &format!("{:.0}", status.percent)),
        "downloaded" => t(lang, "config.about.update-downloaded").replace(
            "{version}",
            if status.version.is_empty() {
                "?"
            } else {
                &status.version
            },
        ),
        "installing" => t(lang, "config.about.update-installing").to_owned(),
        "error" => status
            .error
            .as_ref()
            .map(|error| error.message.clone())
            .filter(|message| !message.trim().is_empty())
            .unwrap_or_else(|| t(lang, "config.about.update-failed").to_owned()),
        "not-configured" => pick(
            lang,
            "此版本未接入更新服务",
            "The updater is not wired in this build",
        )
        .to_owned(),
        _ => t(lang, "config.about.update-unknown").to_owned(),
    }
}

fn install_type_label(lang: Language, value: &str) -> &'static str {
    match value {
        "nsis" => t(lang, "config.about.install-nsis"),
        "portable" => t(lang, "config.about.install-portable"),
        "unpacked" => t(lang, "config.about.install-unpacked"),
        "development" => t(lang, "config.about.install-development"),
        _ => "—",
    }
}

fn short_date(value: &str) -> String {
    value.chars().take(10).collect()
}

fn truncated(text: &str, limit: usize) -> String {
    let total = text.chars().count();
    let mut out: String = text.chars().take(limit).collect();
    if total > limit {
        out.push('…');
    }
    out
}

fn progress_bar(ui: &mut Ui, palette: &Palette, percent: f32) {
    let width = (ui.available_width() - 36.0).clamp(120.0, 620.0);
    let (rect, _) = ui.allocate_exact_size(Vec2::new(width, 8.0), Sense::hover());
    ui.painter()
        .rect_filled(rect, CornerRadius::same(4), palette.line);
    let ratio = (percent / 100.0).clamp(0.0, 1.0);
    let fill = egui::Rect::from_min_size(rect.min, Vec2::new(rect.width() * ratio, rect.height()));
    ui.painter()
        .rect_filled(fill, CornerRadius::same(4), palette.primary);
}

// ---------------------------------------------------------------------------
// Translation proxy
// ---------------------------------------------------------------------------

fn proxy_section(
    ui: &mut Ui,
    palette: &Palette,
    draft: &mut SystemDraft,
    card: &mut ProxyCard,
    ctx: &mut PageCtx,
) {
    let lang = ctx.lang;
    widgets::section_title(ui, palette, t(lang, "config.settings-system.proxy-section"));
    widgets::form_card(ui, palette, |ui| {
        if switch_row(
            ui,
            palette,
            t(lang, "config.settings-system.proxy-auto-start"),
            None,
            &mut draft.proxy_auto_start,
        ) {
            save_proxy(draft, ctx);
            card.feedback
                .ok(t(lang, "config.settings-system.proxy-updated"));
        }
        widgets::form_row(
            ui,
            palette,
            t(lang, "config.settings-system.proxy-port"),
            Some(t(lang, "config.settings-system.proxy-port-hint")),
            |ui| {
                let response = path_input(ui, palette, &mut draft.proxy_port, "8080", 110.0);
                if response.lost_focus() {
                    save_proxy(draft, ctx);
                    card.feedback
                        .ok(t(lang, "config.settings-system.proxy-updated"));
                }
            },
        );
        widgets::form_row(
            ui,
            palette,
            t(lang, "config.settings-system.proxy-host"),
            Some(t(lang, "config.settings-system.proxy-host-hint")),
            |ui| {
                let loopback = "127.0.0.1";
                let lan = "0.0.0.0";
                let current = if draft.proxy_host == lan {
                    lan
                } else {
                    loopback
                };
                if let Some(index) = widgets::select_box(
                    ui,
                    palette,
                    160.0,
                    current,
                    &[loopback, lan],
                    "system-proxy-host",
                ) {
                    draft.proxy_host = if index == 1 { lan } else { loopback }.to_owned();
                    save_proxy(draft, ctx);
                    card.feedback
                        .ok(t(lang, "config.settings-system.proxy-updated"));
                }
            },
        );
        widgets::form_row(
            ui,
            palette,
            t(lang, "config.settings-system.proxy-api-base"),
            Some(t(lang, "config.settings-system.proxy-api-base-hint")),
            |ui| {
                let response = path_input(
                    ui,
                    palette,
                    &mut draft.proxy_api_base,
                    "https://index-translate.bilibili.com/v1",
                    320.0,
                );
                if response.lost_focus() {
                    save_proxy(draft, ctx);
                    card.feedback
                        .ok(t(lang, "config.settings-system.proxy-updated"));
                }
            },
        );
        padded(ui, |ui| {
            ui.add_space(4.0);
            widgets::section_note(
                ui,
                palette,
                pick(
                    lang,
                    "端口与监听地址在下次启动代理时生效；上游地址按请求读取。",
                    "Port and listen address apply on the next proxy start; the upstream address is read per request.",
                ),
            );
            ui.add_space(6.0);
            if !card.feedback.is_empty() {
                show_feedback(ui, palette, &card.feedback);
                ui.add_space(4.0);
            }
        });
    });
}

fn save_proxy(draft: &mut SystemDraft, ctx: &mut PageCtx) {
    let port = draft
        .proxy_port
        .trim()
        .parse::<u32>()
        .unwrap_or(8080)
        .clamp(1, 65_535);
    draft.proxy_port = port.to_string();
    ctx.save_settings(json!({
        "proxy": {
            "autoStart": draft.proxy_auto_start,
            "port": port,
            "host": draft.proxy_host,
            "apiBase": draft.proxy_api_base.trim(),
        }
    }));
}

// ---------------------------------------------------------------------------
// Startup and tray
// ---------------------------------------------------------------------------

fn startup_section(
    ui: &mut Ui,
    palette: &Palette,
    draft: &mut SystemDraft,
    card: &mut StartupCard,
    ctx: &mut PageCtx,
) {
    let lang = ctx.lang;
    widgets::section_title(ui, palette, t(lang, "config.general.startup-section"));
    widgets::form_card(ui, palette, |ui| {
        let mut changed = false;
        if switch_row(
            ui,
            palette,
            t(lang, "config.settings-system.auto-start"),
            None,
            &mut draft.auto_start,
        ) {
            ctx.save_settings(json!({ "system": { "autoStart": draft.auto_start } }));
            changed = true;
        }
        if switch_row(
            ui,
            palette,
            t(lang, "config.settings-system.enable-tray"),
            None,
            &mut draft.enable_tray,
        ) {
            ctx.save_settings(json!({ "system": { "enableTray": draft.enable_tray } }));
            changed = true;
        }
        if switch_row(
            ui,
            palette,
            t(lang, "config.settings-system.run-log"),
            None,
            &mut draft.run_log,
        ) {
            ctx.save_settings(json!({ "system": { "runLog": draft.run_log } }));
            changed = true;
        }
        if switch_row(
            ui,
            palette,
            t(lang, "config.settings-system.game-mode"),
            Some(t(lang, "config.settings-system.game-mode-hint")),
            &mut draft.game_mode,
        ) {
            ctx.save_settings(json!({ "system": { "gameMode": draft.game_mode } }));
            changed = true;
        }
        if changed {
            card.feedback.ok(pick(
                lang,
                "启动与托盘设置已即时保存。",
                "Startup and tray settings were saved immediately.",
            ));
        }
        padded(ui, |ui| {
            ui.add_space(4.0);
            if card.feedback.is_empty() {
                widgets::section_note(
                    ui,
                    palette,
                    pick(
                        lang,
                        "所有开关即时保存到 config.json；开机启动与托盘由主进程应用。",
                        "Every switch saves to config.json immediately; the main process applies login start and the tray.",
                    ),
                );
            } else {
                show_feedback(ui, palette, &card.feedback);
            }
            ui.add_space(6.0);
        });
    });
}

// ---------------------------------------------------------------------------
// Native entry rollback
// ---------------------------------------------------------------------------

fn entry_section(
    ui: &mut Ui,
    palette: &Palette,
    draft: &mut SystemDraft,
    card: &mut EntryCard,
    pending: &mut Vec<PendingRequest>,
    ctx: &mut PageCtx,
) {
    let lang = ctx.lang;
    widgets::section_title(ui, palette, pick(lang, "主窗口入口", "Main window entry"));
    widgets::form_card(ui, palette, |ui| {
        widgets::form_row(
            ui,
            palette,
            pick(lang, "当前入口", "Current entry"),
            None,
            |ui| {
                let (text, tone) = if card.info.is_some() {
                    (
                        pick(lang, "原生窗口", "Native window").to_owned(),
                        widgets::PillTone::Ok,
                    )
                } else if card.probed && !has_op(pending, Op::AppInfo) {
                    (
                        pick(lang, "未连接", "Not connected").to_owned(),
                        widgets::PillTone::Danger,
                    )
                } else {
                    (
                        pick(lang, "探测中…", "Probing…").to_owned(),
                        widgets::PillTone::Neutral,
                    )
                };
                let _ = widgets::pill(ui, palette, &text, tone);
                if action_button(
                    ui,
                    palette,
                    pick(lang, "重新检测", "Re-check"),
                    ButtonKind::Subtle,
                    !has_op(pending, Op::AppInfo),
                ) {
                    card.probed = true;
                    card.feedback.clear();
                    request(ctx, pending, Op::AppInfo, "app.info", json!({}));
                }
            },
        );
        if let Some(info) = &card.info {
            padded(ui, |ui| {
                let mut line = format!(
                    "v{} · {} · {}",
                    info.version,
                    install_type_label(lang, &info.install_type),
                    info.platform
                );
                if !info.data_directory.is_empty() {
                    line.push_str(" · ");
                    line.push_str(&info.data_directory);
                }
                widgets::section_note(ui, palette, &line);
                ui.add_space(2.0);
            });
        }
        if switch_row(
            ui,
            palette,
            pick(lang, "原生主窗口", "Native main window"),
            Some(pick(
                lang,
                "关闭后，下次启动回退到 WebView 主窗口；保存后需要重启 Highlighter 生效。",
                "When off, the next launch falls back to the WebView main window; restart Highlighter for the change to take effect.",
            )),
            &mut draft.native_gui_main,
        ) {
            ctx.save_settings(json!({ "system": { "nativeGuiMain": draft.native_gui_main } }));
            card.feedback.ok(pick(
                lang,
                "入口设置已保存，需要重启 Highlighter 生效。",
                "Entry setting saved; restart Highlighter for it to take effect.",
            ));
        }
        if !draft.native_gui_main {
            padded(ui, |ui| {
                ui.add_space(6.0);
                note_box(
                    ui,
                    palette,
                    pick(
                        lang,
                        "已关闭原生主窗口：重启后将使用 WebView 主窗口。",
                        "The native main window is off: after a restart the WebView main window is used.",
                    ),
                    NoteTone::Warn,
                );
                ui.add_space(4.0);
            });
        }
        padded(ui, |ui| {
            ui.add_space(4.0);
            if card.feedback.is_empty() {
                widgets::section_note(
                    ui,
                    palette,
                    pick(
                        lang,
                        "关闭后仍可通过 HIGHLIGHTER_GUI_MAIN=0 或设置回退，无需重装。",
                        "Turning this off (or setting HIGHLIGHTER_GUI_MAIN=0) rolls back without reinstalling.",
                    ),
                );
            } else {
                show_feedback(ui, palette, &card.feedback);
            }
            ui.add_space(6.0);
        });
    });
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

fn diagnostics_section(
    ui: &mut Ui,
    palette: &Palette,
    facts: PageFacts<'_>,
    card: &mut DiagnosticsCard,
    pending: &mut Vec<PendingRequest>,
    ctx: &mut PageCtx,
) {
    let lang = ctx.lang;
    widgets::section_title(
        ui,
        palette,
        t(lang, "config.settings-system.diagnostics-section"),
    );
    let version = facts
        .app
        .map(|app| app.version.as_str())
        .filter(|value| !value.is_empty())
        .unwrap_or("—");
    let platform = facts
        .app
        .map(|app| app.platform.as_str())
        .filter(|value| !value.is_empty())
        .unwrap_or("—");
    let install = facts
        .app
        .map(|app| install_type_label(lang, &app.install_type))
        .unwrap_or("—");
    let root = facts
        .root
        .map(|root| root.path.as_str())
        .or_else(|| {
            facts
                .app
                .map(|app| app.data_directory.as_str())
                .filter(|value| !value.is_empty())
        })
        .unwrap_or("");
    widgets::form_card(ui, palette, |ui| {
        diagnostics_row(ui, palette, pick(lang, "版本", "Version"), version);
        diagnostics_row(ui, palette, pick(lang, "平台", "Platform"), platform);
        diagnostics_row(ui, palette, pick(lang, "运行方式", "Install type"), install);
        diagnostics_row(
            ui,
            palette,
            t(lang, "config.settings-system.data-root"),
            if root.is_empty() {
                pick(lang, "未连接主进程", "Main process not connected")
            } else {
                root
            },
        );
        padded(ui, |ui| {
            ui.add_space(10.0);
            widgets::action_row(ui, |ui| {
                let busy = has_any(pending, &[Op::OpenData, Op::OpenLogs]);
                if action_button(
                    ui,
                    palette,
                    pick(lang, "打开数据目录", "Open data folder"),
                    ButtonKind::Default,
                    !busy,
                ) {
                    card.feedback.clear();
                    request(
                        ctx,
                        pending,
                        Op::OpenData,
                        "app.open-data-directory",
                        json!({}),
                    );
                }
                if action_button(
                    ui,
                    palette,
                    pick(lang, "打开日志目录", "Open log folder"),
                    ButtonKind::Default,
                    !busy,
                ) {
                    card.feedback.clear();
                    request(
                        ctx,
                        pending,
                        Op::OpenLogs,
                        "app.open-log-directory",
                        json!({}),
                    );
                }
                if action_button(
                    ui,
                    palette,
                    pick(lang, "复制环境信息", "Copy environment info"),
                    ButtonKind::Subtle,
                    true,
                ) {
                    let mut lines = vec![format!(
                        "Highlighter {}",
                        if version == "—" { "?" } else { version }
                    )];
                    lines.push(format!("platform: {platform}"));
                    lines.push(format!(
                        "install: {}",
                        facts
                            .app
                            .map(|app| app.install_type.as_str())
                            .filter(|value| !value.is_empty())
                            .unwrap_or("unknown")
                    ));
                    lines.push(format!(
                        "data root: {}",
                        if root.is_empty() { "unknown" } else { root }
                    ));
                    ui.ctx().copy_text(lines.join("\n"));
                    card.feedback.ok(pick(
                        lang,
                        "环境信息已复制到剪贴板。",
                        "Environment info copied to the clipboard.",
                    ));
                }
            });
            ui.add_space(8.0);
            if card.feedback.is_empty() {
                widgets::section_note(
                    ui,
                    palette,
                    pick(
                        lang,
                        "诊断只读取本机版本、运行方式与目录；日志目录由主进程创建后打开。",
                        "Diagnostics read only the local version, install type and folders; the main process creates and opens the log folder.",
                    ),
                );
            } else {
                show_feedback(ui, palette, &card.feedback);
            }
            ui.add_space(6.0);
        });
    });
}

fn diagnostics_row(ui: &mut Ui, palette: &Palette, label: &str, value: &str) {
    widgets::form_row(ui, palette, label, None, |ui| {
        let response = ui.add(
            Label::new(RichText::new(value).size(12.5).color(if value == "—" {
                palette.muted
            } else {
                palette.ink_2
            }))
            .truncate(),
        );
        if value != "—" {
            response.on_hover_text(value);
        }
    });
}

// ---------------------------------------------------------------------------
// Reset
// ---------------------------------------------------------------------------

fn reset_section(
    ui: &mut Ui,
    palette: &Palette,
    card: &mut ResetCard,
    pending: &mut Vec<PendingRequest>,
    ctx: &mut PageCtx,
) {
    let lang = ctx.lang;
    widgets::section_title(
        ui,
        palette,
        t(lang, "config.settings-system.danger-section"),
    );
    widgets::form_card(ui, palette, |ui| {
        widgets::form_row(
            ui,
            palette,
            t(lang, "config.settings-system.reset"),
            Some(t(lang, "config.settings-system.reset-hint")),
            |ui| {
                if action_button(
                    ui,
                    palette,
                    t(lang, "config.settings-system.reset"),
                    ButtonKind::Danger,
                    !has_op(pending, Op::Reset),
                ) {
                    card.confirm = true;
                    card.feedback.clear();
                }
            },
        );
        if card.confirm {
            padded(ui, |ui| {
                ui.add_space(8.0);
                note_box(
                    ui,
                    palette,
                    t(lang, "config.settings-system.confirm-reset"),
                    NoteTone::Warn,
                );
                ui.add_space(6.0);
                widgets::action_row(ui, |ui| {
                    if action_button(
                        ui,
                        palette,
                        pick(lang, "确认重置", "Reset now"),
                        ButtonKind::Danger,
                        !has_op(pending, Op::Reset),
                    ) {
                        card.confirm = false;
                        request(ctx, pending, Op::Reset, "settings.reset", json!({}));
                    }
                    if action_button(
                        ui,
                        palette,
                        pick(lang, "取消", "Cancel"),
                        ButtonKind::Subtle,
                        true,
                    ) {
                        card.confirm = false;
                    }
                });
                ui.add_space(4.0);
            });
        }
        padded(ui, |ui| {
            ui.add_space(4.0);
            if card.feedback.is_empty() {
                widgets::section_note(
                    ui,
                    palette,
                    pick(
                        lang,
                        "重置会覆盖所有设置，且不可撤销；需要先点击按钮再二次确认。",
                        "Resetting overwrites every setting and cannot be undone; it needs a first click and a second confirmation.",
                    ),
                );
            } else {
                show_feedback(ui, palette, &card.feedback);
            }
            ui.add_space(6.0);
        });
    });
}

// ---------------------------------------------------------------------------
// Shared widgets and helpers
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum NoteTone {
    Info,
    Warn,
    Danger,
}

fn note_box(ui: &mut Ui, palette: &Palette, text: &str, tone: NoteTone) {
    let (foreground, fill) = match tone {
        NoteTone::Info => (palette.primary_text, palette.primary_soft),
        NoteTone::Warn => (palette.warn, blend(palette.warn, palette.surface, 0.16)),
        NoteTone::Danger => (palette.danger, blend(palette.danger, palette.surface, 0.12)),
    };
    Frame::new()
        .fill(fill)
        .stroke(Stroke::new(
            1.0_f32,
            blend(foreground, palette.surface, 0.65),
        ))
        .corner_radius(CornerRadius::same(palette.radius_sm))
        .inner_margin(Margin::symmetric(12, 8))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.add(
                Label::new(RichText::new(text).size(12.5).color(foreground))
                    .wrap_mode(TextWrapMode::Wrap),
            );
        });
}

fn show_feedback(ui: &mut Ui, palette: &Palette, feedback: &Feedback) {
    if let Some(error) = &feedback.error {
        note_box(ui, palette, error, NoteTone::Danger);
    } else if let Some(info) = &feedback.info {
        note_box(ui, palette, info, NoteTone::Info);
    }
}

fn key_value(ui: &mut Ui, palette: &Palette, label: &str, value: &str) {
    ui.horizontal(|ui| {
        ui.add_sized(
            Vec2::new(150.0, 20.0),
            Label::new(RichText::new(label).size(12.5).color(palette.muted)).truncate(),
        );
        let response =
            ui.add(Label::new(RichText::new(value).size(12.5).color(palette.ink)).truncate());
        if !value.is_empty() {
            response.on_hover_text(value);
        }
    });
}

fn padded(ui: &mut Ui, add: impl FnOnce(&mut Ui)) {
    ui.horizontal(|ui| {
        ui.add_space(18.0);
        let width = (ui.available_width() - 18.0).max(0.0);
        ui.vertical(|ui| {
            ui.set_width(width);
            add(ui);
        });
    });
}

fn action_button(
    ui: &mut Ui,
    palette: &Palette,
    label: &str,
    kind: ButtonKind,
    enabled: bool,
) -> bool {
    let mut clicked = false;
    ui.add_enabled_ui(enabled, |ui| {
        clicked = widgets::button(ui, palette, label, kind).clicked();
    });
    clicked
}

fn switch_row(
    ui: &mut Ui,
    palette: &Palette,
    label: &str,
    hint: Option<&str>,
    value: &mut bool,
) -> bool {
    let mut clicked = false;
    widgets::form_row(ui, palette, label, hint, |ui| {
        let response = widgets::switch(ui, palette, value);
        let enabled = ui.is_enabled();
        let selected = *value;
        response.widget_info(|| {
            egui::WidgetInfo::selected(egui::WidgetType::Checkbox, enabled, selected, label)
        });
        clicked = response.clicked();
        if !clicked && response.has_focus() && ui.input(|input| input.key_pressed(egui::Key::Space))
        {
            *value = !*value;
            clicked = true;
        }
    });
    clicked
}

fn path_input(
    ui: &mut Ui,
    palette: &Palette,
    value: &mut String,
    hint: &str,
    width: f32,
) -> Response {
    Frame::new()
        .fill(palette.surface_3)
        .stroke(Stroke::new(1.0_f32, palette.line_2))
        .corner_radius(CornerRadius::same(palette.radius_sm))
        .inner_margin(Margin::symmetric(9, 4))
        .show(ui, |ui| {
            ui.add_sized(
                Vec2::new(width, 22.0),
                TextEdit::singleline(value)
                    .frame(false)
                    .hint_text(RichText::new(hint).size(12.5).color(palette.faint))
                    .text_color(palette.ink)
                    .font(FontId::new(13.0, FontFamily::Proportional))
                    .vertical_align(Align::Center),
            )
        })
        .inner
}

fn text_of(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

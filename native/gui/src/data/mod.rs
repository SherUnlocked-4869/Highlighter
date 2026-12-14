//! Read-only view of the Highlighter data root.
//!
//! The Electron main process remains the writer in this milestone. The GUI
//! loads the same files it would receive over IPC, with the same layout:
//! `config/config.json`, `config/history.json`, `usage/usage.db` and
//! `clipboard/clipboard.sqlite3`. Missing or partially written files never stop
//! the window: the loader records a warning and falls back to defaults.

pub mod clipboard;
pub mod history;
pub mod settings;
pub mod usage;

use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, OpenFlags};

use crate::cli::Options;
use crate::data::clipboard::{ClipboardEntry, ClipboardStats};
use crate::data::history::HistoryEntry;
use crate::data::settings::Settings;
use crate::data::usage::UsageSummary;

/// Opens a SQLite database read-only.
///
/// WAL databases cannot always take the read-only flag: SQLite may need to
/// attach the shared-memory file. The fallback opens without `CREATE` and sets
/// `query_only`, so the GUI can never write user data even then.
pub(crate) fn open_read_only(path: &Path) -> Result<Connection, String> {
    let read_only_flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let read_only_error = match Connection::open_with_flags(path, read_only_flags) {
        Ok(connection) if readable(&connection) => return prepare_read_only(connection),
        Ok(_) => "只读连接无法读取数据库".to_owned(),
        Err(error) => error.to_string(),
    };
    let read_write_flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let connection = Connection::open_with_flags(path, read_write_flags).map_err(|error| {
        format!(
            "无法打开 {}：只读打开失败（{read_only_error}），普通打开也失败（{error}）",
            path.display()
        )
    })?;
    if !readable(&connection) {
        return Err(format!(
            "无法读取 {}：数据库不可读（只读打开失败：{read_only_error}）",
            path.display()
        ));
    }
    prepare_read_only(connection)
}

fn readable(connection: &Connection) -> bool {
    connection
        .query_row("SELECT count(*) FROM sqlite_master", [], |row| {
            row.get::<_, i64>(0)
        })
        .is_ok()
}

fn prepare_read_only(connection: Connection) -> Result<Connection, String> {
    connection
        .busy_timeout(Duration::from_millis(500))
        .map_err(|error| error.to_string())?;
    connection
        .execute_batch("PRAGMA query_only=ON")
        .map_err(|error| format!("无法把数据库连接设置为只读：{error}"))?;
    Ok(connection)
}

pub const SHORTCUT_NAMES: &[&str] = &[
    "screenshot",
    "screenshotDelay",
    "screenshotFixed",
    "screenshotOcr",
    "screenshotTable",
    "screenshotQr",
    "screenshotOcrTranslate",
    "screenshotCopy",
    "screenshotLong",
    "screenshotFullScreen",
    "screenshotFocusedWindow",
    "chat",
    "chatSelectText",
    "explainClipboard",
    "translation",
    "translationSelectText",
    "videoRecord",
    "openRecording",
    "recordRegion",
    "recordFullscreen",
    "recordPauseResume",
    "recordFinish",
    "localSearch",
    "openClipboardHistory",
    "fixedContent",
    "fullScreenDraw",
    "toggleFixedContentVisibility",
    "openImageSaveFolder",
    "openCaptureHistory",
    "screenshotQuickSave",
    "screenshotSaveAs",
    "togglePinClickThrough",
    "toggleTranslationProxy",
];

#[derive(Clone, Debug)]
pub struct Workspace {
    pub data_root: Option<PathBuf>,
    pub settings_path: Option<PathBuf>,
    pub settings: Settings,
    pub history: Vec<HistoryEntry>,
    pub usage: UsageSummary,
    pub clipboard: Vec<ClipboardEntry>,
    pub clipboard_stats: ClipboardStats,
    pub warnings: Vec<String>,
    pub demo: bool,
    pub readonly: bool,
}

impl Workspace {
    pub fn load(options: &Options) -> Self {
        if options.demo {
            return Self::demo();
        }
        match discover_root(options) {
            Some(root) => Self::load_root(&root, options),
            None => {
                let mut workspace = Self::load_root(Path::new(""), options);
                workspace.warnings.push(
                    "未找到 Highlighter 数据目录，已使用默认设置与演示数据。可使用 --data-root 指定。"
                        .to_owned(),
                );
                workspace.history = history::demo_entries();
                workspace.usage = usage::demo_summary();
                workspace.clipboard = clipboard::demo_entries();
                workspace
            }
        }
    }

    pub fn load_root(root: &Path, options: &Options) -> Self {
        let mut warnings = Vec::new();
        let settings_path = find_settings_path(root);
        let (settings, settings_warning) = match settings_path.as_deref() {
            Some(path) => match settings::load(path) {
                Ok(settings) => (settings, None),
                Err(error) => (Settings::default(), Some(format!("读取设置失败：{error}"))),
            },
            None => (Settings::default(), None),
        };
        if let Some(warning) = settings_warning {
            warnings.push(warning);
        }

        let history = match history::load(root) {
            Ok(entries) => entries,
            Err(error) => {
                warnings.push(format!("读取截图历史失败：{error}"));
                Vec::new()
            }
        };

        let usage = match usage::load(root) {
            Ok(summary) => summary,
            Err(error) => {
                warnings.push(format!("读取用量数据库失败：{error}"));
                UsageSummary::unavailable()
            }
        };

        let (clipboard, clipboard_stats) = match clipboard::load(root) {
            Ok(entries) => (entries, clipboard::stats(root)),
            Err(error) => {
                warnings.push(format!("读取剪贴板数据库失败：{error}"));
                (Vec::new(), ClipboardStats::default())
            }
        };

        let data_root = (!root.as_os_str().is_empty()).then(|| root.to_path_buf());
        Self {
            data_root,
            settings_path,
            settings,
            history,
            usage,
            clipboard,
            clipboard_stats,
            warnings,
            demo: false,
            readonly: options.readonly || true,
        }
    }

    pub fn demo() -> Self {
        let settings = Settings::demo();
        let history = history::demo_entries();
        let usage = usage::demo_summary();
        let clipboard = clipboard::demo_entries();
        Self {
            data_root: None,
            settings_path: None,
            settings,
            history,
            usage,
            clipboard,
            clipboard_stats: ClipboardStats::default(),
            warnings: vec!["演示数据：未读取任何用户数据".to_owned()],
            demo: true,
            readonly: true,
        }
    }

    pub fn shortcut(&self, name: &str) -> &str {
        self.settings
            .shortcuts
            .get(name)
            .map(String::as_str)
            .unwrap_or("")
    }

    pub fn configured_shortcuts(&self) -> usize {
        self.settings
            .shortcuts
            .iter()
            .filter(|(name, value)| {
                SHORTCUT_NAMES.contains(&name.as_str()) && !value.trim().is_empty()
            })
            .count()
    }

    pub fn total_shortcuts(&self) -> usize {
        SHORTCUT_NAMES.len()
    }

    pub fn chat_model_label(&self) -> Option<String> {
        let assignment = self
            .settings
            .ai
            .assignments
            .iter()
            .find(|item| item.feature == "chat")?;
        let provider = self
            .settings
            .providers
            .iter()
            .find(|provider| provider.id == assignment.provider_id)?;
        Some(format!("{} · {}", provider.name, assignment.model))
    }

    pub fn ocr_label(&self) -> &'static str {
        match self.settings.ocr.model_profile.as_str() {
            "ppocr-v4-ch" => "PaddleOCR v4 中文",
            "ppocr-v4-en" => "PaddleOCR v4 English",
            "ppocr-v5-ch" => "PaddleOCR v5 中文",
            "" => "PaddleOCR",
            _ => "PaddleOCR v4 中文",
        }
    }

    pub fn search_ready(&self) -> bool {
        self.settings.search.use_bundled_everything
    }
}

pub fn discover_root(options: &Options) -> Option<PathBuf> {
    if let Some(root) = &options.data_root {
        return Some(root.clone());
    }
    if let Some(root) = std::env::var_os("HIGHLIGHTER_DATA_ROOT") {
        let root = PathBuf::from(root);
        if root.is_dir() {
            return Some(root);
        }
    }
    let appdata = std::env::var_os("APPDATA")?;
    let appdata = PathBuf::from(appdata);
    for folder in ["highlighter-snowshot", "Highlighter", "highlighter"] {
        let base = appdata.join(folder);
        let locator = base.join("Highlighter.location.json");
        if let Ok(text) = std::fs::read_to_string(&locator) {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) {
                if let Some(root) = value.get("dataRoot").and_then(|value| value.as_str()) {
                    let root = PathBuf::from(root);
                    if root.is_dir() {
                        return Some(root);
                    }
                }
            }
        }
        if find_settings_path(&base).is_some() {
            return Some(base);
        }
    }
    None
}

pub fn find_settings_path(root: &Path) -> Option<PathBuf> {
    if root.as_os_str().is_empty() {
        return None;
    }
    let managed = root.join("config").join("config.json");
    if managed.is_file() {
        return Some(managed);
    }
    let legacy = root.join("config.json");
    legacy.is_file().then_some(legacy)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn demo_workspace_has_the_webview_inventory() {
        let workspace = Workspace::demo();
        assert_eq!(workspace.total_shortcuts(), 33);
        assert!(workspace.configured_shortcuts() >= 4);
        assert!(!workspace.history.is_empty());
        assert!(!workspace.usage.models.is_empty());
        assert!(workspace.readonly);
    }

    #[test]
    fn missing_root_does_not_panic() {
        let workspace = Workspace::load_root(
            Path::new("Z:/definitely/missing/highlighter"),
            &Options::default(),
        );
        assert!(workspace.data_root.is_some());
        assert!(workspace.history.is_empty());
    }
}

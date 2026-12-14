//! Clipboard history records.
//!
//! `clipboard/clipboard.sqlite3` is owned by the native clipboard sidecar. The
//! GUI only ever opens it read-only: `items` joins `payloads`, and the stable
//! presentation model below hides the schema from the pages. A missing database
//! is normal (the feature may be off); an existing but unreadable database is
//! returned as an error so `Workspace` can surface a warning.

use std::fs;
use std::path::{Path, PathBuf};

use chrono::{DateTime, Local, Utc};
use rusqlite::{params, Connection};

use crate::data::open_read_only;

/// The source sidecar caps ordinary records at 5000; this bound only protects
/// the presentation layer from an externally grown database.
const MAX_TEXT_PREVIEW_CHARS: usize = 500;
const MAX_FILE_PATHS: usize = 256;
const MAX_PAYLOAD_ID_BYTES: usize = 128;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClipboardKind {
    Text,
    Link,
    Image,
    Files,
}

impl ClipboardKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::Text => "文本",
            Self::Link => "链接",
            Self::Image => "图片",
            Self::Files => "文件",
        }
    }

    /// Maps the sidecar's stored kind. Unknown values are skipped rather than
    /// guessed, so a newer schema cannot silently render a record as text.
    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "text" => Some(Self::Text),
            "url" => Some(Self::Link),
            "image" => Some(Self::Image),
            "files" => Some(Self::Files),
            _ => None,
        }
    }
}

#[derive(Clone, Debug)]
pub struct ClipboardEntry {
    pub id: String,
    pub kind: ClipboardKind,
    /// Display preview stored by the sidecar (500 characters for text, the
    /// first path for a file copy, empty for images).
    pub text: String,
    /// Full normalized path list for `kind == Files`; empty otherwise.
    pub files: Vec<String>,
    /// Unix epoch milliseconds, as stored by the native sidecar.
    pub created_at: i64,
    pub pinned: bool,
    /// Application name captured with the copy.
    pub app: String,
    /// Absolute thumbnail path for image records when the cached PNG exists.
    pub thumbnail: Option<String>,
    pub payload_bytes: u64,
}

impl ClipboardEntry {
    /// Safe conversion for display code: corrupt or out-of-range timestamps
    /// return `None` instead of panicking.
    pub fn created_local(&self) -> Option<DateTime<Local>> {
        if self.created_at <= 0 {
            return None;
        }
        DateTime::<Utc>::from_timestamp_millis(self.created_at)
            .map(|time| time.with_timezone(&Local))
    }
}

/// Capacity snapshot for the clipboard settings page. These mirror the native
/// sidecar's `status` counters (`itemCount`, `pinnedCount`, `payloadBytes`, ...)
/// and are derived directly from the database plus the clipboard directory.
#[derive(Clone, Debug, Default)]
pub struct ClipboardStats {
    pub available: bool,
    pub ordinary: u64,
    pub pinned: u64,
    pub payload_bytes: u64,
    pub thumbnail_bytes: u64,
    pub disk_bytes: u64,
}

impl ClipboardStats {
    pub fn total(&self) -> u64 {
        self.ordinary.saturating_add(self.pinned)
    }
}

/// One page of clipboard history. The native sidecar pages by a composite
/// `(is_pinned, pinned_order, sort_at, id)` cursor; offset paging is enough for
/// the first native settings window and keeps the read model simple.
#[derive(Clone, Debug, Default)]
pub struct ClipboardPage {
    pub entries: Vec<ClipboardEntry>,
    pub total: u64,
    pub offset: usize,
    pub limit: usize,
    pub has_more: bool,
}

/// Reads every record in display order (pinned first).
pub fn load(root: &Path) -> Result<Vec<ClipboardEntry>, String> {
    Ok(query(root, 0, None)?.entries)
}

/// Reads one offset/limit page in the order used by the clipboard panel:
/// pinned records first (`pinned_order` descending), then `sort_at` descending.
pub fn load_page(root: &Path, offset: usize, limit: usize) -> Result<ClipboardPage, String> {
    query(root, offset, Some(limit))
}

fn query(root: &Path, offset: usize, limit: Option<usize>) -> Result<ClipboardPage, String> {
    let path = database_path(root);
    let mut page = ClipboardPage {
        offset,
        limit: limit.unwrap_or(0),
        ..Default::default()
    };
    if !path.is_file() {
        return Ok(page);
    }
    let connection = open_read_only(&path)?;
    if !table_exists(&connection, "items")? {
        return Err("剪贴板数据库缺少 items 表".to_owned());
    }
    if !table_exists(&connection, "payloads")? {
        return Err("剪贴板数据库缺少 payloads 表".to_owned());
    }
    page.total = connection
        .query_row("SELECT COUNT(*) FROM items", [], |row| row.get::<_, i64>(0))
        .map_err(|error| error.to_string())?
        .max(0) as u64;

    let sql_limit = limit.map_or(-1, |value| i64::try_from(value).unwrap_or(i64::MAX));
    let sql_offset = i64::try_from(offset).unwrap_or(i64::MAX);
    let mut statement = connection
        .prepare(
            "SELECT i.id, i.kind, i.preview, i.source, \
                     COALESCE(CAST(i.created_at AS INTEGER), 0), \
                     COALESCE(CAST(i.is_pinned AS INTEGER), 0), \
                     p.id, COALESCE(CAST(p.byte_length AS INTEGER), 0), \
                     CASE WHEN i.kind = 'files' THEN p.text_body \
                          ELSE substr(p.text_body, 1, 500) END \
             FROM items i JOIN payloads p ON p.id = i.payload_id \
             ORDER BY i.is_pinned DESC, i.pinned_order DESC, i.sort_at DESC, i.id DESC \
             LIMIT ?1 OFFSET ?2",
        )
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map(params![sql_limit, sql_offset], |row| {
            let id = row.get::<_, String>(0)?;
            let kind = row.get::<_, String>(1)?;
            let preview = row.get::<_, String>(2)?;
            let app = row.get::<_, String>(3)?;
            let created_at = row.get::<_, i64>(4)?;
            let pinned = row.get::<_, i64>(5)? == 1;
            let payload_id = row.get::<_, String>(6)?;
            let payload_bytes = row.get::<_, i64>(7)?.max(0) as u64;
            let body = row.get::<_, Option<String>>(8)?;
            Ok((
                id,
                kind,
                preview,
                app,
                created_at,
                pinned,
                payload_id,
                payload_bytes,
                body,
            ))
        })
        .map_err(|error| error.to_string())?;

    let mut entries = Vec::new();
    for row in rows {
        let (id, kind, preview, app, created_at, pinned, payload_id, payload_bytes, body) =
            row.map_err(|error| error.to_string())?;
        let Some(kind) = ClipboardKind::from_db(&kind) else {
            continue;
        };
        let files = if kind == ClipboardKind::Files {
            body.as_deref()
                .unwrap_or_default()
                .lines()
                .filter(|line| !line.trim().is_empty())
                .take(MAX_FILE_PATHS)
                .map(str::to_owned)
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        let text = if !preview.is_empty() {
            preview
        } else if let Some(first) = files.first() {
            first.clone()
        } else {
            body.as_deref()
                .unwrap_or_default()
                .chars()
                .take(MAX_TEXT_PREVIEW_CHARS)
                .collect()
        };
        let thumbnail = if kind == ClipboardKind::Image && valid_payload_id(&payload_id) {
            let path = root
                .join("clipboard")
                .join("thumbnails")
                .join(format!("{payload_id}.png"));
            path.is_file().then(|| path.to_string_lossy().into_owned())
        } else {
            None
        };
        entries.push(ClipboardEntry {
            id,
            kind,
            text,
            files,
            created_at,
            pinned,
            app,
            thumbnail,
            payload_bytes,
        });
    }
    let seen = u64::try_from(offset)
        .unwrap_or(u64::MAX)
        .saturating_add(u64::try_from(entries.len()).unwrap_or(u64::MAX));
    page.has_more = seen < page.total;
    page.entries = entries;
    Ok(page)
}

/// Capacity numbers for the settings page. This never writes, and it still
/// reports on-disk bytes when the database itself cannot be read.
pub fn stats(root: &Path) -> ClipboardStats {
    let clipboard_root = root.join("clipboard");
    let mut stats = ClipboardStats {
        thumbnail_bytes: directory_bytes(&clipboard_root.join("thumbnails")),
        disk_bytes: directory_bytes(&clipboard_root)
            .saturating_add(directory_bytes(&clipboard_root.join("attachments")))
            .saturating_add(directory_bytes(&clipboard_root.join("thumbnails")))
            .saturating_add(directory_bytes(&clipboard_root.join("staging"))),
        ..Default::default()
    };
    let path = database_path(root);
    if !path.is_file() {
        return stats;
    }
    let Ok(connection) = open_read_only(&path) else {
        return stats;
    };
    let row = connection.query_row(
        "SELECT COUNT(*), COALESCE(CAST(SUM(is_pinned) AS INTEGER), 0), \
                (SELECT COALESCE(CAST(SUM(byte_length) AS INTEGER), 0) FROM payloads) \
         FROM items",
        [],
        |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
            ))
        },
    );
    let Ok((total, pinned, payload_bytes)) = row else {
        return stats;
    };
    let total = total.max(0) as u64;
    let pinned = pinned.max(0) as u64;
    stats.available = true;
    stats.pinned = pinned.min(total);
    stats.ordinary = total.saturating_sub(stats.pinned);
    stats.payload_bytes = payload_bytes.max(0) as u64;
    stats
}

fn database_path(root: &Path) -> PathBuf {
    root.join("clipboard").join("clipboard.sqlite3")
}

fn table_exists(connection: &Connection, name: &str) -> Result<bool, String> {
    connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
            [name],
            |row| row.get::<_, i64>(0),
        )
        .map(|exists| exists == 1)
        .map_err(|error| error.to_string())
}

/// Payload ids are content hashes (or v1 UUIDs). Reject separators so a
/// corrupted row cannot make the data layer point outside `thumbnails/`.
fn valid_payload_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_PAYLOAD_ID_BYTES
        && id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
}

fn directory_bytes(path: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(path) else {
        return 0;
    };
    entries
        .flatten()
        .filter_map(|entry| entry.metadata().ok())
        .filter(|metadata| metadata.is_file())
        .fold(0u64, |total, metadata| total.saturating_add(metadata.len()))
}

pub fn demo_entries() -> Vec<ClipboardEntry> {
    let samples = [
        (
            "设计需求：主窗口保持 224px 侧栏与 980px 内容列，只替换材质与配色。",
            ClipboardKind::Text,
            "Windows Terminal",
            true,
        ),
        (
            "https://github.com/Koimsurai/Arke",
            ClipboardKind::Link,
            "Microsoft Edge",
            false,
        ),
        (
            "Highlighter_2026-12-09_18-48-27-005.png",
            ClipboardKind::Image,
            "Highlighter",
            false,
        ),
        (
            "D:\\documet\\highlighter\\history\\Highlighter_2026-12-09_18-48-27-005.png",
            ClipboardKind::Files,
            "Explorer",
            false,
        ),
        (
            "cargo test --locked --manifest-path native/gui/Cargo.toml",
            ClipboardKind::Text,
            "PowerShell",
            false,
        ),
        (
            "The native window must keep the same information hierarchy.",
            ClipboardKind::Text,
            "Notepad",
            false,
        ),
        (
            "https://learn.microsoft.com/windows/apps/design/",
            ClipboardKind::Link,
            "Microsoft Edge",
            false,
        ),
        (
            "录屏导出完成后，控制栏会保留最近一次的项目入口。",
            ClipboardKind::Text,
            "Highlighter",
            false,
        ),
    ];
    samples
        .into_iter()
        .enumerate()
        .map(|(index, (text, kind, app, pinned))| {
            let payload_bytes = text.len() as u64;
            ClipboardEntry {
                id: format!("demo-{}", index + 1),
                kind,
                text: text.to_owned(),
                files: if kind == ClipboardKind::Files {
                    vec![text.to_owned()]
                } else {
                    Vec::new()
                },
                created_at: 1_796_813_307_005 - index as i64 * 3_600_000,
                pinned,
                app: app.to_owned(),
                thumbnail: if kind == ClipboardKind::Image {
                    Some(text.to_owned())
                } else {
                    None
                },
                payload_bytes,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn demo_clipboard_covers_every_kind() {
        let entries = demo_entries();
        assert_eq!(entries.len(), 8);
        assert!(entries
            .iter()
            .any(|entry| entry.kind == ClipboardKind::Image));
        assert!(entries
            .iter()
            .any(|entry| entry.kind == ClipboardKind::Files));
        assert!(entries.iter().any(|entry| entry.pinned));
        assert!(entries.iter().all(|entry| entry.created_local().is_some()));
    }

    #[test]
    fn unknown_kinds_and_unsafe_payload_ids_are_rejected() {
        assert_eq!(ClipboardKind::from_db("text"), Some(ClipboardKind::Text));
        assert_eq!(ClipboardKind::from_db("url"), Some(ClipboardKind::Link));
        assert_eq!(ClipboardKind::from_db("image"), Some(ClipboardKind::Image));
        assert_eq!(ClipboardKind::from_db("files"), Some(ClipboardKind::Files));
        assert_eq!(ClipboardKind::from_db("html"), None);
        assert!(!valid_payload_id("../../evil"));
        assert!(valid_payload_id("0123456789abcdef"));
    }
}

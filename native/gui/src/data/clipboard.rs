//! Clipboard history records.
//!
//! The table shape lives behind `clipboard.sqlite3`. This module owns the
//! read-only query and the stable presentation model used by the page.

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
}

#[derive(Clone, Debug)]
pub struct ClipboardEntry {
    pub id: i64,
    pub kind: ClipboardKind,
    pub text: String,
    pub files: Vec<String>,
    pub created_at: i64,
    pub pinned: bool,
    pub app: String,
    pub thumbnail: Option<String>,
}

pub fn load(_root: &std::path::Path) -> Result<Vec<ClipboardEntry>, String> {
    // Implemented by the clipboard workstream; the page renders an empty state
    // until the schema reader lands.
    Ok(Vec::new())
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
        .map(|(index, (text, kind, app, pinned))| ClipboardEntry {
            id: index as i64 + 1,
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
    }
}

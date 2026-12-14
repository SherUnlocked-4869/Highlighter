//! Capture history index (`config/history.json`) and thumbnail paths.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: String,
    pub file_path: String,
    pub thumbnail_path: String,
    pub created_at: i64,
    pub source: String,
    pub action: String,
    pub width: u32,
    pub height: u32,
    pub long_capture: bool,
    pub tags: Vec<String>,
}

impl Default for HistoryEntry {
    fn default() -> Self {
        Self {
            id: String::new(),
            file_path: String::new(),
            thumbnail_path: String::new(),
            created_at: 0,
            source: String::new(),
            action: String::new(),
            width: 0,
            height: 0,
            long_capture: false,
            tags: Vec::new(),
        }
    }
}

impl HistoryEntry {
    pub fn thumbnail(&self) -> PathBuf {
        if !self.thumbnail_path.is_empty() {
            PathBuf::from(&self.thumbnail_path)
        } else {
            PathBuf::from(&self.file_path)
        }
    }

    pub fn original(&self) -> PathBuf {
        PathBuf::from(&self.file_path)
    }

    pub fn exists(&self) -> bool {
        self.original().is_file()
    }

    pub fn source_label(&self) -> &'static str {
        match self.source.as_str() {
            "region" => "区域截图",
            "fullscreen" | "full-screen" => "全屏截图",
            "window" | "focused-window" => "窗口截图",
            "long" | "long-capture" => "长截图",
            "" => "截图",
            _ => "截图",
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistoryDocument {
    #[serde(default)]
    capture_history: Vec<HistoryEntry>,
}

pub fn load(root: &Path) -> Result<Vec<HistoryEntry>, String> {
    let index_path = root.join("config").join("history.json");
    if index_path.is_file() {
        let text = std::fs::read_to_string(&index_path).map_err(|error| error.to_string())?;
        let document: HistoryDocument =
            serde_json::from_str(&text).map_err(|error| error.to_string())?;
        let mut entries = document.capture_history;
        entries.retain(|entry| !entry.file_path.is_empty() || !entry.thumbnail_path.is_empty());
        entries.sort_by_key(|entry| std::cmp::Reverse(entry.created_at));
        return Ok(entries);
    }
    scan_directory(root)
}

/// Older or interrupted installs can be missing the index. The files on disk
/// encode the creation time in their name, so a flat scan still produces a
/// usable history page rather than an error.
fn scan_directory(root: &Path) -> Result<Vec<HistoryEntry>, String> {
    let directory = root.join("history");
    if !directory.is_dir() {
        return Ok(Vec::new());
    }
    let mut entries = Vec::new();
    let read = std::fs::read_dir(&directory).map_err(|error| error.to_string())?;
    for item in read.flatten() {
        let path = item.path();
        if !path.is_file() {
            continue;
        }
        let name = path
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("");
        let lowercase = name.to_ascii_lowercase();
        if !(lowercase.ends_with(".png")
            || lowercase.ends_with(".jpg")
            || lowercase.ends_with(".jpeg")
            || lowercase.ends_with(".webp"))
        {
            continue;
        }
        if lowercase.contains("-thumb") {
            continue;
        }
        let metadata = item.metadata().ok();
        let modified = metadata
            .and_then(|metadata| metadata.modified().ok())
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis() as i64)
            .unwrap_or(0);
        let thumbnail = directory.join(format!("{name}-thumb.png"));
        entries.push(HistoryEntry {
            id: name.to_owned(),
            file_path: path.to_string_lossy().into_owned(),
            thumbnail_path: thumbnail.to_string_lossy().into_owned(),
            created_at: modified,
            source: "region".to_owned(),
            action: String::new(),
            width: 0,
            height: 0,
            long_capture: lowercase.contains("long"),
            tags: Vec::new(),
        });
    }
    entries.sort_by_key(|entry| std::cmp::Reverse(entry.created_at));
    Ok(entries)
}

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .canonicalize()
        .unwrap_or_else(|_| PathBuf::from(env!("CARGO_MANIFEST_DIR")))
}

/// Deterministic entries for the demo and the visual snapshot tests. They use
/// the committed product screenshots, so no personal capture ever ships in the
/// evidence images.
pub fn demo_entries() -> Vec<HistoryEntry> {
    let root = repo_root();
    let images = [
        (
            "docs/features/images/s15-settings-general-light.png",
            "region",
            1796813307005i64,
        ),
        (
            "docs/features/images/s12-usage-dashboard-light.png",
            "region",
            1796799974171,
        ),
        (
            "docs/features/images/s02-main-window-light.png",
            "fullscreen",
            1796796553010,
        ),
        (
            "docs/features/images/s13-search-results-dark.png",
            "region",
            1796787189883,
        ),
        (
            "docs/features/images/s08-clipboard-panel-light.png",
            "window",
            1796712240662,
        ),
        (
            "docs/features/images/s09-selection-toolbar-light.png",
            "region",
            1796711812014,
        ),
        (
            "docs/features/images/s06-pin-window-light.png",
            "region",
            1796036953080,
        ),
        (
            "docs/features/images/s07-recording-workbench-light.png",
            "window",
            1796036881724,
        ),
        (
            "docs/features/images/s11-chat-empty-light.png",
            "region",
            1796026147326,
        ),
        (
            "docs/features/images/s10-translation-empty-light.png",
            "region",
            1796023631692,
        ),
        (
            "docs/features/images/s14-capture-history-light.png",
            "region",
            1795776703239,
        ),
        (
            "docs/features/images/s15-about-light.png",
            "region",
            1795677775185,
        ),
    ];
    images
        .into_iter()
        .enumerate()
        .map(|(index, (relative, source, created_at))| {
            let path = root.join(relative);
            HistoryEntry {
                id: format!("demo-{index:02}"),
                file_path: path.to_string_lossy().into_owned(),
                thumbnail_path: path.to_string_lossy().into_owned(),
                created_at,
                source: source.to_owned(),
                action: if index % 4 == 0 {
                    "pin".to_owned()
                } else {
                    String::new()
                },
                width: 1772,
                height: 1230,
                long_capture: false,
                tags: if index % 3 == 0 {
                    vec!["参考".to_owned()]
                } else {
                    Vec::new()
                },
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn demo_history_is_sorted_and_points_at_committed_images() {
        let entries = demo_entries();
        assert_eq!(entries.len(), 12);
        assert!(entries
            .windows(2)
            .all(|pair| pair[0].created_at >= pair[1].created_at));
        assert!(entries.iter().all(|entry| entry.exists()));
    }

    #[test]
    fn missing_root_is_empty_not_an_error() {
        let entries = load(Path::new("Z:/definitely/missing")).unwrap();
        assert!(entries.is_empty());
    }
}

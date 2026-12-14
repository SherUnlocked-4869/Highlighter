//! Data-layer fixtures for the native settings window.
//!
//! Every fixture database lives under `target/test-data` and is removed when
//! the test finishes. The user's real data root is never touched here; the
//! ignored `real_user_data_is_read_only` test only runs when the caller points
//! `HIGHLIGHTER_REAL_DATA_ROOT` at a checkout for a manual read-only probe.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::NaiveDate;
use highlighter_gui::cli::Options;
use highlighter_gui::data::{clipboard, settings, usage, Workspace};
use rusqlite::{params, Connection};

const CLIPBOARD_SCHEMA: &str = r#"
CREATE TABLE payloads(id TEXT PRIMARY KEY,mime TEXT NOT NULL,byte_length INTEGER NOT NULL,text_body TEXT,width INTEGER NOT NULL,height INTEGER NOT NULL);
CREATE TABLE items(id TEXT PRIMARY KEY,payload_id TEXT NOT NULL UNIQUE REFERENCES payloads(id),kind TEXT NOT NULL CHECK(kind IN ('text','url','image','files')),
 preview TEXT NOT NULL,source TEXT NOT NULL,created_at INTEGER NOT NULL,last_copied_at INTEGER NOT NULL,last_used_at INTEGER NOT NULL DEFAULT 0,sort_at INTEGER NOT NULL,
 is_pinned INTEGER NOT NULL DEFAULT 0 CHECK(is_pinned IN (0,1)),pinned_order INTEGER NOT NULL DEFAULT 0,copy_count INTEGER NOT NULL DEFAULT 1,use_count INTEGER NOT NULL DEFAULT 0);
CREATE INDEX items_order ON items(is_pinned DESC,pinned_order DESC,sort_at DESC,id DESC);
CREATE INDEX items_kind ON items(kind,sort_at DESC,id DESC);
"#;

const USAGE_SCHEMA: &str = r#"
CREATE TABLE usage_bucket (
  source TEXT NOT NULL, model TEXT NOT NULL, hour_start TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0, cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_creation_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
  billable_total_tokens INTEGER NOT NULL DEFAULT 0, conversation_count INTEGER NOT NULL DEFAULT 0,
  total_cost_usd REAL NOT NULL DEFAULT 0, usage_precision TEXT, updated_at TEXT NOT NULL,
  PRIMARY KEY (source, model, hour_start));
CREATE TABLE usage_session_bucket (
  source TEXT NOT NULL, file TEXT NOT NULL DEFAULT '', session TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '', project TEXT NOT NULL DEFAULT '', project_name TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL, hour_start TEXT NOT NULL, first_at TEXT NOT NULL DEFAULT '', last_at TEXT NOT NULL DEFAULT '',
  active_seconds REAL NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0, cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0, billable_total_tokens INTEGER NOT NULL DEFAULT 0,
  conversation_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (source, session, project, model, hour_start));
CREATE TABLE source_status (
  source TEXT PRIMARY KEY, state TEXT NOT NULL, detected INTEGER NOT NULL DEFAULT 0,
  readable INTEGER NOT NULL DEFAULT 0, files INTEGER NOT NULL DEFAULT 0, last_scan_at TEXT,
  last_error TEXT, detail TEXT, coverage_start_at TEXT, updated_at TEXT NOT NULL);
CREATE TABLE scan_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
"#;

const TEXT_PINNED_NEW: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TEXT_PINNED_OLD: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const TEXT_NORMAL: &str = "cccccccccccccccccccccccccccccccc";
const URL_PAYLOAD: &str = "dddddddddddddddddddddddddddddddd";
const IMAGE_PAYLOAD: &str = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const FILES_PAYLOAD: &str = "ffffffffffffffffffffffffffffffff";
const BAD_TIME_PAYLOAD: &str = "99999999999999999999999999999999";

struct TempRoot {
    path: PathBuf,
}

impl TempRoot {
    fn new(label: &str) -> Self {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let base = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("test-data");
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let path = base.join(format!(
            "{label}-{}-{nanos}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&path).unwrap();
        Self { path }
    }
}

impl Drop for TempRoot {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

enum CreatedAt {
    Millis(i64),
    Text(&'static str),
}

struct ClipboardItem<'a> {
    id: &'a str,
    payload_id: &'a str,
    kind: &'a str,
    preview: &'a str,
    source: &'a str,
    created_at: CreatedAt,
    pinned: i64,
    pinned_order: i64,
    sort_at: i64,
}

fn insert_payload(
    connection: &Connection,
    id: &str,
    mime: &str,
    byte_length: i64,
    text_body: Option<&str>,
    width: i64,
    height: i64,
) {
    connection
        .execute(
            "INSERT INTO payloads(id,mime,byte_length,text_body,width,height) VALUES(?1,?2,?3,?4,?5,?6)",
            params![id, mime, byte_length, text_body, width, height],
        )
        .unwrap();
}

fn insert_item(connection: &Connection, item: &ClipboardItem<'_>) {
    match &item.created_at {
        CreatedAt::Millis(value) => insert_item_with(connection, item, value),
        CreatedAt::Text(value) => insert_item_with(connection, item, value),
    }
}

fn insert_item_with<T: rusqlite::ToSql>(
    connection: &Connection,
    item: &ClipboardItem<'_>,
    created_at: T,
) {
    connection
        .execute(
            "INSERT INTO items(id,payload_id,kind,preview,source,created_at,last_copied_at,sort_at,is_pinned,pinned_order) \
             VALUES(?1,?2,?3,?4,?5,?6,?6,?7,?8,?9)",
            params![
                item.id,
                item.payload_id,
                item.kind,
                item.preview,
                item.source,
                created_at,
                item.sort_at,
                item.pinned,
                item.pinned_order
            ],
        )
        .unwrap();
}

fn write_clipboard_fixture(root: &Path) {
    let directory = root.join("clipboard");
    fs::create_dir_all(directory.join("thumbnails")).unwrap();
    fs::create_dir_all(directory.join("attachments")).unwrap();
    fs::create_dir_all(directory.join("staging")).unwrap();
    let connection = Connection::open(directory.join("clipboard.sqlite3")).unwrap();
    connection.execute_batch(CLIPBOARD_SCHEMA).unwrap();

    insert_payload(
        &connection,
        TEXT_PINNED_NEW,
        "text/plain;charset=utf-8",
        10,
        Some("pinned newer text"),
        0,
        0,
    );
    insert_payload(
        &connection,
        TEXT_PINNED_OLD,
        "text/plain;charset=utf-8",
        9,
        Some("pinned older text"),
        0,
        0,
    );
    insert_payload(
        &connection,
        TEXT_NORMAL,
        "text/plain;charset=utf-8",
        11,
        Some("hello text"),
        0,
        0,
    );
    insert_payload(
        &connection,
        URL_PAYLOAD,
        "text/plain;charset=utf-8",
        12,
        Some("https://example.com/docs"),
        0,
        0,
    );
    insert_payload(
        &connection,
        IMAGE_PAYLOAD,
        "image/png",
        4096,
        None,
        240,
        160,
    );
    insert_payload(
        &connection,
        FILES_PAYLOAD,
        "application/x-highlighter-files;charset=utf-8",
        40,
        Some("C:/temp/a.png\nD:/temp/b.png"),
        0,
        0,
    );
    insert_payload(
        &connection,
        BAD_TIME_PAYLOAD,
        "text/plain;charset=utf-8",
        14,
        Some("bad timestamp"),
        0,
        0,
    );

    let items = [
        ClipboardItem {
            id: "id-pinned-new",
            payload_id: TEXT_PINNED_NEW,
            kind: "text",
            preview: "pinned newer text",
            source: "PowerShell",
            created_at: CreatedAt::Millis(1_796_800_000_000),
            pinned: 1,
            pinned_order: 9,
            sort_at: 6000,
        },
        ClipboardItem {
            id: "id-pinned-old",
            payload_id: TEXT_PINNED_OLD,
            kind: "text",
            preview: "pinned older text",
            source: "Notepad",
            created_at: CreatedAt::Millis(1_796_799_000_000),
            pinned: 1,
            pinned_order: 2,
            sort_at: 100,
        },
        ClipboardItem {
            id: "id-text",
            payload_id: TEXT_NORMAL,
            kind: "text",
            preview: "hello text",
            source: "Windows Terminal",
            created_at: CreatedAt::Millis(1_796_798_000_000),
            pinned: 0,
            pinned_order: 0,
            sort_at: 5000,
        },
        ClipboardItem {
            id: "id-url",
            payload_id: URL_PAYLOAD,
            kind: "url",
            preview: "https://example.com/docs",
            source: "Microsoft Edge",
            created_at: CreatedAt::Millis(1_796_797_000_000),
            pinned: 0,
            pinned_order: 0,
            sort_at: 4000,
        },
        ClipboardItem {
            id: "id-image",
            payload_id: IMAGE_PAYLOAD,
            kind: "image",
            preview: "",
            source: "Highlighter",
            created_at: CreatedAt::Millis(1_796_796_000_000),
            pinned: 0,
            pinned_order: 0,
            sort_at: 3000,
        },
        ClipboardItem {
            id: "id-files",
            payload_id: FILES_PAYLOAD,
            kind: "files",
            preview: "C:/temp/a.png",
            source: "Explorer",
            created_at: CreatedAt::Millis(1_796_795_000_000),
            pinned: 0,
            pinned_order: 0,
            sort_at: 2000,
        },
        ClipboardItem {
            id: "id-bad-time",
            payload_id: BAD_TIME_PAYLOAD,
            kind: "text",
            preview: "bad timestamp",
            source: "Unknown App",
            created_at: CreatedAt::Text("not-a-time"),
            pinned: 0,
            pinned_order: 0,
            sort_at: 1000,
        },
    ];
    for item in &items {
        insert_item(&connection, item);
    }
    drop(connection);

    fs::write(
        directory
            .join("thumbnails")
            .join(format!("{IMAGE_PAYLOAD}.png")),
        vec![0u8; 128],
    )
    .unwrap();
    fs::write(
        directory
            .join("attachments")
            .join(format!("{IMAGE_PAYLOAD}.png")),
        vec![0u8; 256],
    )
    .unwrap();
    fs::write(directory.join("staging").join("scratch.bin"), vec![0u8; 32]).unwrap();
}

fn directory_file_bytes(path: &Path) -> u64 {
    fs::read_dir(path)
        .map(|entries| {
            entries
                .flatten()
                .filter_map(|entry| entry.metadata().ok())
                .filter(|metadata| metadata.is_file())
                .map(|metadata| metadata.len())
                .sum()
        })
        .unwrap_or(0)
}

fn insert_bucket(
    connection: &Connection,
    source: &str,
    model: &str,
    hour: &str,
    tokens: i64,
    conversations: i64,
) {
    connection
        .execute(
            "INSERT INTO usage_bucket(source,model,hour_start,total_tokens,conversation_count,updated_at) \
             VALUES(?1,?2,?3,?4,?5,?3)",
            params![source, model, hour, tokens, conversations],
        )
        .unwrap();
}

fn insert_session(connection: &Connection, source: &str, session: &str, model: &str, hour: &str) {
    connection
        .execute(
            "INSERT INTO usage_session_bucket(source,session,model,hour_start,total_tokens,conversation_count) \
             VALUES(?1,?2,?3,?4,0,0)",
            params![source, session, model, hour],
        )
        .unwrap();
}

fn insert_source_status(
    connection: &Connection,
    source: &str,
    state: &str,
    detected: i64,
    readable: i64,
    files: i64,
    last_scan_at: &str,
) {
    connection
        .execute(
            "INSERT INTO source_status(source,state,detected,readable,files,last_scan_at,updated_at) \
             VALUES(?1,?2,?3,?4,?5,?6,?6)",
            params![source, state, detected, readable, files, last_scan_at],
        )
        .unwrap();
}

fn write_usage_fixture(root: &Path) {
    let directory = root.join("usage");
    fs::create_dir_all(&directory).unwrap();
    let connection = Connection::open(directory.join("usage.db")).unwrap();
    connection.execute_batch(USAGE_SCHEMA).unwrap();
    insert_bucket(
        &connection,
        "dsh",
        "deepseek-v4-flash",
        "2026-12-01T10:00:00.000Z",
        1000,
        2,
    );
    insert_bucket(
        &connection,
        "dsh",
        "deepseek-v4-flash",
        "2026-12-02T10:00:00.000Z",
        500,
        1,
    );
    insert_bucket(
        &connection,
        "dsh",
        "deepseek-v4-pro",
        "2026-12-02T11:00:00.000Z",
        300,
        1,
    );
    insert_bucket(
        &connection,
        "codex",
        "gpt-5",
        "2026-12-03T09:00:00.000Z",
        200,
        0,
    );
    insert_session(
        &connection,
        "dsh",
        "s1",
        "deepseek-v4-flash",
        "2026-12-01T10:00:00.000Z",
    );
    insert_session(
        &connection,
        "dsh",
        "s2",
        "deepseek-v4-pro",
        "2026-12-02T11:00:00.000Z",
    );
    insert_session(
        &connection,
        "dsh",
        "s3",
        "deepseek-v4-flash",
        "2026-12-02T10:00:00.000Z",
    );
    insert_session(
        &connection,
        "codex",
        "s4",
        "gpt-5",
        "2026-12-03T09:00:00.000Z",
    );
    insert_source_status(
        &connection,
        "codex",
        "absent",
        0,
        0,
        0,
        "2026-12-01T00:00:00.000Z",
    );
    insert_source_status(
        &connection,
        "dsh",
        "ok",
        1,
        1,
        10,
        "2026-12-03T12:00:00.000Z",
    );
    insert_source_status(
        &connection,
        "opencode",
        "ok",
        1,
        1,
        1,
        "2026-12-02T12:00:00.000Z",
    );
    connection
        .execute(
            "INSERT INTO app_meta(key,value) VALUES('lastScanAt',?1)",
            ["2026-12-04T08:00:00.000Z"],
        )
        .unwrap();
    drop(connection);
}

fn source<'a>(summary: &'a usage::UsageSummary, id: &str) -> &'a usage::UsageSource {
    summary
        .sources
        .iter()
        .find(|source| source.id == id)
        .unwrap_or_else(|| panic!("missing source {id}"))
}

fn date(year: i32, month: u32, day: u32) -> NaiveDate {
    NaiveDate::from_ymd_opt(year, month, day).unwrap()
}

#[test]
fn clipboard_fixture_is_normalized_and_paged() {
    let temp = TempRoot::new("clipboard-main");
    write_clipboard_fixture(&temp.path);

    let entries = clipboard::load(&temp.path).unwrap();
    assert_eq!(entries.len(), 7);
    assert_eq!(entries[0].id, "id-pinned-new");
    assert_eq!(entries[1].id, "id-pinned-old");
    assert_eq!(entries[2].id, "id-text");
    assert_eq!(entries[3].id, "id-url");
    assert_eq!(entries[4].id, "id-image");
    assert_eq!(entries[5].id, "id-files");
    assert_eq!(entries[6].id, "id-bad-time");
    assert!(entries[0].pinned && entries[1].pinned);
    assert!(!entries[2].pinned);
    assert_eq!(entries[2].kind, clipboard::ClipboardKind::Text);
    assert_eq!(entries[2].text, "hello text");
    assert_eq!(entries[2].app, "Windows Terminal");
    assert_eq!(entries[3].kind, clipboard::ClipboardKind::Link);
    assert_eq!(entries[4].kind, clipboard::ClipboardKind::Image);
    assert_eq!(entries[4].payload_bytes, 4096);
    assert_eq!(entries[5].kind, clipboard::ClipboardKind::Files);
    assert_eq!(entries[5].files, vec!["C:/temp/a.png", "D:/temp/b.png"]);
    assert_eq!(entries[5].text, "C:/temp/a.png");
    let thumbnail = entries[4].thumbnail.as_deref().expect("image thumbnail");
    assert!(thumbnail.ends_with(&format!("{IMAGE_PAYLOAD}.png")));
    assert!(Path::new(thumbnail).is_file());
    assert_eq!(entries[6].created_at, 0);
    assert_eq!(entries[6].created_local(), None);
    assert!(entries[2].created_local().is_some());

    let page = clipboard::load_page(&temp.path, 2, 2).unwrap();
    assert_eq!(page.total, 7);
    assert_eq!(page.offset, 2);
    assert_eq!(page.limit, 2);
    assert!(page.has_more);
    assert_eq!(page.entries[0].id, "id-text");
    assert_eq!(page.entries[1].id, "id-url");

    let last_page = clipboard::load_page(&temp.path, 6, 2).unwrap();
    assert_eq!(last_page.entries.len(), 1);
    assert_eq!(last_page.entries[0].id, "id-bad-time");
    assert!(!last_page.has_more);

    let empty_page = clipboard::load_page(&temp.path, 99, 2).unwrap();
    assert!(empty_page.entries.is_empty());
    assert!(!empty_page.has_more);
    assert_eq!(empty_page.total, 7);

    let zero_page = clipboard::load_page(&temp.path, 0, 0).unwrap();
    assert!(zero_page.entries.is_empty());
    assert!(zero_page.has_more);

    let stats = clipboard::stats(&temp.path);
    assert!(stats.available);
    assert_eq!(stats.total(), 7);
    assert_eq!(stats.pinned, 2);
    assert_eq!(stats.ordinary, 5);
    assert_eq!(stats.payload_bytes, 4192);
    assert_eq!(stats.thumbnail_bytes, 128);
    let clipboard_root = temp.path.join("clipboard");
    let expected_disk = directory_file_bytes(&clipboard_root)
        + directory_file_bytes(&clipboard_root.join("attachments"))
        + directory_file_bytes(&clipboard_root.join("thumbnails"))
        + directory_file_bytes(&clipboard_root.join("staging"));
    assert_eq!(stats.disk_bytes, expected_disk);
    assert!(!clipboard_root.join("clipboard.sqlite3-wal").exists());
}

#[test]
fn clipboard_empty_and_missing_databases_are_quiet() {
    let temp = TempRoot::new("clipboard-empty");
    let directory = temp.path.join("clipboard");
    fs::create_dir_all(&directory).unwrap();
    {
        let connection = Connection::open(directory.join("clipboard.sqlite3")).unwrap();
        connection.execute_batch(CLIPBOARD_SCHEMA).unwrap();
    }
    let entries = clipboard::load(&temp.path).unwrap();
    assert!(entries.is_empty());
    let stats = clipboard::stats(&temp.path);
    assert!(stats.available);
    assert_eq!(stats.total(), 0);
    assert_eq!(stats.payload_bytes, 0);
    assert_eq!(stats.thumbnail_bytes, 0);
    assert!(stats.disk_bytes > 0);

    let missing = TempRoot::new("clipboard-missing");
    assert!(clipboard::load(&missing.path).unwrap().is_empty());
    let missing_stats = clipboard::stats(&missing.path);
    assert!(!missing_stats.available);
    assert_eq!(missing_stats.disk_bytes, 0);
}

#[test]
fn clipboard_missing_tables_return_an_error_instead_of_panicking() {
    let temp = TempRoot::new("clipboard-broken");
    let directory = temp.path.join("clipboard");
    fs::create_dir_all(&directory).unwrap();
    {
        let connection = Connection::open(directory.join("clipboard.sqlite3")).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE payloads(id TEXT PRIMARY KEY,mime TEXT NOT NULL,byte_length INTEGER NOT NULL,text_body TEXT,width INTEGER NOT NULL,height INTEGER NOT NULL);",
            )
            .unwrap();
    }
    let error = clipboard::load(&temp.path).unwrap_err();
    assert!(error.contains("items"), "unexpected error: {error}");
    assert!(!clipboard::stats(&temp.path).available);
}

#[test]
fn usage_fixture_aggregates_sources_and_models() {
    let temp = TempRoot::new("usage-main");
    write_usage_fixture(&temp.path);
    let summary = usage::load(&temp.path).unwrap();
    assert!(summary.available);
    assert_eq!(summary.total_tokens, 2000);
    assert_eq!(summary.conversations, 4);
    assert_eq!(summary.active_days, 3);
    assert_eq!(summary.first_day, Some(date(2026, 12, 1)));
    assert_eq!(summary.last_day, Some(date(2026, 12, 3)));
    assert_eq!(
        summary.last_scan_at.as_deref(),
        Some("2026-12-04T08:00:00.000Z")
    );
    let db_bytes = fs::metadata(temp.path.join("usage").join("usage.db"))
        .unwrap()
        .len();
    assert_eq!(summary.database_bytes, db_bytes);
    assert_eq!(summary.daily.len(), 182);
    assert_eq!(
        summary.daily.iter().map(|day| day.tokens).sum::<u64>(),
        2000
    );
    assert_eq!(summary.sources.len(), 3);

    let dsh = source(&summary, "dsh");
    assert_eq!(dsh.tokens, 1800);
    assert_eq!(dsh.conversations, 3);
    assert_eq!(dsh.state, "ok");
    assert!(dsh.detected && dsh.readable);
    assert_eq!(dsh.files, 10);
    assert!((dsh.percent - 90.0).abs() < 0.01);

    let codex = source(&summary, "codex");
    assert_eq!(codex.tokens, 200);
    assert_eq!(codex.conversations, 1);
    assert_eq!(codex.state, "absent");
    assert!(!codex.detected);

    let opencode = source(&summary, "opencode");
    assert_eq!(opencode.tokens, 0);
    assert_eq!(opencode.conversations, 0);
    assert_eq!(opencode.state, "ok");

    assert_eq!(summary.models.len(), 3);
    assert_eq!(summary.models[0].name, "deepseek-v4-flash");
    assert_eq!(summary.models[0].source_id, "dsh");
    assert_eq!(summary.models[0].tokens, 1500);
    assert_eq!(summary.models[0].conversations, 2);
    assert_eq!(summary.models[1].name, "deepseek-v4-pro");
    assert_eq!(summary.models[1].conversations, 1);
    assert_eq!(summary.models[2].name, "gpt-5");
    assert_eq!(summary.models[2].conversations, 1);
    assert!(summary.has_data());
    assert_eq!(summary.hours(), 2);
    assert!(!temp.path.join("usage").join("usage.db-wal").exists());
}

#[test]
fn usage_tolerates_missing_optional_tables() {
    let temp = TempRoot::new("usage-optional");
    let directory = temp.path.join("usage");
    fs::create_dir_all(&directory).unwrap();
    {
        let connection = Connection::open(directory.join("usage.db")).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE usage_bucket (source TEXT NOT NULL, model TEXT NOT NULL, hour_start TEXT NOT NULL, total_tokens INTEGER NOT NULL DEFAULT 0, conversation_count INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);",
            )
            .unwrap();
        insert_bucket(
            &connection,
            "dsh",
            "deepseek-v4-flash",
            "2026-12-05T10:00:00.000Z",
            300,
            3,
        );
        insert_bucket(
            &connection,
            "dsh",
            "deepseek-v4-flash",
            "2026-12-06T10:00:00.000Z",
            100,
            1,
        );
        insert_bucket(
            &connection,
            "codex",
            "gpt-5",
            "2026-12-06T11:00:00.000Z",
            50,
            0,
        );
    }
    let summary = usage::load(&temp.path).unwrap();
    assert!(summary.available);
    assert_eq!(summary.total_tokens, 450);
    assert_eq!(summary.conversations, 4);
    assert_eq!(summary.last_scan_at, None);
    assert_eq!(source(&summary, "dsh").conversations, 4);
    assert_eq!(source(&summary, "dsh").state, "unknown");
    assert_eq!(source(&summary, "codex").tokens, 50);
    assert_eq!(summary.models[0].conversations, 4);
    assert_eq!(summary.models[1].conversations, 0);
    assert_eq!(summary.daily.iter().map(|day| day.tokens).sum::<u64>(), 450);
}

#[test]
fn usage_tolerates_empty_database_and_bad_timestamps() {
    let empty = TempRoot::new("usage-empty");
    let directory = empty.path.join("usage");
    fs::create_dir_all(&directory).unwrap();
    drop(Connection::open(directory.join("usage.db")).unwrap());
    let summary = usage::load(&empty.path).unwrap();
    assert!(summary.available);
    assert_eq!(summary.total_tokens, 0);
    assert_eq!(summary.conversations, 0);
    assert!(summary.sources.is_empty());
    assert!(summary.models.is_empty());
    assert!(summary.daily.is_empty());
    assert!(!summary.has_data());

    let temp = TempRoot::new("usage-bad-time");
    let directory = temp.path.join("usage");
    fs::create_dir_all(&directory).unwrap();
    {
        let connection = Connection::open(directory.join("usage.db")).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE usage_bucket (source TEXT NOT NULL, model TEXT NOT NULL, hour_start TEXT NOT NULL, total_tokens INTEGER NOT NULL DEFAULT 0, conversation_count INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);",
            )
            .unwrap();
        insert_bucket(
            &connection,
            "dsh",
            "deepseek-v4-flash",
            "not-a-date",
            700,
            0,
        );
        insert_bucket(
            &connection,
            "dsh",
            "deepseek-v4-flash",
            "2026-12-07T10:00:00.000Z",
            300,
            1,
        );
    }
    let summary = usage::load(&temp.path).unwrap();
    assert_eq!(summary.total_tokens, 1000);
    assert_eq!(summary.active_days, 1);
    assert_eq!(summary.first_day, Some(date(2026, 12, 7)));
    assert_eq!(summary.last_day, Some(date(2026, 12, 7)));
    assert_eq!(summary.daily.iter().map(|day| day.tokens).sum::<u64>(), 300);
}

#[test]
fn usage_falls_back_to_session_buckets() {
    let temp = TempRoot::new("usage-session");
    let directory = temp.path.join("usage");
    fs::create_dir_all(&directory).unwrap();
    {
        let connection = Connection::open(directory.join("usage.db")).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE usage_session_bucket (source TEXT NOT NULL, session TEXT NOT NULL, model TEXT NOT NULL, hour_start TEXT NOT NULL, total_tokens INTEGER NOT NULL DEFAULT 0, conversation_count INTEGER NOT NULL DEFAULT 0);",
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO usage_session_bucket(source,session,model,hour_start,total_tokens,conversation_count) VALUES(?1,?2,?3,?4,?5,?6)",
                params!["dsh", "s1", "deepseek-v4-flash", "2026-12-08T10:00:00.000Z", 120, 1],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO usage_session_bucket(source,session,model,hour_start,total_tokens,conversation_count) VALUES(?1,?2,?3,?4,?5,?6)",
                params!["dsh", "s2", "deepseek-v4-pro", "2026-12-08T11:00:00.000Z", 180, 1],
            )
            .unwrap();
    }
    let summary = usage::load(&temp.path).unwrap();
    assert_eq!(summary.total_tokens, 300);
    assert_eq!(summary.conversations, 2);
    assert_eq!(source(&summary, "dsh").tokens, 300);
    assert_eq!(source(&summary, "dsh").conversations, 2);
    assert_eq!(summary.models.len(), 2);
    assert_eq!(summary.daily.iter().map(|day| day.tokens).sum::<u64>(), 300);
}

#[test]
fn settings_loader_reads_managed_shape_and_tolerates_bom() {
    let temp = TempRoot::new("settings");
    let config = temp.path.join("config");
    fs::create_dir_all(&config).unwrap();
    let document = r##"{"settings":{"theme":"dark","mainColor":"#ff8800","borderRadius":9,"language":"en-US","system":{"enableTray":false},"shortcuts":{"screenshot":"F5"},"unknownFutureField":true}}"##;
    fs::write(config.join("config.json"), format!("\u{feff}{document}")).unwrap();
    let parsed = settings::load(&config.join("config.json")).unwrap();
    assert_eq!(parsed.theme, "dark");
    assert_eq!(parsed.main_color, "#ff8800");
    assert_eq!(parsed.radius(), 9.0);
    assert!(!parsed.system.enable_tray);
    assert_eq!(parsed.shortcuts["screenshot"], "F5");

    fs::write(config.join("broken.json"), r#"{"settings":7}"#).unwrap();
    assert!(settings::load(&config.join("broken.json")).is_err());
    assert!(settings::load(&config.join("missing.json")).is_err());
}

#[test]
fn workspace_wires_clipboard_usage_and_settings() {
    let temp = TempRoot::new("workspace");
    write_clipboard_fixture(&temp.path);
    write_usage_fixture(&temp.path);
    let config = temp.path.join("config");
    fs::create_dir_all(&config).unwrap();
    fs::write(
        config.join("config.json"),
        r#"{"settings":{"theme":"dark","language":"zh-CN"}}"#,
    )
    .unwrap();
    let workspace = Workspace::load_root(&temp.path, &Options::default());
    assert_eq!(workspace.clipboard.len(), 7);
    assert!(workspace.clipboard_stats.available);
    assert_eq!(workspace.clipboard_stats.total(), 7);
    assert_eq!(workspace.usage.total_tokens, 2000);
    assert_eq!(workspace.settings.theme, "dark");
    assert!(workspace.readonly);
}

fn file_snapshot(paths: &[PathBuf]) -> Vec<Option<(u64, SystemTime)>> {
    paths
        .iter()
        .map(|path| {
            fs::metadata(path)
                .ok()
                .map(|metadata| (metadata.len(), metadata.modified().unwrap_or(UNIX_EPOCH)))
        })
        .collect()
}

#[test]
#[ignore = "reads the local Highlighter data root named by HIGHLIGHTER_REAL_DATA_ROOT"]
fn real_user_data_is_read_only() {
    let Some(root) = std::env::var_os("HIGHLIGHTER_REAL_DATA_ROOT") else {
        println!("HIGHLIGHTER_REAL_DATA_ROOT is not set; skipping the real-data probe");
        return;
    };
    let root = PathBuf::from(root);
    let monitored = [
        root.join("clipboard").join("clipboard.sqlite3"),
        root.join("clipboard").join("clipboard.sqlite3-wal"),
        root.join("clipboard").join("clipboard.sqlite3-shm"),
        root.join("usage").join("usage.db"),
        root.join("usage").join("usage.db-wal"),
        root.join("usage").join("usage.db-shm"),
    ];
    let before = file_snapshot(&monitored);
    let clipboard_entries = clipboard::load(&root).expect("clipboard database must stay readable");
    let clipboard_stats = clipboard::stats(&root);
    let usage = usage::load(&root).expect("usage database must stay readable");
    let after = file_snapshot(&monitored);
    assert_eq!(before, after, "read-only probes changed a database file");
    assert!(
        clipboard_stats.available,
        "clipboard database is not available"
    );
    assert!(
        clipboard_entries.len() <= clipboard_stats.total() as usize,
        "loaded more records than the database reports"
    );
    assert!(usage.available, "usage database is not available");
    println!(
        "clipboard records={} pinned={} ordinary={} payload_bytes={} thumbnail_bytes={} disk_bytes={}",
        clipboard_stats.total(),
        clipboard_stats.pinned,
        clipboard_stats.ordinary,
        clipboard_stats.payload_bytes,
        clipboard_stats.thumbnail_bytes,
        clipboard_stats.disk_bytes
    );
    println!(
        "usage total_tokens={} conversations={} active_days={} models={} sources={:?}",
        usage.total_tokens,
        usage.conversations,
        usage.active_days,
        usage.models.len(),
        usage
            .sources
            .iter()
            .map(|source| (&source.id, &source.state, source.tokens))
            .collect::<Vec<_>>()
    );
}

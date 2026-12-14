//! Read-only aggregation of the local CLI usage database.
//!
//! `usage/usage.db` is written by the Electron main process. The GUI opens it
//! read-only, reads the hourly buckets in `usage_bucket` (or the detailed
//! `usage_session_bucket` on older layouts) and derives the overview, the last
//! 26 weeks of activity, source status and the model ranking. No telemetry, no
//! network and no writes.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use chrono::{DateTime, Datelike, Local, NaiveDate, NaiveDateTime};
use rusqlite::Connection;

use crate::data::open_read_only;

const TOP_MODELS: usize = 8;
const HEATMAP_WEEKS: usize = 26;

#[derive(Clone, Debug, Default)]
pub struct UsageSummary {
    pub available: bool,
    pub total_tokens: u64,
    pub conversations: u64,
    pub active_days: u32,
    pub first_day: Option<NaiveDate>,
    pub last_day: Option<NaiveDate>,
    pub last_scan_at: Option<String>,
    pub database_bytes: u64,
    pub sources: Vec<UsageSource>,
    pub models: Vec<ModelUsage>,
    pub daily: Vec<DailyUsage>,
}

impl UsageSummary {
    pub fn unavailable() -> Self {
        Self::default()
    }

    pub fn has_data(&self) -> bool {
        self.available && self.total_tokens > 0
    }

    pub fn peak_day(&self) -> u64 {
        self.daily.iter().map(|day| day.tokens).max().unwrap_or(0)
    }

    pub fn hours(&self) -> u64 {
        self.total_tokens / 1000
    }
}

#[derive(Clone, Debug, Default)]
pub struct UsageSource {
    pub id: String,
    pub label: String,
    /// `source_status.state`: `ok`, `absent`, `error`, or `unknown` when the
    /// optional status table/row is missing.
    pub state: String,
    pub tokens: u64,
    /// Distinct sessions for this source from `usage_session_bucket`.
    pub conversations: u64,
    pub percent: f32,
    pub detected: bool,
    pub readable: bool,
    pub files: u64,
    pub last_scan_at: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct ModelUsage {
    pub name: String,
    /// Display label of the owning source (kept for existing pages).
    pub source: String,
    /// Stable source id, e.g. `dsh`.
    pub source_id: String,
    pub tokens: u64,
    /// Distinct sessions that used this model for this source.
    pub conversations: u64,
    pub percent: f32,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct DailyUsage {
    pub date: NaiveDate,
    pub tokens: u64,
}

#[derive(Clone, Debug)]
struct BucketRow {
    hour_start: String,
    source: String,
    model: String,
    tokens: u64,
    conversations: u64,
}

#[derive(Clone, Debug, Default)]
struct SourceStatusRow {
    state: String,
    detected: bool,
    readable: bool,
    files: u64,
    last_scan_at: Option<String>,
}

#[derive(Clone, Debug, Default)]
struct SessionCounts {
    total: u64,
    by_source: BTreeMap<String, u64>,
    by_model: BTreeMap<(String, String), u64>,
}

pub fn load(root: &Path) -> Result<UsageSummary, String> {
    let path = root.join("usage").join("usage.db");
    if !path.is_file() {
        return Ok(UsageSummary::unavailable());
    }
    let database_bytes = std::fs::metadata(&path)
        .map(|metadata| metadata.len())
        .unwrap_or(0);
    let connection = open_read_only(&path)?;

    let buckets = read_bucket_rows(&connection)?;
    let statuses = read_source_status(&connection);
    let meta = read_app_meta(&connection);
    let session_counts = read_session_counts(&connection);

    let mut summary = UsageSummary {
        available: true,
        database_bytes,
        ..Default::default()
    };

    let mut daily: BTreeMap<NaiveDate, u64> = BTreeMap::new();
    let mut source_tokens: BTreeMap<String, u64> = BTreeMap::new();
    let mut model_tokens: BTreeMap<(String, String), u64> = BTreeMap::new();
    let mut source_conversations_fallback: BTreeMap<String, u64> = BTreeMap::new();
    let mut model_conversations_fallback: BTreeMap<(String, String), u64> = BTreeMap::new();
    let mut conversation_fallback_total = 0u64;

    for bucket in &buckets {
        let tokens = bucket.tokens;
        summary.total_tokens = summary.total_tokens.saturating_add(tokens);
        conversation_fallback_total =
            conversation_fallback_total.saturating_add(bucket.conversations);
        if tokens > 0 {
            if let Some(date) = parse_local_date(&bucket.hour_start) {
                *daily.entry(date).or_default() += tokens;
                summary.first_day = Some(summary.first_day.map_or(date, |first| first.min(date)));
                summary.last_day = Some(summary.last_day.map_or(date, |last| last.max(date)));
            }
        }
        if bucket.source.is_empty() {
            continue;
        }
        *source_tokens.entry(bucket.source.clone()).or_default() += tokens;
        *model_tokens
            .entry((bucket.source.clone(), bucket.model.clone()))
            .or_default() += tokens;
        if bucket.conversations > 0 {
            *source_conversations_fallback
                .entry(bucket.source.clone())
                .or_default() += bucket.conversations;
            *model_conversations_fallback
                .entry((bucket.source.clone(), bucket.model.clone()))
                .or_default() += bucket.conversations;
        }
    }

    summary.conversations = session_counts
        .as_ref()
        .map_or(conversation_fallback_total, |counts| counts.total);
    summary.active_days =
        u32::try_from(daily.values().filter(|tokens| **tokens > 0).count()).unwrap_or(u32::MAX);
    summary.daily = last_weeks(&daily, HEATMAP_WEEKS);
    summary.last_scan_at = meta
        .get("lastScanAt")
        .filter(|value| !value.trim().is_empty())
        .cloned()
        .or_else(|| {
            statuses
                .values()
                .filter_map(|status| status.last_scan_at.clone())
                .filter(|value| !value.trim().is_empty())
                .max()
        })
        .or_else(|| read_scan_state_last(&connection));

    let total = summary.total_tokens.max(1) as f32;
    let mut source_ids: BTreeSet<String> = source_tokens.keys().cloned().collect();
    source_ids.extend(statuses.keys().cloned());
    if let Some(counts) = &session_counts {
        source_ids.extend(counts.by_source.keys().cloned());
    }
    for id in source_ids {
        let tokens = source_tokens.get(&id).copied().unwrap_or(0);
        let conversations = if let Some(counts) = &session_counts {
            counts.by_source.get(&id).copied().unwrap_or(0)
        } else {
            source_conversations_fallback.get(&id).copied().unwrap_or(0)
        };
        let status = statuses.get(&id);
        let state = status
            .map(|status| status.state.as_str())
            .filter(|state| !state.is_empty())
            .unwrap_or("unknown")
            .to_owned();
        summary.sources.push(UsageSource {
            id: id.clone(),
            label: source_label(&id).to_owned(),
            state,
            tokens,
            conversations,
            percent: tokens as f32 / total * 100.0,
            detected: status.is_some_and(|status| status.detected),
            readable: status.is_some_and(|status| status.readable),
            files: status.map_or(0, |status| status.files),
            last_scan_at: status.and_then(|status| status.last_scan_at.clone()),
        });
    }
    summary.sources.sort_by(|left, right| {
        right
            .tokens
            .cmp(&left.tokens)
            .then_with(|| left.id.cmp(&right.id))
    });

    let mut models: Vec<ModelUsage> = model_tokens
        .into_iter()
        .filter_map(|((source_id, name), tokens)| {
            if name.is_empty() {
                return None;
            }
            let conversations = if let Some(counts) = &session_counts {
                counts
                    .by_model
                    .get(&(source_id.clone(), name.clone()))
                    .copied()
                    .unwrap_or(0)
            } else {
                model_conversations_fallback
                    .get(&(source_id.clone(), name.clone()))
                    .copied()
                    .unwrap_or(0)
            };
            Some(ModelUsage {
                name,
                source: source_label(&source_id).to_owned(),
                source_id,
                tokens,
                conversations,
                percent: tokens as f32 / total * 100.0,
            })
        })
        .collect();
    models.sort_by(|left, right| {
        right
            .tokens
            .cmp(&left.tokens)
            .then_with(|| left.name.cmp(&right.name))
            .then_with(|| left.source_id.cmp(&right.source_id))
    });
    models.truncate(TOP_MODELS);
    summary.models = models;
    Ok(summary)
}

fn read_bucket_rows(connection: &Connection) -> Result<Vec<BucketRow>, String> {
    let table = if table_exists(connection, "usage_bucket") {
        "usage_bucket"
    } else if table_exists(connection, "usage_session_bucket") {
        "usage_session_bucket"
    } else {
        // An old or freshly created database may have no usage tables yet.
        return Ok(Vec::new());
    };
    let sql = format!(
        "SELECT COALESCE(CAST(hour_start AS TEXT), ''), \
                COALESCE(CAST(source AS TEXT), ''), \
                COALESCE(CAST(model AS TEXT), ''), \
                COALESCE(CAST(total_tokens AS INTEGER), 0), \
                COALESCE(CAST(conversation_count AS INTEGER), 0) \
         FROM {table}"
    );
    let mut statement = connection
        .prepare(&sql)
        .map_err(|error| format!("读取用量数据表 {table} 失败：{error}"))?;
    let rows = statement
        .query_map([], |row| {
            Ok(BucketRow {
                hour_start: row.get::<_, String>(0)?,
                source: row.get::<_, String>(1)?,
                model: row.get::<_, String>(2)?,
                tokens: row.get::<_, i64>(3)?.max(0) as u64,
                conversations: row.get::<_, i64>(4)?.max(0) as u64,
            })
        })
        .map_err(|error| format!("读取用量数据表 {table} 失败：{error}"))?;
    let mut buckets = Vec::new();
    for row in rows {
        buckets.push(row.map_err(|error| format!("读取用量数据表 {table} 失败：{error}"))?);
    }
    Ok(buckets)
}

fn read_session_counts(connection: &Connection) -> Option<SessionCounts> {
    if !table_exists(connection, "usage_session_bucket") {
        return None;
    }
    let total = connection
        .query_row(
            "SELECT COUNT(DISTINCT source || char(0) || session) \
             FROM usage_session_bucket",
            [],
            |row| row.get::<_, i64>(0),
        )
        .ok()?
        .max(0) as u64;
    let by_source = read_grouped_counts(
        connection,
        "SELECT COALESCE(CAST(source AS TEXT), ''), COUNT(DISTINCT session) \
         FROM usage_session_bucket GROUP BY source",
    )?;
    let by_model = read_grouped_model_counts(
        connection,
        "SELECT COALESCE(CAST(source AS TEXT), ''), COALESCE(CAST(model AS TEXT), ''), \
                COUNT(DISTINCT session) \
         FROM usage_session_bucket GROUP BY source, model",
    )?;
    Some(SessionCounts {
        total,
        by_source,
        by_model,
    })
}

fn read_grouped_counts(connection: &Connection, sql: &str) -> Option<BTreeMap<String, u64>> {
    let mut statement = connection.prepare(sql).ok()?;
    let rows = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })
        .ok()?;
    let mut counts = BTreeMap::new();
    for (key, value) in rows.flatten() {
        counts.insert(key, value.max(0) as u64);
    }
    Some(counts)
}

fn read_grouped_model_counts(
    connection: &Connection,
    sql: &str,
) -> Option<BTreeMap<(String, String), u64>> {
    let mut statement = connection.prepare(sql).ok()?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })
        .ok()?;
    let mut counts = BTreeMap::new();
    for (source, model, value) in rows.flatten() {
        counts.insert((source, model), value.max(0) as u64);
    }
    Some(counts)
}

fn read_source_status(connection: &Connection) -> BTreeMap<String, SourceStatusRow> {
    if !table_exists(connection, "source_status") {
        return BTreeMap::new();
    }
    let Ok(mut statement) = connection.prepare(
        "SELECT COALESCE(CAST(source AS TEXT), ''), \
                COALESCE(CAST(state AS TEXT), ''), \
                COALESCE(CAST(detected AS INTEGER), 0), \
                COALESCE(CAST(readable AS INTEGER), 0), \
                COALESCE(CAST(files AS INTEGER), 0), \
                CAST(last_scan_at AS TEXT) \
         FROM source_status",
    ) else {
        return BTreeMap::new();
    };
    let Ok(rows) = statement.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            SourceStatusRow {
                state: row.get::<_, String>(1)?,
                detected: row.get::<_, i64>(2)? != 0,
                readable: row.get::<_, i64>(3)? != 0,
                files: row.get::<_, i64>(4)?.max(0) as u64,
                last_scan_at: row.get::<_, Option<String>>(5)?,
            },
        ))
    }) else {
        return BTreeMap::new();
    };
    rows.flatten().collect()
}

fn read_app_meta(connection: &Connection) -> BTreeMap<String, String> {
    if !table_exists(connection, "app_meta") {
        return BTreeMap::new();
    }
    let Ok(mut statement) = connection.prepare(
        "SELECT COALESCE(CAST(key AS TEXT), ''), COALESCE(CAST(value AS TEXT), '') \
         FROM app_meta",
    ) else {
        return BTreeMap::new();
    };
    let Ok(rows) = statement.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    }) else {
        return BTreeMap::new();
    };
    rows.flatten().collect()
}

fn read_scan_state_last(connection: &Connection) -> Option<String> {
    if !table_exists(connection, "scan_state") {
        return None;
    }
    connection
        .query_row(
            "SELECT CAST(MAX(updated_at) AS TEXT) FROM scan_state",
            [],
            |row| row.get::<_, Option<String>>(0),
        )
        .ok()
        .flatten()
        .filter(|value| !value.trim().is_empty())
}

fn table_exists(connection: &Connection, name: &str) -> bool {
    connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
            [name],
            |row| row.get::<_, i64>(0),
        )
        .map(|exists| exists == 1)
        .unwrap_or(false)
}

fn parse_local_date(value: &str) -> Option<NaiveDate> {
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    if let Ok(time) = DateTime::parse_from_rfc3339(value) {
        return Some(time.with_timezone(&Local).date_naive());
    }
    if let Ok(millis) = value.parse::<i64>() {
        return DateTime::<chrono::Utc>::from_timestamp_millis(millis)
            .map(|time| time.with_timezone(&Local).date_naive());
    }
    for format in [
        "%Y-%m-%dT%H:%M:%S%.f",
        "%Y-%m-%d %H:%M:%S%.f",
        "%Y-%m-%dT%H:%M:%S",
        "%Y-%m-%d %H:%M:%S",
    ] {
        if let Ok(time) = NaiveDateTime::parse_from_str(value, format) {
            return Some(time.date());
        }
    }
    NaiveDate::parse_from_str(value, "%Y-%m-%d").ok()
}

fn source_label(id: &str) -> &'static str {
    match id {
        "codex" => "Codex",
        "dsh" | "deepseek-harness" => "DeepSeek Harness",
        "opencode" => "OpenCode",
        _ => "本地 CLI",
    }
}

fn last_weeks(days: &BTreeMap<NaiveDate, u64>, weeks: usize) -> Vec<DailyUsage> {
    let Some(last) = days.keys().next_back().copied() else {
        return Vec::new();
    };
    let weekday_offset = 6 - last.weekday().num_days_from_sunday() as i64;
    let Some(end) = last.checked_add_signed(chrono::Duration::days(weekday_offset)) else {
        return Vec::new();
    };
    let Some(start) = end.checked_sub_signed(chrono::Duration::days(weeks as i64 * 7 - 1)) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for offset in 0..(weeks * 7) {
        let Some(date) = start.checked_add_signed(chrono::Duration::days(offset as i64)) else {
            break;
        };
        out.push(DailyUsage {
            date,
            tokens: days.get(&date).copied().unwrap_or(0),
        });
    }
    out
}

pub fn demo_summary() -> UsageSummary {
    let mut daily = Vec::new();
    let end = NaiveDate::from_ymd_opt(2026, 12, 13).unwrap();
    let mut total = 0u64;
    for offset in (0..182).rev() {
        let date = end - chrono::Duration::days(offset);
        let day = 182 - offset;
        let base = match day % 9 {
            0 => 0,
            1 => 240,
            2 => 980,
            3 => 320,
            4 => 1250,
            5 => 0,
            6 => 640,
            7 => 180,
            _ => 2200,
        };
        let tokens = if date.weekday().num_days_from_sunday() >= 5 {
            base / 4
        } else {
            base
        };
        total += tokens;
        daily.push(DailyUsage { date, tokens });
    }
    total = total.max(53_000);
    let codex = (total as f32 * 0.575) as u64;
    let dsh = (total as f32 * 0.251) as u64;
    let opencode = total.saturating_sub(codex + dsh);
    UsageSummary {
        available: true,
        total_tokens: total,
        conversations: 12,
        active_days: daily.iter().filter(|day| day.tokens > 0).count() as u32,
        first_day: daily.first().map(|day| day.date),
        last_day: daily.last().map(|day| day.date),
        last_scan_at: Some("2026-12-13T10:20:00+08:00".to_owned()),
        database_bytes: 4_096_000,
        sources: vec![
            UsageSource {
                id: "codex".to_owned(),
                label: "Codex".to_owned(),
                state: "ready".to_owned(),
                tokens: codex,
                conversations: 5,
                percent: 57.5,
                detected: true,
                readable: true,
                files: 12,
                last_scan_at: Some("2026-12-13T10:20:00+08:00".to_owned()),
            },
            UsageSource {
                id: "dsh".to_owned(),
                label: "DeepSeek Harness".to_owned(),
                state: "ready".to_owned(),
                tokens: dsh,
                conversations: 3,
                percent: 25.1,
                detected: true,
                readable: true,
                files: 437,
                last_scan_at: Some("2026-12-13T10:20:00+08:00".to_owned()),
            },
            UsageSource {
                id: "opencode".to_owned(),
                label: "OpenCode".to_owned(),
                state: "ready".to_owned(),
                tokens: opencode,
                conversations: 4,
                percent: 17.4,
                detected: true,
                readable: true,
                files: 1,
                last_scan_at: Some("2026-12-13T10:20:00+08:00".to_owned()),
            },
        ],
        models: vec![
            ModelUsage {
                name: "gpt-5.4-codex".to_owned(),
                source: "Codex".to_owned(),
                source_id: "codex".to_owned(),
                tokens: (total as f32 * 0.315) as u64,
                conversations: 4,
                percent: 31.5,
            },
            ModelUsage {
                name: "gpt-5.4-mini".to_owned(),
                source: "Codex".to_owned(),
                source_id: "codex".to_owned(),
                tokens: (total as f32 * 0.158) as u64,
                conversations: 1,
                percent: 15.8,
            },
            ModelUsage {
                name: "deepseek-v4.1-flash".to_owned(),
                source: "DeepSeek Harness".to_owned(),
                source_id: "dsh".to_owned(),
                tokens: (total as f32 * 0.143) as u64,
                conversations: 2,
                percent: 14.3,
            },
            ModelUsage {
                name: "deepseek-v4.1-pro".to_owned(),
                source: "DeepSeek Harness".to_owned(),
                source_id: "dsh".to_owned(),
                tokens: (total as f32 * 0.107) as u64,
                conversations: 1,
                percent: 10.7,
            },
            ModelUsage {
                name: "gpt-5.2".to_owned(),
                source: "Codex".to_owned(),
                source_id: "codex".to_owned(),
                tokens: (total as f32 * 0.103) as u64,
                conversations: 3,
                percent: 10.3,
            },
        ],
        daily,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_database_is_unavailable() {
        let summary = load(Path::new("Z:/definitely/missing")).unwrap();
        assert!(!summary.available);
        assert!(!summary.has_data());
    }

    #[test]
    fn demo_summary_is_internally_consistent() {
        let summary = demo_summary();
        assert!(summary.has_data());
        assert_eq!(summary.daily.len(), 182);
        assert!(summary.total_tokens > 50_000);
        assert!(summary.sources.iter().any(|source| source.id == "dsh"));
        assert_eq!(summary.models.len(), 5);
    }

    #[test]
    fn timestamp_parser_accepts_iso_and_rejects_corruption() {
        assert!(parse_local_date("2026-12-01T10:00:00.000Z").is_some());
        assert!(parse_local_date("2026-12-01T10:00:00+08:00").is_some());
        assert!(parse_local_date("2026-12-01 10:00:00").is_some());
        assert_eq!(parse_local_date("not-a-date"), None);
        assert_eq!(parse_local_date(""), None);
    }
}

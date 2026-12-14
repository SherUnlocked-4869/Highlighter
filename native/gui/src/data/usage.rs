//! Read-only aggregation of the local CLI usage database.
//!
//! `usage/usage.db` is written by the Electron main process. The GUI opens it
//! read-only, reads the hourly buckets and derives the overview, the last 26
//! weeks of activity and the model ranking. No telemetry, no network.

use std::path::Path;

use chrono::{DateTime, Datelike, Local, NaiveDate};
use rusqlite::{Connection, OpenFlags};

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
    pub state: String,
    pub tokens: u64,
    pub conversations: u64,
    pub percent: f32,
}

#[derive(Clone, Debug, Default)]
pub struct ModelUsage {
    pub name: String,
    pub source: String,
    pub tokens: u64,
    pub conversations: u64,
    pub percent: f32,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct DailyUsage {
    pub date: NaiveDate,
    pub tokens: u64,
}

pub fn load(root: &Path) -> Result<UsageSummary, String> {
    let path = root.join("usage").join("usage.db");
    if !path.is_file() {
        return Ok(UsageSummary::unavailable());
    }
    let bytes = std::fs::metadata(&path)
        .map(|metadata| metadata.len())
        .unwrap_or(0);
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let connection =
        Connection::open_with_flags(&path, flags).map_err(|error| error.to_string())?;
    let _ = connection.busy_timeout(std::time::Duration::from_millis(500));

    let mut summary = UsageSummary {
        available: true,
        database_bytes: bytes,
        ..Default::default()
    };

    let mut hours: Vec<(String, String, String, i64)> = Vec::new();
    {
        let mut statement = connection
            .prepare(
                "SELECT hour_start, source, model, total_tokens +                 FROM usage_session_bucket ORDER BY hour_start",
            )
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                ))
            })
            .map_err(|error| error.to_string())?;
        for row in rows {
            hours.push(row.map_err(|error| error.to_string())?);
        }
    }

    let mut daily: std::collections::BTreeMap<NaiveDate, u64> = std::collections::BTreeMap::new();
    let mut source_tokens: std::collections::BTreeMap<String, u64> =
        std::collections::BTreeMap::new();
    let mut model_tokens: std::collections::BTreeMap<(String, String), u64> =
        std::collections::BTreeMap::new();
    let mut source_sessions: std::collections::BTreeMap<
        String,
        std::collections::BTreeSet<String>,
    > = std::collections::BTreeMap::new();
    let _session_set: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();

    for (hour_start, source, model, tokens) in &hours {
        let tokens = (*tokens).max(0) as u64;
        summary.total_tokens = summary.total_tokens.saturating_add(tokens);
        if source.is_empty() {
            continue;
        }
        *source_tokens.entry(source.clone()).or_default() += tokens;
        *model_tokens
            .entry((source.clone(), model.clone()))
            .or_default() += tokens;
        if let Some(date) = parse_local_date(hour_start) {
            *daily.entry(date).or_default() += tokens;
            summary.first_day = Some(match summary.first_day {
                Some(first) if first <= date => first,
                _ => date,
            });
            summary.last_day = Some(match summary.last_day {
                Some(last) if last >= date => last,
                _ => date,
            });
        }
    }
    // The query does not carry a session id because the page only needs totals
    // and distinct conversations; the buckets are grouped per session hourly,
    // so the count below reflects conversation buckets rather than raw rows.
    if let Ok(mut statement) =
        connection.prepare("SELECT COUNT(DISTINCT session) FROM usage_session_bucket")
    {
        if let Ok(count) = statement.query_row([], |row| row.get::<_, i64>(0)) {
            summary.conversations = count.max(0) as u64;
        }
    }
    if let Ok(mut statement) = connection
        .prepare("SELECT source, COUNT(DISTINCT session) FROM usage_session_bucket GROUP BY source")
    {
        if let Ok(rows) = statement.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        }) {
            for row in rows.flatten() {
                source_sessions
                    .entry(row.0)
                    .or_default()
                    .insert(row.1.to_string());
            }
        }
    }
    if let Ok(mut statement) = connection.prepare("SELECT key, value FROM app_meta") {
        if let Ok(rows) = statement.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        }) {
            for row in rows.flatten() {
                if row.0 == "lastScanAt" {
                    summary.last_scan_at = Some(row.1);
                }
            }
        }
    }

    summary.active_days = daily.values().filter(|tokens| **tokens > 0).count() as u32;
    summary.daily = last_weeks(&daily, 26);
    let total = summary.total_tokens.max(1) as f32;

    for (id, tokens) in &source_tokens {
        let state = connection
            .query_row(
                "SELECT state FROM source_status WHERE source = ?1",
                [id],
                |row| row.get::<_, String>(0),
            )
            .unwrap_or_else(|_| "unknown".to_owned());
        summary.sources.push(UsageSource {
            id: id.clone(),
            label: source_label(id).to_owned(),
            state,
            tokens: *tokens,
            conversations: source_sessions
                .get(id)
                .map(|set| set.len() as u64)
                .unwrap_or(0),
            percent: *tokens as f32 / total * 100.0,
        });
    }
    summary
        .sources
        .sort_by_key(|source| std::cmp::Reverse(source.tokens));

    let mut models: Vec<ModelUsage> = model_tokens
        .into_iter()
        .map(|((source, name), tokens)| ModelUsage {
            name,
            source: source_label(&source).to_owned(),
            tokens,
            conversations: 0,
            percent: tokens as f32 / total * 100.0,
        })
        .collect();
    models.sort_by_key(|model| std::cmp::Reverse(model.tokens));
    models.truncate(8);
    summary.models = models;
    Ok(summary)
}

fn parse_local_date(value: &str) -> Option<NaiveDate> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|time| time.with_timezone(&Local).date_naive())
        .or_else(|| {
            DateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.fZ")
                .ok()
                .map(|time| time.with_timezone(&Local).date_naive())
        })
}

fn source_label(id: &str) -> &'static str {
    match id {
        "codex" => "Codex",
        "dsh" | "deepseek-harness" => "DeepSeek Harness",
        "opencode" => "OpenCode",
        _ => "本地 CLI",
    }
}

fn last_weeks(days: &std::collections::BTreeMap<NaiveDate, u64>, weeks: usize) -> Vec<DailyUsage> {
    let Some(last) = days.keys().next_back().copied() else {
        return Vec::new();
    };
    let end = last + chrono::Duration::days(6 - last.weekday().num_days_from_sunday() as i64);
    let start = end - chrono::Duration::days(weeks as i64 * 7 - 1);
    let mut out = Vec::new();
    let mut cursor = start;
    while cursor <= end {
        out.push(DailyUsage {
            date: cursor,
            tokens: days.get(&cursor).copied().unwrap_or(0),
        });
        cursor += chrono::Duration::days(1);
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
            },
            UsageSource {
                id: "dsh".to_owned(),
                label: "DeepSeek Harness".to_owned(),
                state: "ready".to_owned(),
                tokens: dsh,
                conversations: 3,
                percent: 25.1,
            },
            UsageSource {
                id: "opencode".to_owned(),
                label: "OpenCode".to_owned(),
                state: "ready".to_owned(),
                tokens: opencode,
                conversations: 4,
                percent: 17.4,
            },
        ],
        models: vec![
            ModelUsage {
                name: "gpt-5.4-codex".to_owned(),
                source: "Codex".to_owned(),
                tokens: (total as f32 * 0.315) as u64,
                conversations: 4,
                percent: 31.5,
            },
            ModelUsage {
                name: "gpt-5.4-mini".to_owned(),
                source: "Codex".to_owned(),
                tokens: (total as f32 * 0.158) as u64,
                conversations: 1,
                percent: 15.8,
            },
            ModelUsage {
                name: "deepseek-v4.1-flash".to_owned(),
                source: "DeepSeek Harness".to_owned(),
                tokens: (total as f32 * 0.143) as u64,
                conversations: 2,
                percent: 14.3,
            },
            ModelUsage {
                name: "deepseek-v4.1-pro".to_owned(),
                source: "DeepSeek Harness".to_owned(),
                tokens: (total as f32 * 0.107) as u64,
                conversations: 1,
                percent: 10.7,
            },
            ModelUsage {
                name: "gpt-5.2".to_owned(),
                source: "Codex".to_owned(),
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
}

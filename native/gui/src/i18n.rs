//! Minimal locale plumbing for the ported pages.
//!
//! The Electron pages resolve keys through `shared/locales/*.js`. The GUI keeps
//! the same habit but stores the pair next to the page code: ported pages call
//! [`pick`] with the Simplified Chinese and English copy, and Traditional
//! Chinese falls back to Simplified Chinese until its table is ported.
//!
//! This keeps each ported page self-contained while the remaining routes are
//! still living in the WebView build.

use std::collections::HashMap;
use std::sync::OnceLock;

type Tables = HashMap<String, HashMap<String, String>>;

static TABLES: OnceLock<Tables> = OnceLock::new();

fn tables() -> &'static Tables {
    TABLES.get_or_init(|| {
        serde_json::from_str(include_str!("../assets/locales.json")).unwrap_or_default()
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Language {
    ZhCn,
    ZhTw,
    EnUs,
}

impl Language {
    pub fn parse(value: &str) -> Option<Self> {
        match value.to_ascii_lowercase().replace('_', "-").as_str() {
            "zh" | "zh-cn" | "zh-hans" => Some(Self::ZhCn),
            "zh-tw" | "zh-hant" | "zh-hk" => Some(Self::ZhTw),
            "en" | "en-us" | "en-gb" => Some(Self::EnUs),
            _ => None,
        }
    }

    pub fn from_setting(value: &str) -> Self {
        Self::parse(value).unwrap_or(Self::ZhCn)
    }

    pub fn code(self) -> &'static str {
        match self {
            Self::ZhCn => "zh-CN",
            Self::ZhTw => "zh-TW",
            Self::EnUs => "en-US",
        }
    }

    pub fn is_english(self) -> bool {
        self == Self::EnUs
    }
}

/// Pick the copy for the active language. Traditional Chinese currently falls
/// back to Simplified Chinese instead of showing English.
pub fn pick(lang: Language, zh_cn: &'static str, en_us: &'static str) -> &'static str {
    if lang.is_english() {
        en_us
    } else {
        zh_cn
    }
}

/// Pick copy with a dedicated Traditional Chinese string.
pub fn pick3(
    lang: Language,
    zh_cn: &'static str,
    zh_tw: &'static str,
    en_us: &'static str,
) -> &'static str {
    match lang {
        Language::ZhCn => zh_cn,
        Language::ZhTw => zh_tw,
        Language::EnUs => en_us,
    }
}

/// Resolve a locale key produced by `scripts/export-gui-locales.js`.
///
/// `key` is a `&'static str` because every call site uses a literal; keeping
/// that bound lets a missing key fall back to the key itself without leaking a
/// per-frame allocation.
pub fn t(lang: Language, key: &'static str) -> &'static str {
    tables()
        .get(lang.code())
        .and_then(|table| table.get(key))
        .map(String::as_str)
        .unwrap_or(key)
}

/// Replace the only placeholder used by the status rail today.
pub fn format_configured(lang: Language, configured: usize, total: usize) -> String {
    t(lang, "config.status.hotkey-configured")
        .replace("{configured}", &configured.to_string())
        .replace("{total}", &total.to_string())
}

/// Format a count using the locale table when a page can pass a key.
pub fn format_count(lang: Language, key: &'static str, count: usize) -> String {
    t(lang, key).replace("{count}", &count.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_three_locales() {
        assert_eq!(Language::parse("zh-CN"), Some(Language::ZhCn));
        assert_eq!(Language::parse("zh-TW"), Some(Language::ZhTw));
        assert_eq!(Language::parse("en-US"), Some(Language::EnUs));
        assert_eq!(Language::parse("fr"), None);
        assert_eq!(Language::from_setting("garbage"), Language::ZhCn);
    }

    #[test]
    fn traditional_chinese_falls_back_to_simplified() {
        assert_eq!(
            pick(Language::ZhTw, "快捷功能", "Quick actions"),
            "快捷功能"
        );
        assert_eq!(
            pick(Language::EnUs, "快捷功能", "Quick actions"),
            "Quick actions"
        );
    }
}

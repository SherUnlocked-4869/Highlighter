//! Information architecture shared by the sidebar and the page dispatcher.
//! Order and grouping match `config/config.html`; the GUI is not allowed to
//! re-arrange navigation while the layout-parity milestone is in progress.

use crate::i18n::{pick, t, Language};
use crate::icons::Icon;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Route {
    Home,
    Translation,
    Chat,
    History,
    Recording,
    DeviceBattery,
    SelectionToolbar,
    LocalSearch,
    Clipboard,
    Usage,
    SettingsGeneral,
    SettingsFunction,
    Models,
    SettingsSystem,
    About,
}

pub struct NavGroup {
    pub title_key: &'static str,
    pub routes: &'static [Route],
}

pub const NAV_GROUPS: &[NavGroup] = &[
    NavGroup {
        title_key: "",
        routes: &[Route::Home],
    },
    NavGroup {
        title_key: "config.nav.toolbox",
        routes: &[
            Route::Translation,
            Route::Chat,
            Route::History,
            Route::Recording,
            Route::DeviceBattery,
        ],
    },
    NavGroup {
        title_key: "config.nav.tool-settings",
        routes: &[
            Route::SelectionToolbar,
            Route::LocalSearch,
            Route::Clipboard,
            Route::Usage,
        ],
    },
    NavGroup {
        title_key: "config.nav.settings",
        routes: &[
            Route::SettingsGeneral,
            Route::SettingsFunction,
            Route::Models,
            Route::SettingsSystem,
        ],
    },
];

impl Route {
    pub const ALL: &'static [Route] = &[
        Route::Home,
        Route::Translation,
        Route::Chat,
        Route::History,
        Route::Recording,
        Route::DeviceBattery,
        Route::SelectionToolbar,
        Route::LocalSearch,
        Route::Clipboard,
        Route::Usage,
        Route::SettingsGeneral,
        Route::SettingsFunction,
        Route::Models,
        Route::SettingsSystem,
        Route::About,
    ];

    pub fn key(self) -> &'static str {
        match self {
            Route::Home => "home",
            Route::Translation => "translation",
            Route::Chat => "chat",
            Route::History => "history",
            Route::Recording => "recording",
            Route::DeviceBattery => "device-battery",
            Route::SelectionToolbar => "selection-toolbar",
            Route::LocalSearch => "local-search",
            Route::Clipboard => "clipboard-history",
            Route::Usage => "usage",
            Route::SettingsGeneral => "settings-general",
            Route::SettingsFunction => "settings-function",
            Route::Models => "models",
            Route::SettingsSystem => "settings-system",
            Route::About => "about",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        let value = value.trim().trim_start_matches('#');
        Self::ALL.iter().copied().find(|route| {
            route.key() == value
                || route.key().replace(['-', '_'], "") == value.replace(['-', '_'], "")
        })
    }

    pub fn title(self, lang: Language) -> &'static str {
        match self {
            Route::Home => t(lang, "config.route.home"),
            Route::Translation => t(lang, "config.route.translation"),
            Route::Chat => t(lang, "config.route.chat"),
            Route::History => t(lang, "config.route.history"),
            Route::Recording => t(lang, "config.route.recording"),
            Route::DeviceBattery => t(lang, "config.route.device-battery"),
            Route::SelectionToolbar => t(lang, "config.route.selection-toolbar"),
            Route::LocalSearch => t(lang, "config.route.local-search"),
            Route::Clipboard => t(lang, "clipboard.title"),
            Route::Usage => t(lang, "config.route.usage"),
            Route::SettingsGeneral => t(lang, "config.route.settings-general"),
            Route::SettingsFunction => t(lang, "config.route.settings-function"),
            Route::Models => t(lang, "config.route.models"),
            Route::SettingsSystem => t(lang, "config.route.settings-system"),
            Route::About => t(lang, "config.route.about"),
        }
    }

    pub fn description(self, lang: Language) -> &'static str {
        match self {
            Route::Home => t(lang, "config.home.description"),
            Route::Translation => pick(
                lang,
                "翻译选区或剪贴板文本。",
                "Translate a selection or clipboard text.",
            ),
            Route::Chat => pick(
                lang,
                "与本地配置的模型对话。",
                "Chat with a locally configured model.",
            ),
            Route::History => t(lang, "config.history.description"),
            Route::Recording => pick(
                lang,
                "录制屏幕、窗口或区域并导出视频。",
                "Record a screen, window or region and export a video.",
            ),
            Route::DeviceBattery => pick(
                lang,
                "查看鼠标、键盘、耳机和笔记本的电量。",
                "Battery levels for mice, keyboards, headphones and laptops.",
            ),
            Route::SelectionToolbar => pick(
                lang,
                "配置划词工具栏的动作与外观。",
                "Configure the selection toolbar actions and appearance.",
            ),
            Route::LocalSearch => pick(
                lang,
                "搜索本机文件内容和文件名。",
                "Search local file names and content.",
            ),
            Route::Clipboard => t(lang, "clipboard.description"),
            Route::Usage => pick(
                lang,
                "本机 AI CLI 的 Token 用量；只读日志，仅存计数，不上传任何内容。",
                "Token usage from local AI CLIs. Read-only logs, counts only, nothing uploaded.",
            ),
            Route::SettingsGeneral => t(lang, "config.settings-general.description"),
            Route::SettingsFunction => pick(
                lang,
                "截图、长截图与录制的默认行为。",
                "Defaults for capture, long capture and recording.",
            ),
            Route::Models => t(lang, "config.models.description"),
            Route::SettingsSystem => t(lang, "config.settings-system.description"),
            Route::About => pick(
                lang,
                "版本、数据目录与开源致谢。",
                "Version, data directory and open-source credits.",
            ),
        }
    }

    pub fn icon(self) -> Icon {
        match self {
            Route::Home => Icon::Lightning,
            Route::Translation => Icon::Translate,
            Route::Chat => Icon::Robot,
            Route::History => Icon::History,
            Route::Recording => Icon::Record,
            Route::DeviceBattery => Icon::Battery,
            Route::SelectionToolbar => Icon::TextStyle,
            Route::LocalSearch => Icon::Search,
            Route::Clipboard => Icon::History,
            Route::Usage => Icon::Usage,
            Route::SettingsGeneral => Icon::Layout,
            Route::SettingsFunction => Icon::Settings,
            Route::Models => Icon::Model,
            Route::SettingsSystem => Icon::System,
            Route::About => Icon::Info,
        }
    }

    pub fn shows_status_rail(self) -> bool {
        // Matches the WebView rule in config/routes/shared.js: the rail only
        // answers "what can the app do right now?" on these three routes.
        matches!(self, Route::Home | Route::SettingsFunction | Route::Models)
    }

    /// Routes with a native implementation. The rest render a deliberate,
    /// styled migration placeholder so navigation and layout stay complete.
    pub fn is_ported(self) -> bool {
        matches!(
            self,
            Route::Home
                | Route::History
                | Route::Usage
                | Route::SettingsGeneral
                | Route::Clipboard
                | Route::About
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn navigation_covers_every_route_exactly_once() {
        let mut seen = Vec::new();
        for group in NAV_GROUPS {
            for route in group.routes {
                assert!(!seen.contains(route), "duplicate {route:?}");
                seen.push(*route);
            }
        }
        seen.push(Route::About);
        assert_eq!(seen.len(), Route::ALL.len());
        for route in Route::ALL {
            assert!(seen.contains(route), "missing {route:?}");
        }
    }

    #[test]
    fn keys_round_trip() {
        for route in Route::ALL {
            assert_eq!(Route::parse(route.key()), Some(*route));
        }
        assert_eq!(Route::parse("nope"), None);
    }

    #[test]
    fn about_is_the_only_bottom_item() {
        assert!(!NAV_GROUPS
            .iter()
            .any(|group| group.routes.contains(&Route::About)));
    }
}

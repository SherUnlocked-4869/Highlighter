//! 快捷功能 (Quick actions): the default page of the main window.

use egui::{RichText, Ui};

use crate::data::Workspace;
use crate::i18n::{pick, t};
use crate::icons::Icon;
use crate::theme::display_font;
use crate::ui::widgets;
use crate::ui::PageCtx;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HomeTab {
    Screenshot,
    Ai,
    Translation,
    Video,
    Other,
    Shortcuts,
}

impl HomeTab {
    pub const ORDER: [HomeTab; 6] = [
        HomeTab::Screenshot,
        HomeTab::Ai,
        HomeTab::Translation,
        HomeTab::Video,
        HomeTab::Other,
        HomeTab::Shortcuts,
    ];

    fn key(self) -> &'static str {
        match self {
            Self::Screenshot => "config.group.screenshot",
            Self::Ai => "config.group.ai",
            Self::Translation => "config.group.translation",
            Self::Video => "config.group.video",
            Self::Other => "config.group.other",
            Self::Shortcuts => "config.home.tab-shortcuts",
        }
    }
}

pub struct HomeState {
    pub tab: HomeTab,
    pub recording_shortcut: Option<String>,
}

impl Default for HomeState {
    fn default() -> Self {
        Self {
            tab: HomeTab::Screenshot,
            recording_shortcut: None,
        }
    }
}

#[derive(Clone, Copy)]
struct Function {
    id: &'static str,
    label: &'static str,
    description: &'static str,
    icon: Icon,
}

const SCREENSHOT: &[Function] = &[
    Function {
        id: "screenshot",
        label: "config.function.screenshot",
        description: "config.function.screenshot-description",
        icon: Icon::Screenshot,
    },
    Function {
        id: "screenshotDelay",
        label: "config.function.screenshot-delay",
        description: "config.function.screenshot-delay-description",
        icon: Icon::Timer,
    },
    Function {
        id: "screenshotFixed",
        label: "config.function.screenshot-fixed",
        description: "config.function.screenshot-fixed-description",
        icon: Icon::Pin,
    },
    Function {
        id: "screenshotOcr",
        label: "config.function.screenshot-ocr",
        description: "config.function.screenshot-ocr-description",
        icon: Icon::Ocr,
    },
    Function {
        id: "screenshotTable",
        label: "config.function.screenshot-table",
        description: "config.function.screenshot-table-description",
        icon: Icon::Table,
    },
    Function {
        id: "screenshotQr",
        label: "config.function.screenshot-qr",
        description: "config.function.screenshot-qr-description",
        icon: Icon::Qr,
    },
    Function {
        id: "screenshotOcrTranslate",
        label: "config.function.screenshot-ocr-translate",
        description: "config.function.screenshot-ocr-translate-description",
        icon: Icon::Translate,
    },
    Function {
        id: "screenshotCopy",
        label: "config.function.screenshot-copy",
        description: "config.function.screenshot-copy-description",
        icon: Icon::Copy,
    },
    Function {
        id: "screenshotLong",
        label: "config.function.screenshot-long",
        description: "config.function.screenshot-long-description",
        icon: Icon::LongCapture,
    },
    Function {
        id: "screenshotFullScreen",
        label: "config.function.screenshot-full-screen",
        description: "config.function.screenshot-full-screen-description",
        icon: Icon::Fullscreen,
    },
    Function {
        id: "screenshotFocusedWindow",
        label: "config.function.screenshot-focused-window",
        description: "config.function.screenshot-focused-window-description",
        icon: Icon::Focus,
    },
];

const AI: &[Function] = &[
    Function {
        id: "chat",
        label: "config.function.chat",
        description: "config.function.chat-description",
        icon: Icon::Robot,
    },
    Function {
        id: "chatSelectText",
        label: "config.function.chat-select-text",
        description: "config.function.chat-select-text-description",
        icon: Icon::TextStyleOne,
    },
    Function {
        id: "explainClipboard",
        label: "config.function.explain-clipboard",
        description: "config.function.explain-clipboard-description",
        icon: Icon::Robot,
    },
];

const TRANSLATION: &[Function] = &[
    Function {
        id: "translation",
        label: "config.function.translation",
        description: "config.function.translation-description",
        icon: Icon::Translate,
    },
    Function {
        id: "translationSelectText",
        label: "config.function.translation-select-text",
        description: "config.function.translation-select-text-description",
        icon: Icon::Translation,
    },
];

const VIDEO: &[Function] = &[
    Function {
        id: "videoRecord",
        label: "config.function.video-record",
        description: "config.function.video-record-description",
        icon: Icon::Record,
    },
    Function {
        id: "openRecording",
        label: "config.function.open-recording",
        description: "config.function.open-recording-description",
        icon: Icon::Record,
    },
    Function {
        id: "recordRegion",
        label: "config.function.record-region",
        description: "config.function.record-region-description",
        icon: Icon::Select,
    },
    Function {
        id: "recordFullscreen",
        label: "config.function.record-fullscreen",
        description: "config.function.record-fullscreen-description",
        icon: Icon::Record,
    },
    Function {
        id: "recordPauseResume",
        label: "config.function.record-pause-resume",
        description: "config.function.record-pause-resume-description",
        icon: Icon::Timer,
    },
    Function {
        id: "recordFinish",
        label: "config.function.record-finish",
        description: "config.function.record-finish-description",
        icon: Icon::Save,
    },
];

const SEARCH: &[Function] = &[Function {
    id: "localSearch",
    label: "config.function.local-search",
    description: "config.function.local-search-description",
    icon: Icon::Search,
}];

const OTHER: &[Function] = &[
    Function {
        id: "openClipboardHistory",
        label: "clipboard.title",
        description: "clipboard.description",
        icon: Icon::History,
    },
    Function {
        id: "fixedContent",
        label: "config.function.fixed-content",
        description: "config.function.fixed-content-description",
        icon: Icon::Pin,
    },
    Function {
        id: "fullScreenDraw",
        label: "config.function.full-screen-draw",
        description: "config.function.full-screen-draw-description",
        icon: Icon::Draw,
    },
    Function {
        id: "toggleFixedContentVisibility",
        label: "config.function.toggle-fixed-content-visibility",
        description: "config.function.toggle-fixed-content-visibility-description",
        icon: Icon::Preview,
    },
    Function {
        id: "openImageSaveFolder",
        label: "config.function.open-image-save-folder",
        description: "config.function.open-image-save-folder-description",
        icon: Icon::FolderOpen,
    },
    Function {
        id: "openCaptureHistory",
        label: "config.function.open-capture-history",
        description: "config.function.open-capture-history-description",
        icon: Icon::History,
    },
    Function {
        id: "screenshotQuickSave",
        label: "config.function.screenshot-quick-save",
        description: "config.function.screenshot-quick-save-description",
        icon: Icon::Save,
    },
    Function {
        id: "screenshotSaveAs",
        label: "config.function.screenshot-save-as",
        description: "config.function.screenshot-save-as-description",
        icon: Icon::Save,
    },
    Function {
        id: "togglePinClickThrough",
        label: "config.function.toggle-pin-click-through",
        description: "config.function.toggle-pin-click-through-description",
        icon: Icon::Pin,
    },
    Function {
        id: "toggleTranslationProxy",
        label: "config.function.toggle-translation-proxy",
        description: "config.function.toggle-translation-proxy-description",
        icon: Icon::Lightning,
    },
];

fn group(tab: HomeTab) -> &'static [Function] {
    match tab {
        HomeTab::Screenshot => SCREENSHOT,
        HomeTab::Ai => AI,
        HomeTab::Translation => TRANSLATION,
        HomeTab::Video => VIDEO,
        HomeTab::Other => OTHER,
        HomeTab::Shortcuts => &[],
    }
}

fn all_functions() -> impl Iterator<Item = &'static Function> {
    SCREENSHOT
        .iter()
        .chain(AI)
        .chain(TRANSLATION)
        .chain(VIDEO)
        .chain(SEARCH)
        .chain(OTHER)
}

pub fn render(ui: &mut Ui, data: &Workspace, state: &mut HomeState, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    let palette = ctx.palette;
    widgets::page_header(
        ui,
        palette,
        crate::ui::Route::Home.title(lang),
        crate::ui::Route::Home.description(lang),
        |_ui| {},
    );

    if !data.settings.system.first_run_guidance_done {
        first_run_card(ui, ctx);
        ui.add_space(18.0);
    }

    let labels: Vec<&str> = HomeTab::ORDER
        .iter()
        .map(|tab| t(lang, tab.key()))
        .collect();
    let mut index = HomeTab::ORDER
        .iter()
        .position(|tab| *tab == state.tab)
        .unwrap_or(0);
    if widgets::tabs(ui, palette, &labels, &mut index) {
        state.tab = HomeTab::ORDER[index];
    }
    ui.add_space(16.0);

    widgets::section_title(ui, palette, t(lang, state.tab.key()));
    let functions: Vec<&Function> = if state.tab == HomeTab::Shortcuts {
        all_functions().collect()
    } else {
        group(state.tab).iter().collect()
    };

    for (position, function) in functions.iter().enumerate() {
        let shortcut = data.shortcut(function.id);
        let recording = state
            .recording_shortcut
            .as_deref()
            .is_some_and(|id| id == function.id);
        let (row, badge) = widgets::function_row(
            ui,
            palette,
            ctx.icons,
            function.icon,
            t(lang, function.label),
            if state.tab == HomeTab::Shortcuts {
                ""
            } else {
                t(lang, function.description)
            },
            shortcut,
            recording,
        );
        if row.clicked() {
            ctx.toast(format!(
                "{} · {}{}",
                t(lang, function.label),
                pick(
                    lang,
                    "该动作仍由主进程执行，原生接入将在下一阶段完成。",
                    "This action still runs in the main process; native wiring lands next."
                ),
                ""
            ));
        }
        if badge.clicked() {
            if state.recording_shortcut.as_deref() == Some(function.id) {
                state.recording_shortcut = None;
            } else {
                state.recording_shortcut = Some(function.id.to_owned());
                ctx.toast(pick(
                    lang,
                    "快捷键录入需要主进程的全局键盘钩子，当前仅展示。",
                    "Shortcut recording needs the main process keyboard hook; this is display-only for now.",
                ));
            }
        }
        if position + 1 < functions.len() {
            ui.add_space(8.0);
        }
    }
}

fn first_run_card(ui: &mut Ui, ctx: &mut PageCtx) {
    let lang = ctx.lang;
    let palette = ctx.palette;
    widgets::card(ui, palette, |ui| {
        ui.add_space(16.0);
        ui.horizontal(|ui| {
            ui.add_space(18.0);
            ui.label(
                RichText::new(t(lang, "config.first-run.title"))
                    .font(display_font(17.0))
                    .color(palette.ink),
            );
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                ui.add_space(18.0);
                if widgets::button(
                    ui,
                    palette,
                    t(lang, "config.first-run.dismiss"),
                    widgets::ButtonKind::Subtle,
                )
                .clicked()
                {
                    ctx.toast(pick(
                        lang,
                        "首次引导已关闭（预览）",
                        "First-run guidance dismissed (preview)",
                    ));
                }
            });
        });
        ui.add_space(4.0);
        ui.horizontal(|ui| {
            ui.add_space(18.0);
            ui.label(
                RichText::new(t(lang, "config.first-run.description"))
                    .size(12.0)
                    .color(palette.muted),
            );
        });
        ui.add_space(12.0);
        ui.horizontal(|ui| {
            ui.add_space(18.0);
            if widgets::button(
                ui,
                palette,
                t(lang, "config.first-run.try-screenshot"),
                widgets::ButtonKind::Primary,
            )
            .clicked()
            {
                ctx.toast(pick(
                    lang,
                    "截图动作由主进程执行",
                    "Capture runs in the main process",
                ));
            }
            if widgets::button(
                ui,
                palette,
                t(lang, "config.first-run.shortcuts"),
                widgets::ButtonKind::Default,
            )
            .clicked()
            {
                ctx.toast(pick(lang, "快捷键页已切换", "Shortcut tab selected"));
            }
        });
        ui.add_space(16.0);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_function_groups_have_unique_ids() {
        let mut ids = std::collections::BTreeSet::new();
        for function in all_functions() {
            assert!(ids.insert(function.id), "duplicate {}", function.id);
        }
        assert_eq!(ids.len(), 33);
    }

    #[test]
    fn default_tab_is_screenshot() {
        assert_eq!(HomeState::default().tab, HomeTab::Screenshot);
    }
}

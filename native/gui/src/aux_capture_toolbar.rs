//! Native capture selection/annotation toolbar seed (`--window capture-toolbar`).
//!
//! The full capture overlay (selection, annotation canvas, text editor, mosaic,
//! compositor) still lives in `capture/capture.js`. This module is the native
//! toolbar shell: the tool buttons (select, shapes, pen, highlight, blur, text,
//! serial, watermark, magnifier) plus undo/redo/copy/pin/save/close actions, with
//! the active tool and undo/redo availability driven by state.

use egui::{Align, CornerRadius, Layout, RichText, Stroke, StrokeKind, Ui, UiBuilder, Vec2};

use crate::i18n::{t, Language};
use crate::theme::{display_font, Palette};
use crate::ui::widgets::{self, ButtonKind};

/// The annotation tools of the capture toolbar.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum CaptureTool {
    #[default]
    Select,
    Rect,
    Ellipse,
    Arrow,
    Line,
    Pen,
    Highlight,
    Blur,
    Text,
    Serial,
    Watermark,
    Magnifier,
}

impl CaptureTool {
    pub fn parse(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "rect" => Self::Rect,
            "ellipse" => Self::Ellipse,
            "arrow" => Self::Arrow,
            "line" => Self::Line,
            "pen" => Self::Pen,
            "highlight" => Self::Highlight,
            "blur" => Self::Blur,
            "text" => Self::Text,
            "serial" => Self::Serial,
            "watermark" => Self::Watermark,
            "magnifier" => Self::Magnifier,
            _ => Self::Select,
        }
    }

    pub fn all() -> [CaptureTool; 12] {
        [
            Self::Select,
            Self::Rect,
            Self::Ellipse,
            Self::Arrow,
            Self::Line,
            Self::Pen,
            Self::Highlight,
            Self::Blur,
            Self::Text,
            Self::Serial,
            Self::Watermark,
            Self::Magnifier,
        ]
    }

    pub fn label_key(self) -> &'static str {
        match self {
            Self::Select => "capture.toolbar.select-tip",
            Self::Rect => "capture.toolbar.rect",
            Self::Ellipse => "capture.toolbar.ellipse",
            Self::Arrow => "capture.toolbar.arrow",
            Self::Line => "capture.toolbar.line",
            Self::Pen => "capture.toolbar.pen",
            Self::Highlight => "capture.toolbar.highlight",
            Self::Blur => "capture.toolbar.blur",
            Self::Text => "capture.toolbar.text",
            Self::Serial => "capture.toolbar.serial",
            Self::Watermark => "capture.toolbar.watermark",
            Self::Magnifier => "capture.toolbar.magnifier",
        }
    }

    pub fn id(self) -> &'static str {
        match self {
            Self::Select => "select",
            Self::Rect => "rect",
            Self::Ellipse => "ellipse",
            Self::Arrow => "arrow",
            Self::Line => "line",
            Self::Pen => "pen",
            Self::Highlight => "highlight",
            Self::Blur => "blur",
            Self::Text => "text",
            Self::Serial => "serial",
            Self::Watermark => "watermark",
            Self::Magnifier => "magnifier",
        }
    }
}

/// State the host keeps for the native toolbar.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CaptureToolbarState {
    pub tool: CaptureTool,
    pub can_undo: bool,
    pub can_redo: bool,
    /// Whether a selection exists (actions copy/pin/save only then make sense).
    pub has_selection: bool,
}

impl Default for CaptureToolbarState {
    fn default() -> Self {
        Self {
            tool: CaptureTool::Select,
            can_undo: false,
            can_redo: false,
            has_selection: true,
        }
    }
}

impl CaptureToolbarState {
    /// Apply a `capture.toolbar-state` snapshot from the main process.
    pub fn parse(json: &serde_json::Value) -> Self {
        Self {
            tool: json
                .get("tool")
                .and_then(serde_json::Value::as_str)
                .map(CaptureTool::parse)
                .unwrap_or_default(),
            can_undo: json
                .get("canUndo")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false),
            can_redo: json
                .get("canRedo")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false),
            has_selection: json
                .get("hasSelection")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(true),
        }
    }

    /// Adopt one polled `capture.toolbar-state` snapshot.
    ///
    /// A tool the user just clicked is applied locally *before* the bridge round trip
    /// finishes, so a poll answer that still carries the previous tool is stale: keep
    /// the local highlight and let main echo the click. Any other snapshot (and a
    /// snapshot that already agrees with the pending click) is adopted as-is.
    pub fn adopt_polled(&mut self, next: Self, pending_tool: Option<CaptureTool>) -> bool {
        if matches!(pending_tool, Some(tool) if tool != next.tool) {
            return false;
        }
        *self = next;
        true
    }
}

/// Screen-DIP placement of the toolbar window, carried as `windowBounds` in the
/// capture-toolbar payload (the Electron domain computes it inside the display work
/// area). The host applies it with `ViewportBuilder::with_position` before showing the
/// window; `None` keeps the platform default (centred).
pub fn window_bounds(json: &serde_json::Value) -> Option<[f32; 4]> {
    let bounds = json.get("windowBounds")?;
    let x = bounds.get("x")?.as_f64()? as f32;
    let y = bounds.get("y")?.as_f64()? as f32;
    let width = bounds
        .get("width")
        .and_then(serde_json::Value::as_f64)
        .unwrap_or(1260.0) as f32;
    let height = bounds
        .get("height")
        .and_then(serde_json::Value::as_f64)
        .unwrap_or(150.0) as f32;
    if !x.is_finite() || !y.is_finite() || width < 80.0 || height < 60.0 {
        return None;
    }
    Some([x, y, width, height])
}

/// What the host should forward to the capture domain.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum CaptureToolbarAction {
    #[default]
    None,
    SelectTool(CaptureTool),
    Undo,
    Redo,
    Copy,
    Pin,
    Save,
    Close,
}

/// Borrowed host services needed by [`render`].
pub struct CaptureToolbarCtx<'a> {
    pub palette: &'a Palette,
    pub lang: Language,
}

/// Draw one frame of the capture toolbar shell.
pub fn render(
    ui: &mut Ui,
    state: &mut CaptureToolbarState,
    ctx: &CaptureToolbarCtx<'_>,
) -> CaptureToolbarAction {
    let palette = ctx.palette;
    let lang = ctx.lang;
    let mut action = CaptureToolbarAction::None;
    let viewport = ui.max_rect();
    ui.painter()
        .rect_filled(viewport, CornerRadius::same(0), palette.bg);
    let card = viewport.shrink(8.0);
    if card.width() < 120.0 || card.height() < 36.0 {
        return action;
    }
    ui.painter().rect(
        card,
        CornerRadius::same(palette.radius_lg),
        palette.surface,
        Stroke::new(1.0_f32, palette.line_2),
        StrokeKind::Inside,
    );
    let inner = card.shrink2(Vec2::new(10.0, 8.0));
    let mut body = ui.new_child(
        UiBuilder::new()
            .max_rect(inner)
            .layout(Layout::left_to_right(Align::Center)),
    );
    body.spacing_mut().item_spacing = Vec2::new(4.0, 4.0);

    body.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing.x = 4.0;
        for tool in CaptureTool::all() {
            let selected = state.tool == tool;
            let response = widgets::button(
                ui,
                palette,
                t(lang, tool.label_key()),
                if selected {
                    ButtonKind::Primary
                } else {
                    ButtonKind::Subtle
                },
            );
            if response.clicked() {
                state.tool = tool;
                action = CaptureToolbarAction::SelectTool(tool);
            }
        }
        ui.add_space(6.0);
        ui.add(egui::Separator::default().vertical());
        ui.add_space(6.0);
        ui.add_enabled_ui(state.can_undo, |ui| {
            if widgets::button(
                ui,
                palette,
                t(lang, "capture.toolbar.undo"),
                ButtonKind::Subtle,
            )
            .clicked()
            {
                action = CaptureToolbarAction::Undo;
            }
        });
        ui.add_enabled_ui(state.can_redo, |ui| {
            if widgets::button(
                ui,
                palette,
                t(lang, "capture.toolbar.redo"),
                ButtonKind::Subtle,
            )
            .clicked()
            {
                action = CaptureToolbarAction::Redo;
            }
        });
        ui.add_space(6.0);
        ui.add(egui::Separator::default().vertical());
        ui.add_space(6.0);
        if widgets::button(
            ui,
            palette,
            t(lang, "capture.toolbar.copy"),
            ButtonKind::Default,
        )
        .clicked()
            && state.has_selection
        {
            action = CaptureToolbarAction::Copy;
        }
        if widgets::button(
            ui,
            palette,
            t(lang, "capture.toolbar.pin"),
            ButtonKind::Default,
        )
        .clicked()
            && state.has_selection
        {
            action = CaptureToolbarAction::Pin;
        }
        if widgets::button(
            ui,
            palette,
            t(lang, "capture.toolbar.save"),
            ButtonKind::Default,
        )
        .clicked()
            && state.has_selection
        {
            action = CaptureToolbarAction::Save;
        }
        if widgets::button(
            ui,
            palette,
            t(lang, "capture.toolbar.close"),
            ButtonKind::Danger,
        )
        .clicked()
        {
            action = CaptureToolbarAction::Close;
        }
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            ui.add(
                egui::Label::new(
                    RichText::new(t(lang, "capture.toolbar.select"))
                        .font(display_font(11.0))
                        .color(palette.muted),
                )
                .truncate(),
            );
        });
    });
    action
}

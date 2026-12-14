//! Arke-inspired design system for the native pages.
//!
//! Layout metrics are deliberately copied from the WebView build
//! (`config/config.css`): 224px sidebar, 76px brand block, 48px titlebar,
//! 34px status rail, 24px content padding and a 980px content column. Only the
//! material, colour and type treatment follow the Arke reference: warm paper
//! surfaces, a single orange accent, soft rounded cards and a quiet depth
//! ladder instead of borders everywhere.

use egui::{
    Color32, Context, CornerRadius, FontFamily, FontId, Stroke, TextStyle, Theme as EguiTheme,
    Visuals,
};

pub const SIDEBAR_WIDTH: f32 = 224.0;
pub const BRAND_HEIGHT: f32 = 76.0;
pub const TITLEBAR_HEIGHT: f32 = 48.0;
pub const STATUS_RAIL_HEIGHT: f32 = 34.0;
pub const CONTENT_PADDING: f32 = 24.0;
pub const CONTENT_MAX_WIDTH: f32 = 980.0;
pub const NAV_ROW_HEIGHT: f32 = 40.0;
pub const ACTION_MIN_HEIGHT: f32 = 30.0;
pub const FORM_ROW_HEIGHT: f32 = 48.0;
pub const DEFAULT_WINDOW_WIDTH: f32 = 1120.0;
pub const DEFAULT_WINDOW_HEIGHT: f32 = 760.0;
pub const MIN_WINDOW_WIDTH: f32 = 880.0;
pub const MIN_WINDOW_HEIGHT: f32 = 620.0;

/// The user-facing theme preference stored in `settings.theme`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ThemeMode {
    Auto,
    Light,
    Dark,
}

impl ThemeMode {
    pub fn parse(value: &str) -> Option<Self> {
        match value.to_ascii_lowercase().as_str() {
            "system" | "auto" | "default" => Some(Self::Auto),
            "light" => Some(Self::Light),
            "dark" => Some(Self::Dark),
            _ => None,
        }
    }

    pub fn from_setting(value: &str) -> Self {
        Self::parse(value).unwrap_or(Self::Auto)
    }

    pub fn label(self, lang: crate::i18n::Language) -> &'static str {
        match self {
            Self::Auto => crate::i18n::pick(lang, "跟随系统", "System"),
            Self::Light => crate::i18n::pick(lang, "浅色", "Light"),
            Self::Dark => crate::i18n::pick(lang, "深色", "Dark"),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Light,
    Dark,
}

/// A complete resolved colour set. Pages never hardcode a colour: they receive
/// this palette through `PageCtx`.
#[derive(Clone, Debug)]
pub struct Palette {
    pub mode: Mode,
    pub bg_top: Color32,
    pub bg: Color32,
    pub sidebar: Color32,
    pub titlebar: Color32,
    pub rail: Color32,
    pub surface: Color32,
    pub surface_2: Color32,
    pub surface_3: Color32,
    pub line: Color32,
    pub line_2: Color32,
    pub ink: Color32,
    pub ink_2: Color32,
    pub muted: Color32,
    pub faint: Color32,
    pub primary: Color32,
    pub primary_text: Color32,
    pub on_primary: Color32,
    pub primary_soft: Color32,
    pub selected: Color32,
    pub ok: Color32,
    pub warn: Color32,
    pub danger: Color32,
    pub shadow: Color32,
    pub shadow_strong: Color32,
    pub glass_highlight: Color32,
    pub radius_sm: u8,
    pub radius: u8,
    pub radius_lg: u8,
}

#[derive(Clone, Debug)]
pub struct Theme {
    pub mode: Mode,
    pub accent: Color32,
    pub radius: f32,
    pub palette: Palette,
}

impl Theme {
    pub fn new(mode: Mode, accent: Color32, radius: f32) -> Self {
        let palette = Palette::new(mode, accent, radius);
        Self {
            mode,
            accent,
            radius,
            palette,
        }
    }

    pub fn resolve_mode(preference: ThemeMode, ctx: &Context) -> Mode {
        match preference {
            ThemeMode::Light => Mode::Light,
            ThemeMode::Dark => Mode::Dark,
            ThemeMode::Auto => match ctx.theme() {
                EguiTheme::Dark => Mode::Dark,
                _ => Mode::Light,
            },
        }
    }

    pub fn apply(&self, ctx: &Context) {
        let palette = &self.palette;
        let dark = self.mode == Mode::Dark;
        let mut visuals = if dark {
            Visuals::dark()
        } else {
            Visuals::light()
        };

        visuals.dark_mode = dark;
        visuals.panel_fill = palette.bg;
        visuals.window_fill = palette.surface;
        visuals.extreme_bg_color = palette.surface_2;
        visuals.faint_bg_color = palette.surface_2;
        visuals.code_bg_color = palette.surface_2;
        visuals.window_stroke = Stroke::new(1.0_f32, palette.line);
        visuals.window_corner_radius = CornerRadius::same(palette.radius_lg);
        visuals.menu_corner_radius = CornerRadius::same(palette.radius);
        visuals.selection.bg_fill = palette.selected;
        visuals.selection.stroke = Stroke::new(1.0_f32, palette.primary_text);
        visuals.hyperlink_color = palette.primary_text;
        visuals.warn_fg_color = palette.warn;
        visuals.error_fg_color = palette.danger;

        let r = CornerRadius::same(palette.radius_sm);
        visuals.widgets.noninteractive.bg_fill = palette.surface;
        visuals.widgets.noninteractive.weak_bg_fill = palette.surface;
        visuals.widgets.noninteractive.bg_stroke = Stroke::new(1.0_f32, palette.line);
        visuals.widgets.noninteractive.fg_stroke = Stroke::new(1.0_f32, palette.ink_2);
        visuals.widgets.noninteractive.corner_radius = r;

        visuals.widgets.inactive.bg_fill = palette.surface_3;
        visuals.widgets.inactive.weak_bg_fill = palette.surface_2;
        visuals.widgets.inactive.bg_stroke = Stroke::new(1.0_f32, palette.line_2);
        visuals.widgets.inactive.fg_stroke = Stroke::new(1.0_f32, palette.ink_2);
        visuals.widgets.inactive.corner_radius = r;

        visuals.widgets.hovered.bg_fill = palette.surface_3;
        visuals.widgets.hovered.weak_bg_fill = palette.surface_2;
        visuals.widgets.hovered.bg_stroke = Stroke::new(1.0_f32, palette.line_2);
        visuals.widgets.hovered.fg_stroke = Stroke::new(1.0_f32, palette.ink);
        visuals.widgets.hovered.corner_radius = r;
        visuals.widgets.hovered.expansion = 0.0;

        visuals.widgets.active.bg_fill = palette.primary_soft;
        visuals.widgets.active.weak_bg_fill = palette.primary_soft;
        visuals.widgets.active.bg_stroke = Stroke::new(1.0_f32, palette.primary);
        visuals.widgets.active.fg_stroke = Stroke::new(1.0_f32, palette.ink);
        visuals.widgets.active.corner_radius = r;
        visuals.widgets.active.expansion = 0.0;

        visuals.widgets.open.bg_fill = palette.surface_3;
        visuals.widgets.open.weak_bg_fill = palette.surface_2;
        visuals.widgets.open.bg_stroke = Stroke::new(1.0_f32, palette.line_2);
        visuals.widgets.open.fg_stroke = Stroke::new(1.0_f32, palette.ink);
        visuals.widgets.open.corner_radius = r;

        ctx.set_visuals(visuals);

        // Keep the visuals that were just installed: Style owns a Visuals copy
        // in egui 0.32, and Style::default() would silently restore the dark
        // defaults underneath every ComboBox and TextEdit.
        let mut style = (*ctx.style()).clone();
        style.spacing.item_spacing = egui::vec2(8.0, 8.0);
        style.spacing.button_padding = egui::vec2(10.0, 4.0);
        style.spacing.interact_size = egui::vec2(36.0, ACTION_MIN_HEIGHT);
        style.spacing.menu_margin = egui::Margin::same(6);
        style.spacing.indent = 16.0;
        style.spacing.scroll.bar_width = 8.0;
        style.spacing.scroll.floating = true;
        style.spacing.scroll.floating_width = 5.0;
        style.spacing.scroll.bar_inner_margin = 3.0;
        style.spacing.scroll.bar_outer_margin = 3.0;
        style.spacing.scroll.dormant_background_opacity = 0.0;

        style
            .text_styles
            .insert(TextStyle::Body, FontId::new(14.0, FontFamily::Proportional));
        style.text_styles.insert(
            TextStyle::Button,
            FontId::new(13.0, FontFamily::Proportional),
        );
        style.text_styles.insert(
            TextStyle::Small,
            FontId::new(11.5, FontFamily::Proportional),
        );
        style
            .text_styles
            .insert(TextStyle::Heading, display_font(17.0));
        style.text_styles.insert(
            TextStyle::Monospace,
            FontId::new(11.5, FontFamily::Monospace),
        );
        ctx.set_style(style);
    }
}

pub fn display_font(size: f32) -> FontId {
    FontId::new(size, FontFamily::Name("display".into()))
}

impl Palette {
    pub fn new(mode: Mode, accent: Color32, radius: f32) -> Self {
        let base = radius.clamp(6.0, 16.0).round() as u8;
        let radius_sm = base.saturating_sub(3).max(5);
        let radius_lg = (base + 5).min(20);

        match mode {
            Mode::Light => {
                let surface = Color32::from_rgb(0xff, 0xfd, 0xf8);
                let primary_text = ensure_contrast(accent, surface, 4.5);
                let on_primary = if relative_luminance(accent) > 0.5 {
                    Color32::from_rgb(0x20, 0x16, 0x0d)
                } else {
                    Color32::from_rgb(0xff, 0xfd, 0xf8)
                };
                let selected = blend(accent, surface, 0.18);
                Self {
                    mode,
                    bg_top: Color32::from_rgb(0xf7, 0xf2, 0xe9),
                    bg: Color32::from_rgb(0xef, 0xe9, 0xde),
                    sidebar: Color32::from_rgb(0xf8, 0xf4, 0xec),
                    titlebar: Color32::from_rgb(0xfa, 0xf6, 0xef),
                    rail: Color32::from_rgb(0xf8, 0xf4, 0xec),
                    surface,
                    surface_2: Color32::from_rgb(0xf4, 0xee, 0xe3),
                    surface_3: Color32::from_rgb(0xff, 0xff, 0xff),
                    line: Color32::from_rgb(0xe8, 0xdd, 0xcc),
                    line_2: Color32::from_rgb(0xd5, 0xc6, 0xb0),
                    ink: Color32::from_rgb(0x21, 0x1d, 0x17),
                    ink_2: Color32::from_rgb(0x3d, 0x37, 0x2e),
                    muted: Color32::from_rgb(0x5b, 0x53, 0x45),
                    faint: Color32::from_rgb(0x75, 0x6b, 0x5c),
                    primary: accent,
                    primary_text,
                    on_primary,
                    primary_soft: blend(accent, surface, 0.12),
                    selected,
                    ok: Color32::from_rgb(0x2e, 0x7d, 0x51),
                    warn: Color32::from_rgb(0x8a, 0x6a, 0x1f),
                    danger: Color32::from_rgb(0xb8, 0x38, 0x2c),
                    shadow: Color32::from_rgba_premultiplied(52, 38, 20, 22),
                    shadow_strong: Color32::from_rgba_premultiplied(52, 38, 20, 48),
                    glass_highlight: Color32::from_rgba_premultiplied(255, 255, 255, 160),
                    radius_sm,
                    radius: base,
                    radius_lg,
                }
            }
            Mode::Dark => {
                let surface = Color32::from_rgb(0x24, 0x21, 0x1c);
                let primary = ensure_contrast(accent, surface, 3.0);
                let primary_text = ensure_contrast(accent, surface, 4.5);
                let on_primary = if relative_luminance(primary) > 0.5 {
                    Color32::from_rgb(0x1b, 0x12, 0x0c)
                } else {
                    Color32::from_rgb(0xf8, 0xf2, 0xe8)
                };
                let selected = blend(primary, surface, 0.22);
                Self {
                    mode,
                    bg_top: Color32::from_rgb(0x19, 0x16, 0x13),
                    bg: Color32::from_rgb(0x15, 0x13, 0x10),
                    sidebar: Color32::from_rgb(0x1d, 0x1a, 0x16),
                    titlebar: Color32::from_rgb(0x1e, 0x1b, 0x17),
                    rail: Color32::from_rgb(0x1c, 0x19, 0x16),
                    surface,
                    surface_2: Color32::from_rgb(0x2a, 0x26, 0x1f),
                    surface_3: Color32::from_rgb(0x30, 0x2b, 0x23),
                    line: Color32::from_rgb(0x3a, 0x34, 0x2b),
                    line_2: Color32::from_rgb(0x4c, 0x44, 0x37),
                    ink: Color32::from_rgb(0xf4, 0xef, 0xe5),
                    ink_2: Color32::from_rgb(0xdd, 0xd5, 0xc6),
                    muted: Color32::from_rgb(0xb6, 0xaa, 0x98),
                    faint: Color32::from_rgb(0x8c, 0x81, 0x71),
                    primary,
                    primary_text,
                    on_primary,
                    primary_soft: blend(primary, surface, 0.18),
                    selected,
                    ok: Color32::from_rgb(0x79, 0xd3, 0xa5),
                    warn: Color32::from_rgb(0xe3, 0xbd, 0x6c),
                    danger: Color32::from_rgb(0xff, 0x8d, 0x7d),
                    shadow: Color32::from_rgba_premultiplied(0, 0, 0, 50),
                    shadow_strong: Color32::from_rgba_premultiplied(0, 0, 0, 110),
                    glass_highlight: Color32::from_rgba_premultiplied(255, 255, 255, 18),
                    radius_sm,
                    radius: base,
                    radius_lg,
                }
            }
        }
    }

    pub fn dashed(&self) -> Color32 {
        self.line_2
    }
}

/// Parse the user-configured accent colour, accepting `#rgb` and `#rrggbb`.
pub fn parse_hex_color(value: &str) -> Option<Color32> {
    let value = value.trim().trim_start_matches('#');
    let expand = |c: char| -> Option<u8> {
        let digit = c.to_digit(16)? as u8;
        Some(digit * 17)
    };
    match value.len() {
        3 => {
            let mut chars = value.chars();
            Some(Color32::from_rgb(
                expand(chars.next()?)?,
                expand(chars.next()?)?,
                expand(chars.next()?)?,
            ))
        }
        6 => Some(Color32::from_rgb(
            u8::from_str_radix(&value[0..2], 16).ok()?,
            u8::from_str_radix(&value[2..4], 16).ok()?,
            u8::from_str_radix(&value[4..6], 16).ok()?,
        )),
        8 => Some(Color32::from_rgba_unmultiplied(
            u8::from_str_radix(&value[0..2], 16).ok()?,
            u8::from_str_radix(&value[2..4], 16).ok()?,
            u8::from_str_radix(&value[4..6], 16).ok()?,
            u8::from_str_radix(&value[6..8], 16).ok()?,
        )),
        _ => None,
    }
}

pub fn blend(a: Color32, b: Color32, t: f32) -> Color32 {
    let t = t.clamp(0.0, 1.0);
    let mix = |x: u8, y: u8| ((x as f32) * (1.0 - t) + (y as f32) * t).round() as u8;
    Color32::from_rgba_unmultiplied(
        mix(a.r(), b.r()),
        mix(a.g(), b.g()),
        mix(a.b(), b.b()),
        mix(a.a(), b.a()),
    )
}

pub fn with_alpha(color: Color32, alpha: u8) -> Color32 {
    Color32::from_rgba_unmultiplied(color.r(), color.g(), color.b(), alpha)
}

pub fn relative_luminance(color: Color32) -> f32 {
    let channel = |value: u8| {
        let c = value as f32 / 255.0;
        if c <= 0.04045 {
            c / 12.92
        } else {
            ((c + 0.055) / 1.055).powf(2.4)
        }
    };
    0.2126 * channel(color.r()) + 0.7152 * channel(color.g()) + 0.0722 * channel(color.b())
}

pub fn contrast_ratio(a: Color32, b: Color32) -> f32 {
    let la = relative_luminance(a);
    let lb = relative_luminance(b);
    let (light, dark) = if la > lb { (la, lb) } else { (lb, la) };
    (light + 0.05) / (dark + 0.05)
}

/// Blend a foreground toward black or white until it clears `minimum` against
/// `background`. This keeps any user-picked accent legible as text.
pub fn ensure_contrast(foreground: Color32, background: Color32, minimum: f32) -> Color32 {
    if contrast_ratio(foreground, background) >= minimum {
        return foreground;
    }
    let target = if relative_luminance(background) > 0.45 {
        Color32::BLACK
    } else {
        Color32::WHITE
    };
    let mut best = foreground;
    for step in 1..=20 {
        let candidate = blend(foreground, target, step as f32 / 20.0);
        best = candidate;
        if contrast_ratio(candidate, background) >= minimum {
            break;
        }
    }
    best
}

/// The four subtle stops used by the window background. Kept as a function so
/// the shell and the tests agree on the exact material.
pub fn background_gradient(palette: &Palette) -> [Color32; 4] {
    [
        palette.bg_top,
        blend(palette.bg_top, palette.bg, 0.55),
        palette.bg,
        blend(palette.bg, palette.sidebar, 0.35),
    ]
}

pub fn nav_icon_color(palette: &Palette, active: bool) -> Color32 {
    if active {
        palette.primary_text
    } else {
        palette.faint
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_accent_colours() {
        assert_eq!(
            parse_hex_color("#c2410c"),
            Some(Color32::from_rgb(0xc2, 0x41, 0x0c))
        );
        assert_eq!(
            parse_hex_color("#abc"),
            Some(Color32::from_rgb(0xaa, 0xbb, 0xcc))
        );
        assert_eq!(parse_hex_color("nope"), None);
    }

    #[test]
    fn light_ink_and_muted_clear_wcag() {
        let palette = Palette::new(Mode::Light, Color32::from_rgb(0xc2, 0x41, 0x0c), 13.0);
        for background in [palette.bg, palette.surface, palette.surface_2] {
            assert!(contrast_ratio(palette.ink, background) >= 4.5);
            assert!(contrast_ratio(palette.muted, background) >= 4.5);
        }
        assert!(contrast_ratio(palette.primary_text, palette.surface) >= 4.5);
    }

    #[test]
    fn dark_ink_and_muted_clear_wcag() {
        let palette = Palette::new(Mode::Dark, Color32::from_rgb(0xc2, 0x41, 0x0c), 13.0);
        for background in [palette.bg, palette.surface, palette.surface_2] {
            assert!(contrast_ratio(palette.ink, background) >= 4.5);
            assert!(contrast_ratio(palette.muted, background) >= 4.5);
        }
        assert!(contrast_ratio(palette.primary_text, palette.surface) >= 4.5);
    }

    #[test]
    fn accent_survives_a_light_and_a_dark_surface() {
        let amber = Color32::from_rgb(0xe5, 0xa4, 0x4c);
        let light = Palette::new(Mode::Light, amber, 13.0);
        assert!(contrast_ratio(light.primary_text, light.surface) >= 4.5);
        let dark = Palette::new(Mode::Dark, amber, 13.0);
        assert!(contrast_ratio(dark.primary_text, dark.surface) >= 4.5);
    }

    #[test]
    fn layout_matches_the_webview_metrics() {
        assert_eq!(SIDEBAR_WIDTH, 224.0);
        assert_eq!(TITLEBAR_HEIGHT, 48.0);
        assert_eq!(STATUS_RAIL_HEIGHT, 34.0);
        assert_eq!(CONTENT_MAX_WIDTH, 980.0);
        assert_eq!(NAV_ROW_HEIGHT, 40.0);
        assert_eq!(DEFAULT_WINDOW_WIDTH, 1120.0);
        assert_eq!(MIN_WINDOW_WIDTH, 880.0);
    }
}

//! Toolbar colours, copied from `shared/tokens.css`.
//!
//! Drift is a real risk: the Electron strip and the native strip sit behind the
//! same setting and must look like the same surface. `test/selection-host-theme.test.js`
//! parses this file and the stylesheet and fails when a value diverges, which is
//! the same guard `main/services/window-backdrop.js` uses for the app background.

/// Straight (non-premultiplied) sRGB colour, 0-255 per channel.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rgba {
    pub r: u8,
    pub g: u8,
    pub b: u8,
    pub a: u8,
}

impl Rgba {
    pub const TRANSPARENT: Rgba = Rgba { r: 0, g: 0, b: 0, a: 0 };

    pub const fn rgb(r: u8, g: u8, b: u8) -> Self {
        Rgba { r, g, b, a: 255 }
    }

    #[allow(clippy::self_named_constructors)] // matches the CSS `rgba()` vocabulary used everywhere above
    pub const fn rgba(r: u8, g: u8, b: u8, a: u8) -> Self {
        Rgba { r, g, b, a }
    }

    /// `#rrggbb` (the settings contract validates this shape before it reaches us).
    pub fn from_hex(value: &str) -> Option<Self> {
        let hex = value.strip_prefix('#')?;
        if hex.len() != 6 || !hex.is_ascii() {
            return None;
        }
        let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
        let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
        let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
        Some(Rgba::rgb(r, g, b))
    }

    /// Composites `self` at `alpha` over transparency (`color-mix(... , transparent)`).
    pub fn with_alpha(self, alpha: f64) -> Self {
        Rgba { a: (alpha.clamp(0.0, 1.0) * 255.0).round() as u8, ..self }
    }

    /// CSS `filter: brightness(factor)` equivalent for an opaque colour; used by
    /// the primary button's hover state (`.toolbar .btn.pri:hover`).
    pub fn brighten(self, factor: f64) -> Self {
        let channel = |value: u8| (f64::from(value) * factor).round().clamp(0.0, 255.0) as u8;
        Rgba { r: channel(self.r), g: channel(self.g), b: channel(self.b), a: self.a }
    }

    /// WCAG relative luminance, used to pick the `--primary-ink` equivalent.
    pub fn relative_luminance(self) -> f64 {
        fn channel(value: u8) -> f64 {
            let value = f64::from(value) / 255.0;
            if value <= 0.03928 {
                value / 12.92
            } else {
                ((value + 0.055) / 1.055).powf(2.4)
            }
        }
        0.2126 * channel(self.r) + 0.7152 * channel(self.g) + 0.0722 * channel(self.b)
    }

    /// `--primary-ink`: black or white, whichever has the higher contrast ratio.
    /// tokens.css picks it in oklch at lightness 0.54; the WCAG choice lands on
    /// the same side for every accent the product ships, and makes the intent
    /// (contrast-safe text on the accent fill) explicit here.
    pub fn ink_on(self) -> Rgba {
        let luminance = self.relative_luminance();
        let contrast_white = 1.05 / (luminance + 0.05);
        let contrast_black = (luminance + 0.05) / 0.05;
        if contrast_black >= contrast_white {
            Rgba::rgb(0, 0, 0)
        } else {
            Rgba::rgb(255, 255, 255)
        }
    }
}

/// The subset of the strip's theme tokens the native renderer needs.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Theme {
    pub glass: Rgba,
    pub glass_line: Rgba,
    pub glass_hi: Rgba,
    pub button_face: Rgba,
    pub button_face_hover: Rgba,
    pub button_face_active: Rgba,
    pub ink: Rgba,
    pub line: Rgba,
    pub primary: Rgba,
    pub primary_soft: Rgba,
    pub primary_ink: Rgba,
    pub dark: bool,
}

// Light theme (tokens.css:184-223).
const LIGHT_GLASS: Rgba = Rgba::rgba(255, 252, 245, 230); // rgba(255,252,245,.90)
const LIGHT_GLASS_LINE: Rgba = Rgba::rgba(207, 196, 176, 184); // rgba(207,196,176,.72)
const LIGHT_GLASS_HI: Rgba = Rgba::rgba(255, 255, 255, 199); // rgba(255,255,255,.78)
const LIGHT_BTN_FACE: Rgba = Rgba::rgba(255, 255, 255, 107); // rgba(255,255,255,.42)
const LIGHT_BTN_FACE_HOVER: Rgba = Rgba::rgba(255, 255, 255, 168); // .66
const LIGHT_BTN_FACE_ACTIVE: Rgba = Rgba::rgba(255, 255, 255, 204); // .80
const LIGHT_INK: Rgba = Rgba::rgb(0x1d, 0x1a, 0x16); // --ink
const LIGHT_LINE: Rgba = Rgba::rgb(0xe2, 0xd9, 0xc9); // --line
const LIGHT_PRIMARY_SOFT_ALPHA: f64 = 0.13;

// Dark theme (tokens.css:320-358).
const DARK_GLASS: Rgba = Rgba::rgba(28, 25, 21, 230); // rgba(28,25,21,.90)
const DARK_GLASS_LINE: Rgba = Rgba::rgba(255, 240, 214, 36); // rgba(255,240,214,.14)
const DARK_GLASS_HI: Rgba = Rgba::rgba(255, 246, 232, 26); // rgba(255,246,232,.10)
const DARK_BTN_FACE: Rgba = Rgba::rgba(255, 246, 232, 20); // rgba(255,246,232,.08)
const DARK_BTN_FACE_HOVER: Rgba = Rgba::rgba(255, 246, 232, 41); // .16
const DARK_BTN_FACE_ACTIVE: Rgba = Rgba::rgba(255, 246, 232, 61); // .24
const DARK_INK: Rgba = Rgba::rgb(0xf4, 0xef, 0xe4); // --ink
const DARK_LINE: Rgba = Rgba::rgb(0x3a, 0x35, 0x2d); // --line
const DARK_PRIMARY_SOFT_ALPHA: f64 = 0.14;

pub const DEFAULT_ACCENT: &str = "#e5a44c";

/// Reads the Windows "app light theme" preference. `theme: "system"` resolves
/// here instead of making the hot path ask the main process.
pub fn system_prefers_dark() -> bool {
    use windows::core::w;
    use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
    let mut value: u32 = 0;
    let mut size = std::mem::size_of::<u32>() as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            w!("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize"),
            w!("AppsUseLightTheme"),
            RRF_RT_REG_DWORD,
            None,
            Some((&mut value as *mut u32).cast()),
            Some(&mut size),
        )
    };
    // Missing value means the default (light) on every Windows build we support.
    status.is_ok() && value == 0
}

pub fn resolve(theme: &str, main_color: &str) -> Theme {
    let dark = match theme {
        "dark" => true,
        "light" => false,
        _ => system_prefers_dark(),
    };
    let primary = Rgba::from_hex(main_color).unwrap_or_else(|| Rgba::from_hex(DEFAULT_ACCENT).unwrap());
    if dark {
        Theme {
            glass: DARK_GLASS,
            glass_line: DARK_GLASS_LINE,
            glass_hi: DARK_GLASS_HI,
            button_face: DARK_BTN_FACE,
            button_face_hover: DARK_BTN_FACE_HOVER,
            button_face_active: DARK_BTN_FACE_ACTIVE,
            ink: DARK_INK,
            line: DARK_LINE,
            primary,
            primary_soft: primary.with_alpha(DARK_PRIMARY_SOFT_ALPHA),
            primary_ink: primary.ink_on(),
            dark,
        }
    } else {
        Theme {
            glass: LIGHT_GLASS,
            glass_line: LIGHT_GLASS_LINE,
            glass_hi: LIGHT_GLASS_HI,
            button_face: LIGHT_BTN_FACE,
            button_face_hover: LIGHT_BTN_FACE_HOVER,
            button_face_active: LIGHT_BTN_FACE_ACTIVE,
            ink: LIGHT_INK,
            line: LIGHT_LINE,
            primary,
            primary_soft: primary.with_alpha(LIGHT_PRIMARY_SOFT_ALPHA),
            primary_ink: primary.ink_on(),
            dark,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_parsing_is_strict() {
        assert_eq!(Rgba::from_hex("#e5a44c"), Some(Rgba::rgb(0xe5, 0xa4, 0x4c)));
        assert_eq!(Rgba::from_hex("e5a44c"), None);
        assert_eq!(Rgba::from_hex("#e5a44"), None);
        assert_eq!(Rgba::from_hex("#gggggg"), None);
    }

    #[test]
    fn primary_ink_prefers_the_readable_side() {
        assert_eq!(Rgba::rgb(0, 0, 0).ink_on(), Rgba::rgb(255, 255, 255));
        assert_eq!(Rgba::rgb(255, 255, 255).ink_on(), Rgba::rgb(0, 0, 0));
        // #e5a44c is a mid-tone warm accent; dark ink wins.
        assert_eq!(Rgba::from_hex("#e5a44c").unwrap().ink_on(), Rgba::rgb(0, 0, 0));
        assert_eq!(Rgba::from_hex("#2042a8").unwrap().ink_on(), Rgba::rgb(255, 255, 255));
    }

    #[test]
    fn light_and_dark_themes_keep_the_documented_glass_values() {
        let light = resolve("light", DEFAULT_ACCENT);
        assert_eq!(light.glass, Rgba::rgba(255, 252, 245, 230));
        assert_eq!(light.ink, Rgba::rgb(0x1d, 0x1a, 0x16));
        assert_eq!(light.primary, Rgba::rgb(0xe5, 0xa4, 0x4c));
        assert!(!light.dark);
        let dark = resolve("dark", DEFAULT_ACCENT);
        assert_eq!(dark.glass, Rgba::rgba(28, 25, 21, 230));
        assert_eq!(dark.ink, Rgba::rgb(0xf4, 0xef, 0xe4));
        assert!(dark.dark);
    }

    #[test]
    fn invalid_accent_falls_back_to_the_shipped_default() {
        let theme = resolve("light", "not-a-colour");
        assert_eq!(theme.primary, Rgba::rgb(0xe5, 0xa4, 0x4c));
    }

    #[test]
    fn hover_brighten_matches_the_css_brightness_filter() {
        // `.toolbar .btn.pri:hover { filter: brightness(1.06) }`
        assert_eq!(
            Rgba::rgb(0xe5, 0xa4, 0x4c).brighten(1.06),
            Rgba::rgb(0xf3, 0xae, 0x51)
        );
        // Channels clamp at 255 and alpha is unchanged by a brightness filter.
        assert_eq!(Rgba::rgba(255, 255, 255, 128).brighten(2.0), Rgba::rgba(255, 255, 255, 128));
        assert_eq!(Rgba::rgb(0, 0, 0).brighten(1.06), Rgba::rgb(0, 0, 0));
    }
}

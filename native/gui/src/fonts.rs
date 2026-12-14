//! Windows font wiring.
//!
//! Highlighter is a Windows desktop tool, so the native host reuses the fonts
//! already installed with the OS instead of shipping a second copy: Segoe UI
//! Variable for Latin, Microsoft YaHei for CJK, Cascadia Mono for shortcut
//! keycaps. If a font is unavailable the egui defaults remain as a fallback, so
//! the application still starts (with tofu for CJK) on a stripped-down machine.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use egui::text::{FontData, FontDefinitions, FontFamily};

pub const PROPORTIONAL: &str = "highlighter-segoe";
pub const DISPLAY: &str = "highlighter-display";
pub const CJK: &str = "highlighter-yahei";
pub const CJK_BOLD: &str = "highlighter-yahei-bold";
pub const MONO: &str = "highlighter-cascadia";

pub fn font_directory() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("HIGHLIGHTER_GUI_FONT_DIR") {
        let dir = PathBuf::from(dir);
        if dir.is_dir() {
            return Some(dir);
        }
    }
    let windir = std::env::var_os("WINDIR")?;
    let dir = Path::new(&windir).join("Fonts");
    dir.is_dir().then_some(dir)
}

fn read_font(dir: &Path, file: &str) -> Option<Vec<u8>> {
    std::fs::read(dir.join(file)).ok()
}

fn insert(
    fonts: &mut FontDefinitions,
    key: &str,
    bytes: Vec<u8>,
    index: u32,
    families: &[FontFamily],
    first: bool,
) {
    let mut data = FontData::from_owned(bytes);
    data.index = index;
    fonts.font_data.insert(key.to_owned(), Arc::new(data));
    for family in families {
        let list = fonts.families.entry(family.clone()).or_default();
        if first {
            list.insert(0, key.to_owned());
        } else {
            list.push(key.to_owned());
        }
    }
}

/// Install the system font stack on the context. Safe to call once per context.
pub fn install(ctx: &egui::Context) {
    let Some(dir) = font_directory() else {
        return;
    };
    let mut fonts = FontDefinitions::default();
    let proportional = FontFamily::Proportional;
    let display = FontFamily::Name("display".into());
    let mono = FontFamily::Monospace;

    if let Some(bytes) = read_font(&dir, "segoeui.ttf").or_else(|| read_font(&dir, "SegUIVar.ttf"))
    {
        insert(
            &mut fonts,
            PROPORTIONAL,
            bytes,
            0,
            &[proportional.clone(), display.clone()],
            true,
        );
    }
    if let Some(bytes) = read_font(&dir, "seguisb.ttf").or_else(|| read_font(&dir, "segoeuib.ttf"))
    {
        insert(
            &mut fonts,
            DISPLAY,
            bytes,
            0,
            std::slice::from_ref(&display),
            true,
        );
    }
    if let Some(bytes) = read_font(&dir, "msyh.ttc") {
        insert(
            &mut fonts,
            CJK,
            bytes,
            0,
            std::slice::from_ref(&proportional),
            false,
        );
    }
    if let Some(bytes) = read_font(&dir, "msyhbd.ttc") {
        let mut data = FontData::from_owned(bytes);
        data.index = 0;
        fonts.font_data.insert(CJK_BOLD.to_owned(), Arc::new(data));
    }
    if let Some(bytes) =
        read_font(&dir, "CascadiaMono.ttf").or_else(|| read_font(&dir, "consola.ttf"))
    {
        insert(
            &mut fonts,
            MONO,
            bytes,
            0,
            std::slice::from_ref(&mono),
            true,
        );
    }

    let fallback = fonts
        .families
        .get(&proportional)
        .cloned()
        .unwrap_or_default();
    let display_list = fonts.families.entry(display).or_insert(fallback);
    // Display copy needs a bold CJK face right after Segoe UI Semibold; the
    // regular YaHei face is the fallback for glyphs the bold cut lacks. The
    // mono family also needs the CJK fallback so "未设置" is text, not tofu.
    if fonts.font_data.contains_key(CJK_BOLD) {
        display_list.insert(display_list.len().min(1), CJK_BOLD.to_owned());
    }
    if fonts.font_data.contains_key(CJK) && !display_list.iter().any(|name| name == CJK) {
        let insert_at = if display_list.first().is_some_and(|name| name == DISPLAY) {
            2
        } else {
            1
        };
        display_list.insert(display_list.len().min(insert_at), CJK.to_owned());
    }
    if let Some(mono_list) = fonts.families.get_mut(&FontFamily::Monospace) {
        if fonts.font_data.contains_key(CJK) && !mono_list.iter().any(|name| name == CJK) {
            mono_list.push(CJK.to_owned());
        }
    }
    ctx.set_fonts(fonts);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_fonts_are_discoverable_on_windows() {
        if !cfg!(windows) {
            return;
        }
        let Some(dir) = font_directory() else {
            return;
        };
        assert!(dir.is_dir());
        // Not every Windows install has the same font set (N editions drop
        // some optional fonts), so just check that at least one stack member
        // exists: the installer never fails because of this.
        let any = [
            "segoeui.ttf",
            "SegUIVar.ttf",
            "msyh.ttc",
            "CascadiaMono.ttf",
        ]
        .iter()
        .any(|file| dir.join(file).is_file());
        assert!(any, "no expected UI font under {dir:?}");
    }
}

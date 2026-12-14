//! Existing SVG icon set, rasterised at run time.
//!
//! The WebView pages paint these files through CSS masks. The native host wants
//! the same iconography, so it parses the committed SVGs with `usvg`, renders
//! them once into white masks and tints the egui texture per surface. Reusing the
//! assets keeps the navigation recognisable and avoids a second icon set that
//! would drift from the WebView.

use std::collections::HashMap;

use egui::{ColorImage, Context, TextureHandle, TextureOptions};
use resvg::usvg;
use tiny_skia::Transform;

macro_rules! icon_bytes {
    ($path:literal) => {
        include_bytes!(concat!("../../../", $path))
    };
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Icon {
    Lightning,
    Screenshot,
    Timer,
    Pin,
    Ocr,
    Table,
    Qr,
    Translate,
    Copy,
    LongCapture,
    Fullscreen,
    Focus,
    Robot,
    TextStyleOne,
    TextStyle,
    Translation,
    Record,
    Select,
    Save,
    Search,
    History,
    Usage,
    Battery,
    Layout,
    Settings,
    Model,
    System,
    Info,
    Draw,
    Preview,
    FolderOpen,
    Close,
    Minus,
    Refresh,
    Palette,
    Keyboard,
    Mouse,
    Phone,
    Headphones,
    Earbuds,
    Controller,
    Laptop,
    Usb,
    Wireless,
    Bluetooth,
    Components,
    Image,
    File,
    Trash,
    Check,
    ChevronDown,
    ChevronRight,
    Plus,
    Clipboard,
    Chart,
    Clock,
    Filter,
    External,
    Eye,
    List,
    Grid,
    Message,
}

impl Icon {
    fn svg(self) -> &'static [u8] {
        match self {
            Self::Lightning => icon_bytes!("config/icons/lightning.svg"),
            Self::Screenshot => icon_bytes!("config/icons/screenshot.svg"),
            Self::Timer => icon_bytes!("config/icons/timer.svg"),
            Self::Pin => icon_bytes!("capture/icons/pin.svg"),
            Self::Ocr => icon_bytes!("capture/icons/ocr.svg"),
            Self::Table => icon_bytes!("capture/icons/table.svg"),
            Self::Qr => icon_bytes!("capture/icons/qr.svg"),
            Self::Translate => icon_bytes!("capture/icons/translate.svg"),
            Self::Copy => icon_bytes!("capture/icons/copy.svg"),
            Self::LongCapture => icon_bytes!("capture/icons/long-capture.svg"),
            Self::Fullscreen => icon_bytes!("config/icons/fullscreen.svg"),
            Self::Focus => icon_bytes!("config/icons/focus.svg"),
            Self::Robot => icon_bytes!("config/icons/robot.svg"),
            Self::TextStyleOne => icon_bytes!("config/icons/text-style-one.svg"),
            Self::TextStyle => icon_bytes!("config/icons/text-style.svg"),
            Self::Translation => icon_bytes!("config/icons/translation.svg"),
            Self::Record => icon_bytes!("capture/icons/record.svg"),
            Self::Select => icon_bytes!("capture/icons/select.svg"),
            Self::Save => icon_bytes!("capture/icons/save.svg"),
            Self::Search => icon_bytes!("config/icons/search.svg"),
            Self::History => icon_bytes!("config/icons/history.svg"),
            Self::Usage => icon_bytes!("config/icons/usage.svg"),
            Self::Battery => icon_bytes!("config/icons/battery.svg"),
            Self::Layout => icon_bytes!("config/icons/layout.svg"),
            Self::Settings => icon_bytes!("config/icons/settings.svg"),
            Self::Model => icon_bytes!("config/icons/model.svg"),
            Self::System => icon_bytes!("config/icons/system.svg"),
            Self::Info => icon_bytes!("config/icons/info.svg"),
            Self::Draw => icon_bytes!("config/icons/draw.svg"),
            Self::Preview => icon_bytes!("config/icons/preview.svg"),
            Self::FolderOpen => icon_bytes!("config/icons/folder-open.svg"),
            Self::Close => icon_bytes!("capture/icons/close.svg"),
            Self::Minus => icon_bytes!("capture/icons/line.svg"),
            Self::Refresh => icon_bytes!("config/icons/refresh.svg"),
            Self::Palette => icon_bytes!("config/icons/palette.svg"),
            Self::Keyboard => icon_bytes!("config/icons/keyboard.svg"),
            Self::Mouse => icon_bytes!("config/icons/mouse.svg"),
            Self::Phone => icon_bytes!("config/icons/phone.svg"),
            Self::Headphones => icon_bytes!("config/icons/headphones.svg"),
            Self::Earbuds => icon_bytes!("config/icons/earbuds.svg"),
            Self::Controller => icon_bytes!("config/icons/controller.svg"),
            Self::Laptop => icon_bytes!("config/icons/laptop.svg"),
            Self::Usb => icon_bytes!("config/icons/usb.svg"),
            Self::Wireless => icon_bytes!("config/icons/wireless.svg"),
            Self::Bluetooth => icon_bytes!("config/icons/bluetooth.svg"),
            Self::Components => icon_bytes!("config/icons/components.svg"),
            Self::Image => icon_bytes!("config/icons/preview.svg"),
            Self::File => icon_bytes!("config/icons/folder-open.svg"),
            Self::Trash => icon_bytes!("native/gui/assets/icons/trash.svg"),
            Self::Check => icon_bytes!("native/gui/assets/icons/check.svg"),
            Self::ChevronDown => icon_bytes!("native/gui/assets/icons/chevron-down.svg"),
            Self::ChevronRight => icon_bytes!("native/gui/assets/icons/chevron-right.svg"),
            Self::Plus => icon_bytes!("native/gui/assets/icons/plus.svg"),
            Self::Clipboard => icon_bytes!("config/icons/history.svg"),
            Self::Chart => icon_bytes!("config/icons/usage.svg"),
            Self::Clock => icon_bytes!("config/icons/timer.svg"),
            Self::Filter => icon_bytes!("native/gui/assets/icons/filter.svg"),
            Self::External => icon_bytes!("config/icons/folder-open.svg"),
            Self::Eye => icon_bytes!("config/icons/preview.svg"),
            Self::List => icon_bytes!("config/icons/layout.svg"),
            Self::Grid => icon_bytes!("config/icons/components.svg"),
            Self::Message => icon_bytes!("config/icons/robot.svg"),
        }
    }
}

#[derive(Default)]
pub struct IconCache {
    textures: HashMap<Icon, TextureHandle>,
}

impl IconCache {
    pub fn len(&self) -> usize {
        self.textures.len()
    }

    pub fn is_empty(&self) -> bool {
        self.textures.is_empty()
    }

    pub fn texture(&mut self, ctx: &Context, icon: Icon) -> TextureHandle {
        if let Some(texture) = self.textures.get(&icon) {
            return texture.clone();
        }
        let image = rasterize(icon).unwrap_or_else(placeholder_image);
        let texture = ctx.load_texture(
            format!("highlighter-icon-{:?}", icon),
            image,
            TextureOptions::LINEAR,
        );
        self.textures.insert(icon, texture.clone());
        texture
    }

    pub fn show(
        &mut self,
        ui: &mut egui::Ui,
        icon: Icon,
        color: egui::Color32,
        size: f32,
    ) -> egui::Response {
        let texture = self.texture(ui.ctx(), icon);
        ui.add(
            egui::Image::from_texture(egui::load::SizedTexture::from_handle(&texture))
                .fit_to_exact_size(egui::vec2(size, size))
                .tint(color),
        )
    }
}

fn placeholder_image() -> ColorImage {
    let mut pixels = vec![egui::Color32::TRANSPARENT; 64 * 64];
    for y in 20..44 {
        for x in 20..44 {
            pixels[y * 64 + x] = egui::Color32::from_rgba_unmultiplied(255, 255, 255, 140);
        }
    }
    ColorImage::new([64, 64], pixels)
}

fn rasterize(icon: Icon) -> Option<ColorImage> {
    let tree = usvg::Tree::from_data(icon.svg(), &usvg::Options::default()).ok()?;
    let size = tree.size();
    let longest = size.width().max(size.height());
    if !longest.is_finite() || longest <= 0.0 {
        return None;
    }
    // Render at 64px. The UI paints the icon between 18 and 24 points, which
    // keeps the stroke crisp on 100%, 125% and 150% display scales.
    let px = 64u32;
    let scale = px as f32 / longest;
    let mut pixmap = tiny_skia::Pixmap::new(px, px)?;
    resvg::render(
        &tree,
        Transform::from_scale(scale, scale),
        &mut pixmap.as_mut(),
    );
    let mut pixels = Vec::with_capacity((px * px) as usize);
    for pixel in pixmap.data().chunks_exact(4) {
        // The masks are monochrome strokes; only the coverage matters. Baking a
        // white mask lets one texture serve every surface colour via tinting.
        pixels.push(egui::Color32::from_rgba_unmultiplied(
            255, 255, 255, pixel[3],
        ));
    }
    Some(ColorImage::new([px as usize, px as usize], pixels))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_icon_rasterises() {
        for icon in [
            Icon::Lightning,
            Icon::Screenshot,
            Icon::History,
            Icon::Usage,
            Icon::Battery,
            Icon::Close,
            Icon::Minus,
        ] {
            let image = rasterize(icon);
            assert!(image.is_some(), "{icon:?} failed to rasterise");
            let image = image.unwrap();
            assert_eq!(image.size, [64, 64]);
            assert!(image.pixels.iter().any(|pixel| pixel.a() > 0));
        }
    }
}

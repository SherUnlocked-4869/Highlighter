//! Toolbar icon assets.
//!
//! The Electron strip paints Bootstrap Icons SVGs through a CSS mask, so the ink
//! always follows `currentColor`. The native strip gets the same effect by
//! decoding a pre-rasterised white-on-alpha PNG and tinting it with the current
//! ink at draw time. `scripts/build-selection-icons.js` regenerates the assets
//! from `toolbar/icons/*.svg`; they are committed so `cargo build` never needs
//! sharp.

/// Icon name -> PNG bytes (48x48, alpha mask, RGB fixed at black).
pub fn png_bytes(name: &str) -> Option<&'static [u8]> {
    Some(match name {
        "copy" => include_bytes!("../assets/copy.png"),
        "search" => include_bytes!("../assets/search.png"),
        "translate" => include_bytes!("../assets/translate.png"),
        "explain" | "lightbulb" => include_bytes!("../assets/lightbulb.png"),
        "stars" => include_bytes!("../assets/stars.png"),
        "open" | "box-arrow-up-right" => include_bytes!("../assets/box-arrow-up-right.png"),
        // Unknown names fall back to the same glyph the renderer falls back to.
        _ => include_bytes!("../assets/stars.png"),
    })
}

/// Decoded alpha mask: one byte per pixel, row-major, 48x48.
pub struct IconMask {
    pub size: u32,
    pub alpha: Vec<u8>,
}

impl IconMask {
    /// Decodes once. `png` keeps its own decoding state, so this is safe to call
    /// per icon at startup and cache the result.
    pub fn decode(name: &str) -> Option<IconMask> {
        let bytes = png_bytes(name)?;
        let decoder = png::Decoder::new(std::io::Cursor::new(bytes));
        let mut reader = decoder.read_info().ok()?;
        let mut buffer = vec![0u8; reader.output_buffer_size()?];
        let info = reader.next_frame(&mut buffer).ok()?;
        if info.color_type != png::ColorType::Rgba || info.bit_depth != png::BitDepth::Eight {
            return None;
        }
        let size = info.width;
        if info.height != size {
            return None;
        }
        let mut alpha = Vec::with_capacity((size * size) as usize);
        for pixel in buffer.chunks_exact(4).take((size * size) as usize) {
            alpha.push(pixel[3]);
        }
        Some(IconMask { size, alpha })
    }

    /// Premultiplied BGRA pixels for Direct2D, tinted with `colour`.
    pub fn tinted_bgra(&self, colour: super::theme::Rgba) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.alpha.len() * 4);
        for &alpha in &self.alpha {
            let a = u16::from(alpha);
            let premultiply = |channel: u8| ((u16::from(channel) * a + 127) / 255) as u8;
            out.push(premultiply(colour.b));
            out.push(premultiply(colour.g));
            out.push(premultiply(colour.r));
            out.push(alpha);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::theme::Rgba;

    #[test]
    fn every_toolbar_icon_decodes_to_a_square_alpha_mask() {
        for name in ["copy", "search", "translate", "lightbulb", "stars", "box-arrow-up-right"] {
            let mask = IconMask::decode(name).unwrap_or_else(|| panic!("missing icon {name}"));
            assert_eq!(mask.size, 48, "{name}");
            assert_eq!(mask.alpha.len() as u32, mask.size * mask.size, "{name}");
            assert!(mask.alpha.iter().any(|&a| a > 0), "{name} is fully transparent");
        }
        // Unknown names use the fallback glyph rather than failing a paint.
        assert!(IconMask::decode("custom-unmapped-icon").is_some());
    }

    #[test]
    fn tinting_preserves_alpha_and_premultiplies() {
        let mask = IconMask { size: 1, alpha: vec![128] };
        let pixels = mask.tinted_bgra(Rgba::rgb(255, 255, 255));
        assert_eq!(pixels, vec![128, 128, 128, 128]);
        let transparent = IconMask { size: 1, alpha: vec![0] };
        assert_eq!(transparent.tinted_bgra(Rgba::rgb(1, 2, 3)), vec![0, 0, 0, 0]);
    }
}


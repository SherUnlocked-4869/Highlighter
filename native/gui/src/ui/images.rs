//! Small texture cache for history thumbnails and the image preview overlay.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use egui::{ColorImage, Context, TextureHandle, TextureOptions};

#[derive(Default)]
pub struct ImageCache {
    textures: HashMap<(String, u32), TextureHandle>,
    failed: HashSet<String>,
}

impl ImageCache {
    pub fn len(&self) -> usize {
        self.textures.len()
    }

    pub fn is_empty(&self) -> bool {
        self.textures.is_empty()
    }

    /// Decode a PNG/JPEG into a texture, never larger than `max_side` pixels.
    pub fn texture(
        &mut self,
        ctx: &Context,
        path: impl AsRef<Path>,
        max_side: u32,
    ) -> Option<TextureHandle> {
        let path = path.as_ref();
        let key_string = path.to_string_lossy().into_owned();
        if self.failed.contains(&key_string) {
            return None;
        }
        let key = (key_string.clone(), max_side);
        if let Some(texture) = self.textures.get(&key) {
            return Some(texture.clone());
        }
        let bytes = match std::fs::read(path) {
            Ok(bytes) => bytes,
            Err(_) => {
                self.failed.insert(key_string);
                return None;
            }
        };
        let image = match image::load_from_memory(&bytes) {
            Ok(image) => image,
            Err(_) => {
                self.failed.insert(key_string);
                return None;
            }
        };
        let image = image.thumbnail(max_side, max_side);
        let rgba = image.to_rgba8();
        let size = [rgba.width() as usize, rgba.height() as usize];
        let color = ColorImage::from_rgba_unmultiplied(size, rgba.as_raw());
        let texture = ctx.load_texture(
            format!("highlighter-image-{max_side}-{}", self.textures.len()),
            color,
            TextureOptions::LINEAR,
        );
        self.textures.insert(key, texture.clone());
        Some(texture)
    }

    pub fn mark_failed(&mut self, path: impl AsRef<Path>) {
        self.failed
            .insert(path.as_ref().to_string_lossy().into_owned());
    }

    /// Decode an in-memory PNG/JPEG (clipboard thumbnails arrive as base64 over
    /// the bridge) and cache it under a stable logical key.
    pub fn texture_bytes(
        &mut self,
        ctx: &Context,
        key: &str,
        bytes: &[u8],
        max_side: u32,
    ) -> Option<TextureHandle> {
        let key = (format!("bytes:{key}"), max_side);
        if let Some(texture) = self.textures.get(&key) {
            return Some(texture.clone());
        }
        let image = image::load_from_memory(bytes)
            .ok()?
            .thumbnail(max_side, max_side);
        let rgba = image.to_rgba8();
        let size = [rgba.width() as usize, rgba.height() as usize];
        let color = ColorImage::from_rgba_unmultiplied(size, rgba.as_raw());
        let texture = ctx.load_texture(
            format!("highlighter-bytes-{max_side}-{}", self.textures.len()),
            color,
            TextureOptions::LINEAR,
        );
        self.textures.insert(key, texture.clone());
        Some(texture)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_starts_empty_and_survives_missing_files() {
        let mut cache = ImageCache::default();
        assert!(cache.is_empty());
        // No Context exists here; just verify the failed-path set is stable.
        cache.mark_failed("Z:/missing.png");
        assert!(cache.is_empty());
        assert_eq!(cache.failed.len(), 1);
    }
}

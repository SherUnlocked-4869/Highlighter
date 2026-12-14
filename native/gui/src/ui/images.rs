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

    /// Drop the cached in-memory texture for `key` (the logical key passed to
    /// [`Self::texture_bytes`]). A live-window pin derives a fresh texture key
    /// from every frame's signature, so the replaced picture's texture is
    /// released explicitly instead of growing the cache without bound.
    pub fn forget_bytes(&mut self, key: &str) {
        let stored = format!("bytes:{key}");
        self.textures
            .retain(|(stored_key, _), _| stored_key != &stored);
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

    #[test]
    fn forget_bytes_drops_only_the_named_in_memory_texture() {
        let ctx = Context::default();
        let mut cache = ImageCache::default();
        let pixels = vec![255_u8; 4 * 4 * 4];
        let color = ColorImage::from_rgba_unmultiplied([4, 4], &pixels);
        for key in ["pin-a", "pin-b"] {
            let texture = ctx.load_texture(key, color.clone(), TextureOptions::LINEAR);
            cache.textures.insert((format!("bytes:{key}"), 64), texture);
        }
        cache.textures.insert(
            ("thumb.png".to_owned(), 64),
            ctx.load_texture("thumb", color, TextureOptions::LINEAR),
        );
        assert_eq!(cache.len(), 3);
        cache.forget_bytes("pin-a");
        assert_eq!(cache.len(), 2);
        assert!(cache.textures.keys().any(|(key, _)| key == "bytes:pin-b"));
        assert!(cache.textures.keys().any(|(key, _)| key == "thumb.png"));
        cache.forget_bytes("missing");
        assert_eq!(cache.len(), 2);
    }
}

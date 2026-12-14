//! Typed subset of `config/config.json`.
//!
//! Only fields the ported pages read are typed. Everything else stays in the
//! JSON document owned by the Electron process, which is why this loader is
//! read-only in the first milestone.

use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub theme: String,
    pub main_color: String,
    pub border_radius: f32,
    pub compact: bool,
    pub language: String,
    pub skin_path: String,
    pub skin_opacity: f32,
    pub custom_css: String,
    pub shortcuts: BTreeMap<String, String>,
    pub system: SystemSettings,
    pub clipboard: ClipboardSettings,
    pub usage: UsageSettings,
    pub selection_toolbar: SelectionToolbarSettings,
    pub toolbar_thinking: serde_json::Value,
    pub plugins: PluginsSettings,
    pub providers: Vec<ProviderSettings>,
    pub screenshot: ScreenshotSettings,
    pub pinned: PinnedSettings,
    pub fixed_content: FixedContentSettings,
    pub proxy: ProxySettings,
    pub ocr: OcrSettings,
    pub search: SearchSettings,
    pub record: RecordSettings,
    pub ai: AiSettings,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            // The native shell follows the system by default; a real
            // config.json always writes an explicit preference.
            theme: "system".to_owned(),
            main_color: "#c2410c".to_owned(),
            border_radius: 13.0,
            compact: false,
            language: "zh-CN".to_owned(),
            skin_path: String::new(),
            skin_opacity: 18.0,
            custom_css: String::new(),
            shortcuts: BTreeMap::new(),
            system: SystemSettings::default(),
            clipboard: ClipboardSettings::default(),
            usage: UsageSettings::default(),
            selection_toolbar: SelectionToolbarSettings::default(),
            toolbar_thinking: serde_json::Value::Null,
            plugins: PluginsSettings::default(),
            providers: Vec::new(),
            screenshot: ScreenshotSettings::default(),
            pinned: PinnedSettings::default(),
            fixed_content: FixedContentSettings::default(),
            proxy: ProxySettings::default(),
            ocr: OcrSettings::default(),
            search: SearchSettings::default(),
            record: RecordSettings::default(),
            ai: AiSettings::default(),
        }
    }
}

impl Settings {
    pub fn demo() -> Self {
        let mut shortcuts = BTreeMap::new();
        shortcuts.insert("screenshot".to_owned(), "F1".to_owned());
        shortcuts.insert("screenshotFixed".to_owned(), "F2".to_owned());
        shortcuts.insert("screenshotOcr".to_owned(), "F3".to_owned());
        shortcuts.insert("openClipboardHistory".to_owned(), "Alt+V".to_owned());
        shortcuts.insert("localSearch".to_owned(), "Alt+F".to_owned());
        shortcuts.insert("videoRecord".to_owned(), "Ctrl+Alt+R".to_owned());
        shortcuts.insert("translation".to_owned(), "Ctrl+Alt+T".to_owned());
        Self {
            theme: "light".to_owned(),
            main_color: "#c2410c".to_owned(),
            border_radius: 13.0,
            language: "zh-CN".to_owned(),
            shortcuts,
            system: SystemSettings {
                first_run_guidance_done: true,
                ..Default::default()
            },
            providers: vec![ProviderSettings {
                id: "deepseek".to_owned(),
                name: "DeepSeek".to_owned(),
                base_url: "https://api.deepseek.com".to_owned(),
                api_key: String::new(),
                protocol: "openai-chat".to_owned(),
                enabled: true,
                builtin: true,
                models: vec![ModelSettings {
                    id: "deepseek-v4-flash".to_owned(),
                    name: "DeepSeek V4 Flash".to_owned(),
                    capabilities: serde_json::Value::Null,
                }],
                ..Default::default()
            }],
            ai: AiSettings {
                assignments: vec![AiAssignment {
                    feature: "chat".to_owned(),
                    provider_id: "deepseek".to_owned(),
                    model: "deepseek-v4-flash".to_owned(),
                }],
                ..Default::default()
            },
            ..Default::default()
        }
    }

    pub fn radius(&self) -> f32 {
        if (6.0..=16.0).contains(&self.border_radius) {
            self.border_radius
        } else {
            13.0
        }
    }
}

pub fn load(path: &Path) -> Result<Settings, String> {
    let text = std::fs::read_to_string(path).map_err(|error| error.to_string())?;
    // Notepad and some backup tools prepend a UTF-8 BOM; serde rejects it.
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let document: serde_json::Value =
        serde_json::from_str(text).map_err(|error| error.to_string())?;
    let settings = document
        .get("settings")
        .cloned()
        .unwrap_or(serde_json::Value::Null);
    if settings.is_null() {
        return Err("config.json 缺少 settings 对象".to_owned());
    }
    serde_json::from_value(settings).map_err(|error| error.to_string())
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SystemSettings {
    pub auto_start: bool,
    pub run_log: bool,
    pub enable_tray: bool,
    pub game_mode: bool,
    pub update_channel: String,
    pub auto_check_updates: bool,
    pub native_gui_main: bool,
    pub first_run_guidance_done: bool,
}

impl Default for SystemSettings {
    fn default() -> Self {
        Self {
            auto_start: true,
            run_log: true,
            enable_tray: true,
            game_mode: false,
            update_channel: "stable".to_owned(),
            auto_check_updates: true,
            native_gui_main: true,
            first_run_guidance_done: false,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ClipboardSettings {
    pub enabled: bool,
    pub paused: bool,
    pub capture_text: bool,
    pub capture_images: bool,
    pub capture_files: bool,
    pub history_limit: u32,
    pub retention_days: u32,
    pub max_payload_mib: u32,
    pub max_disk_mib: u32,
    pub max_thumbnail_mib: u32,
    pub release_after_ms: u64,
    pub excluded_apps: Vec<String>,
}

impl Default for ClipboardSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            paused: false,
            capture_text: true,
            capture_images: true,
            capture_files: true,
            history_limit: 500,
            retention_days: 30,
            max_payload_mib: 256,
            max_disk_mib: 384,
            max_thumbnail_mib: 64,
            release_after_ms: 60_000,
            excluded_apps: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct UsageSettings {
    pub enabled: bool,
    pub prices: Vec<serde_json::Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ProviderSettings {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub api_key: String,
    pub has_api_key: bool,
    pub preset_id: String,
    pub headers: serde_json::Value,
    pub protocol: String,
    pub enabled: bool,
    pub builtin: bool,
    pub models_verified: bool,
    pub models: Vec<ModelSettings>,
}

impl Default for ProviderSettings {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            base_url: String::new(),
            api_key: String::new(),
            has_api_key: false,
            preset_id: String::new(),
            headers: serde_json::Value::Null,
            protocol: "openai-chat".to_owned(),
            enabled: true,
            builtin: false,
            models_verified: false,
            models: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ModelSettings {
    pub id: String,
    pub name: String,
    pub capabilities: serde_json::Value,
}

impl Default for ModelSettings {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            capabilities: serde_json::Value::Null,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ScreenshotSettings {
    pub auto_save_on_copy: bool,
    pub fast_save: bool,
    pub save_directory: String,
    pub history_directory: String,
    pub history_enabled: bool,
    pub history_limit: u32,
    pub double_click_copy: bool,
    pub capture_cursor: bool,
    pub hide_main_window_on_capture: bool,
    pub shutter_sound: bool,
    pub name_template: String,
    pub last_save_directory: String,
    pub long_capture_direction: String,
    pub history_revision_limit: u32,
    pub selection_mask: String,
    pub show_color_picker: bool,
    pub annotation_width: u32,
    pub annotation_color: String,
    pub keep_serial_across_captures: bool,
    pub watermark: WatermarkSettings,
    pub output_style_preset: String,
}

impl Default for ScreenshotSettings {
    fn default() -> Self {
        Self {
            auto_save_on_copy: false,
            fast_save: false,
            save_directory: String::new(),
            history_directory: String::new(),
            history_enabled: true,
            history_limit: 200,
            double_click_copy: true,
            capture_cursor: false,
            hide_main_window_on_capture: true,
            shutter_sound: false,
            name_template: String::new(),
            last_save_directory: String::new(),
            long_capture_direction: "vertical".to_owned(),
            history_revision_limit: 20,
            selection_mask: "rgba(0,0,0,.46)".to_owned(),
            show_color_picker: true,
            annotation_width: 4,
            annotation_color: "#ff3b30".to_owned(),
            keep_serial_across_captures: false,
            watermark: WatermarkSettings::default(),
            output_style_preset: "original".to_owned(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct WatermarkSettings {
    pub content: String,
    pub opacity: u32,
    pub color: String,
    pub spacing: u32,
    pub font_size: u32,
    pub rotation: i32,
    pub date_suffix: bool,
}

impl Default for WatermarkSettings {
    fn default() -> Self {
        Self {
            content: String::new(),
            opacity: 80,
            color: "#ffffff".to_owned(),
            spacing: 30,
            font_size: 24,
            rotation: 30,
            date_suffix: false,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OcrSettings {
    pub model_profile: String,
    pub hot_start: bool,
    pub detect_angle: bool,
    pub min_confidence: f32,
    pub after_action: String,
    pub idle_timeout_ms: u64,
}

impl Default for OcrSettings {
    fn default() -> Self {
        Self {
            model_profile: "ppocr-v4-ch".to_owned(),
            hot_start: true,
            detect_angle: false,
            min_confidence: 0.3,
            after_action: "none".to_owned(),
            idle_timeout_ms: 300_000,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SearchSettings {
    pub match_path: bool,
    pub max_results: u32,
    pub page_size: u32,
    pub sort_mode: String,
    pub use_bundled_everything: bool,
    pub categories: Vec<SearchCategory>,
}

impl Default for SearchSettings {
    fn default() -> Self {
        Self {
            match_path: true,
            max_results: 600,
            page_size: 30,
            sort_mode: "modified-desc".to_owned(),
            use_bundled_everything: true,
            categories: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SearchCategory {
    pub id: String,
    pub label: String,
    pub rule: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RecordSettings {
    pub frame_rate: u32,
    pub save_directory: String,
    pub audio_system: bool,
    pub audio_microphone: bool,
    pub quality: String,
    pub countdown: u32,
    pub last_mode: String,
    pub audio_system_gain: f32,
    pub audio_microphone_gain: f32,
    pub audio_microphone_device_id: String,
    pub last_display_id: String,
}

impl Default for RecordSettings {
    fn default() -> Self {
        Self {
            frame_rate: 24,
            save_directory: String::new(),
            audio_system: true,
            audio_microphone: false,
            quality: "standard".to_owned(),
            countdown: 3,
            last_mode: "display".to_owned(),
            audio_system_gain: 1.0,
            audio_microphone_gain: 1.0,
            audio_microphone_device_id: String::new(),
            last_display_id: String::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SelectionToolbarSettings {
    pub enabled: bool,
    pub clipboard_fallback: bool,
    pub buttons: serde_json::Value,
    pub order: Vec<String>,
    pub prompts: serde_json::Value,
    pub custom_actions: Vec<CustomAction>,
    pub search_engine: String,
    pub translate_languages: serde_json::Value,
    pub conversation: serde_json::Value,
    pub result_window: serde_json::Value,
}

impl Default for SelectionToolbarSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            clipboard_fallback: false,
            buttons: serde_json::json!({ "copy": true, "search": true, "translate": true, "explain": true }),
            order: vec![
                "copy".to_owned(),
                "search".to_owned(),
                "translate".to_owned(),
                "explain".to_owned(),
            ],
            prompts: serde_json::Value::Null,
            custom_actions: Vec::new(),
            search_engine: "bing".to_owned(),
            translate_languages: serde_json::json!({ "source": "auto", "target": "中文" }),
            conversation: serde_json::json!({ "enabled": true, "maxFollowUpTurns": 10, "persist": false }),
            result_window: serde_json::json!({ "width": 550, "height": 560 }),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CustomAction {
    pub id: String,
    pub name: String,
    pub prompt: String,
    pub thinking: String,
    pub enabled: bool,
}

impl Default for CustomAction {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            prompt: String::new(),
            thinking: String::new(),
            enabled: true,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PluginsSettings {
    pub ocr: bool,
    pub translation: bool,
    pub ai: bool,
    pub video: bool,
}

impl Default for PluginsSettings {
    fn default() -> Self {
        Self {
            ocr: true,
            translation: true,
            ai: true,
            video: true,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PinnedSettings {
    pub click_through: bool,
    pub zoom_step: f32,
}

impl Default for PinnedSettings {
    fn default() -> Self {
        Self {
            click_through: false,
            zoom_step: 0.1,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct FixedContentSettings {
    pub zoom_with_mouse: bool,
    pub opacity: f32,
}

impl Default for FixedContentSettings {
    fn default() -> Self {
        Self {
            zoom_with_mouse: true,
            opacity: 1.0,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ProxySettings {
    pub auto_start: bool,
    pub port: u32,
    pub host: String,
    pub api_base: String,
}

impl Default for ProxySettings {
    fn default() -> Self {
        Self {
            auto_start: false,
            port: 8080,
            host: "127.0.0.1".to_owned(),
            api_base: String::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AiSettings {
    pub schema_version: u32,
    pub max_tokens: u32,
    pub temperature: f32,
    pub target_language: String,
    pub assignments: Vec<AiAssignment>,
}

impl Default for AiSettings {
    fn default() -> Self {
        Self {
            schema_version: 2,
            max_tokens: 4096,
            temperature: 0.7,
            target_language: "中文".to_owned(),
            assignments: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AiAssignment {
    pub feature: String,
    pub provider_id: String,
    pub model: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_match_the_design_system() {
        let settings = Settings::default();
        assert_eq!(settings.main_color, "#c2410c");
        assert_eq!(settings.radius(), 13.0);
    }

    #[test]
    fn parses_the_managed_config_shape() {
        let document = serde_json::json!({
            "settings": {
                "theme": "dark",
                "mainColor": "#ff8800",
                "borderRadius": 9,
                "language": "en-US",
                "system": { "enableTray": false, "firstRunGuidanceDone": true },
                "shortcuts": { "screenshot": "F5" },
                "providers": [{ "id": "p", "name": "P", "models": [{ "id": "m", "name": "M" }] }]
            }
        });
        let settings: Settings = serde_json::from_value(document["settings"].clone()).unwrap();
        assert_eq!(settings.theme, "dark");
        assert_eq!(settings.radius(), 9.0);
        assert_eq!(settings.shortcuts["screenshot"], "F5");
        assert!(!settings.system.enable_tray);
        assert_eq!(settings.providers[0].models[0].id, "m");
    }

    #[test]
    fn out_of_range_radius_falls_back() {
        let settings = Settings {
            border_radius: 99.0,
            ..Default::default()
        };
        assert_eq!(settings.radius(), 13.0);
    }
}

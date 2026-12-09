//! Runtime policy snapshot.
//!
//! The main process is the authority for settings; it pushes the complete
//! presentation policy on start and after every settings change. Keeping a
//! snapshot here is what removes the main process from the hot path: a selection
//! is filtered, anchored and painted without a single IPC round trip.

use crate::protocol::{StartOptions, ToolbarConfig};

#[derive(Debug, Default)]
pub struct RuntimeConfig {
    pub toolbar: Option<ToolbarConfig>,
    pub debug: bool,
    pub start_options: StartOptions,
}

impl RuntimeConfig {
    /// Applies a start/update-options message. Returns an error for
    /// configurations this host deliberately does not serve; the JS bridge then
    /// keeps the proven legacy host instead of degrading behaviour.
    pub fn apply(&mut self, options: StartOptions) -> Result<(), String> {
        if options.enable_clipboard {
            return Err("clipboard fallback is served by the legacy hook host".to_string());
        }
        if options.clipboard_coordination_required {
            return Err("clipboard lease coordination is served by the legacy hook host".to_string());
        }
        if let Some(toolbar) = options.toolbar.as_ref() {
            validate_toolbar(toolbar)?;
        }
        self.debug = options.debug;
        self.toolbar = options.toolbar.clone();
        self.start_options = options;
        Ok(())
    }

    pub fn toolbar(&self) -> Option<&ToolbarConfig> {
        self.toolbar.as_ref()
    }

    /// True when the hot path can present a strip for this selection. Mirrors
    /// `handleTextSelection`'s early exits in main/domains/selection/index.js.
    pub fn should_present(&self, program: &str, text_len: usize) -> bool {
        let Some(toolbar) = self.toolbar.as_ref() else { return false };
        if !toolbar.enabled || toolbar.game_mode || toolbar.actions.is_empty() {
            return false;
        }
        if text_len == 0 || text_len > 10000 {
            return false;
        }
        let program = program.to_ascii_lowercase();
        !toolbar.filters.iter().any(|filter| !filter.is_empty() && program.contains(&filter.to_ascii_lowercase()))
    }
}

fn validate_toolbar(toolbar: &ToolbarConfig) -> Result<(), String> {
    if !toolbar.width.is_finite() || toolbar.width < 0.0 || toolbar.width > 4096.0 {
        return Err("toolbar width out of range".to_string());
    }
    if !toolbar.height.is_finite() || toolbar.height <= 0.0 || toolbar.height > 512.0 {
        return Err("toolbar height out of range".to_string());
    }
    if toolbar.actions.len() > 32 {
        return Err("too many toolbar actions".to_string());
    }
    for action in &toolbar.actions {
        if action.id.is_empty() || action.id.len() > 128 {
            return Err("invalid toolbar action id".to_string());
        }
        if action.label.len() > 512 {
            return Err("toolbar action label too long".to_string());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{Appearance, ToolbarAction};

    fn action(id: &str) -> ToolbarAction {
        ToolbarAction { id: id.into(), label: id.into(), icon: id.into(), kind: "local".into() }
    }

    fn toolbar(enabled: bool, game_mode: bool) -> ToolbarConfig {
        ToolbarConfig {
            enabled,
            game_mode,
            actions: vec![action("copy"), action("translate")],
            width: 444.0,
            height: 40.0,
            appearance: Appearance { theme: "system".into(), main_color: "#e5a44c".into(), radius: 13.0 },
            filters: vec!["highlighter".into(), "huacizhushou".into()],
            debug: false,
        }
    }

    fn options(toolbar: ToolbarConfig) -> StartOptions {
        StartOptions { toolbar: Some(toolbar), ..Default::default() }
    }

    #[test]
    fn clipboard_configurations_are_refused_so_the_legacy_host_keeps_them() {
        let mut config = RuntimeConfig::default();
        let mut with_fallback = options(toolbar(true, false));
        with_fallback.enable_clipboard = true;
        assert!(config.apply(with_fallback).is_err());
        let mut with_leases = options(toolbar(true, false));
        with_leases.clipboard_coordination_required = true;
        assert!(config.apply(with_leases).is_err());
        assert!(config.apply(options(toolbar(true, false))).is_ok());
    }

    #[test]
    fn should_present_mirrors_the_domain_early_exits() {
        let mut config = RuntimeConfig::default();
        config.apply(options(toolbar(true, false))).unwrap();
        assert!(config.should_present("notepad.exe", 5));
        assert!(!config.should_present("notepad.exe", 0));
        assert!(!config.should_present("notepad.exe", 10001));
        assert!(!config.should_present("Highlighter.exe", 5));
        assert!(!config.should_present("huacizhushou.exe", 5));
        config.apply(options(toolbar(false, false))).unwrap();
        assert!(!config.should_present("notepad.exe", 5));
        config.apply(options(toolbar(true, true))).unwrap_or_default();
    }

    #[test]
    fn malformed_toolbar_config_is_rejected() {
        let mut config = RuntimeConfig::default();
        let mut broken = toolbar(true, false);
        broken.width = f64::NAN;
        assert!(config.apply(options(broken)).is_err());
        let mut too_many = toolbar(true, false);
        too_many.actions = (0..40).map(|index| action(&format!("a{index}"))).collect();
        assert!(config.apply(options(too_many)).is_err());
        // A browser cannot reach this: widths and heights come from validated
        // settings. This is a defensive bound on a pipe that will never be
        // exposed to page content.
        assert!(validate_toolbar(&toolbar(true, false)).is_ok());
    }
}

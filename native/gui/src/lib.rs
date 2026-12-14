//! Native Rust GUI host for Highlighter.
//!
//! The Electron build still owns capture, recording, the tray and the main
//! process. This crate starts the page-by-page replacement of the settings
//! window with egui: one native window, the same layout metrics and the same
//! information architecture, no WebView.

pub mod app;
pub mod aux_action;
pub mod aux_capture_canvas;
pub mod aux_capture_toolbar;
pub mod aux_document;
pub mod aux_image_split;
pub mod aux_long_capture;
pub mod aux_long_capture_controller;
pub mod aux_paragraph;
pub mod aux_pin;
pub mod aux_recognition;
pub mod aux_record_control;
pub mod aux_record_editor;
pub mod auxiliary;
pub mod bridge;
pub mod cli;
pub mod data;
pub mod fonts;
pub mod i18n;
pub mod icons;
pub mod theme;
pub mod ui;
pub mod windows;

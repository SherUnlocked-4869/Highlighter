//! The subset of the sharing page needed by the native selection toolbar:
//! window management, the theme tokens copied from `shared/tokens.css`, and the
//! draw/hit-test geometry that the Electron strip used to get from CSS.

pub mod ai;
pub mod clipboard;
pub mod clipboard_policy;
pub mod clipboard_transaction;
pub mod config;
pub mod copy_guard;
pub mod fallback;
pub mod geometry;
pub mod hook;
pub mod icons;
pub mod proc_name;
pub mod protocol;
pub mod selection;
pub mod theme;
pub mod transient;
pub mod uia;
pub mod window;

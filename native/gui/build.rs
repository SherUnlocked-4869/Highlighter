//! Publish the product version from the repository package.json so the About
//! page never drifts from the Electron release number.

use std::path::Path;

fn main() {
    let manifest = std::env::var("CARGO_MANIFEST_DIR").unwrap_or_default();
    let package = Path::new(&manifest)
        .join("..")
        .join("..")
        .join("package.json");
    println!("cargo:rerun-if-changed={}", package.display());
    let version = std::fs::read_to_string(&package)
        .ok()
        .and_then(|text| parse_version(&text))
        .unwrap_or_else(|| std::env::var("CARGO_PKG_VERSION").unwrap_or_default());
    println!("cargo:rustc-env=HIGHLIGHTER_VERSION={version}");
}

fn parse_version(text: &str) -> Option<String> {
    let key = "\"version\"";
    let after_key = &text[text.find(key)? + key.len()..];
    let after_colon = &after_key[after_key.find(':')? + 1..];
    let start = after_colon.find('"')? + 1;
    let end = after_colon[start..].find('"')?;
    Some(after_colon[start..start + end].to_owned())
}

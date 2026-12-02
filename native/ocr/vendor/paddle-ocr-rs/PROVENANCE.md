# paddle-ocr-rs 0.6.1

`Cargo.toml`, `LICENSE`, `README.md`, and `src/` come from the published Apache-2.0 crate. The crate archive has SHA256 `f744f2ab40f89c1a89a60eb2e62187099e6f59229830bc2c1e25335563f7f3ce`. Its `.cargo_vcs_info.json` identifies upstream commit `0667be342ea45816c993421e78d2cbb428f15097`. [Published crate](https://crates.io/crates/paddle-ocr-rs/0.6.1)

Highlighter modifies `src/db_net.rs` and `src/ocr_lite.rs`. The detector records the aligned tensor size and exposes a separate run on the already initialized detector using ONNX Runtime's CPU arena shrink option. The normal detection, direction classification, and recognition runs retain their upstream inference options.

`native/ocr/Cargo.toml` pins this directory at `=0.6.1`. `native/ocr/Cargo.lock` keeps the prior registry versions and checksums for the remaining dependencies. `native/ocr/build.ps1` invokes Cargo with `--locked`.

# Xiaozhu browser

Windows x64 portable application. Download the ZIP and matching SHA-256 file from Releases. Check the digest, extract the archive and start `xiaozhu-browser.exe`.

Requires WebView2. This standalone PDF and XMind reader is built from apps/reader. The Xiaozhu learning workspace is distributed separately.

## Build

Use Rust MSVC and the Windows SDK. Run `cargo test --workspace --locked --release` and `cargo build --locked --release --manifest-path apps/reader/Cargo.toml`. The release workflow checks the executable product version against the tag.

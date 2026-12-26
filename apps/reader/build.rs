const COMMANDS: &[&str] = &[
    "reader_bootstrap", "reader_take_open", "reader_pick", "reader_read_file",
    "reader_write_xmind", "reader_mind_assets", "reader_storage_set", "reader_save_copy",
    "reader_recent_update", "reader_recent_remove", "reader_default_settings",
];

fn main() {
    let manifest = tauri_build::AppManifest::new().commands(COMMANDS);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("reader permission manifest failed");
}

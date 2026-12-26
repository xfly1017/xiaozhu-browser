#![windows_subsystem = "windows"]
//! 小注阅读：可独立运行的文档阅读与编辑器（独立 EXE，共享 app-core 内核与离线资源）。
//! 支持 PDF 阅读与 XMind 阅读编辑；不依赖小注主程序、工作引擎、网络或本地 HTTP 服务。
//! 原件默认只读；XMind 只在用户明确保存时写回指定文件；阅读状态写入自己的数据目录。
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tauri::{Emitter, WebviewUrl, WebviewWindowBuilder};
use xiaozhu_app_core::{association, file_dialog, ipc, mind_assets, paths, settings, winutil};

const APP_USER_ID: &str = "Xiaozhu.Reader";
const MUTEX_NAME: &str = "Local\\XiaozhuReader.SingleInstance";
const PIPE_NAME: &str = "xiaozhu-reader-ipc";
const DOCUMENT_FILTER: &str = "支持的文档\0*.pdf;*.xmind;*.doc;*.docx;*.txt\0PDF 文档\0*.pdf\0思维导图\0*.xmind\0文字文档\0*.doc;*.docx;*.txt\0\0";
const ANCHOR_PREFIX: &str = "xiaozhu.pdf.anchor.";

#[derive(Default)]
struct PendingInner {
    files: Vec<PathBuf>,
    page: Option<u32>,
}

#[derive(Default, Clone)]
struct Pending(std::sync::Arc<Mutex<PendingInner>>);

impl Pending {
    fn push(&self, forward: &ipc::Forward) {
        if let Ok(mut inner) = self.0.lock() {
            inner.files.extend(forward.paths.iter().cloned());
            if forward.page.is_some() { inner.page = forward.page; }
        }
    }
    fn take(&self) -> Value {
        let mut inner = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let files: Vec<String> = inner.files.drain(..).map(|p| p.to_string_lossy().into_owned()).collect();
        let page = inner.page.take();
        json!({ "files": files, "page": page })
    }
}

fn state_path() -> PathBuf { paths::data_dir("Reader").join("reader.json") }

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn ensure_object(state: &mut Value) {
    if !state.is_object() { *state = json!({ "anchors": {}, "recent": [] }); }
    let object = state.as_object_mut().unwrap();
    if !object.get("anchors").is_some_and(Value::is_object) { object.insert("anchors".into(), json!({})); }
    if !object.get("recent").is_some_and(Value::is_array) { object.insert("recent".into(), json!([])); }
}

#[tauri::command]
fn reader_bootstrap() -> Value {
    // 刷新历史记录不能消费启动或进程转发的文件，统一由 reader_take_open 取出。
    let mut value = json!({});
    let saved = settings::read_json(&state_path());
    value["recent"] = saved["recent"].clone();
    value["anchors"] = saved["anchors"].clone();
    value["version"] = json!(env!("CARGO_PKG_VERSION"));
    value["appId"] = json!(APP_USER_ID);
    value
}

#[tauri::command]
fn reader_take_open(state: tauri::State<Pending>) -> Value { state.take() }

#[tauri::command]
fn reader_save_copy(window: tauri::WebviewWindow, html: String) -> Result<bool, String> {
    use std::io::Write;
    let owner = window.hwnd().map_err(|_| "窗口不可用")?.0 as isize;
    let Some(path) = file_dialog::save_as(owner, "网页副本\0*.html\0", "html") else { return Ok(false) };
    if paths::extension_of(&path) != "html" { return Err("请使用 .html 扩展名".into()); }
    let mut file = std::fs::File::create_new(path).map_err(|_| "无法创建副本，请选择未使用的文件名")?;
    file.write_all(html.as_bytes()).and_then(|_| file.sync_all()).map_err(|_| "副本未完整写入")?;
    Ok(true)
}

#[tauri::command]
fn reader_pick(window: tauri::WebviewWindow) -> Result<Vec<String>, String> {
    let owner = window.hwnd().map(|h| h.0 as isize).map_err(|_| "窗口不可用".to_string())?;
    let files = file_dialog::pick_files(owner, "打开文件", DOCUMENT_FILTER, true)?;
    Ok(files.into_iter().map(|path| path.to_string_lossy().into_owned()).collect())
}

/// 校验路径并返回其文档类型（pdf / xmind），同时拒绝未支持格式。
fn validate_document(path: &PathBuf) -> Result<&'static str, String> {
    let lower = paths::extension_of(path);
    match lower.as_str() {
        "pdf" => { paths::validate_pdf_file(path)?; Ok("pdf") }
        "xmind" => { paths::validate_xmind_file(path)?; Ok("xmind") }
        "doc" | "docx" | "txt" if path.is_absolute() && path.is_file() => Ok("text"),
        _ => Err("请选择有效的 PDF、XMind、Word 或 TXT 文件".into()),
    }
}

/// 只读读取文档原始字节。PDF 支持分段大文件读取；XMind 整文件读取（通常很小，且需要完整 zip）。
#[tauri::command]
fn reader_read_file(path: String, begin: Option<u64>, end: Option<u64>, version: Option<String>) -> Result<tauri::ipc::Response, String> {
    use std::io::{Read, Seek, SeekFrom};
    let file = PathBuf::from(&path);
    let kind = validate_document(&file)?;
    let mut handle = std::fs::File::open(&file).map_err(|_| "文件无法读取或没有权限")?;
    let meta = handle.metadata().map_err(|_| "无法获取文件大小")?;
    let size = meta.len();
    let stamp = format!("{}:{:?}",size,meta.modified().ok());
    if begin.is_none() && end.is_none() {
        return Ok(tauri::ipc::Response::new(json!({"size":size,"version":stamp,"kind":kind}).to_string()));
    }
    if version.as_deref() != Some(stamp.as_str()) { return Err("文件已更改，请重新打开".into()); }
    let offset = begin.ok_or("缺少起点")?;
    let len = read_span(kind, size, offset, end.ok_or("缺少终点")?)?;
    let mut data = vec![0; len];
    handle.seek(SeekFrom::Start(offset)).and_then(|_| handle.read_exact(&mut data))
        .map_err(|_| "分段读取失败")?;
    Ok(tauri::ipc::Response::new(data))
}

fn read_span(kind: &str, size: u64, begin: u64, end: u64) -> Result<usize, String> {
    if begin >= end || end > size { return Err("读取范围无效".into()); }
    // XMind 是 zip，编辑器需要完整字节；限制 32MB 防止异常文件。
    let limit = if matches!(kind,"xmind"|"text") { 32 * 1024 * 1024 } else { 8 * 1024 * 1024 };
    if end - begin > limit { return Err("读取范围无效".into()); }
    Ok((end - begin) as usize)
}

/// 最小 base64 解码（标准字母表），避免为本应用引入新依赖。
fn decode_base64(text: &str) -> Option<Vec<u8>> {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    fn value(byte: u8) -> Option<u8> {
        if byte == b'=' { return Some(0); }
        TABLE.iter().position(|item| *item == byte).map(|index| index as u8)
    }
    let bytes: Vec<u8> = text.bytes().filter(|byte| !byte.is_ascii_whitespace()).collect();
    if bytes.is_empty() || bytes.len() % 4 != 0 { return None; }
    let last = bytes.len();
    let mut out = Vec::with_capacity(last / 4 * 3);
    for (index, chunk) in bytes.chunks(4).enumerate() {
        let is_last = (index + 1) * 4 == last;
        let pad = chunk.iter().filter(|byte| **byte == b'=').count();
        if pad > 2 || (pad > 0 && !is_last) { return None; } // 等号只能在末段
        // 末段的有效字符数 = 4 - pad，必须是 2/3/4，不能只有 1 个。
        if is_last && (4 - pad) < 2 { return None; }
        if chunk[0] == b'=' || chunk[1] == b'=' { return None; }
        let a = value(chunk[0])?;
        let b = value(chunk[1])?;
        let c = value(chunk[2])?;
        let d = value(chunk[3])?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' { out.push((b << 4) | (c >> 2)); }
        if chunk[3] != b'=' { out.push((c << 6) | d); }
    }
    Some(out)
}

/// 新路径只来自本机保存对话框，前端传入的路径仍须为已有导图。
#[tauri::command]
fn reader_write_xmind(window: tauri::WebviewWindow, path: Option<String>, base64: String, expected: Option<String>) -> Result<Option<String>, String> {
    let create = path.is_none();
    let file = if let Some(path) = path {
        let file = PathBuf::from(path);
        paths::validate_xmind_file(&file)?;
        file
    } else {
        let owner = window.hwnd().map_err(|_| "窗口不可用")?.0 as isize;
        let Some(file) = file_dialog::save_xmind(owner) else { return Ok(None) };
        if paths::extension_of(&file) != "xmind" { return Err("请选择 .xmind 文件".into()); }
        if file.exists() { paths::validate_xmind_file(&file)?; }
        file
    };
    let bytes = decode_base64(&base64).ok_or_else(|| "导图数据无效".to_string())?;
    if bytes.len() > 32 * 1024 * 1024 { return Err("导图文件过大".into()); }
    let original = if create { None } else {
        Some(decode_base64(expected.as_deref().ok_or("缺少原文校验")?).ok_or("原文校验失败")?)
    };
    replace_mind(&file, &bytes, original.as_deref())?;
    Ok(Some(file.to_string_lossy().into_owned()))
}

fn replace_mind(file: &std::path::Path, bytes: &[u8], expected: Option<&[u8]>) -> Result<(), String> {
    use std::io::Write;
    use std::fs;
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let temp = file.with_file_name(format!(".xz-mind-{}-{stamp}.tmp",std::process::id()));
    let mut handle = fs::File::create_new(&temp).map_err(|_| "无法在导图目录创建临时文件")?;
    let result = (|| {
        handle.write_all(bytes).and_then(|_| handle.sync_all()).map_err(|_| "导图写入失败")?;
        drop(handle);
        if let Some(old) = expected {
            if fs::metadata(file).map_err(|_| "原文件不可读")?.len() != old.len() as u64
                || fs::read(file).map_err(|_| "原文件不可读")? != old {
                return Err("导图已被外部修改，请另存副本".to_string());
            }
        }
        fs::rename(&temp,file).map_err(|_| "未能替换导图，原文件已保留".to_string())
    })();
    if result.is_err() { let _ = fs::remove_file(&temp); }
    result
}

#[test]
fn mind_replace_checks_original() {
    let dir = std::env::temp_dir().join(format!("reader-write-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let file = dir.join("test.xmind");
    replace_mind(&file,b"old",None).unwrap();
    assert!(replace_mind(&file,b"new",Some(b"bad")).is_err());
    assert_eq!(std::fs::read(&file).unwrap(),b"old");
    replace_mind(&file,b"new",Some(b"old")).unwrap();
    assert_eq!(std::fs::read(&file).unwrap(),b"new");
    std::fs::remove_file(file).unwrap();
    std::fs::remove_dir(dir).unwrap();
}

/// 思维导图编辑器资源，来自 app-core 编译期嵌入，独立 EXE 不依赖源码目录或主程序。
#[tauri::command]
fn reader_mind_assets() -> [String; 3] {
    mind_assets::load_mind_assets(None)
}

/// 阅读位置、缩放等派生状态：按文档键保存在应用自己的 reader.json，不写原件。
#[tauri::command]
fn reader_storage_set(key: String, value: String) -> Result<(), String> {
    if !key.starts_with(ANCHOR_PREFIX) || key.len() > 1024 { return Err("阅读状态键无效".into()); }
    if value.len() > 4096 { return Err("阅读状态过大".into()); }
    settings::update_json(&state_path(), |state| {
        ensure_object(state);
        let anchors = state["anchors"].as_object_mut().unwrap();
        anchors.insert(key.clone(), json!(value));
        if anchors.len() > 500 {
            let mut keys: Vec<String> = anchors.keys().cloned().collect();
            keys.sort();
            for old in keys.into_iter().take(anchors.len() - 500) { anchors.remove(&old); }
        }
    }).map(|_| ())
}

#[tauri::command]
fn reader_recent_update(path: String, page: Option<u32>, kind: Option<String>) -> Result<(), String> {
    let file = PathBuf::from(&path);
    if !file.is_absolute() { return Err("最近打开只接受绝对路径".into()); }
    let doc_kind = kind.filter(|k| k == "pdf" || k == "xmind")
        .unwrap_or_else(|| paths::extension_of(&file));
    if !matches!(doc_kind.as_str(),"pdf"|"xmind"|"doc"|"docx"|"txt") { return Err("不支持的最近打开类型".into()); }
    let title = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let page = page.filter(|n| *n >= 1).unwrap_or(1);
    settings::update_json(&state_path(), |state| {
        ensure_object(state);
        let list = state["recent"].as_array_mut().unwrap();
        list.retain(|item| item["path"].as_str() != Some(path.as_str()));
        let entry = json!({ "path": path, "key": path, "title": title, "kind": doc_kind, "page": page, "at": now_secs() });
        list.insert(0, entry);
        list.truncate(30);
    }).map(|_| ())
}

#[tauri::command]
fn reader_recent_remove(path: String) -> Result<(), String> {
    settings::update_json(&state_path(), |state| {
        ensure_object(state);
        let list = state["recent"].as_array_mut().unwrap();
        list.retain(|item| item["path"].as_str() != Some(path.as_str()));
    }).map(|_| ())
}

#[tauri::command]
fn reader_default_settings() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|_| "无法定位当前程序")?;
    association::apply_ops(&association::register_ops(&association::READER, &exe))?;
    winutil::open_default_apps(association::READER.capability)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn read_spans_are_bounded() {
        assert_eq!(read_span("pdf", 100, 80, 100), Ok(20));
        assert_eq!(read_span("xmind", 100, 0, 100), Ok(100));
        for (begin,end) in [(100,100),(99,98),(0,101),(0,u64::MAX)] {
            assert!(read_span("pdf",100,begin,end).is_err());
        }
        assert!(read_span("pdf",u64::MAX,0,8*1024*1024+1).is_err());
        assert!(read_span("xmind",u64::MAX,0,32*1024*1024+1).is_err());
    }
    #[test]
    fn base64_roundtrip() {
        assert_eq!(decode_base64("SGVsbG8="), Some(b"Hello".to_vec()));
        assert_eq!(decode_base64("AAAA"), Some(vec![0, 0, 0]));
        assert_eq!(decode_base64("A==="), None);
    }
    #[test]
    fn document_filter_lists_both_formats() {
        assert!(DOCUMENT_FILTER.contains("*.pdf"));
        assert!(DOCUMENT_FILTER.contains("*.xmind"));
    }
}

fn run_gui(forward: ipc::Forward) {
    winutil::set_app_user_id(APP_USER_ID);
    let pending = Pending::default();
    pending.push(&forward);
    let pending_for_server = pending.clone();
    tauri::Builder::default()
        .manage(pending)
        .invoke_handler(tauri::generate_handler![
            reader_bootstrap, reader_take_open, reader_pick, reader_read_file,
        reader_write_xmind, reader_mind_assets, reader_storage_set, reader_save_copy,
            reader_recent_update, reader_recent_remove, reader_default_settings
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            let pending_ipc = pending_for_server.clone();
            ipc::serve(PIPE_NAME, move |line| {
                if let Some(message) = ipc::Forward::decode(&line) {
                    pending_ipc.push(&message);
                    let _ = handle.emit_to("reader", "xiaozhu-open-files", ());
                }
            }).map_err(std::io::Error::other)?;
            let mut builder = WebviewWindowBuilder::new(app, "reader", WebviewUrl::App("reader-app.html".into()))
                .title("小注阅读")
                .inner_size(1000.0, 820.0)
                .min_inner_size(360.0, 240.0)
                .decorations(false)
                .visible(true);
            if let Some(icon) = app.default_window_icon() {
                builder = builder.icon(icon.clone()).map_err(|e| e.to_string())?;
            }
            let _window = builder.build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("xiaozhu-reader failed");
}

fn main() {
    let cli = match paths::parse_cli(std::env::args_os()) {
        Ok(cli) => cli,
        Err(error) => { eprintln!("参数错误：{error}"); std::process::exit(2); }
    };
    let exe = std::env::current_exe().unwrap_or_default();
    match cli.action {
        paths::Action::Version => { println!("xiaozhu-reader {}", env!("CARGO_PKG_VERSION")); return; }
        paths::Action::SelfCheck => {
            let report = json!({
                "app": APP_USER_ID, "version": env!("CARGO_PKG_VERSION"),
                "exe": exe.to_string_lossy(), "dataDir": paths::data_dir("Reader").to_string_lossy(),
                "offlineResources": ["vendor/pdfjs/pdf.mjs", "vendor/pdfjs/pdf.worker.mjs"],
                "formats": ["pdf", "xmind", "doc", "docx", "txt"],
            });
            println!("{report}");
            return;
        }
        paths::Action::Register => {
            match association::apply_ops(&association::register_ops(&association::READER, &exe)) {
                Ok(()) => println!("registered {}", association::READER.capability),
                Err(error) => { eprintln!("{error}"); std::process::exit(1); }
            }
            return;
        }
        paths::Action::Unregister => {
            match association::apply_ops(&association::unregister_ops(&association::READER)) {
                Ok(()) => println!("unregistered {}", association::READER.capability),
                Err(error) => { eprintln!("{error}"); std::process::exit(1); }
            }
            return;
        }
        paths::Action::DefaultSettings => {
            if let Err(error) = winutil::open_default_apps(association::READER.capability) {
                eprintln!("{error}"); std::process::exit(1);
            }
            return;
        }
        paths::Action::Run => {}
    }
    let files: Vec<PathBuf> = cli.files.iter().map(|path| paths::absolutize(path)).collect();
    let forward = ipc::Forward { paths: files, start: None, page: cli.page };
    if cli.new_window {
        run_gui(forward);
        return;
    }
    let mut guard = match ipc::InstanceGuard::acquire(MUTEX_NAME) {
        Ok(Some(guard)) => Some(guard),
        Ok(None) => {
            if ipc::send_message(PIPE_NAME, &forward.encode()) { return; }
            std::thread::sleep(std::time::Duration::from_millis(300));
            match ipc::InstanceGuard::acquire(MUTEX_NAME) {
                Ok(Some(guard)) => Some(guard),
                _ => { eprintln!("小注阅读正在启动，请稍后重试"); std::process::exit(1); }
            }
        }
        Err(error) => { eprintln!("{error}"); std::process::exit(1); }
    };
    run_gui(forward);
    guard.take();
}

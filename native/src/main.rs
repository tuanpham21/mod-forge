#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::ffi::c_void;
use std::io::{BufRead, BufReader};
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tao::dpi::LogicalSize;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::platform::windows::WindowExtWindows;
use tao::window::{Window, WindowBuilder};
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE, HWND, LPARAM, WPARAM,
};
use windows_sys::Win32::Graphics::Dwm::DwmSetWindowAttribute;
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::System::Threading::CreateMutexW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindowTextLengthW, GetWindowTextW, IsWindowVisible, LoadImageW, MessageBoxW,
    SendMessageW, SetForegroundWindow, ShowWindow, ICON_BIG, ICON_SMALL, IMAGE_ICON,
    LR_DEFAULTSIZE, LR_SHARED, MB_ICONERROR, MB_OK, SW_RESTORE, WM_SETICON,
};
use wry::{NewWindowResponse, WebContext, WebView, WebViewBuilder};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const DWMWA_USE_IMMERSIVE_DARK_MODE: u32 = 20;
const DWMWA_CAPTION_COLOR: u32 = 35;
const DWMWA_TEXT_COLOR: u32 = 36;

#[derive(Debug)]
enum UserEvent {
    SetTheme(bool),
    SetTitle(String),
    OpenNexusDownload {
        url: String,
        game_id: String,
        mod_id: String,
        mod_name: String,
    },
    DownloadStarted {
        file_name: String,
    },
    DownloadCompleted {
        success: bool,
        file_path: Option<String>,
        game_id: String,
        mod_id: String,
        mod_name: String,
    },
    Quit,
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 8);
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {}
            c => out.push(c),
        }
    }
    out
}

fn json_str_field(json: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\":\"");
    let start = json.find(&needle)? + needle.len();
    let mut chars = json[start..].chars();
    let mut out = String::new();
    while let Some(c) = chars.next() {
        match c {
            '"' => return Some(out),
            '\\' => match chars.next()? {
                '"' => out.push('"'),
                '\\' => out.push('\\'),
                '/' => out.push('/'),
                'n' => out.push('\n'),
                'r' => out.push('\r'),
                't' => out.push('\t'),
                other => out.push(other),
            },
            other => out.push(other),
        }
    }
    None
}

fn show_error(title: &str, message: &str) {
    let t = wide(title);
    let m = wide(message);
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            m.as_ptr(),
            t.as_ptr(),
            MB_OK | MB_ICONERROR,
        );
    }
}

unsafe extern "system" fn focus_existing_enum(hwnd: HWND, lparam: LPARAM) -> i32 {
    if IsWindowVisible(hwnd) == 0 {
        return 1;
    }
    let len = GetWindowTextLengthW(hwnd);
    if len <= 0 {
        return 1;
    }
    let mut buf = vec![0u16; (len + 1) as usize];
    let got = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
    if got > 0 {
        let title = String::from_utf16_lossy(&buf[..got as usize]);
        if title == "ModForge" || title.ends_with("· ModForge") {
            ShowWindow(hwnd, SW_RESTORE);
            SetForegroundWindow(hwnd);
            *(lparam as *mut bool) = true;
            return 0;
        }
    }
    1
}

struct MutexGuard(HANDLE);

impl Drop for MutexGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

fn acquire_single_instance() -> Option<MutexGuard> {
    let name = wide("Local\\ModForgeDesktopSingleton");
    unsafe {
        let handle = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
        if handle.is_null() {
            return None;
        }
        if GetLastError() == ERROR_ALREADY_EXISTS {
            let mut found = false;
            EnumWindows(Some(focus_existing_enum), (&mut found as *mut bool) as LPARAM);
            CloseHandle(handle);
            return None;
        }
        Some(MutexGuard(handle))
    }
}

fn apply_titlebar_theme(hwnd: HWND, dark: bool) {
    let dark_val: u32 = if dark { 1 } else { 0 };
    let caption_color: u32 = if dark { 0x0010_0B09 } else { 0x00F4_F0EE };
    let text_color: u32 = if dark { 0x00F8_F4F2 } else { 0x002A_170F };
    unsafe {
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            (&dark_val as *const u32) as *const c_void,
            std::mem::size_of::<u32>() as u32,
        );
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_CAPTION_COLOR,
            (&caption_color as *const u32) as *const c_void,
            std::mem::size_of::<u32>() as u32,
        );
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_TEXT_COLOR,
            (&text_color as *const u32) as *const c_void,
            std::mem::size_of::<u32>() as u32,
        );
    }
}

fn apply_embedded_window_icon(hwnd: HWND) {
    unsafe {
        let hinst = GetModuleHandleW(std::ptr::null());
        let res_id = 32512usize as *const u16;
        let big = LoadImageW(hinst, res_id, IMAGE_ICON, 0, 0, LR_DEFAULTSIZE | LR_SHARED);
        if !big.is_null() {
            SendMessageW(hwnd, WM_SETICON, ICON_BIG as WPARAM, big as LPARAM);
        }
        let small = LoadImageW(hinst, res_id, IMAGE_ICON, 16, 16, LR_SHARED);
        if !small.is_null() {
            SendMessageW(hwnd, WM_SETICON, ICON_SMALL as WPARAM, small as LPARAM);
        }
    }
}

fn find_app_root() -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        let mut dir = exe.parent().map(Path::to_path_buf);
        for _ in 0..5 {
            if let Some(d) = dir {
                if d.join("src").join("server.mjs").is_file() {
                    return Some(d);
                }
                dir = d.parent().map(Path::to_path_buf);
            } else {
                break;
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        if cwd.join("src").join("server.mjs").is_file() {
            return Some(cwd);
        }
    }
    None
}

fn find_node_exe() -> PathBuf {
    if let Ok(env_node) = std::env::var("MODFORGE_NODE") {
        let p = PathBuf::from(env_node);
        if p.is_file() {
            return p;
        }
    }
    if let Ok(nvm_sym) = std::env::var("NVM_SYMLINK") {
        let p = PathBuf::from(nvm_sym).join("node.exe");
        if p.is_file() {
            return p;
        }
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        let nvm_dir = PathBuf::from(appdata).join("nvm");
        if let Ok(entries) = std::fs::read_dir(nvm_dir) {
            let mut candidates: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path().join("node.exe"))
                .filter(|p| p.is_file())
                .collect();
            candidates.sort();
            if let Some(latest) = candidates.pop() {
                return latest;
            }
        }
    }
    let std_node = PathBuf::from(r"C:\Program Files\nodejs\node.exe");
    if std_node.is_file() {
        return std_node;
    }
    PathBuf::from("node.exe")
}

fn inbox_dir() -> PathBuf {
    let base = std::env::var_os("MODFORGE_VAULT_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"D:\Games\_MOD_VAULT"));
    let dir = base.join("inbox");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn sanitize_filename(name: &str) -> String {
    let clean: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ' ') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = clean.trim().trim_matches('.');
    if trimmed.is_empty() {
        "nexus-mod.zip".to_string()
    } else {
        trimmed.to_string()
    }
}

struct BackendHandle {
    child: Child,
    job: HANDLE,
    url: String,
}

impl Drop for BackendHandle {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if !self.job.is_null() {
            unsafe {
                CloseHandle(self.job);
            }
        }
    }
}

fn start_backend(app_root: &Path) -> Result<BackendHandle, String> {
    let node = find_node_exe();
    let server = app_root.join("src").join("server.mjs");

    let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if job.is_null() {
        return Err("Không thể tạo Windows Job Object cho tiến trình nền.".into());
    }
    unsafe {
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION) as *const c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
    }

    let mut child = Command::new(&node)
        .arg(&server)
        .arg("--port")
        .arg("0")
        .current_dir(app_root)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("Không thể khởi chạy Node ({}): {e}", node.display()))?;

    unsafe {
        let proc_handle = child.as_raw_handle() as HANDLE;
        let _ = AssignProcessToJobObject(job, proc_handle);
    }

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Không đọc được stdout của máy chủ ModForge.".to_string())?;
    let (tx, rx) = mpsc::channel::<String>();
    thread::spawn(move || {
        let reader = BufReader::new(stdout);
        let mut sent = false;
        for line in reader.lines().map_while(Result::ok) {
            if !sent {
                if let Some(idx) = line.find("http://127.0.0.1:") {
                    let url = line[idx..].trim().to_string();
                    let _ = tx.send(url);
                    sent = true;
                }
            }
        }
    });

    let url = rx
        .recv_timeout(Duration::from_secs(10))
        .map_err(|_| "Máy chủ cục bộ ModForge phản hồi quá chậm (quá 10 giây).".to_string())?;

    Ok(BackendHandle { child, job, url })
}

fn webview_data_dir(qa_mode: bool) -> PathBuf {
    if qa_mode {
        return std::env::temp_dir().join(format!("ModForge-QA-{}", std::process::id()));
    }
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    base.join("ModForge").join("WebView2")
}

fn is_allowed_nexus_url(url: &str) -> bool {
    url.starts_with("https://www.nexusmods.com/") || url.starts_with("https://nexusmods.com/")
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let allow_multi = args.iter().any(|a| a == "--allow-multi" || a == "--qa-mode");

    let _mutex_guard = if allow_multi {
        None
    } else {
        match acquire_single_instance() {
            Some(h) => Some(h),
            None => return,
        }
    };

    let Some(app_root) = find_app_root() else {
        show_error(
            "ModForge",
            "Không tìm thấy thư mục mã nguồn ModForge (src/server.mjs).",
        );
        return;
    };

    let backend = match start_backend(&app_root) {
        Ok(b) => b,
        Err(err) => {
            show_error("ModForge — Lỗi khởi động", &err);
            return;
        }
    };

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    let window = match WindowBuilder::new()
        .with_title("ModForge")
        .with_inner_size(LogicalSize::new(1380.0, 860.0))
        .with_min_inner_size(LogicalSize::new(920.0, 620.0))
        .with_visible(false)
        .build(&event_loop)
    {
        Ok(w) => w,
        Err(err) => {
            show_error(
                "ModForge — Lỗi cửa sổ",
                &format!("Không thể tạo cửa sổ: {err}"),
            );
            return;
        }
    };

    let main_window_id = window.id();
    let hwnd = window.hwnd() as HWND;
    apply_embedded_window_icon(hwnd);
    apply_titlebar_theme(hwnd, true);

    let data_dir = webview_data_dir(allow_multi);
    let _ = std::fs::create_dir_all(&data_dir);
    let mut web_context = WebContext::new(Some(data_dir));

    let allowed_origin = backend.url.trim_end_matches('/').to_string();
    let nav_origin = allowed_origin.clone();
    let nav_prefix = format!("{allowed_origin}/");
    let ipc_proxy = proxy.clone();
    let title_proxy = proxy.clone();

    let webview = match WebViewBuilder::new_with_web_context(&mut web_context)
        .with_url(&backend.url)
        .with_initialization_script("window.__MODFORGE_NATIVE = true;")
        .with_background_color((12, 14, 20, 255))
        .with_navigation_handler(move |uri| uri == nav_origin || uri.starts_with(&nav_prefix))
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_document_title_changed_handler(move |title| {
            let _ = title_proxy.send_event(UserEvent::SetTitle(title));
        })
        .with_ipc_handler(move |req| {
            let msg = req.body();
            if msg.contains("\"type\":\"quit\"") {
                let _ = ipc_proxy.send_event(UserEvent::Quit);
            } else if msg.contains("\"type\":\"theme\"") {
                let is_dark = !msg.contains("\"theme\":\"light\"");
                let _ = ipc_proxy.send_event(UserEvent::SetTheme(is_dark));
            } else if msg.contains("\"type\":\"nexus-download\"") {
                if let Some(url) = json_str_field(msg, "url") {
                    if is_allowed_nexus_url(&url) {
                        let game_id = json_str_field(msg, "gameId").unwrap_or_default();
                        let mod_id = json_str_field(msg, "modId").unwrap_or_default();
                        let mod_name = json_str_field(msg, "modName").unwrap_or_default();
                        let _ = ipc_proxy.send_event(UserEvent::OpenNexusDownload {
                            url,
                            game_id,
                            mod_id,
                            mod_name,
                        });
                    }
                }
            }
        })
        .build(&window)
    {
        Ok(v) => v,
        Err(err) => {
            show_error(
                "ModForge — Lỗi WebView2",
                &format!("Không thể khởi tạo Edge WebView2: {err}"),
            );
            return;
        }
    };

    window.set_visible(true);

    let mut is_dark_theme = true;
    let mut _backend_holder = Some(backend);
    let main_webview = webview;
    let _mutex_holder = _mutex_guard;
    let mut dl_host: Option<(Window, WebView)> = None;

    event_loop.run(move |event, event_loop_target, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent {
                window_id,
                event: WindowEvent::CloseRequested,
                ..
            } => {
                if window_id == main_window_id {
                    dl_host = None;
                    _backend_holder.take();
                    *control_flow = ControlFlow::Exit;
                } else if dl_host.as_ref().is_some_and(|(w, _)| w.id() == window_id) {
                    dl_host = None;
                    let _ = main_webview
                        .evaluate_script("window.__modforgeNexusCancelled && window.__modforgeNexusCancelled();");
                }
            }
            Event::UserEvent(UserEvent::SetTheme(dark)) => {
                is_dark_theme = dark;
                apply_titlebar_theme(window.hwnd() as HWND, dark);
                if let Some((w, _)) = &dl_host {
                    apply_titlebar_theme(w.hwnd() as HWND, dark);
                }
            }
            Event::UserEvent(UserEvent::SetTitle(title)) => {
                window.set_title(&title);
            }
            Event::UserEvent(UserEvent::OpenNexusDownload {
                url,
                game_id,
                mod_id,
                mod_name,
            }) => {
                dl_host = None;
                let title = if mod_name.is_empty() {
                    "Tải từ Nexus Mods · ModForge".to_string()
                } else {
                    format!("Tải từ Nexus Mods: {mod_name} · ModForge")
                };
                let Ok(sub_win) = WindowBuilder::new()
                    .with_title(&title)
                    .with_inner_size(LogicalSize::new(980.0, 740.0))
                    .with_min_inner_size(LogicalSize::new(640.0, 480.0))
                    .build(event_loop_target)
                else {
                    return;
                };
                let sub_hwnd = sub_win.hwnd() as HWND;
                apply_embedded_window_icon(sub_hwnd);
                apply_titlebar_theme(sub_hwnd, is_dark_theme);

                let start_proxy = proxy.clone();
                let done_proxy = proxy.clone();
                let done_game = game_id.clone();
                let done_mod = mod_id.clone();
                let done_name = mod_name.clone();

                let sub_wv = WebViewBuilder::new_with_web_context(&mut web_context)
                    .with_url(&url)
                    .with_background_color((18, 21, 30, 255))
                    .with_download_started_handler(move |_dl_url, path| {
                        let base = path
                            .file_name()
                            .and_then(|n| n.to_str())
                            .map(sanitize_filename)
                            .unwrap_or_else(|| "nexus-mod.zip".to_string());
                        let stamp = SystemTime::now()
                            .duration_since(UNIX_EPOCH)
                            .map(|d| d.as_secs())
                            .unwrap_or(0);
                        let target = inbox_dir().join(format!("{stamp}_{base}"));
                        *path = target;
                        let _ = start_proxy.send_event(UserEvent::DownloadStarted {
                            file_name: base,
                        });
                        true
                    })
                    .with_download_completed_handler(move |_dl_url, path, success| {
                        let file_path = path.map(|p| p.to_string_lossy().to_string());
                        let _ = done_proxy.send_event(UserEvent::DownloadCompleted {
                            success,
                            file_path,
                            game_id: done_game.clone(),
                            mod_id: done_mod.clone(),
                            mod_name: done_name.clone(),
                        });
                    })
                    .build(&sub_win);

                if let Ok(wv) = sub_wv {
                    dl_host = Some((sub_win, wv));
                }
            }
            Event::UserEvent(UserEvent::DownloadStarted { file_name }) => {
                let script = format!(
                    "window.__modforgeDownloadProgress && window.__modforgeDownloadProgress(\"{}\");",
                    json_escape(&file_name)
                );
                let _ = main_webview.evaluate_script(&script);
            }
            Event::UserEvent(UserEvent::DownloadCompleted {
                success,
                file_path,
                game_id,
                mod_id,
                mod_name,
            }) => {
                dl_host = None;
                window.set_focus();
                let fp = file_path.unwrap_or_default();
                let script = format!(
                    "window.__modforgeNexusDownloaded && window.__modforgeNexusDownloaded({{\"success\":{},\"filePath\":\"{}\",\"gameId\":\"{}\",\"modId\":\"{}\",\"modName\":\"{}\"}});",
                    if success { "true" } else { "false" },
                    json_escape(&fp),
                    json_escape(&game_id),
                    json_escape(&mod_id),
                    json_escape(&mod_name)
                );
                let _ = main_webview.evaluate_script(&script);
            }
            Event::UserEvent(UserEvent::Quit) => {
                dl_host = None;
                _backend_holder.take();
                *control_flow = ControlFlow::Exit;
            }
            Event::LoopDestroyed => {
                dl_host = None;
                _backend_holder.take();
                let _ = &_mutex_holder;
            }
            _ => {}
        }
    });
}

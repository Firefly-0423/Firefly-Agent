//! Single request on private stdin. A second line or EOF cancels execution.
//! No clipboard, command, script, remote activation, or arbitrary key-code API.
#[path = "../desktop_editor.rs"]
mod desktop_editor;
use serde::{Deserialize, Serialize};
use std::{
    io::{self, BufRead, Read, Write},
    mem::size_of,
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::Duration,
};
use windows::{
    Win32::{
        Foundation::{CloseHandle, FILETIME, HANDLE, HWND, LPARAM, POINT, RECT},
        Graphics::{
            Dwm::{DWMWA_CLOAKED, DwmGetWindowAttribute},
            Gdi::*,
        },
        Security::{GetTokenInformation, TOKEN_ELEVATION, TOKEN_QUERY, TokenElevation},
        Storage::FileSystem::GetDriveTypeW,
        System::{StationsAndDesktops::*, Threading::*},
        UI::{HiDpi::*, Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
    },
    core::{BOOL, PCWSTR, PWSTR},
};
static STOP: AtomicBool = AtomicBool::new(false);
static RELEASE_FAILED: AtomicBool = AtomicBool::new(false);
static SENT: AtomicBool = AtomicBool::new(false);
type Maybe<T> = Result<T, ()>;
fn check(ok: bool) -> Maybe<()> {
    if ok { Ok(()) } else { Err(()) }
}
fn alive() -> Maybe<()> {
    check(!STOP.load(Ordering::Acquire))
}
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Target {
    pid: u32,
    hwnd: isize,
    process_start: String,
    title: String,
    app: String,
    window_class: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowChoice {
    window: Target,
    x: i32,
    y: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon_path: Option<String>,
}
struct Owned(HANDLE);
impl Drop for Owned {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

fn window(hwnd: HWND) -> Option<Target> {
    window_details(hwnd, true)
}

fn window_details(hwnd: HWND, require_visible: bool) -> Option<Target> {
    window_with_path(hwnd, require_visible).map(|(target, _)| target)
}

fn window_with_path(hwnd: HWND, require_visible: bool) -> Option<(Target, String)> {
    unsafe {
        if !IsWindow(Some(hwnd)).as_bool()
            || GetAncestor(hwnd, GA_ROOT) != hwnd
            || (require_visible && (!IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool()))
        {
            return None;
        }
        let mut pid = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        let process = Owned(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?);
        let mut t = HANDLE::default();
        OpenProcessToken(process.0, TOKEN_QUERY, &mut t).ok()?;
        let t = Owned(t);
        let mut info = TOKEN_ELEVATION::default();
        let mut returned = 0;
        GetTokenInformation(
            t.0,
            TokenElevation,
            Some((&mut info as *mut TOKEN_ELEVATION).cast()),
            size_of::<TOKEN_ELEVATION>() as u32,
            &mut returned,
        )
        .ok()?;
        if info.TokenIsElevated != 0 {
            return None;
        }
        let mut times = [FILETIME::default(); 4];
        GetProcessTimes(
            process.0,
            &mut times[0],
            &mut times[1],
            &mut times[2],
            &mut times[3],
        )
        .ok()?;
        let process_start =
            ((times[0].dwHighDateTime as u64) << 32 | times[0].dwLowDateTime as u64).to_string();
        let mut name = [0u16; 2048];
        let mut len = name.len() as u32;
        QueryFullProcessImageNameW(
            process.0,
            PROCESS_NAME_WIN32,
            PWSTR(name.as_mut_ptr()),
            &mut len,
        )
        .ok()?;
        let image_path = String::from_utf16(name.get(..len as usize)?).ok()?;
        let app = image_path.rsplit('\\').next()?.to_owned();
        let title = if require_visible {
            // Room for the entire ordinary app title; omit, never display a
            // truncated candidate, when the bounded buffer may have filled.
            let mut title = [0u16; 4097];
            let n = GetWindowTextW(hwnd, &mut title);
            if !(1..4096).contains(&n) {
                return None;
            }
            String::from_utf16(&title[..n as usize]).ok()?
        } else {
            String::new()
        };
        let mut class = [0u16; 256];
        let n = GetClassNameW(hwnd, &mut class);
        if n <= 0 {
            return None;
        }
        let window_class = String::from_utf16(&class[..n as usize]).ok()?;
        Some((
            Target {
                pid,
                hwnd: hwnd.0 as isize,
                process_start,
                title,
                app,
                window_class,
            },
            image_path,
        ))
    }
}
unsafe extern "system" fn collect(h: HWND, p: LPARAM) -> BOOL {
    let out = unsafe { &mut *(p.0 as *mut Vec<Target>) };
    if out.len() < 200 {
        if let Some(t) = window(h) {
            out.push(t)
        }
    }
    BOOL(1)
}
fn eligible_picker_surface(style: u32, ex: u32, owned: bool, cloaked: u32) -> bool {
    let explicit_app = ex & WS_EX_APPWINDOW.0 != 0;
    let caption = style & WS_CAPTION.0 == WS_CAPTION.0;
    // Custom app frames can use a resize border and taskbar controls without
    // drawing a Windows caption. A borderless popup/overlay alone is not a target.
    let app_controls =
        style & (WS_THICKFRAME.0 | WS_MINIMIZEBOX.0) == (WS_THICKFRAME.0 | WS_MINIMIZEBOX.0);
    let floating = ex & (WS_EX_TOPMOST.0 | WS_EX_LAYERED.0) == (WS_EX_TOPMOST.0 | WS_EX_LAYERED.0);
    cloaked == 0
        && ex & (WS_EX_TOOLWINDOW.0 | WS_EX_NOACTIVATE.0) == 0
        && !floating
        && (explicit_app || (!owned && (caption || app_controls)))
}

fn system_app_image(image: &str, system_root: &str) -> bool {
    let root = system_root
        .trim_end_matches(['\\', '/'])
        .to_ascii_lowercase();
    image
        .to_ascii_lowercase()
        .starts_with(&format!("{root}\\systemapps\\"))
}

fn fixed_executable(image: &str) -> bool {
    let bytes = image.as_bytes();
    if bytes.len() <= 3
        || !bytes[0].is_ascii_alphabetic()
        || &bytes[1..3] != b":\\"
        || bytes[3..].contains(&b':')
        || !image.to_ascii_lowercase().ends_with(".exe")
    {
        return false;
    }
    let root = [bytes[0] as u16, b':' as u16, b'\\' as u16, 0];
    // DRIVE_FIXED. Never ask the shell to resolve an icon on a network,
    // removable, virtual device or unqualified path.
    unsafe { GetDriveTypeW(PCWSTR(root.as_ptr())) == 3 }
}

unsafe extern "system" fn collect_choice(h: HWND, p: LPARAM) -> BOOL {
    let out = unsafe { &mut *(p.0 as *mut Vec<WindowChoice>) };
    if out.len() >= 200 {
        return BOOL(1);
    }
    unsafe {
        if h == GetShellWindow()
            || !IsWindowVisible(h).as_bool()
            || IsIconic(h).as_bool()
            || GetAncestor(h, GA_ROOT) != h
            || !IsWindowEnabled(h).as_bool()
        {
            return BOOL(1);
        }
        let (style, ex) = (
            GetWindowLongW(h, GWL_STYLE) as u32,
            GetWindowLongW(h, GWL_EXSTYLE) as u32,
        );
        let (mut cloak, mut rect) = (0u32, RECT::default());
        if DwmGetWindowAttribute(
            h,
            DWMWA_CLOAKED,
            (&mut cloak as *mut u32).cast(),
            size_of::<u32>() as u32,
        )
        .is_err()
            || !eligible_picker_surface(style, ex, GetWindow(h, GW_OWNER).is_ok(), cloak)
            || GetWindowRect(h, &mut rect).is_err()
            || rect.right <= rect.left
            || rect.bottom <= rect.top
        {
            return BOOL(1);
        }
        let Some((window, image)) = window_with_path(h, true) else {
            return BOOL(1);
        };
        if system_app_image(
            &image,
            &std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into()),
        ) {
            return BOOL(1);
        }
        let icon_path = fixed_executable(&image).then_some(image);
        out.push(WindowChoice {
            window,
            x: rect.left,
            y: rect.top,
            icon_path,
        });
    }
    BOOL(1)
}

fn dangerous(text: &str) -> bool {
    let s = text.to_lowercase();
    [
        "password",
        "passcode",
        "credential",
        "secret",
        "send",
        "submit",
        "transfer",
        "delete",
        "remove",
        "payment",
        "pay now",
        "checkout",
        "purchase",
        "buy",
        "erase",
        "publish",
        "confirm",
        "install",
        "admin",
        "shutdown",
        "restart",
        "close",
        "sign in",
        "密码",
        "密钥",
        "验证码",
        "付款",
        "支付",
        "转账",
        "提交",
        "发送",
        "清空",
        "永久",
        "删除",
        "移除",
        "管理员",
        "提权",
        "注销",
        "关机",
        "重启",
        "授权",
        "确认",
        "关闭",
        "登录",
    ]
    .iter()
    .any(|v| s.contains(v))
}

#[derive(Serialize, Deserialize, PartialEq, Eq, Debug, Clone, Copy)]
#[serde(deny_unknown_fields)]
struct Display {
    left: i32,
    top: i32,
    width: i32,
    height: i32,
}
#[derive(Deserialize, Clone, Copy)]
#[serde(deny_unknown_fields)]
struct Pixel {
    x: i32,
    y: i32,
}
impl Display {
    fn from_rect(r: RECT) -> Maybe<Self> {
        let width = r.right.checked_sub(r.left).ok_or(())?;
        let height = r.bottom.checked_sub(r.top).ok_or(())?;
        check(width > 0 && height > 0 && i64::from(width) * i64::from(height) <= 16_777_216)?;
        Ok(Self {
            left: r.left,
            top: r.top,
            width,
            height,
        })
    }
    fn point(self, x: i32, y: i32) -> Maybe<POINT> {
        check((0..self.width).contains(&x) && (0..self.height).contains(&y))?;
        Ok(POINT {
            x: self.left.checked_add(x).ok_or(())?,
            y: self.top.checked_add(y).ok_or(())?,
        })
    }
    fn verify(self) -> Maybe<()> {
        alive()?;
        unsafe {
            let monitor = MonitorFromPoint(
                POINT {
                    x: self.left,
                    y: self.top,
                },
                MONITOR_DEFAULTTONULL,
            );
            let mut info = MONITORINFO {
                cbSize: size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            check(!monitor.0.is_null() && GetMonitorInfoW(monitor, &mut info).as_bool())?;
            check(self == Self::from_rect(info.rcMonitor)?)
        }
    }
}

fn desktop_name(desktop: HDESK) -> Maybe<String> {
    let mut name = [0u16; 128];
    let mut bytes = 0;
    unsafe {
        GetUserObjectInformationW(
            HANDLE(desktop.0),
            UOI_NAME,
            Some(name.as_mut_ptr().cast()),
            size_of_val(&name) as u32,
            Some(&mut bytes),
        )
        .map_err(|_| ())?;
    }
    let length = (bytes as usize / 2).checked_sub(1).ok_or(())?;
    String::from_utf16(name.get(..length).ok_or(())?).map_err(|_| ())
}
// Never switch desktops. Both the worker and input desktop must be the interactive default.
fn interactive_desktop() -> Maybe<()> {
    alive()?;
    unsafe {
        let thread = GetThreadDesktop(GetCurrentThreadId()).map_err(|_| ())?;
        check(desktop_name(thread)?.eq_ignore_ascii_case("default"))?;
        let active = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS)
            .map_err(|_| ())?;
        let name = desktop_name(active);
        CloseDesktop(active).map_err(|_| ())?;
        check(name?.eq_ignore_ascii_case("default"))
    }
}
fn virtual_desktop() -> Maybe<[i32; 4]> {
    let desktop = [
        SM_XVIRTUALSCREEN,
        SM_YVIRTUALSCREEN,
        SM_CXVIRTUALSCREEN,
        SM_CYVIRTUALSCREEN,
    ]
    .map(|v| unsafe { GetSystemMetrics(v) });
    check((2..=65536).contains(&desktop[2]) && (2..=65536).contains(&desktop[3]))?;
    Ok(desktop)
}

fn draw_cursor(dc: HDC, display: Display) -> Maybe<()> {
    unsafe {
        let mut cursor = CURSORINFO {
            cbSize: size_of::<CURSORINFO>() as u32,
            ..Default::default()
        };
        GetCursorInfo(&mut cursor).map_err(|_| ())?;
        if cursor.flags != CURSOR_SHOWING {
            return Ok(());
        }
        let icon = HICON(cursor.hCursor.0);
        let mut info = ICONINFO::default();
        GetIconInfo(icon, &mut info).map_err(|_| ())?;
        for bitmap in [info.hbmMask, info.hbmColor] {
            if !bitmap.0.is_null() {
                let _ = DeleteObject(bitmap.into());
            }
        }
        let x =
            i64::from(cursor.ptScreenPos.x) - i64::from(display.left) - i64::from(info.xHotspot);
        let y = i64::from(cursor.ptScreenPos.y) - i64::from(display.top) - i64::from(info.yHotspot);
        // DrawIconEx clips a cursor straddling monitors to the target DIB.
        DrawIconEx(
            dc,
            x.try_into().map_err(|_| ())?,
            y.try_into().map_err(|_| ())?,
            icon,
            0,
            0,
            0,
            None,
            DI_NORMAL,
        )
        .map_err(|_| ())
    }
}

fn mark_click(data: &mut [u8], d: Display, p: Pixel) -> Maybe<()> {
    d.point(p.x, p.y)?;
    for dy in -11..=11 {
        for dx in -11..=11 {
            let radius = dx * dx + dy * dy;
            let (x, y) = (p.x + dx, p.y + dy);
            if !(49..=121).contains(&radius)
                || !(0..d.width).contains(&x)
                || !(0..d.height).contains(&y)
            {
                continue;
            }
            let offset = ((y * d.width + x) * 4) as usize;
            let color = if (64..=100).contains(&radius) {
                [50, 65, 255, 255]
            } else {
                [255; 4]
            };
            data[offset..offset + 4].copy_from_slice(&color);
        }
    }
    Ok(())
}

fn pixels(d: Display, click: Option<Pixel>) -> Maybe<Vec<u8>> {
    interactive_desktop()?;
    d.verify()?;
    unsafe {
        let screen = GetDC(None);
        check(!screen.0.is_null())?;
        let dc = CreateCompatibleDC(Some(screen));
        if dc.0.is_null() {
            ReleaseDC(None, screen);
            return Err(());
        }
        let mut bits = std::ptr::null_mut();
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: d.width,
                biHeight: -d.height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let Ok(bitmap) = CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut bits, None, 0)
        else {
            let _ = DeleteDC(dc);
            ReleaseDC(None, screen);
            return Err(());
        };
        let old = SelectObject(dc, bitmap.into());
        let result = (|| {
            check(!bits.is_null() && !old.0.is_null())?;
            BitBlt(
                dc,
                0,
                0,
                d.width,
                d.height,
                Some(screen),
                d.left,
                d.top,
                SRCCOPY,
            )
            .map_err(|_| ())?;
            draw_cursor(dc, d)?;
            check(GdiFlush().as_bool())?;
            let mut data = std::slice::from_raw_parts(
                bits as *const u8,
                d.width as usize * d.height as usize * 4,
            )
            .to_vec();
            for pixel in data.chunks_exact_mut(4) {
                pixel[3] = 255;
            }
            if let Some(p) = click {
                mark_click(&mut data, d, p)?;
            }
            interactive_desktop()?;
            d.verify()?;
            Ok(data)
        })();
        SelectObject(dc, old);
        let _ = DeleteObject(bitmap.into());
        let _ = DeleteDC(dc);
        ReleaseDC(None, screen);
        result
    }
}
#[derive(Deserialize, Debug)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Action {
    Move {
        x: i32,
        y: i32,
    },
    Click {
        x: i32,
        y: i32,
    },
    DoubleClick {
        x: i32,
        y: i32,
    },
    RightClick {
        x: i32,
        y: i32,
    },
    Drag {
        x: i32,
        y: i32,
        #[serde(rename = "toX")]
        to_x: i32,
        #[serde(rename = "toY")]
        to_y: i32,
    },
    Wheel {
        x: i32,
        y: i32,
        delta: i32,
    },
    Type {
        text: String,
    },
    Key {
        key: String,
    },
}

fn same_target_identity(live: &Target, expected: &Target) -> bool {
    live.hwnd == expected.hwnd
        && live.pid == expected.pid
        && live.process_start == expected.process_start
        && live.app == expected.app
        && live.window_class == expected.window_class
}

fn can_restore_foreground(
    current_pid: u32,
    expected_current_pid: u32,
    live: Option<&Target>,
    expected: &Target,
) -> bool {
    expected_current_pid > 0
        && current_pid == expected_current_pid
        && live.is_some_and(|target| same_target_identity(target, expected))
}

fn foreground_window(hwnd: HWND) -> Option<Target> {
    unsafe {
        if hwnd.0.is_null() || hwnd == GetShellWindow() {
            return None;
        }
        let (target, image) = window_with_path(hwnd, true)?;
        if target.pid == 0 || target.pid == std::process::id() {
            return None;
        }
        if system_app_image(
            &image,
            &std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into()),
        ) {
            return None;
        }
        Some(target)
    }
}

fn restore_foreground(expected_current_pid: u32, target: &Target) -> bool {
    if expected_current_pid == 0 || target.hwnd <= 0 || target.pid == 0 {
        return false;
    }
    if STOP.load(Ordering::Acquire) {
        return false;
    }
    unsafe {
        let current = GetForegroundWindow();
        if current.0.is_null() {
            return false;
        }
        let mut current_pid = 0;
        GetWindowThreadProcessId(current, Some(&mut current_pid));
        let target_hwnd = HWND(target.hwnd as *mut _);
        let live = foreground_window(target_hwnd);
        if !can_restore_foreground(current_pid, expected_current_pid, live.as_ref(), target) {
            return false;
        }
        if STOP.load(Ordering::Acquire) {
            return false;
        }
        SetForegroundWindow(target_hwnd).as_bool()
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Windows {},
    WindowChoices {},
    ForegroundWindow {},
    RestoreForegroundWindow {
        expected_current_pid: u32,
        target: Target,
    },
    UiaEditorProbe {
        target: Target,
    },
    UiaEditorInsert {
        target: Target,
        runtime_id: Vec<i32>,
        text: String,
    },
    CaptureDisplay {
        display: Display,
        #[serde(default, rename = "lastClick")]
        last_click: Option<Pixel>,
    },
    ActDisplay {
        binding: Display,
        action: Action,
        tag: usize,
    },
}
fn axis(pixel: i32, origin: i32, extent: i32) -> Maybe<i32> {
    let n = i64::from(pixel) - i64::from(origin);
    check(extent > 1 && extent <= 65536 && n >= 0 && n < i64::from(extent))?;
    // Center of a physical pixel, after enabling per-monitor DPI awareness v2.
    Ok(((n * 65536 + 32768) / extent as i64).min(65535) as i32)
}
fn mouse(flags: MOUSE_EVENT_FLAGS, dx: i32, dy: i32, data: i32, tag: usize) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: data as u32,
                dwFlags: flags,
                dwExtraInfo: tag,
                ..Default::default()
            },
        },
    }
}
fn keyboard(vk: VIRTUAL_KEY, scan: u16, flags: KEYBD_EVENT_FLAGS, tag: usize) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: scan,
                dwFlags: flags,
                dwExtraInfo: tag,
                ..Default::default()
            },
        },
    }
}
fn is_pointer_move_only(event: &INPUT) -> bool {
    if event.r#type != INPUT_MOUSE {
        return false;
    }
    let flags = unsafe { event.Anonymous.mi.dwFlags };
    let move_mask = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    flags.contains(MOUSEEVENTF_MOVE) && (flags.0 & !move_mask.0) == 0
}

fn send(event: INPUT) -> Maybe<()> {
    check(unsafe { SendInput(&[event], size_of::<INPUT>() as i32) } == 1)?;
    // Pure pointer movement carries no click/key/wheel side effect: if the user
    // takes the mouse during glide, report "unavailable" so the agent re-observes
    // and continues instead of halting on "unknown".
    if !is_pointer_move_only(&event) {
        SENT.store(true, Ordering::Release);
    }
    Ok(())
}
#[derive(Default)]
struct Held(Vec<INPUT>);
impl Held {
    fn press(&mut self, down: INPUT, up: INPUT) -> Maybe<()> {
        alive()?;
        send(down)?;
        self.0.push(up);
        Ok(())
    }
    fn release(&mut self) -> Maybe<()> {
        if let Some(up) = self.0.last() {
            send(*up)?;
            self.0.pop();
        }
        Ok(())
    }
    fn finish(&mut self) -> Maybe<()> {
        while !self.0.is_empty() {
            self.release()?;
        }
        Ok(())
    }
}
impl Drop for Held {
    fn drop(&mut self) {
        // Cleanup runs even on EOF, focus loss, mid-drag cancellation or panic.
        if !release_pending(&mut self.0, send) {
            RELEASE_FAILED.store(true, Ordering::Release);
        }
    }
}
fn release_pending<T: Copy>(pending: &mut Vec<T>, mut emit: impl FnMut(T) -> Maybe<()>) -> bool {
    let mut released = true;
    for up in pending.drain(..).rev() {
        if !(0..3).any(|_| emit(up).is_ok()) {
            released = false;
        }
    }
    released
}
fn chord(key: &str) -> Maybe<Vec<VIRTUAL_KEY>> {
    let mut keys = vec![];
    let base = match key {
        "Ctrl+A" => {
            keys.push(VK_CONTROL);
            VK_A
        }
        "Ctrl+F" => {
            keys.push(VK_CONTROL);
            VK_F
        }
        "Ctrl+Home" => {
            keys.push(VK_CONTROL);
            VK_HOME
        }
        "Ctrl+End" => {
            keys.push(VK_CONTROL);
            VK_END
        }
        "Alt+Down" => {
            keys.push(VK_MENU);
            VK_DOWN
        }
        "Shift+Left" => {
            keys.push(VK_SHIFT);
            VK_LEFT
        }
        "Shift+Right" => {
            keys.push(VK_SHIFT);
            VK_RIGHT
        }
        "Shift+Up" => {
            keys.push(VK_SHIFT);
            VK_UP
        }
        "Shift+Down" => {
            keys.push(VK_SHIFT);
            VK_DOWN
        }
        "left" => VK_LEFT,
        "right" => VK_RIGHT,
        "up" => VK_UP,
        "down" => VK_DOWN,
        "home" => VK_HOME,
        "end" => VK_END,
        "pageup" => VK_PRIOR,
        "pagedown" => VK_NEXT,
        "tab" => VK_TAB,
        "escape" => VK_ESCAPE,
        _ => return Err(()),
    };
    keys.push(base);
    Ok(keys)
}

// This wire recognises names, never raw VK/scan codes or strings of commands.
fn display_chord(key: &str) -> Maybe<Vec<VIRTUAL_KEY>> {
    check(key.is_ascii() && key.len() <= 32)?;
    if let Ok(keys) = chord(key) {
        return Ok(keys);
    }
    let normalized = key.to_ascii_lowercase();
    let mut segments = normalized.split('+');
    let base = segments.next_back().ok_or(())?;
    let mut keys = Vec::new();
    for name in segments {
        let vk = match name {
            "ctrl" => VK_CONTROL,
            "alt" => VK_MENU,
            "shift" => VK_SHIFT,
            "win" => VK_LWIN,
            _ => return Err(()),
        };
        check(!keys.contains(&vk))?;
        keys.push(vk);
    }
    let vk = match base {
        "win" if keys.is_empty() => VK_LWIN,
        "enter" => VK_RETURN,
        "escape" => VK_ESCAPE,
        "tab" => VK_TAB,
        "space" => VK_SPACE,
        "backspace" => VK_BACK,
        "left" => VK_LEFT,
        "right" => VK_RIGHT,
        "up" => VK_UP,
        "down" => VK_DOWN,
        "home" => VK_HOME,
        "end" => VK_END,
        "pageup" => VK_PRIOR,
        "pagedown" => VK_NEXT,
        s if s.len() == 1 && s.as_bytes()[0].is_ascii_alphanumeric() => {
            VIRTUAL_KEY(s.as_bytes()[0].to_ascii_uppercase() as u16)
        }
        s if s.starts_with('f') && !s.starts_with("f0") => {
            let n = s[1..].parse::<u16>().map_err(|_| ())?;
            check((1..=12).contains(&n))?;
            VIRTUAL_KEY(VK_F1.0 + n - 1)
        }
        _ => return Err(()),
    };
    let ctrl = keys.contains(&VK_CONTROL);
    let alt = keys.contains(&VK_MENU);
    let shift = keys.contains(&VK_SHIFT);
    if keys.contains(&VK_LWIN) {
        check(keys.len() == 1 && [VK_D, VK_E].contains(&vk))?;
    }
    check(
        !(ctrl && [VK_C, VK_X, VK_V, VK_RETURN].contains(&vk))
            && !(alt && vk == VK_F4)
            && !(alt && shift && vk == VK_X)
            && !(ctrl && shift && vk == VK_ESCAPE),
    )?;
    keys.push(vk);
    Ok(keys)
}

fn glide_waypoints(start: POINT, target: POINT) -> Vec<POINT> {
    let dx = (target.x - start.x) as f64;
    let dy = (target.y - start.y) as f64;
    let dist = (dx * dx + dy * dy).sqrt();
    if dist <= 12.0 {
        return vec![target];
    }
    let steps = ((dist / 65.0).round() as i32).clamp(8, 16);
    let mut points = Vec::with_capacity(steps as usize);
    for i in 1..steps {
        let t = i as f64 / steps as f64;
        let eased = 1.0 - (1.0 - t).powi(3);
        let p = POINT {
            x: (start.x as f64 + dx * eased).round() as i32,
            y: (start.y as f64 + dy * eased).round() as i32,
        };
        if p != start && p != target && points.last().copied() != Some(p) {
            points.push(p);
        }
    }
    points.push(target);
    points
}

fn glide_to(d: Display, desktop: [i32; 4], target: POINT, tag: usize) -> Maybe<()> {
    let mut start = POINT::default();
    let has_start = unsafe { GetCursorPos(&mut start).is_ok() }
        && start.x >= desktop[0]
        && start.x < desktop[0] + desktop[2]
        && start.y >= desktop[1]
        && start.y < desktop[1] + desktop[3];
    if !has_start {
        return move_to(d, desktop, target, tag);
    }
    let waypoints = glide_waypoints(start, target);
    let mut prev = start;
    for (idx, wp) in waypoints.iter().copied().enumerate() {
        if idx + 1 == waypoints.len() {
            return move_to(d, desktop, wp, tag);
        }
        alive()?;
        interactive_desktop()?;
        d.verify()?;
        check(virtual_desktop()? == desktop)?;
        let dx = axis(wp.x, desktop[0], desktop[2])?;
        let dy = axis(wp.y, desktop[1], desktop[3])?;
        send(mouse(
            MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
            dx,
            dy,
            0,
            tag,
        ))?;
        thread::sleep(Duration::from_millis(11));
        alive()?;
        interactive_desktop()?;
        let mut pos = POINT::default();
        unsafe {
            GetCursorPos(&mut pos).map_err(|_| ())?;
        }
        let far_from_wp = (pos.x - wp.x).abs() > 64 || (pos.y - wp.y).abs() > 64;
        let far_from_prev = (pos.x - prev.x).abs() > 64 || (pos.y - prev.y).abs() > 64;
        if far_from_wp && far_from_prev {
            return Err(());
        }
        prev = wp;
    }
    move_to(d, desktop, target, tag)
}

fn move_to(d: Display, desktop: [i32; 4], p: POINT, tag: usize) -> Maybe<()> {
    alive()?;
    d.verify()?;
    check(virtual_desktop()? == desktop)?;
    let dx = axis(p.x, desktop[0], desktop[2])?;
    let dy = axis(p.y, desktop[1], desktop[3])?;
    send(mouse(
        MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
        dx,
        dy,
        0,
        tag,
    ))?;
    wait_for_cursor(p, || {
        thread::sleep(Duration::from_millis(8));
        interactive_desktop()?;
        let mut pos = POINT::default();
        unsafe {
            GetCursorPos(&mut pos).map_err(|_| ())?;
        }
        Ok(pos)
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PointWindowIdentity {
    hwnd: isize,
    root_hwnd: isize,
    pid: u32,
}

fn same_click_hit_target(before: PointWindowIdentity, after: PointWindowIdentity) -> bool {
    before.hwnd != 0
        && before.root_hwnd != 0
        && before.pid != 0
        && before.hwnd == after.hwnd
        && before.root_hwnd == after.root_hwnd
        && before.pid == after.pid
}

fn window_identity_at_point(p: POINT) -> Maybe<PointWindowIdentity> {
    unsafe {
        let hwnd = WindowFromPoint(p);
        check(!hwnd.0.is_null())?;
        let root_hwnd = GetAncestor(hwnd, GA_ROOT);
        check(!root_hwnd.0.is_null())?;
        let mut pid = 0;
        GetWindowThreadProcessId(root_hwnd, Some(&mut pid));
        check(pid != 0)?;
        Ok(PointWindowIdentity {
            hwnd: hwnd.0 as isize,
            root_hwnd: root_hwnd.0 as isize,
            pid,
        })
    }
}

fn cursor_within_click_target(actual: POINT, expected: POINT) -> bool {
    (actual.x - expected.x).abs() <= 2 && (actual.y - expected.y).abs() <= 2
}

fn cursor_position() -> Maybe<POINT> {
    let mut pos = POINT::default();
    unsafe { GetCursorPos(&mut pos).map_err(|_| ())? };
    Ok(pos)
}

fn validate_click_hit(
    actual: POINT,
    expected: POINT,
    expected_hit: PointWindowIdentity,
    hit_at: impl FnOnce(POINT) -> Maybe<PointWindowIdentity>,
) -> Maybe<()> {
    check(cursor_within_click_target(actual, expected))?;
    check(same_click_hit_target(expected_hit, hit_at(actual)?))
}

fn wait_for_cursor(p: POINT, mut sample: impl FnMut() -> Maybe<POINT>) -> Maybe<()> {
    // SendInput queues a move; the cursor can still show the old point on the
    // first read. Only poll (never re-inject); a second off-target position
    // indicates interference, not queue latency. Each sample checks cancellation.
    let mut previous = None;
    for _ in 0..10 {
        let pos = sample()?;
        if (pos.x, pos.y) == (p.x, p.y) {
            return Ok(());
        }
        if previous
            .replace((pos.x, pos.y))
            .is_some_and(|old| old != (pos.x, pos.y))
        {
            return Err(());
        }
    }
    Err(())
}

fn act(d: Display, action: Action, tag: usize) -> Maybe<()> {
    interactive_desktop()?;
    d.verify()?;
    let desktop = virtual_desktop()?;
    let mut held = Held::default();
    for key in [
        VK_CONTROL, VK_SHIFT, VK_MENU, VK_LWIN, VK_RWIN, VK_LBUTTON, VK_RBUTTON, VK_MBUTTON,
    ] {
        check(unsafe { GetAsyncKeyState(key.0 as i32) } >= 0)?;
    }
    match action {
        Action::Type { text } => {
            check(
                !text.is_empty()
                    && text.encode_utf16().count() <= 1024
                    && !text.chars().any(char::is_control)
                    && !dangerous(&text),
            )?;
            for unit in text.encode_utf16() {
                interactive_desktop()?;
                held.press(
                    keyboard(VIRTUAL_KEY(0), unit, KEYEVENTF_UNICODE, tag),
                    keyboard(
                        VIRTUAL_KEY(0),
                        unit,
                        KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                        tag,
                    ),
                )?;
                held.release()?;
            }
        }
        Action::Key { key } => {
            for vk in display_chord(&key)? {
                interactive_desktop()?;
                check(unsafe { GetAsyncKeyState(vk.0 as i32) } >= 0)?;
                let f = if [
                    VK_LWIN, VK_LEFT, VK_RIGHT, VK_UP, VK_DOWN, VK_HOME, VK_END, VK_NEXT, VK_PRIOR,
                ]
                .contains(&vk)
                {
                    KEYEVENTF_EXTENDEDKEY
                } else {
                    KEYBD_EVENT_FLAGS(0)
                };
                held.press(
                    keyboard(vk, 0, f, tag),
                    keyboard(vk, 0, f | KEYEVENTF_KEYUP, tag),
                )?;
            }
        }
        Action::Move { x, y }
        | Action::Click { x, y }
        | Action::DoubleClick { x, y }
        | Action::RightClick { x, y }
        | Action::Drag { x, y, .. }
        | Action::Wheel { x, y, .. } => {
            let p = d.point(x, y)?;
            if let Action::Drag { to_x, to_y, .. } = action {
                d.point(to_x, to_y)?;
            }
            if let Action::Wheel { delta, .. } = action {
                check(delta != 0 && (-1200..=1200).contains(&delta) && delta % 120 == 0)?;
            }
            glide_to(d, desktop, p, tag)?;
            alive()?;
            match action {
                Action::Move { .. } => {}
                Action::Wheel { delta, .. } => {
                    send(mouse(MOUSEEVENTF_WHEEL, 0, 0, delta, tag))?;
                }
                Action::RightClick { .. } => {
                    held.press(
                        mouse(MOUSEEVENTF_RIGHTDOWN, 0, 0, 0, tag),
                        mouse(MOUSEEVENTF_RIGHTUP, 0, 0, 0, tag),
                    )?;
                }
                Action::DoubleClick { .. } => {
                    let hit_before = window_identity_at_point(p)?;
                    validate_click_hit(cursor_position()?, p, hit_before, window_identity_at_point)?;
                    held.press(
                        mouse(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, tag),
                        mouse(MOUSEEVENTF_LEFTUP, 0, 0, 0, tag),
                    )?;
                    held.release()?;
                    thread::sleep(Duration::from_millis(45));
                    alive()?;
                    interactive_desktop()?;
                    d.verify()?;
                    check(virtual_desktop()? == desktop)?;
                    validate_click_hit(cursor_position()?, p, hit_before, window_identity_at_point)?;
                    held.press(
                        mouse(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, tag),
                        mouse(MOUSEEVENTF_LEFTUP, 0, 0, 0, tag),
                    )?;
                }
                Action::Click { .. } => {
                    held.press(
                        mouse(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, tag),
                        mouse(MOUSEEVENTF_LEFTUP, 0, 0, 0, tag),
                    )?;
                }
                Action::Drag { to_x, to_y, .. } => {
                    held.press(
                        mouse(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, tag),
                        mouse(MOUSEEVENTF_LEFTUP, 0, 0, 0, tag),
                    )?;
                    for i in 1..=24 {
                        let next = d.point(x + (to_x - x) * i / 24, y + (to_y - y) * i / 24)?;
                        move_to(d, desktop, next, tag)?;
                    }
                }
                _ => {}
            }
        }
    }
    held.finish()?;
    alive()
}

fn run(req: Request) -> Maybe<()> {
    unsafe {
        SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)
            .map_err(|_| ())?;
    }
    match req {
        Request::Windows {} => {
            let mut out: Vec<Target> = vec![];
            unsafe {
                EnumWindows(
                    Some(collect),
                    LPARAM((&mut out as *mut Vec<Target>) as isize),
                )
                .map_err(|_| ())?;
            }
            println!("{}", serde_json::to_string(&out).map_err(|_| ())?);
        }
        Request::WindowChoices {} => {
            let mut out: Vec<WindowChoice> = vec![];
            unsafe {
                EnumWindows(
                    Some(collect_choice),
                    LPARAM((&mut out as *mut Vec<WindowChoice>) as isize),
                )
                .map_err(|_| ())?;
            }
            println!("{}", serde_json::to_string(&out).map_err(|_| ())?);
        }
        Request::ForegroundWindow {} => {
            let current = unsafe { GetForegroundWindow() };
            let out = foreground_window(current);
            println!("{}", serde_json::to_string(&out).map_err(|_| ())?);
        }
        Request::RestoreForegroundWindow {
            expected_current_pid,
            target,
        } => {
            let status = if restore_foreground(expected_current_pid, &target) {
                "restored"
            } else {
                "skipped"
            };
            println!("{status}");
        }
        Request::UiaEditorProbe { target } => {
            println!(
                "{}",
                serde_json::to_string(&desktop_editor::probe(&target)?).map_err(|_| ())?
            );
        }
        Request::UiaEditorInsert {
            target,
            runtime_id,
            text,
        } => {
            desktop_editor::insert(&target, &runtime_id, &text)?;
            println!("confirmed");
        }
        Request::CaptureDisplay {
            display,
            last_click,
        } => {
            let data = pixels(display, last_click)?;
            alive()?;
            let mut out = io::stdout().lock();
            writeln!(out, "{}", serde_json::json!({"binding":display})).map_err(|_| ())?;
            out.write_all(&data).map_err(|_| ())?;
        }
        Request::ActDisplay {
            binding,
            action,
            tag,
        } => {
            act(binding, action, tag)?;
            println!("delivered");
        }
    }
    Ok(())
}
fn main() {
    let mut line = String::new();
    if io::stdin().lock().take(32768).read_line(&mut line).is_err() {
        return;
    }
    let Ok(req) = serde_json::from_str::<Request>(&line) else {
        return;
    };
    thread::spawn(|| {
        let mut cancel = String::new();
        let _ = io::stdin().read_line(&mut cancel);
        STOP.store(true, Ordering::Release);
    });
    let action = matches!(
        req,
        Request::ActDisplay { .. } | Request::UiaEditorInsert { .. }
    );
    if run(req).is_err() {
        println!(
            "{}",
            if SENT.load(Ordering::Acquire) {
                "unknown"
            } else {
                "unavailable"
            }
        );
    }
    if action {
        println!(
            "{}",
            if RELEASE_FAILED.load(Ordering::Acquire) {
                "release_failed"
            } else {
                "released"
            }
        );
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn cursor_awaits_delayed_movement_without_replaying_input() {
        let expected = POINT { x: 1080, y: 747 };
        let old = POINT { x: 100, y: 20 };
        let mut samples = [old, old, expected].into_iter();
        assert!(wait_for_cursor(expected, || samples.next().ok_or(())).is_ok());
        assert_eq!(samples.len(), 0);
        let mut cancelled = [Ok(old), Err(()), Ok(expected)].into_iter();
        assert!(wait_for_cursor(expected, || cancelled.next().unwrap()).is_err());
        assert_eq!(cancelled.len(), 1);
        let mut diverged = [old, POINT { x: 1079, y: 747 }, expected].into_iter();
        assert!(wait_for_cursor(expected, || diverged.next().ok_or(())).is_err());
        assert_eq!(diverged.len(), 1);
    }
    #[test]
    fn cursor_never_accepts_an_offset_point_or_waits_forever() {
        let mut count = 0;
        let target = POINT { x: 1080, y: 747 };
        let result = wait_for_cursor(target, || {
            count += 1;
            assert!(count <= 10);
            Ok(POINT { x: 1079, y: 747 })
        });
        assert!(result.is_err());
        assert!(count > 1);
    }
    #[test]
    fn negative_wheel_preserves_delta_and_coordinate_round_trip() {
        let event = mouse(MOUSEEVENTF_WHEEL, 0, 0, -600, 0);
        assert_eq!(unsafe { event.Anonymous.mi.mouseData as i32 }, -600);
        for (p, n) in [(1080, 2560), (747, 1440)] {
            assert_eq!(axis(p, 0, n).unwrap() * n / 65536, p);
        }
    }
    #[test]
    fn supported_screen_shortcuts_and_reserved_chords() {
        assert_eq!(display_chord("CTRL+l").unwrap(), vec![VK_CONTROL, VK_L]);
        assert_eq!(display_chord("Win").unwrap(), vec![VK_LWIN]);
        assert_eq!(display_chord("enter").unwrap(), vec![VK_RETURN]);
        assert_eq!(display_chord("ALT+tab").unwrap(), vec![VK_MENU, VK_TAB]);
        assert_eq!(display_chord("win+e").unwrap(), vec![VK_LWIN, VK_E]);
        for invalid in [
            "Ctrl++L",
            "ctrl+ctrl+k",
            "Alt+F4",
            "Ctrl+Shift+Escape",
            "Shift+ALT+X",
            "Ctrl+Enter",
            "Win+R",
            "ctrl+v",
            "f13",
            "Delete",
            "0x59",
            "",
        ] {
            assert!(display_chord(invalid).is_err(), "{invalid}");
        }
    }
    #[test]
    fn physical_pixels_respect_monitor_origin_and_reject_border_overflow() {
        let d = Display::from_rect(RECT {
            left: -2400,
            top: -100,
            right: 0,
            bottom: 1400,
        })
        .unwrap();
        let p = d.point(2399, 1499).unwrap();
        assert_eq!((p.x, p.y), (-1, 1399));
        assert!(d.point(2400, 0).is_err());
        assert!(d.point(0, -1).is_err());
        assert!(
            Display::from_rect(RECT {
                left: 0,
                top: 0,
                right: 4097,
                bottom: 4096
            })
            .is_err()
        );
        assert!(
            Display::from_rect(RECT {
                left: i32::MIN,
                top: 0,
                right: 1000,
                bottom: 4096
            })
            .is_err()
        );
    }
    #[test]
    fn click_ring_is_clipped_and_does_not_obscure_the_center() {
        let d = Display {
            left: -120,
            top: -20,
            width: 16,
            height: 16,
        };
        let mut bytes = vec![0; 16 * 16 * 4];
        mark_click(&mut bytes, d, Pixel { x: 0, y: 0 }).unwrap();
        assert_eq!(&bytes[..4], &[0; 4]);
        assert_eq!(&bytes[32..36], &[50, 65, 255, 255]);
        assert_eq!(&bytes[15 * 4..16 * 4], &[0; 4]);
        assert!(mark_click(&mut bytes, d, Pixel { x: 16, y: 0 }).is_err());
    }
    #[test]
    fn screen_wire_uses_physical_monitor_not_an_app() {
        let capture = r#"{"op":"capture_display","display":{"left":-1920,"top":0,"width":1920,"height":1080},"lastClick":{"x":2,"y":0}}"#;
        let act = r#"{"op":"act_display","binding":{"left":-1920,"top":0,"width":1920,"height":1080},"tag":0,"action":{"kind":"key","key":"win"}}"#;
        for request in [capture, act] {
            assert!(
                serde_json::from_str::<Request>(request).is_ok(),
                "{request}"
            );
            assert!(
                serde_json::from_str::<Request>(
                    &request.replace("\"op\":", "\"target\":{},\"op\":")
                )
                .is_err()
            );
        }
    }
    #[test]
    fn windows_list_wire_stays_separate_from_screen_input() {
        assert!(matches!(
            serde_json::from_str::<Request>(r#"{"op":"windows"}"#),
            Ok(Request::Windows {})
        ));
        assert!(
            serde_json::from_str::<Request>(
                r#"{"op":"windows","action":{"kind":"key","key":"win"}}"#
            )
            .is_err()
        );
    }

    #[test]
    fn emergency_releases_owned_inputs_in_reverse_even_on_failure() {
        let mut held = vec![VK_CONTROL.0, VK_SHIFT.0, VK_MENU.0, VK_LBUTTON.0];
        let mut sent = vec![];
        assert!(!release_pending(&mut held, |key| {
            sent.push(key);
            check(key != VK_MENU.0)
        }));
        assert!(held.is_empty());
        assert_eq!(
            sent,
            vec![
                VK_LBUTTON.0,
                VK_MENU.0,
                VK_MENU.0,
                VK_MENU.0,
                VK_SHIFT.0,
                VK_CONTROL.0
            ]
        );
    }
    use super::*;
    #[test]
    fn negative_virtual_desktop() {
        assert_eq!(axis(-1920, -1920, 3840), Ok(8));
        assert_eq!(axis(0, -1920, 3840), Ok(32776));
        assert!(axis(1920, -1920, 3840).is_err());
        assert!(axis(-1921, -1920, 3840).is_err());
    }
    #[test]
    fn keyboard_is_unicode_not_clipboard() {
        for unit in "中文🪽".encode_utf16() {
            let a = keyboard(VIRTUAL_KEY(0), unit, KEYEVENTF_UNICODE, 21);
            unsafe {
                assert_eq!(a.Anonymous.ki.wScan, unit);
                assert_eq!(a.Anonymous.ki.dwFlags, KEYEVENTF_UNICODE);
            }
        }
    }
    #[test]
    fn keys_are_closed() {
        assert_eq!(chord("Ctrl+A").unwrap(), vec![VK_CONTROL, VK_A]);
        assert_eq!(chord("Alt+Down").unwrap(), vec![VK_MENU, VK_DOWN]);
        assert_eq!(chord("Shift+Left").unwrap(), vec![VK_SHIFT, VK_LEFT]);
        for invalid in ["Delete", "Enter", "Ctrl+Enter", "Alt+F4", "Win+R"] {
            assert!(chord(invalid).is_err());
        }
    }
    #[test]
    fn strict_protocol() {
        assert!(
            serde_json::from_str::<Action>(r#"{"kind":"click","x":2,"y":4,"modifiers":["Ctrl"]}"#)
                .is_err()
        );
        assert!(dangerous("确认转账"));
        assert!(dangerous("Send"));
        assert!(!dangerous("Zoom"));
    }
}

#[cfg(test)]
mod picker_tests {
    use super::*;

    #[test]
    fn picker_admits_app_frames_but_not_overlay_or_owned_auxiliary_surfaces() {
        let regular = WS_CAPTION.0;
        assert!(eligible_picker_surface(regular, 0, false, 0));
        assert!(eligible_picker_surface(
            WS_THICKFRAME.0 | WS_MINIMIZEBOX.0,
            0,
            false,
            0
        ));
        assert!(eligible_picker_surface(0, WS_EX_APPWINDOW.0, true, 0));
        assert!(!eligible_picker_surface(0, 0, false, 0));
        assert!(!eligible_picker_surface(regular, 0, true, 0));
        assert!(!eligible_picker_surface(
            regular,
            WS_EX_TOOLWINDOW.0,
            false,
            0
        ));
        assert!(!eligible_picker_surface(
            regular,
            WS_EX_NOACTIVATE.0,
            false,
            0
        ));
        assert!(!eligible_picker_surface(
            regular,
            WS_EX_TOPMOST.0 | WS_EX_LAYERED.0,
            false,
            0
        ));
        assert!(!eligible_picker_surface(regular, 0, false, 2));
    }

    #[test]
    fn picker_excludes_system_app_location_not_regular_store_apps() {
        assert!(system_app_image(
            r"D:\Win\SystemApps\ShellFamily\shell.exe",
            r"d:\WIN\"
        ));
        assert!(!system_app_image(
            r"D:\Program Files\WindowsApps\Editor\Editor.exe",
            r"D:\Win"
        ));
        assert!(!system_app_image(
            r"D:\Win\SystemAppsNotes\regular.exe",
            r"D:\Win"
        ));
        assert!(!fixed_executable(r"\\server\share\editor.exe"));
        assert!(!fixed_executable(r"C:\editor.exe:remote"));
    }

    fn sample_target() -> Target {
        Target {
            pid: 4120,
            hwnd: 98304,
            process_start: "133800000000000000".into(),
            title: "Document".into(),
            app: "notepad.exe".into(),
            window_class: "Notepad".into(),
        }
    }

    #[test]
    fn foreground_restore_wire_protocol_is_strict() {
        assert!(matches!(
            serde_json::from_str::<Request>(r#"{"op":"foreground_window"}"#),
            Ok(Request::ForegroundWindow {})
        ));
        assert!(
            serde_json::from_str::<Request>(r#"{"op":"foreground_window","extra":1}"#).is_err()
        );
        let ok = r#"{"op":"restore_foreground_window","expected_current_pid":777,"target":{"pid":4120,"hwnd":98304,"processStart":"133800000000000000","title":"Document","app":"notepad.exe","windowClass":"Notepad"}}"#;
        assert!(matches!(
            serde_json::from_str::<Request>(ok),
            Ok(Request::RestoreForegroundWindow { expected_current_pid: 777, .. })
        ));
        assert!(
            serde_json::from_str::<Request>(&ok.replace("\"target\":", "\"force\":true,\"target\":"))
                .is_err()
        );
    }

    #[test]
    fn restore_requires_expected_current_pid_and_exact_identity() {
        let target = sample_target();
        assert!(can_restore_foreground(777, 777, Some(&target), &target));
        assert!(!can_restore_foreground(777, 0, Some(&target), &target));
        assert!(!can_restore_foreground(888, 777, Some(&target), &target));
        assert!(!can_restore_foreground(777, 777, None, &target));

        let mut renamed = target.clone();
        renamed.title = "Document - edited".into();
        assert!(can_restore_foreground(777, 777, Some(&renamed), &target));

        for mutate in [
            |t: &mut Target| t.hwnd += 1,
            |t: &mut Target| t.pid += 1,
            |t: &mut Target| t.process_start = "133800000000000001".into(),
            |t: &mut Target| t.app = "other.exe".into(),
            |t: &mut Target| t.window_class = "OtherClass".into(),
        ] {
            let mut changed = target.clone();
            mutate(&mut changed);
            assert!(!can_restore_foreground(777, 777, Some(&changed), &target));
        }
    }

    #[test]
    fn glide_waypoints_eases_smoothly_and_ends_at_exact_target() {
        let short = glide_waypoints(POINT { x: 100, y: 100 }, POINT { x: 105, y: 104 });
        assert_eq!(short.len(), 1);
        assert_eq!((short[0].x, short[0].y), (105, 104));

        let target = POINT { x: 900, y: 500 };
        let path = glide_waypoints(POINT { x: 100, y: 100 }, target);
        assert!((8..=16).contains(&path.len()), "len={}", path.len());
        assert_eq!((path.last().unwrap().x, path.last().unwrap().y), (900, 500));
        for pair in path.windows(2) {
            assert!(pair[1].x >= pair[0].x && pair[1].y >= pair[0].y);
        }
    }

    #[test]
    fn double_click_and_right_click_wire_protocol() {
        let dbl: Action =
            serde_json::from_str(r#"{"kind":"double_click","x":120,"y":240}"#).expect("double");
        assert!(matches!(dbl, Action::DoubleClick { x: 120, y: 240 }));
        let right: Action =
            serde_json::from_str(r#"{"kind":"right_click","x":30,"y":40}"#).expect("right");
        assert!(matches!(right, Action::RightClick { x: 30, y: 40 }));
        assert!(serde_json::from_str::<Action>(r#"{"kind":"double_click","x":1,"y":2,"extra":3}"#).is_err());
    }

    #[test]
    fn pointer_move_only_does_not_mark_side_effect_sent() {
        let mv = mouse(
            MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
            100,
            200,
            0,
            0,
        );
        assert!(is_pointer_move_only(&mv));
        assert!(!is_pointer_move_only(&mouse(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)));
        assert!(!is_pointer_move_only(&mouse(MOUSEEVENTF_RIGHTDOWN, 0, 0, 0, 0)));
        assert!(!is_pointer_move_only(&mouse(MOUSEEVENTF_WHEEL, 0, 0, 120, 0)));
        assert!(!is_pointer_move_only(&keyboard(VK_RETURN, 0, KEYBD_EVENT_FLAGS(0), 0)));
    }

    #[test]
    fn double_click_second_tap_rejects_moved_cursor() {
        let target = POINT { x: 400, y: 300 };
        assert!(cursor_within_click_target(POINT { x: 400, y: 300 }, target));
        assert!(cursor_within_click_target(POINT { x: 402, y: 298 }, target));
        assert!(!cursor_within_click_target(POINT { x: 403, y: 300 }, target));
        assert!(!cursor_within_click_target(POINT { x: 400, y: 305 }, target));
    }

    #[test]
    fn double_click_rejects_cursor_crossing_a_window_boundary_within_tolerance() {
        let intended = POINT { x: 400, y: 300 };
        let actual = POINT { x: 401, y: 300 };
        let before = PointWindowIdentity { hwnd: 101, root_hwnd: 100, pid: 5000 };
        let probe = |point: POINT| Ok(PointWindowIdentity {
            hwnd: if point.x == intended.x { 101 } else { 102 },
            ..before
        });
        assert!(validate_click_hit(intended, intended, before, probe).is_ok());
        assert!(validate_click_hit(actual, intended, before, probe).is_err());
    }

    #[test]
    fn double_click_second_tap_rejects_changed_hit_window() {
        let before = PointWindowIdentity { hwnd: 101, root_hwnd: 100, pid: 5000 };
        assert!(same_click_hit_target(before, before));
        assert!(!same_click_hit_target(before, PointWindowIdentity { hwnd: 102, root_hwnd: 100, pid: 5000 }));
        assert!(!same_click_hit_target(before, PointWindowIdentity { hwnd: 101, root_hwnd: 200, pid: 5000 }));
        assert!(!same_click_hit_target(before, PointWindowIdentity { hwnd: 101, root_hwnd: 100, pid: 5001 }));
        assert!(!same_click_hit_target(PointWindowIdentity { hwnd: 0, root_hwnd: 100, pid: 5000 }, before));
    }
}

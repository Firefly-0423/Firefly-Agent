//! Native target-window takeover listener for computer-use leases.
//!
//! Watches the interactive desktop via Win32 low-level hooks and WinEvent hooks,
//! reporting ONLY input or state changes landing on the lease's target window.
//! Uses direct `user32` / `kernel32` FFI so `native/Cargo.toml` stays unchanged.


#[cfg(windows)]
#[path = "../calculator_frame.rs"]
mod calculator_frame;
use std::env;
use std::io::{self, Write};
use std::process::ExitCode;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EventDisposition {
    Ignore,
    Takeover(&'static str),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Point {
    pub x: i32,
    pub y: i32,
}

pub const WM_MOUSEMOVE: u32 = 0x0200;
pub const WM_LBUTTONDOWN: u32 = 0x0201;
pub const WM_RBUTTONDOWN: u32 = 0x0204;
pub const WM_MBUTTONDOWN: u32 = 0x0207;
pub const WM_MOUSEWHEEL: u32 = 0x020A;
pub const WM_XBUTTONDOWN: u32 = 0x020B;
pub const WM_MOUSEHWHEEL: u32 = 0x020E;

pub const EVENT_SYSTEM_FOREGROUND: u32 = 0x0003;
pub const EVENT_SYSTEM_MOVESIZESTART: u32 = 0x000A;
pub const EVENT_SYSTEM_MINIMIZESTART: u32 = 0x0016;
pub const EVENT_OBJECT_DESTROY: u32 = 0x8001;
pub const EVENT_OBJECT_LOCATIONCHANGE: u32 = 0x800B;

/// Classifies a mouse event. Mouse movement merely passing over is ignored;
/// clicks/wheels on the target window, unknown landing points, or unattributed
/// injected events trigger takeover. Driver's own events are ignored.
pub fn classify_mouse_event(
    msg: u32,
    landing_hwnd: isize,
    target_hwnd: isize,
    injected: bool,
    is_driver_event: bool,
) -> EventDisposition {
    if injected {
        if is_driver_event {
            return EventDisposition::Ignore;
        }
        return EventDisposition::Takeover("unknown-source");
    }

    if msg == WM_MOUSEMOVE {
        return EventDisposition::Ignore;
    }

    let is_action = matches!(
        msg,
        WM_LBUTTONDOWN
            | WM_RBUTTONDOWN
            | WM_MBUTTONDOWN
            | WM_XBUTTONDOWN
            | WM_MOUSEWHEEL
            | WM_MOUSEHWHEEL
    );
    if !is_action {
        return EventDisposition::Ignore;
    }

    if landing_hwnd == 0 {
        return EventDisposition::Takeover("unknown-landing-point");
    }
    if landing_hwnd == target_hwnd {
        let reason = if msg == WM_MOUSEWHEEL || msg == WM_MOUSEHWHEEL {
            "target-wheel"
        } else {
            "target-click"
        };
        return EventDisposition::Takeover(reason);
    }

    EventDisposition::Ignore
}

/// Classifies a keyboard event. Never inspects or emits key text.
pub fn classify_key_event(
    focused_hwnd: isize,
    target_hwnd: isize,
    injected: bool,
    is_driver_event: bool,
) -> EventDisposition {
    if injected {
        if is_driver_event {
            return EventDisposition::Ignore;
        }
        return EventDisposition::Takeover("unknown-source");
    }
    if focused_hwnd == 0 {
        return EventDisposition::Takeover("unknown-landing-point");
    }
    if focused_hwnd == target_hwnd {
        return EventDisposition::Takeover("target-key");
    }
    EventDisposition::Ignore
}

/// Classifies a WinEvent for target window foreground, move, minimize, or destroy.
pub fn classify_win_event(event_id: u32, hwnd: isize, target_hwnd: isize) -> EventDisposition {
    if hwnd == 0 || hwnd != target_hwnd {
        return EventDisposition::Ignore;
    }
    match event_id {
        EVENT_SYSTEM_FOREGROUND => EventDisposition::Takeover("target-foreground"),
        EVENT_SYSTEM_MOVESIZESTART | EVENT_OBJECT_LOCATIONCHANGE => {
            EventDisposition::Takeover("target-moved")
        }
        EVENT_SYSTEM_MINIMIZESTART => EventDisposition::Takeover("target-minimized"),
        EVENT_OBJECT_DESTROY => EventDisposition::Takeover("target-closed"),
        _ => EventDisposition::Ignore,
    }
}

pub fn parse_hwnd_arg(raw: &str) -> Option<isize> {
    let trimmed = raw.trim();
    if let Some(hex) = trimmed.strip_prefix("0x").or_else(|| trimmed.strip_prefix("0X")) {
        isize::from_str_radix(hex, 16).ok().filter(|&v| v != 0)
    } else {
        trimmed.parse::<isize>().ok().filter(|&v| v != 0)
    }
}

struct CliConfig {
    target_hwnd: isize,
    driver_tag: usize,
}

fn parse_args(args: &[String]) -> Option<CliConfig> {
    let mut target_hwnd: Option<isize> = None;
    let mut driver_tag: usize = 0;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--hwnd" => {
                i += 1;
                target_hwnd = args.get(i).and_then(|s| parse_hwnd_arg(s));
            }
            "--driver-tag" => {
                i += 1;
                if let Some(raw) = args.get(i) {
                    driver_tag = parse_hwnd_arg(raw).unwrap_or(0) as usize;
                }
            }
            _ => {}
        }
        i += 1;
    }
    Some(CliConfig {
        target_hwnd: target_hwnd?,
        driver_tag,
    })
}

fn emit_json_line(line: &str) {
    let mut stdout = io::stdout().lock();
    let _ = writeln!(stdout, "{line}");
    let _ = stdout.flush();
}

#[cfg(windows)]
mod win_hook {
    use super::{
        classify_key_event, classify_mouse_event, classify_win_event, emit_json_line,
        EVENT_OBJECT_DESTROY, EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_MINIMIZESTART,
        EVENT_SYSTEM_MOVESIZESTART, EventDisposition,
    };
    use std::ffi::c_void;
    use std::ptr;
    use std::sync::atomic::{AtomicIsize, AtomicUsize, Ordering};

    type Handle = *mut c_void;
    type Hwnd = isize;
    type Hhook = *mut c_void;
    type Hwineventhook = *mut c_void;
    type Bool = i32;
    type Lresult = isize;
    type Wparam = usize;
    type Lparam = isize;

    const WH_KEYBOARD_LL: i32 = 13;
    const WH_MOUSE_LL: i32 = 14;
    const LLMHF_INJECTED: u32 = 0x0000_0001;
    const LLMHF_LOWER_IL_INJECTED: u32 = 0x0000_0002;
    const LLKHF_INJECTED: u32 = 0x0000_0010;
    const LLKHF_LOWER_IL_INJECTED: u32 = 0x0000_0002;
    const WINEVENT_OUTOFCONTEXT: u32 = 0x0000;
    const GA_ROOT: u32 = 2;
    const DESKTOP_READOBJECTS: u32 = 0x0001;

    static TARGET_HWND: AtomicIsize = AtomicIsize::new(0);
    static DRIVER_TAG: AtomicUsize = AtomicUsize::new(0);

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct WinPoint {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    struct MsllHookStruct {
        pt: WinPoint,
        mouse_data: u32,
        flags: u32,
        time: u32,
        dw_extra_info: usize,
    }

    #[repr(C)]
    struct KbdllHookStruct {
        vk_code: u32,
        scan_code: u32,
        flags: u32,
        time: u32,
        dw_extra_info: usize,
    }

    #[repr(C)]
    struct Msg {
        hwnd: Hwnd,
        message: u32,
        w_param: Wparam,
        l_param: Lparam,
        time: u32,
        pt: WinPoint,
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn OpenInputDesktop(dw_flags: u32, f_inherit: Bool, dw_desired_access: u32) -> Handle;
        fn CloseDesktop(h_desktop: Handle) -> Bool;
        fn SetWindowsHookExW(
            id_hook: i32,
            lpfn: unsafe extern "system" fn(i32, Wparam, Lparam) -> Lresult,
            hmod: Handle,
            dw_thread_id: u32,
        ) -> Hhook;
        fn UnhookWindowsHookEx(hhk: Hhook) -> Bool;
        fn CallNextHookEx(hhk: Hhook, n_code: i32, w_param: Wparam, l_param: Lparam) -> Lresult;
        fn SetWinEventHook(
            event_min: u32,
            event_max: u32,
            hmod_win_event_proc: Handle,
            pfn_win_event_proc: unsafe extern "system" fn(Hwineventhook, u32, Hwnd, i32, i32, u32, u32),
            id_process: u32,
            id_thread: u32,
            dw_flags: u32,
        ) -> Hwineventhook;
        fn UnhookWinEvent(h_win_event_hook: Hwineventhook) -> Bool;
        fn WindowFromPoint(point: WinPoint) -> Hwnd;
        fn GetAncestor(hwnd: Hwnd, ga_flags: u32) -> Hwnd;
        fn GetForegroundWindow() -> Hwnd;
        fn IsWindow(hwnd: Hwnd) -> Bool;
        fn SetTimer(hwnd: Hwnd, n_id_event: usize, u_elapse: u32, lp_timer_func: *const c_void) -> usize;
        fn KillTimer(hwnd: Hwnd, u_id_event: usize) -> Bool;
        fn GetMessageW(lp_msg: *mut Msg, hwnd: Hwnd, w_msg_filter_min: u32, w_msg_filter_max: u32) -> Bool;
        fn TranslateMessage(lp_msg: *const Msg) -> Bool;
        fn DispatchMessageW(lp_msg: *const Msg) -> Lresult;
        fn PostQuitMessage(n_exit_code: i32);
    }

    fn report_takeover(reason: &str) {
        emit_json_line(&format!(r#"{{"type":"takeover","reason":"{reason}"}}"#));
        unsafe { PostQuitMessage(0) };
    }

    unsafe extern "system" fn mouse_hook_proc(n_code: i32, w_param: Wparam, l_param: Lparam) -> Lresult {
        if n_code >= 0 && l_param != 0 {
            let info = unsafe { &*(l_param as *const MsllHookStruct) };
            let injected = (info.flags & (LLMHF_INJECTED | LLMHF_LOWER_IL_INJECTED)) != 0;
            let tag = DRIVER_TAG.load(Ordering::Relaxed);
            let is_driver_event = injected && tag != 0 && info.dw_extra_info == tag;
            let raw_hwnd = unsafe { WindowFromPoint(info.pt) };
            let root_hwnd = if raw_hwnd != 0 {
                let r = unsafe { GetAncestor(raw_hwnd, GA_ROOT) };
                if r != 0 { r } else { raw_hwnd }
            } else {
                0
            };
            let target = TARGET_HWND.load(Ordering::Relaxed);
            if let EventDisposition::Takeover(reason) =
                classify_mouse_event(w_param as u32, root_hwnd, target, injected, is_driver_event)
            {
                report_takeover(reason);
            }
        }
        unsafe { CallNextHookEx(ptr::null_mut(), n_code, w_param, l_param) }
    }

    unsafe extern "system" fn keyboard_hook_proc(n_code: i32, w_param: Wparam, l_param: Lparam) -> Lresult {
        if n_code >= 0 && l_param != 0 {
            let info = unsafe { &*(l_param as *const KbdllHookStruct) };
            let injected = (info.flags & (LLKHF_INJECTED | LLKHF_LOWER_IL_INJECTED)) != 0;
            let tag = DRIVER_TAG.load(Ordering::Relaxed);
            let is_driver_event = injected && tag != 0 && info.dw_extra_info == tag;
            let fg = unsafe { GetForegroundWindow() };
            let target = TARGET_HWND.load(Ordering::Relaxed);
            if let EventDisposition::Takeover(reason) =
                classify_key_event(fg, target, injected, is_driver_event)
            {
                report_takeover(reason);
            }
        }
        unsafe { CallNextHookEx(ptr::null_mut(), n_code, w_param, l_param) }
    }

    unsafe extern "system" fn win_event_proc(
        _hook: Hwineventhook,
        event_id: u32,
        hwnd: Hwnd,
        id_object: i32,
        _id_child: i32,
        _thread: u32,
        _time: u32,
    ) {
        if id_object != 0 {
            return;
        }
        let target = TARGET_HWND.load(Ordering::Relaxed);
        if let EventDisposition::Takeover(reason) = classify_win_event(event_id, hwnd, target) {
            report_takeover(reason);
        }
    }

    pub fn run(target_hwnd: isize, driver_tag: usize) -> Result<(), String> {
        let desktop = unsafe { OpenInputDesktop(0, 0, DESKTOP_READOBJECTS) };
        if desktop.is_null() {
            emit_json_line(r#"{"type":"takeover","reason":"desktop-unavailable"}"#);
            return Ok(());
        }
        unsafe { CloseDesktop(desktop) };

        TARGET_HWND.store(target_hwnd, Ordering::Relaxed);
        DRIVER_TAG.store(driver_tag, Ordering::Relaxed);

        let mouse_hook = unsafe { SetWindowsHookExW(WH_MOUSE_LL, mouse_hook_proc, ptr::null_mut(), 0) };
        if mouse_hook.is_null() {
            return Err("SetWindowsHookExW(WH_MOUSE_LL) failed".into());
        }
        let key_hook = unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, keyboard_hook_proc, ptr::null_mut(), 0) };
        if key_hook.is_null() {
            unsafe { UnhookWindowsHookEx(mouse_hook) };
            return Err("SetWindowsHookExW(WH_KEYBOARD_LL) failed".into());
        }
        let win_hook = unsafe {
            SetWinEventHook(
                EVENT_SYSTEM_FOREGROUND,
                EVENT_OBJECT_DESTROY,
                ptr::null_mut(),
                win_event_proc,
                0,
                0,
                WINEVENT_OUTOFCONTEXT,
            )
        };
        let move_hook = unsafe {
            SetWinEventHook(
                EVENT_SYSTEM_MOVESIZESTART,
                EVENT_SYSTEM_MINIMIZESTART,
                ptr::null_mut(),
                win_event_proc,
                0,
                0,
                WINEVENT_OUTOFCONTEXT,
            )
        };

        let timer_id = unsafe { SetTimer(0, 1, 250, ptr::null()) };
        emit_json_line(&format!(r#"{{"type":"ready","targetHwnd":"0x{target_hwnd:x}"}}"#));

        let mut msg = Msg {
            hwnd: 0,
            message: 0,
            w_param: 0,
            l_param: 0,
            time: 0,
            pt: WinPoint { x: 0, y: 0 },
        };

        while unsafe { GetMessageW(&mut msg, 0, 0, 0) } > 0 {
            if msg.message == 0x0113 {
                // WM_TIMER: verify target window still exists and input desktop is still accessible.
                if unsafe { IsWindow(target_hwnd) } == 0 {
                    report_takeover("target-closed");
                    break;
                }
                let d = unsafe { OpenInputDesktop(0, 0, DESKTOP_READOBJECTS) };
                if d.is_null() {
                    report_takeover("desktop-unavailable");
                    break;
                }
                unsafe { CloseDesktop(d) };
            }
            unsafe {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }

        if timer_id != 0 {
            unsafe { KillTimer(0, timer_id) };
        }
        if !win_hook.is_null() {
            unsafe { UnhookWinEvent(win_hook) };
        }
        if !move_hook.is_null() {
            unsafe { UnhookWinEvent(move_hook) };
        }
        unsafe {
            UnhookWindowsHookEx(key_hook);
            UnhookWindowsHookEx(mouse_hook);
        }
        Ok(())
    }
}

fn identity_query(args: &[String]) -> bool {
    matches!(args, [arg] if arg == "--foreground-identity")
}

fn window_evidence_query(args: &[String]) -> bool {
    matches!(args, [arg] if arg == "--foreground-window-evidence")
}

#[cfg(any(windows, test))]
#[derive(Clone, Copy, PartialEq, Eq)]
struct EditorThread {
    active: isize,
    focus: isize,
    host: isize,
    unobstructed: bool,
}

#[cfg(any(windows, test))]
fn pinned_notepad(family: Option<&str>, image: &str) -> bool {
    family == Some("Microsoft.WindowsNotepad_8wekyb3d8bbwe")
        && image.to_ascii_lowercase().ends_with(
            r"\windowsapps\microsoft.windowsnotepad_11.2609.11.0_x64__8wekyb3d8bbwe\notepad\notepad.exe",
        )
}

// Window-manager evidence is a necessary preflight, not proof of a non-sensitive surface.
#[cfg(any(windows, test))]
#[derive(Clone, Copy, PartialEq, Eq)]
struct WindowEvidence {
    active: isize,
    focus: isize,
    focus_root: isize,
    focus_pid: u32,
    focus_tid: u32,
    editor_thread: Option<EditorThread>,
    capture: isize,
    owner: Option<isize>,
    menu_owner: isize,
    move_size: isize,
    flags: u32,
    visible: bool,
    enabled: bool,
    minimized: bool,
}

#[cfg(any(windows, test))]
fn stable_window_evidence(
    (hwnd, pid, tid): (isize, u32, u32),
    before: &WindowEvidence,
    after: &WindowEvidence,
) -> bool {
    const GUI_CARETBLINKING: u32 = 1;
    hwnd > 0 && pid > 0 && tid > 0 && before == after && after.active == hwnd && after.focus > 0
        && after.focus_root == hwnd && after.focus_pid == pid && after.focus_tid != 0
        && match after.editor_thread {
            None => after.focus_tid == tid,
            Some(editor) => after.focus_tid != tid && editor.unobstructed
                && editor.active == hwnd && editor.focus == after.focus && editor.host > 0,
        }
        && after.capture == 0 && after.owner == Some(0)
        && after.menu_owner == 0 && after.move_size == 0 && after.flags & !GUI_CARETBLINKING == 0
        && after.visible && after.enabled && !after.minimized
}

#[cfg(any(windows, test))]
fn stable_owner(
    before: (isize, u32, u32),
    after: (isize, u32, u32),
    session: u32,
    own_session: u32,
) -> bool {
    before == after && session != 0 && session == own_session
}

// One fixed, read-only query. No hooks, window text, focus changes or caller-selected target.
#[cfg(windows)]
mod foreground {
    use std::ffi::c_void;
    use std::os::windows::io::{FromRawHandle, OwnedHandle};

    type Handle = *mut c_void;
    const APPMODEL_ERROR_NO_PACKAGE: i32 = 15700;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const SYNCHRONIZE: u32 = 0x100000;
    const WAIT_TIMEOUT: u32 = 258;
    const GA_ROOT: u32 = 2;
    const GW_OWNER: u32 = 4;

    #[repr(C)]
    #[derive(Default)]
    struct GuiThreadInfo {
        size: u32,
        flags: u32,
        active: isize,
        focus: isize,
        capture: isize,
        menu_owner: isize,
        move_size: isize,
        caret: isize,
        caret_rect: [i32; 4],
    }

    #[repr(C)]
    #[derive(Default, Copy, Clone)]
    struct FileTime {
        low: u32,
        high: u32,
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn GetForegroundWindow() -> isize;
        fn GetWindowThreadProcessId(hwnd: isize, pid: *mut u32) -> u32;
        fn GetGUIThreadInfo(tid: u32, info: *mut GuiThreadInfo) -> i32;
        fn GetClassNameW(hwnd: isize, buf: *mut u16, limit: i32) -> i32;
        fn GetAncestor(hwnd: isize, flags: u32) -> isize;
        fn GetWindow(hwnd: isize, command: u32) -> isize;
        fn IsWindowVisible(hwnd: isize) -> i32;
        fn IsWindowEnabled(hwnd: isize) -> i32;
        fn IsIconic(hwnd: isize) -> i32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
        fn WaitForSingleObject(handle: Handle, millis: u32) -> u32;
        fn ProcessIdToSessionId(pid: u32, session: *mut u32) -> i32;
        fn GetProcessTimes(
            process: Handle,
            created: *mut FileTime,
            exited: *mut FileTime,
            kernel: *mut FileTime,
            user: *mut FileTime,
        ) -> i32;
        fn GetPackageFamilyName(process: Handle, size: *mut u32, name: *mut u16) -> i32;
        fn GetSystemWindowsDirectoryW(buf: *mut u16, size: u32) -> u32;
        fn SetLastError(code: u32);
        fn GetLastError() -> u32;
        fn QueryFullProcessImageNameW(process: Handle, flags: u32, buf: *mut u16, size: *mut u32) -> i32;
    }

    fn owner() -> Option<(isize, u32, u32)> {
        let hwnd = unsafe { GetForegroundWindow() };
        let mut pid = 0;
        let tid = unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
        (hwnd > 0 && pid != 0 && tid != 0).then_some((hwnd, pid, tid))
    }

    fn session(pid: u32) -> Option<u32> {
        let mut id = 0;
        (unsafe { ProcessIdToSessionId(pid, &mut id) } != 0).then_some(id)
    }

    fn wide(buf: &[u16], size: u32) -> Option<String> {
        let units = buf.get(..size as usize)?;
        if units.is_empty() || units.contains(&0) {
            return None;
        }
        String::from_utf16(units).ok()
    }

    fn class(hwnd: isize) -> Option<String> {
        let mut name = [0u16; 64];
        let n = unsafe { GetClassNameW(hwnd, name.as_mut_ptr(), name.len() as i32) };
        if !(1..63).contains(&n) { return None; }
        wide(&name, n as u32)
    }

    // Some packaged Notepad builds run the editor on a second GUI thread.
    // Require matching independent input-queue state, never just PID equality.
    fn editor_thread(hwnd: isize, focus: isize, pid: u32, tid: u32) -> Option<super::EditorThread> {
        let host = unsafe { GetAncestor(focus, 1) }; // GA_PARENT
        let mut actual_pid = 0;
        if host <= 0 || class(hwnd)? != "Notepad" || class(focus)? != "RichEditD2DPT"
            || class(host)? != "NotepadTextBox"
            || unsafe { GetWindowThreadProcessId(host, &mut actual_pid) } != tid
            || actual_pid != pid || unsafe { GetAncestor(host, GA_ROOT) } != hwnd
            || unsafe { IsWindowEnabled(focus) == 0 || IsWindowVisible(focus) == 0 }
        {
            return None;
        }
        let mut other = GuiThreadInfo {
            size: std::mem::size_of::<GuiThreadInfo>() as u32,
            ..Default::default()
        };
        if unsafe { GetGUIThreadInfo(tid, &mut other) } == 0 { return None; }
        Some(super::EditorThread {
            active: other.active, focus: other.focus, host,
            unobstructed: other.flags & !1 == 0 && other.capture == 0
                && other.menu_owner == 0 && other.move_size == 0,
        })
    }

    fn window_state(hwnd: isize, tid: u32, notepad: bool) -> Option<super::WindowEvidence> {
        let mut info = GuiThreadInfo {
            size: std::mem::size_of::<GuiThreadInfo>() as u32,
            ..Default::default()
        };
        if unsafe { GetGUIThreadInfo(tid, &mut info) } == 0 || info.focus <= 0 {
            return None;
        }
        let mut focus_pid = 0;
        let focus_tid = unsafe { GetWindowThreadProcessId(info.focus, &mut focus_pid) };
        if focus_tid == 0 || focus_pid == 0 {
            return None;
        }
        let owner = unsafe {
            SetLastError(0);
            let owned_by = GetWindow(hwnd, GW_OWNER);
            (owned_by != 0 || GetLastError() == 0).then_some(owned_by)
        };
        // Only window-manager state. Do not inspect text, UI values, or pixels.
        Some(super::WindowEvidence {
            active: info.active,
            focus: info.focus,
            focus_root: unsafe { GetAncestor(info.focus, GA_ROOT) },
            focus_pid,
            focus_tid,
            editor_thread: if focus_tid == tid {
                None
            } else if notepad {
                Some(editor_thread(hwnd, info.focus, focus_pid, focus_tid)?)
            } else {
                return None;
            },
            capture: info.capture,
            owner,
            menu_owner: info.menu_owner,
            move_size: info.move_size,
            flags: info.flags,
            visible: unsafe { IsWindowVisible(hwnd) } != 0,
            enabled: unsafe { IsWindowEnabled(hwnd) } != 0,
            minimized: unsafe { IsIconic(hwnd) } != 0,
        })
    }

    pub fn read(require_window_evidence: bool) -> Option<serde_json::Value> {
        let initial @ (hwnd, pid, tid) = owner()?;
        let access = PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE;
        let process = unsafe { OpenProcess(access, 0, pid) };
        if process.is_null() {
            return None;
        }
        // SAFETY: OpenProcess returned a new owned handle. Pin that exact process
        // across every query and check it has not exited after checking the window.
        let _pin = unsafe { OwnedHandle::from_raw_handle(process) };
        let target_session = session(pid)?;
        let own_session = session(std::process::id())?;
        if !super::stable_owner(initial, owner()?, target_session, own_session) {
            return None;
        }
        let mut buf = vec![0u16; 32768];
        let mut size = buf.len() as u32;
        if unsafe { QueryFullProcessImageNameW(process, 0, buf.as_mut_ptr(), &mut size) } == 0 {
            return None;
        }
        let image = wide(&buf, size)?;
        let size = unsafe { GetSystemWindowsDirectoryW(buf.as_mut_ptr(), buf.len() as u32) };
        if size as usize >= buf.len() {
            return None;
        }
        let root = wide(&buf, size)?;
        let mut package = [0u16; 256];
        let mut len = package.len() as u32;
        let family = match unsafe { GetPackageFamilyName(process, &mut len, package.as_mut_ptr()) } {
            0 => {
                let n = len.checked_sub(1)?;
                if *package.get(n as usize)? != 0 {
                    return None;
                }
                Some(wide(&package, n)?)
            }
            APPMODEL_ERROR_NO_PACKAGE => None,
            _ => return None,
        };
        // The system host is never itself an approved application.
        let frame = if image.eq_ignore_ascii_case(&format!("{root}\\System32\\ApplicationFrameHost.exe")) {
            let frame = super::calculator_frame::read(hwnd)?;
            if family.is_some() || frame.host.pid != pid || frame.host.windows_session_id != target_session { return None; }
            Some(frame)
        } else { None };
        let notepad = super::pinned_notepad(family.as_deref(), &image);
        let before = if require_window_evidence && frame.is_none() {
            let state = window_state(hwnd, tid, notepad)?;
            if !super::stable_window_evidence(initial, &state, &state) {
                return None;
            }
            Some(state)
        } else {
            None
        };
        let [mut created, mut exited, mut kernel, mut user] = [FileTime::default(); 4];
        if unsafe { GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user) } == 0 {
            return None;
        }
        // Unix microseconds: avoid truncating a 64-bit FILETIME in JS.
        let ticks = (u64::from(created.high) << 32) | u64::from(created.low);
        let start = ticks.checked_sub(116_444_736_000_000_000)? / 10;
        if let Some(before) = before {
            if !super::stable_window_evidence(initial, &before, &window_state(hwnd, tid, notepad)?) {
                return None;
            }
        }
        if !super::stable_owner(initial, owner()?, target_session, own_session)
            || unsafe { WaitForSingleObject(process, 0) } != WAIT_TIMEOUT
        {
            return None;
        }
        let mut evidence = serde_json::json!({
            "hwnd": hwnd.to_string(), "pid": pid, "windowsSessionId": target_session,
            "processStartTime": start, "executablePath": image, "windowsDirectory": root,
            "packageFamilyName": family,
        });
        if require_window_evidence {
            evidence["windowEvidence"] = serde_json::json!("window-state-only-v1");
        }
        if let Some(frame) = frame {
            if frame.host.process_start_time != start || super::calculator_frame::read(hwnd)? != frame {
                return None;
            }
            evidence["calculatorChild"] = serde_json::json!(frame.child);
            evidence["calculatorImage"] = serde_json::json!(frame.image);
        }
        Some(evidence)
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    if identity_query(&args) || window_evidence_query(&args) {
        #[cfg(windows)]
        if let Some(identity) = foreground::read(window_evidence_query(&args)) {
            emit_json_line(&identity.to_string());
            return ExitCode::SUCCESS;
        }
        return ExitCode::FAILURE;
    }
    if args.iter().any(|arg| arg == "--foreground-identity" || arg == "--foreground-window-evidence") {
        return ExitCode::from(2);
    }
    let Some(cfg) = parse_args(&args) else {
        eprintln!("usage: firefly-cua-takeover --hwnd <hex-or-dec> [--driver-tag <hex-or-dec>]");
        return ExitCode::from(2);
    };

    #[cfg(windows)]
    {
        if let Err(err) = win_hook::run(cfg.target_hwnd, cfg.driver_tag) {
            emit_json_line(&format!(r#"{{"type":"error","reason":"{err}"}}"#));
            return ExitCode::from(1);
        }
        ExitCode::SUCCESS
    }

    #[cfg(not(windows))]
    {
        let _ = cfg;
        emit_json_line(r#"{"type":"error","reason":"windows-only"}"#);
        ExitCode::from(1)
    }
}

#[cfg(test)]
mod tests {
    use super::{
        classify_key_event, classify_mouse_event, classify_win_event, parse_hwnd_arg,
        EventDisposition, EVENT_OBJECT_DESTROY, EVENT_SYSTEM_FOREGROUND,
        EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MOVESIZESTART, WM_LBUTTONDOWN, WM_MOUSEMOVE,
        WM_MOUSEWHEEL,
    };

    #[test]
    fn surface_query_is_exclusive_and_not_identity_or_hook_mode() {
        assert!(super::window_evidence_query(&["--foreground-window-evidence".into()]));
        assert!(!super::window_evidence_query(&[]));
        assert!(!super::window_evidence_query(&["--foreground-window-evidence".into(), "--hwnd".into(), "2".into()]));
        assert!(!super::window_evidence_query(&["--foreground-identity".into()]));
    }

    #[test]
    fn stable_window_evidence_requires_explicit_unobstructed_window_state() {
        let baseline = super::WindowEvidence {
            active: 7, focus: 8, focus_root: 7, focus_pid: 42, focus_tid: 55, editor_thread: None, capture: 0,
            owner: Some(0), menu_owner: 0, move_size: 0, flags: 1, visible: true, enabled: true, minimized: false,
        };
        assert!(super::stable_window_evidence((7, 42, 55), &baseline, &baseline));
        let variations = [
            super::WindowEvidence { focus: 0, ..baseline },
            super::WindowEvidence { focus_root: 9, ..baseline },
            super::WindowEvidence { active: 9, ..baseline },
            super::WindowEvidence { capture: 9, ..baseline },
            super::WindowEvidence { owner: Some(9), ..baseline },
            super::WindowEvidence { owner: None, ..baseline },
            super::WindowEvidence { focus_pid: 43, ..baseline },
            super::WindowEvidence { focus_tid: 56, ..baseline },
            super::WindowEvidence { menu_owner: 9, ..baseline },
            super::WindowEvidence { move_size: 9, ..baseline },
            super::WindowEvidence { flags: 2, ..baseline },
            super::WindowEvidence { flags: 0x400, ..baseline },
            super::WindowEvidence { minimized: true, ..baseline },
            super::WindowEvidence { visible: false, ..baseline },
            super::WindowEvidence { enabled: false, ..baseline },
        ];
        for changed in variations {
            assert!(!super::stable_window_evidence((7, 42, 55), &changed, &changed));
            assert!(!super::stable_window_evidence((7, 42, 55), &baseline, &changed));
        }
        let peer = super::EditorThread { active: 7, focus: 8, host: 10, unobstructed: true };
        let split = super::WindowEvidence { focus_tid: 56, editor_thread: Some(peer), ..baseline };
        assert!(super::stable_window_evidence((7, 42, 55), &split, &split));
        for changed in [
            super::WindowEvidence { focus_pid: 43, ..split },
            super::WindowEvidence { focus_tid: 0, ..split },
            super::WindowEvidence { focus_root: 9, ..split },
            super::WindowEvidence { editor_thread: None, ..split },
            super::WindowEvidence { editor_thread: Some(super::EditorThread { focus: 9, ..peer }), ..split },
            super::WindowEvidence { editor_thread: Some(super::EditorThread { active: 9, ..peer }), ..split },
            super::WindowEvidence { editor_thread: Some(super::EditorThread { unobstructed: false, ..peer }), ..split },
        ] {
            assert!(!super::stable_window_evidence((7, 42, 55), &changed, &changed));
        }
        let exe = r"C:\Program Files\WindowsApps\Microsoft.WindowsNotepad_11.2609.11.0_x64__8wekyb3d8bbwe\Notepad\Notepad.exe";
        let family = Some("Microsoft.WindowsNotepad_8wekyb3d8bbwe");
        assert!(super::pinned_notepad(family, exe));
        assert!(!super::pinned_notepad(None, exe));
        assert!(!super::pinned_notepad(family, &exe.replace("11.2609", "11.2610")));
        assert!(!super::pinned_notepad(family, r"C:\Notepad.exe"));
        let another_valid_focus = super::WindowEvidence { focus: 9, ..baseline };
        assert!(super::stable_window_evidence((7, 42, 55), &another_valid_focus, &another_valid_focus));
        assert!(!super::stable_window_evidence((7, 42, 55), &baseline, &another_valid_focus));
        assert!(!super::stable_window_evidence((0, 42, 55), &baseline, &baseline));
    }

    #[test]
    fn foreground_query_is_exclusive() {
        assert!(super::identity_query(&["--foreground-identity".into()]));
        assert!(!super::identity_query(&["--foreground-identity".into(), "--hwnd".into(), "2".into()]));
        assert!(!super::identity_query(&[]));
    }

    #[test]
    fn ownership_must_remain_stable_and_interactive() {
        let owner = (123, 42, 55);
        assert!(super::stable_owner(owner, owner, 1, 1));
        assert!(!super::stable_owner(owner, owner, 0, 0));
        assert!(!super::stable_owner(owner, owner, 1, 2));
        assert!(!super::stable_owner(owner, (123, 42, 56), 1, 1));
        assert!(!super::stable_owner(owner, (124, 42, 55), 1, 1));
        assert!(!super::stable_owner(owner, (123, 43, 55), 1, 1));
    }

    const TARGET: isize = 0x1234;
    const OTHER: isize = 0x5678;

    #[test]
    fn parses_hex_and_decimal_hwnd() {
        assert_eq!(parse_hwnd_arg("0x1234"), Some(0x1234));
        assert_eq!(parse_hwnd_arg("4660"), Some(4660));
        assert_eq!(parse_hwnd_arg("0x0"), None);
        assert_eq!(parse_hwnd_arg("invalid"), None);
    }

    #[test]
    fn mouse_move_over_target_and_clicks_on_other_window_are_not_takeover() {
        assert_eq!(
            classify_mouse_event(WM_MOUSEMOVE, TARGET, TARGET, false, false),
            EventDisposition::Ignore
        );
        assert_eq!(
            classify_mouse_event(WM_LBUTTONDOWN, OTHER, TARGET, false, false),
            EventDisposition::Ignore
        );
        assert_eq!(
            classify_mouse_event(WM_MOUSEWHEEL, OTHER, TARGET, false, false),
            EventDisposition::Ignore
        );
    }

    #[test]
    fn target_click_wheel_unknown_landing_and_unknown_injected_trigger_takeover() {
        assert_eq!(
            classify_mouse_event(WM_LBUTTONDOWN, TARGET, TARGET, false, false),
            EventDisposition::Takeover("target-click")
        );
        assert_eq!(
            classify_mouse_event(WM_MOUSEWHEEL, TARGET, TARGET, false, false),
            EventDisposition::Takeover("target-wheel")
        );
        assert_eq!(
            classify_mouse_event(WM_LBUTTONDOWN, 0, TARGET, false, false),
            EventDisposition::Takeover("unknown-landing-point")
        );
        assert_eq!(
            classify_mouse_event(WM_LBUTTONDOWN, TARGET, TARGET, true, false),
            EventDisposition::Takeover("unknown-source")
        );
        assert_eq!(
            classify_mouse_event(WM_LBUTTONDOWN, TARGET, TARGET, true, true),
            EventDisposition::Ignore
        );
    }

    #[test]
    fn key_and_win_events_trigger_only_for_target_or_unknown() {
        assert_eq!(
            classify_key_event(TARGET, TARGET, false, false),
            EventDisposition::Takeover("target-key")
        );
        assert_eq!(
            classify_key_event(OTHER, TARGET, false, false),
            EventDisposition::Ignore
        );
        assert_eq!(
            classify_key_event(0, TARGET, false, false),
            EventDisposition::Takeover("unknown-landing-point")
        );
        assert_eq!(
            classify_key_event(TARGET, TARGET, true, true),
            EventDisposition::Ignore
        );
        assert_eq!(
            classify_key_event(TARGET, TARGET, true, false),
            EventDisposition::Takeover("unknown-source")
        );

        assert_eq!(
            classify_win_event(EVENT_SYSTEM_FOREGROUND, TARGET, TARGET),
            EventDisposition::Takeover("target-foreground")
        );
        assert_eq!(
            classify_win_event(EVENT_SYSTEM_FOREGROUND, OTHER, TARGET),
            EventDisposition::Ignore
        );
        assert_eq!(
            classify_win_event(EVENT_SYSTEM_MOVESIZESTART, TARGET, TARGET),
            EventDisposition::Takeover("target-moved")
        );
        assert_eq!(
            classify_win_event(EVENT_SYSTEM_MINIMIZESTART, TARGET, TARGET),
            EventDisposition::Takeover("target-minimized")
        );
        assert_eq!(
            classify_win_event(EVENT_OBJECT_DESTROY, TARGET, TARGET),
            EventDisposition::Takeover("target-closed")
        );
    }
}

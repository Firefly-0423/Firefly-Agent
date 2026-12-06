//! Native target-window takeover listener for computer-use leases.
//!
//! Watches the interactive desktop via Win32 low-level hooks and WinEvent hooks,
//! reporting ONLY input or state changes landing on the lease's target window.
//! Uses direct `user32` / `kernel32` FFI so `native/Cargo.toml` stays unchanged.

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

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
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

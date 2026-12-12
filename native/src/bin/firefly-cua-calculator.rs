//! One-shot Windows Calculator button invocation. Main supervises the process,
//! limits its lifetime and sends the final "invoke" only with a valid one-use permit.
//! No coordinates, title, name, value, history, text input or global input fallback.

#[cfg(windows)]
#[path = "../calculator_frame.rs"]
mod calculator_frame;
use serde::{Deserialize, Serialize};
use std::io::{BufRead, Read, Write};
use std::time::{Duration, Instant};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    hwnd: String,
    pid: u32,
    windows_session_id: u32,
    process_start_time: u64,
    calculator_child: Option<calculator_frame::Identity>,
    key: String,
}

impl Request {
    fn matches_frame(&self, frame: &calculator_frame::Frame) -> bool {
        self.hwnd == frame.host.hwnd && self.pid == frame.host.pid
            && self.process_start_time == frame.host.process_start_time
            && self.windows_session_id == frame.host.windows_session_id
            && self.calculator_child.as_ref() == Some(&frame.child)
    }
    fn handle(&self) -> Option<isize> {
        let hwnd = if let Some(hex) = self.hwnd.strip_prefix("0x") {
            isize::from_str_radix(hex, 16).ok()?
        } else {
            self.hwnd.parse::<isize>().ok()?
        };
        (hwnd > 0 && self.pid > 0 && self.windows_session_id > 0 && self.process_start_time > 0)
            .then_some(hwnd)
    }
}

// Microsoft Calculator UI test selectors: src/CalculatorUITestFramework/
// NumberPad.cs, StandardOperatorsPanel.cs, StandardAoTCalculatorPage.cs.
fn button_id(key: &str) -> Option<String> {
    if key.len() == 1 && key.as_bytes()[0].is_ascii_digit() {
        return Some(format!("num{key}Button"));
    }
    Some(
        match key {
            "decimal" => "decimalSeparatorButton",
            "add" => "plusButton",
            "subtract" => "minusButton",
            "multiply" => "multiplyButton",
            "divide" => "divideButton",
            "equals" => "equalButton",
            "clear" => "clearButton",
            _ => return None,
        }
        .into(),
    )
}
#[derive(Serialize)]
#[serde(rename_all = "kebab-case")]
enum State {
    Ready,
    RejectedNotDelivered,
    Delivered,
    Unknown,
}

fn emit(out: &mut impl Write, state: State) -> Option<()> {
    writeln!(out, "{}", serde_json::json!({"state":state})).ok()?;
    out.flush().ok()
}

fn line(input: &mut impl BufRead, limit: u64) -> Option<String> {
    let mut s = String::new();
    input.take(limit + 1).read_line(&mut s).ok()?;
    if s.len() as u64 > limit || !s.ends_with('\n') {
        return None;
    }
    s.pop();
    if s.ends_with('\r') {
        s.pop();
    }
    Some(s)
}

fn serve<T>(
    mut input: impl BufRead,
    mut output: impl Write,
    mut check: impl FnMut(&Request, &str) -> Option<T>,
    invoke: impl FnOnce(T, T) -> State,
) {
    let result = (|| {
        let req: Request = serde_json::from_str(&line(&mut input, 1024)?).ok()?;
        req.handle()?;
        let id = button_id(&req.key)?;
        let first = check(&req, &id)?;
        let ready_at = Instant::now();
        emit(&mut output, State::Ready)?;
        if line(&mut input, 8)? != "invoke" {
            return None;
        }
        let last = check(&req, &id)?;
        if ready_at.elapsed() > Duration::from_secs(2) {
            return None;
        }
        Some(invoke(first, last))
    })()
    .unwrap_or(State::RejectedNotDelivered);
    let _ = emit(&mut output, result);
}

fn main() {
    unsafe {
        use windows::Win32::System::Com::*;
        use windows::Win32::UI::Accessibility::{CUIAutomation8, IUIAutomation};
        let mut out = std::io::stdout().lock();
        if CoInitializeEx(None, COINIT_MULTITHREADED).is_err() {
            let _ = emit(&mut out, State::RejectedNotDelivered);
            return;
        }
        if let Ok(ui) =
            CoCreateInstance::<_, IUIAutomation>(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
        {
            serve(
                std::io::stdin().lock(),
                &mut out,
                |req, id| win::check(&ui, req, id),
                |first, last| win::invoke(&ui, first, last),
            );
        } else {
            let _ = emit(&mut out, State::RejectedNotDelivered);
        }
        CoUninitialize();
    }
}

// Calculator.xaml.cs SetDefaultFocus targets Results; Calculator.xaml and
// CalculationResultAutomationPeer.cs identify that exact node as Text. This
// is a focus witness only: never read it or acquire its Invoke pattern.
fn permitted_focus(id: &str, kind: windows::Win32::UI::Accessibility::UIA_CONTROLTYPE_ID) -> bool {
    use windows::Win32::UI::Accessibility::{UIA_ButtonControlTypeId, UIA_TextControlTypeId};
    if kind != UIA_ButtonControlTypeId {
        return kind == UIA_TextControlTypeId && id == "CalculatorResults";
    }
    matches!(
        id,
        "decimalSeparatorButton"
            | "plusButton"
            | "minusButton"
            | "multiplyButton"
            | "divideButton"
            | "equalButton"
            | "clearButton"
            | "NormalAlwaysOnTopButton"
    ) || id
        .strip_prefix("num")
        .and_then(|s| s.strip_suffix("Button"))
        .is_some_and(|s| s.len() == 1 && s.as_bytes()[0].is_ascii_digit())
}

mod win {
    use super::{Request, State};
    use std::mem::size_of;
    use windows::Win32::{
        Foundation::*,
        Security::*,
        Storage::Packaging::Appx::*,
        System::{
            RemoteDesktop::ProcessIdToSessionId,
            Threading::*,
            Variant::{VARIANT, VT_BOOL},
        },
        UI::{Accessibility::*, Input::KeyboardAndMouse::IsWindowEnabled, WindowsAndMessaging::*},
    };
    use windows::core::{PCWSTR, PWSTR};

    const PACKAGE: &str = "Microsoft.WindowsCalculator_11.2607.0.0_x64__8wekyb3d8bbwe";

    struct Pin(HANDLE);
    impl Drop for Pin {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }

    fn authenticate(req: &Request, host: bool) -> Option<Pin> {
        unsafe {
            let h = OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                false,
                req.pid,
            )
            .ok()?;
            let pin = Pin(h);
            let mut session = 0;
            for pid in [req.pid, std::process::id()] {
                ProcessIdToSessionId(pid, &mut session).ok()?;
                if session != req.windows_session_id {
                    return None;
                }
            }
            let [mut a, mut b, mut c, mut d] = [FILETIME::default(); 4];
            GetProcessTimes(h, &mut a, &mut b, &mut c, &mut d).ok()?;
            let ticks = ((a.dwHighDateTime as u64) << 32) | (a.dwLowDateTime as u64);
            if ticks.checked_sub(116_444_736_000_000_000)? / 10 != req.process_start_time {
                return None;
            }
            let mut token = HANDLE::default();
            OpenProcessToken(h, TOKEN_QUERY, &mut token).ok()?;
            let _token = Pin(token);
            let mut elevation = TOKEN_ELEVATION::default();
            let mut len = 0;
            GetTokenInformation(
                token,
                TokenElevation,
                Some((&raw mut elevation).cast()),
                size_of::<TOKEN_ELEVATION>() as u32,
                &mut len,
            )
            .ok()?;
            if len != size_of::<TOKEN_ELEVATION>() as u32 || elevation.TokenIsElevated != 0 {
                return None;
            }
            if host { return Some(pin); } // Frame path and package absence checked by calculator_frame::read.
            let mut package = [0u16; 256];
            len = package.len() as u32;
            GetPackageFullName(h, &mut len, Some(PWSTR(package.as_mut_ptr())))
                .ok()
                .ok()?;
            if package.get(..len as usize)? != PACKAGE.encode_utf16().chain([0]).collect::<Vec<_>>()
            {
                return None;
            }
            let mut path = vec![0u16; 32768];
            len = path.len() as u32;
            GetPackagePathByFullName(
                PCWSTR(package.as_ptr()),
                &mut len,
                Some(PWSTR(path.as_mut_ptr())),
            )
            .ok()
            .ok()?;
            let expected = format!(
                "{}\\CalculatorApp.exe",
                String::from_utf16(path.get(..len.checked_sub(1)? as usize)?).ok()?
            );
            len = path.len() as u32;
            QueryFullProcessImageNameW(
                h,
                PROCESS_NAME_FORMAT(0),
                PWSTR(path.as_mut_ptr()),
                &mut len,
            )
            .ok()?;
            if !String::from_utf16(path.get(..len as usize)?)
                .ok()?
                .eq_ignore_ascii_case(&expected)
            {
                return None;
            }
            Some(pin)
        }
    }

    struct Pins {
        app: Pin,
        frame: Option<(Pin, super::calculator_frame::Frame)>,
    }

    fn foreground(root: HWND, pid: u32, process: &Pins) -> Option<HWND> {
        if let Some((host, expected)) = &process.frame {
            let current = super::calculator_frame::read(root.0 as isize)?;
            if &current != expected || current.child.pid != pid
                || unsafe { WaitForSingleObject(host.0, 0) != WAIT_TIMEOUT || WaitForSingleObject(process.app.0, 0) != WAIT_TIMEOUT }
            { return None; }
            return Some(HWND(current.focus as *mut _));
        }
        unsafe {
            if GetForegroundWindow() != root
                || GetAncestor(root, GA_ROOTOWNER) != root
                || GetLastActivePopup(root) != root
                || !IsWindowVisible(root).as_bool()
                || IsIconic(root).as_bool()
                || !IsWindowEnabled(root).as_bool()
                || WaitForSingleObject(process.app.0, 0) != WAIT_TIMEOUT
            {
                return None;
            }
            let mut actual_pid = 0;
            let tid = GetWindowThreadProcessId(root, Some(&mut actual_pid));
            if tid == 0 || actual_pid != pid {
                return None;
            }
            let mut info = GUITHREADINFO {
                cbSize: size_of::<GUITHREADINFO>() as u32,
                ..Default::default()
            };
            GetGUIThreadInfo(tid, &mut info).ok()?;
            if info.hwndActive != root
                || info.hwndFocus.0.is_null()
                || info.flags.0 & !1 != 0
                || !info.hwndCapture.0.is_null()
                || !info.hwndMenuOwner.0.is_null()
                || !info.hwndMoveSize.0.is_null()
                || GetAncestor(info.hwndFocus, GA_ROOT) != root
                || GetWindowThreadProcessId(info.hwndFocus, Some(&mut actual_pid)) != tid
                || actual_pid != pid
            {
                return None;
            }
            Some(info.hwndFocus)
        }
    }

    fn exact_bool(el: &IUIAutomationElement, property: UIA_PROPERTY_ID) -> Option<bool> {
        unsafe {
            let value = el.GetCurrentPropertyValueEx(property, true).ok()?;
            if value.Anonymous.Anonymous.vt != VT_BOOL {
                return None;
            }
            bool::try_from(&value).ok()
        }
    }

    fn button(
        ui: &IUIAutomation,
        root: &IUIAutomationElement,
        pid: u32,
        id: &str,
    ) -> Option<IUIAutomationElement> {
        unsafe {
            let cond = ui
                .CreatePropertyCondition(UIA_AutomationIdPropertyId, &VARIANT::from(id))
                .ok()?;
            let buttons = root.FindAll(TreeScope_Descendants, &cond).ok()?;
            if buttons.Length().ok()? != 1 {
                return None;
            }
            let el = buttons.GetElement(0).ok()?;
            if el.CurrentProcessId().ok()? as u32 != pid
                || el.CurrentControlType().ok()? != UIA_ButtonControlTypeId
                || el.CurrentAutomationId().ok()?.to_string() != id
                || !exact_bool(&el, UIA_IsEnabledPropertyId)?
                || exact_bool(&el, UIA_IsOffscreenPropertyId)?
                || exact_bool(&el, UIA_IsPasswordPropertyId)?
            {
                return None;
            }
            Some(el)
        }
    }

    // Query only structural properties scoped to the approved UIA root; never
    // request Name, Value, the focused element of another app, or a screenshot.
    fn focused_control(
        ui: &IUIAutomation,
        root: &IUIAutomationElement,
        pid: u32,
    ) -> Option<IUIAutomationElement> {
        unsafe {
            let condition = ui
                .CreatePropertyCondition(UIA_HasKeyboardFocusPropertyId, &VARIANT::from(true))
                .ok()?;
            let focused = root.FindAll(TreeScope_Descendants, &condition).ok()?;
            if focused.Length().ok()? != 1 {
                return None;
            }
            let control = focused.GetElement(0).ok()?;
            if control.CurrentProcessId().ok()? as u32 != pid {
                return None;
            }
            let id = control.CurrentAutomationId().ok()?.to_string();
            if !super::permitted_focus(&id, control.CurrentControlType().ok()?)
                || exact_bool(&control, UIA_IsPasswordPropertyId)?
                || !exact_bool(&control, UIA_IsEnabledPropertyId)?
                || exact_bool(&control, UIA_IsOffscreenPropertyId)?
            {
                return None;
            }
            Some(control)
        }
    }
    pub(super) struct Target {
        pin: Pins,
        hwnd: HWND,
        focus: HWND,
        pid: u32,
        focused: IUIAutomationElement,
        mode: IUIAutomationElement,
        element: IUIAutomationElement,
        pattern: IUIAutomationInvokePattern,
    }

    pub(super) fn check(ui: &IUIAutomation, req: &Request, id: &str) -> Option<Target> {
        let hwnd = HWND(req.handle()? as *mut _);
        let (pid, pin) = if let Some(child) = &req.calculator_child {
            let host = authenticate(req, true)?;
            let frame = super::calculator_frame::read(hwnd.0 as isize)?;
            if !req.matches_frame(&frame) { return None; }
            let app = authenticate(&Request {
                hwnd: child.hwnd.clone(), pid: child.pid, process_start_time: child.process_start_time,
                windows_session_id: child.windows_session_id, calculator_child: None, key: req.key.clone(),
            }, false)?;
            (child.pid, Pins { app, frame: Some((host, frame)) })
        } else {
            (req.pid, Pins { app: authenticate(req, false)?, frame: None })
        };
        let focus = foreground(hwnd, pid, &pin)?;
        unsafe {
            let root = ui.ElementFromHandle(hwnd).ok()?;
            if root.CurrentNativeWindowHandle().ok()? != hwnd
                || root.CurrentProcessId().ok()? as u32 != req.pid
            {
                return None;
            }
            let dialog = ui
                .CreatePropertyCondition(UIA_IsDialogPropertyId, &VARIANT::from(true))
                .ok()?;
            if root
                .FindAll(TreeScope_Subtree, &dialog)
                .ok()?
                .Length()
                .ok()?
                != 0
            {
                return None;
            }
            let focused = focused_control(ui, &root, pid)?;
            let mode = button(ui, &root, pid, "NormalAlwaysOnTopButton")?;
            let element = button(ui, &root, pid, id)?;
            let pattern = element
                .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
                .ok()?;
            if foreground(hwnd, pid, &pin)? != focus {
                return None;
            }
            Some(Target {
                pin,
                hwnd,
                focus,
                pid,
                focused,
                mode,
                element,
                pattern,
            })
        }
    }

    pub(super) fn invoke(ui: &IUIAutomation, first: Target, last: Target) -> State {
        unsafe {
            if first.focus != last.focus
                || first.hwnd != last.hwnd
                || first.pid != last.pid
                || !ui
                    .CompareElements(&first.focused, &last.focused)
                    .is_ok_and(|v| v.as_bool())
                || !ui
                    .CompareElements(&first.mode, &last.mode)
                    .is_ok_and(|v| v.as_bool())
                || !ui
                    .CompareElements(&first.element, &last.element)
                    .is_ok_and(|v| v.as_bool())
                || foreground(last.hwnd, last.pid, &last.pin) != Some(last.focus)
            {
                return State::RejectedNotDelivered;
            }
            if last.pattern.Invoke().is_err()
                || foreground(last.hwnd, last.pid, &last.pin) != Some(last.focus)
            {
                return State::Unknown;
            }
            State::Delivered
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::io::Cursor;

    #[test]
    fn frame_request_binds_both_window_process_tuples() {
        use super::calculator_frame::{Frame, Identity};
        let host = Identity { hwnd: "55".into(), pid: 8, process_start_time: 123, windows_session_id: 1 };
        let child = Identity { hwnd: "57".into(), pid: 10, process_start_time: 127, windows_session_id: 1 };
        let mut req: Request = serde_json::from_str(REQUEST).unwrap();
        let frame = Frame { host, child, focus: 57, image: "fixture".into() };
        assert!(!req.matches_frame(&frame));
        req.calculator_child = Some(frame.child.clone());
        assert!(req.matches_frame(&frame));
        req.calculator_child.as_mut().unwrap().process_start_time += 1;
        assert!(!req.matches_frame(&frame));
        req.calculator_child = Some(frame.child.clone());
        req.hwnd = "56".into();
        assert!(!req.matches_frame(&frame));
    }

    const REQUEST: &str =
        r#"{"hwnd":"55","pid":8,"processStartTime":123,"windowsSessionId":1,"key":"6"}"#;

    fn run(message: &str, approval: &str, changed: bool, success: bool) -> (String, usize) {
        let input = format!("{message}\n{approval}");
        let mut output = Vec::new();
        let attempts = Cell::new(0);
        let checks = Cell::new(0);
        serve(
            Cursor::new(input),
            &mut output,
            |_, id| {
                assert_eq!(id, "num6Button");
                checks.set(checks.get() + 1);
                if changed && checks.get() > 1 {
                    return None;
                }
                Some(42)
            },
            |original, current| {
                if original != current {
                    return State::RejectedNotDelivered;
                }
                attempts.set(attempts.get() + 1);
                if success {
                    State::Delivered
                } else {
                    State::Unknown
                }
            },
        );
        (String::from_utf8(output).unwrap(), attempts.get())
    }

    #[test]
    fn no_approval_or_invalid_approval_never_invokes() {
        for line in ["", "invoke", "cancel\n", "invoke twice\n"] {
            assert_eq!(
                run(REQUEST, line, false, true),
                (
                    "{\"state\":\"ready\"}\n{\"state\":\"rejected-not-delivered\"}\n".into(),
                    0
                )
            );
        }
    }
    #[test]
    fn changed_window_after_ready_never_invokes() {
        assert_eq!(
            run(REQUEST, "invoke\n", true, true),
            (
                "{\"state\":\"ready\"}\n{\"state\":\"rejected-not-delivered\"}\n".into(),
                0
            )
        );
    }
    #[test]
    fn approval_permits_only_one_call_and_unknown_never_retries() {
        for (success, last) in [(true, "delivered"), (false, "unknown")] {
            assert_eq!(
                run(REQUEST, "invoke\ninvoke\n", false, success),
                (
                    format!("{{\"state\":\"ready\"}}\n{{\"state\":\"{last}\"}}\n"),
                    1
                )
            );
        }
    }
    #[test]
    fn rejects_unknown_parameters_keys_and_invalid_window() {
        for message in [
            REQUEST.replace("\"6\"", "\"menu\""),
            REQUEST.replace("\"55\"", "\"0\""),
            REQUEST.replace("\"pid\":8", "\"pid\":0"),
            REQUEST.replace("\"pid\":8", "\"pid\":8,\"x\":50"),
            "a".repeat(2048),
        ] {
            assert_eq!(
                run(&message, "invoke\n", false, true),
                ("{\"state\":\"rejected-not-delivered\"}\n".into(), 0)
            );
        }
    }

    #[test]
    fn standard_default_focus_is_not_an_action() {
        use windows::Win32::UI::Accessibility::*;
        assert!(permitted_focus("CalculatorResults", UIA_TextControlTypeId));
        assert_eq!(button_id("CalculatorResults"), None);
        for kind in [
            UIA_EditControlTypeId,
            UIA_ButtonControlTypeId,
            UIA_DocumentControlTypeId,
        ] {
            assert!(!permitted_focus("CalculatorResults", kind));
        }
        for id in [
            "CalculatorAlwaysOnTopResults",
            "CalculatorExpression",
            "HistoryButton",
            "num5Button",
            "CalculatorResults ",
        ] {
            assert!(!permitted_focus(id, UIA_TextControlTypeId));
        }
    }
    #[test]
    fn only_known_buttons_are_safe_focus_targets() {
        use windows::Win32::UI::Accessibility::UIA_ButtonControlTypeId;
        for id in [
            "HistoryButton",
            "CalculatorExpression",
            "CalculatorResults",
            "HistoryFlyout",
            "num12Button",
            "",
        ] {
            assert!(!permitted_focus(id, UIA_ButtonControlTypeId));
        }
        for id in ["num5Button", "plusButton", "NormalAlwaysOnTopButton"] {
            assert!(permitted_focus(id, UIA_ButtonControlTypeId));
        }
    }
    #[test]
    fn failure_before_ready_emits_only_rejection() {
        let mut output = Vec::new();
        serve(
            Cursor::new(format!("{REQUEST}\ninvoke\n")),
            &mut output,
            |_, _| None::<()>,
            |_, _| panic!("unexpected invocation"),
        );
        assert_eq!(
            String::from_utf8(output).unwrap(),
            "{\"state\":\"rejected-not-delivered\"}\n"
        );
    }
    #[test]
    fn exact_reviewed_key_set() {
        for (key, id) in [
            ("decimal", "decimalSeparatorButton"),
            ("add", "plusButton"),
            ("subtract", "minusButton"),
            ("multiply", "multiplyButton"),
            ("divide", "divideButton"),
            ("equals", "equalButton"),
            ("clear", "clearButton"),
        ] {
            assert_eq!(button_id(key).as_deref(), Some(id));
        }
        for digit in 0..=9 {
            assert_eq!(
                button_id(&digit.to_string()),
                Some(format!("num{digit}Button"))
            );
        }
        for other in ["00", "+", "²", "HistoryButton", "0\n"] {
            assert_eq!(button_id(other), None);
        }
    }
}

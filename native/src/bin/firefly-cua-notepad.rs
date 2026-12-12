//! Opt-in Windows Notepad helper, not registered for production. Main supervises
//! the one-use handshake. Only the already focused document is eligible.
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
    kind: String,
    #[serde(default, deserialize_with = "text_field")]
    text: Option<String>,
}
fn text_field<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    String::deserialize(d).map(Some)
}
fn action(req: &Request) -> Option<&str> {
    match (req.kind.as_str(), req.text.as_deref()) {
        ("focus-editor", None) => Some(""),
        ("type", Some(s))
            if !s.is_empty()
                && s.encode_utf16().count() <= 256
                && !s.chars().any(|c| {
                    c.is_control()
                        || matches!(c,'\u{2028}'..='\u{202e}'|'\u{2066}'..='\u{2069}'|'\u{fffc}')
                }) =>
        {
            Some(s)
        }
        _ => None,
    }
}
impl Request {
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
        let req: Request = serde_json::from_str(&line(&mut input, 2048)?).ok()?;
        req.handle()?;
        let id = action(&req)?;
        let first = check(&req, id)?;
        let ready_at = Instant::now();
        emit(&mut output, State::Ready)?;
        if line(&mut input, 8)? != "invoke" {
            return None;
        }
        let last = check(&req, id)?;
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

mod win {
    use super::{Request, State};
    use std::mem::size_of;
    use windows::Win32::{
        Foundation::*,
        Security::*,
        Storage::Packaging::Appx::*,
        System::{RemoteDesktop::ProcessIdToSessionId, Threading::*, Variant::VT_BOOL},
        UI::{Accessibility::*, Input::KeyboardAndMouse::IsWindowEnabled, WindowsAndMessaging::*},
    };
    use windows::core::{PCWSTR, PWSTR};

    const PACKAGE: &str = "Microsoft.WindowsNotepad_11.2609.11.0_x64__8wekyb3d8bbwe";

    struct Pin(HANDLE);
    impl Drop for Pin {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }

    fn authenticate(req: &Request) -> Option<Pin> {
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
                "{}\\Notepad\\Notepad.exe",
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

    fn contained(root: RECT, editor: RECT) -> bool {
        editor.left < editor.right
            && editor.top < editor.bottom
            && editor.left >= root.left
            && editor.top >= root.top
            && editor.right <= root.right
            && editor.bottom <= root.bottom
    }

    // UIA may omit IsOffscreen. Require positive geometric and hit-test
    // witnesses in all cases; never treat an unknown field alone as visible.
    fn visible_editor(root: HWND, editor: HWND) -> Option<()> {
        unsafe {
            let mut parent = RECT::default();
            let mut child = RECT::default();
            GetWindowRect(root, &mut parent).ok()?;
            GetWindowRect(editor, &mut child).ok()?;
            if !contained(parent, child)
                || !IsWindowVisible(editor).as_bool()
                || !IsWindowEnabled(editor).as_bool()
            {
                return None;
            }
            let center = POINT {
                x: child.left.midpoint(child.right),
                y: child.top.midpoint(child.bottom),
            };
            (WindowFromPoint(center) == editor).then_some(())
        }
    }

    fn foreground(root: HWND, pid: u32, process: &Pin) -> Option<HWND> {
        unsafe {
            if GetForegroundWindow() != root
                || GetAncestor(root, GA_ROOTOWNER) != root
                || GetLastActivePopup(root) != root
                || !IsWindowVisible(root).as_bool()
                || IsIconic(root).as_bool()
                || !IsWindowEnabled(root).as_bool()
                || WaitForSingleObject(process.0, 0) != WAIT_TIMEOUT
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
                || GetWindowThreadProcessId(info.hwndFocus, Some(&mut actual_pid)) == 0
                || actual_pid != pid
            {
                return None;
            }
            let editor = info.hwndFocus;
            let editor_tid = GetWindowThreadProcessId(editor, Some(&mut actual_pid));
            let host = GetAncestor(editor, GA_PARENT);
            if editor_tid == 0
                || actual_pid != pid
                || class(root)? != "Notepad"
                || class(host)? != "NotepadTextBox"
                || class(editor)? != "RichEditD2DPT"
                || GetWindowThreadProcessId(host, Some(&mut actual_pid)) != editor_tid
                || actual_pid != pid
                || GetAncestor(host, GA_ROOT) != root
            {
                return None;
            }
            let mut peer = GUITHREADINFO {
                cbSize: size_of::<GUITHREADINFO>() as u32,
                ..Default::default()
            };
            GetGUIThreadInfo(editor_tid, &mut peer).ok()?;
            if peer.hwndActive != root
                || peer.hwndFocus != editor
                || peer.flags.0 & !1 != 0
                || !peer.hwndCapture.0.is_null()
                || !peer.hwndMenuOwner.0.is_null()
                || !peer.hwndMoveSize.0.is_null()
            {
                return None;
            }
            visible_editor(root, editor)?;
            (GetForegroundWindow() == root).then_some(editor)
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

    use windows::Win32::UI::Controls::RichEdit::{ITextDocument, ITextRange};
    use windows::core::{BSTR, IUnknown, Interface};
    pub(super) struct Target {
        process: Pin,
        root: HWND,
        pid: u32,
        editor: HWND,
        element: IUIAutomationElement,
        document: ITextDocument,
        range: ITextRange,
        pos: i32,
        text: BSTR,
    }
    fn class(hwnd: HWND) -> Option<String> {
        let mut buf = [0u16; 64];
        let len = unsafe { GetClassNameW(hwnd, &mut buf) };
        if len <= 0 || len >= 63 {
            return None;
        }
        String::from_utf16(&buf[..len as usize]).ok()
    }
    pub(super) fn check(ui: &IUIAutomation, req: &Request, text: &str) -> Option<Target> {
        unsafe {
            let process = authenticate(req)?;
            let root = HWND(req.handle()? as *mut _);
            let editor = foreground(root, req.pid, &process)?;
            let element = ui.GetFocusedElement().ok()?;
            if element.CurrentProcessId().ok()? as u32 != req.pid
                || element.CurrentNativeWindowHandle().ok()? != editor
                || element.CurrentControlType().ok()? != UIA_DocumentControlTypeId
                || exact_bool(&element, UIA_IsPasswordPropertyId)?
                || !exact_bool(&element, UIA_IsEnabledPropertyId)?
                || element.CurrentIsOffscreen().ok()?.as_bool()
                || !exact_bool(&element, UIA_HasKeyboardFocusPropertyId)?
            {
                return None;
            }
            let mut raw = std::ptr::null_mut();
            AccessibleObjectFromWindow(
                editor,
                OBJID_NATIVEOM.0 as u32,
                &ITextDocument::IID,
                &mut raw,
            )
            .ok()?;
            if raw.is_null() {
                return None;
            }
            let document = ITextDocument::from_raw(raw);
            let sel = document.GetSelection().ok()?;
            let pos = sel.GetStart().ok()?;
            if pos < 0 || sel.GetEnd().ok()? != pos {
                return None;
            }
            let range = document.Range(pos, pos).ok()?;
            if range.GetStart().ok()? != pos
                || range.GetEnd().ok()? != pos
                || foreground(root, req.pid, &process)? != editor
            {
                return None;
            }
            Some(Target {
                process,
                root,
                pid: req.pid,
                editor,
                element,
                document,
                range,
                pos,
                text: BSTR::from(text),
            })
        }
    }
    #[test]
    fn valid_editor_must_be_bounded_and_nonempty() {
        let root = RECT {
            left: -400,
            top: -10,
            right: 400,
            bottom: 500,
        };
        let child = RECT {
            left: -380,
            top: 20,
            right: 375,
            bottom: 490,
        };
        assert!(contained(root, child));
        assert!(!contained(
            root,
            RECT {
                right: 410,
                ..child
            }
        ));
        assert!(!contained(
            root,
            RECT {
                left: -401,
                ..child
            }
        ));
        assert!(!contained(
            root,
            RECT {
                bottom: 20,
                ..child
            }
        ));
    }
    pub(super) fn invoke(ui: &IUIAutomation, first: Target, last: Target) -> State {
        unsafe {
            let stable = (|| -> Option<bool> {
                let sel = first.document.GetSelection().ok()?;
                Some(
                    first.editor == last.editor
                        && first.pos == last.pos
                        && first.document.cast::<IUnknown>().ok()?
                            == last.document.cast::<IUnknown>().ok()?
                        && ui
                            .CompareElements(&first.element, &last.element)
                            .ok()?
                            .as_bool()
                        && sel.GetStart().ok()? == first.pos
                        && sel.GetEnd().ok()? == first.pos
                        && first.range.GetStart().ok()? == first.pos
                        && first.range.GetEnd().ok()? == first.pos
                        && foreground(first.root, first.pid, &first.process)? == first.editor,
                )
            })();
            if stable != Some(true) {
                return State::RejectedNotDelivered;
            }
            // Never redirect through the live selection, keyboard, or clipboard.
            let result = if first.text.is_empty() {
                first.element.SetFocus()
            } else {
                first.range.SetText(&first.text)
            };
            if result.is_ok() {
                State::Delivered
            } else {
                State::Unknown
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn run(extra: &str, grant: &str) -> (String, usize) {
        let input =
            format!(r#"{{"hwnd":"1","pid":2,"windowsSessionId":1,"processStartTime":3,{extra}}}"#);
        let wire = format!("{input}\n{grant}\n");
        let mut count = 0;
        let mut out = Vec::new();
        serve(
            wire.as_bytes(),
            &mut out,
            |_, _| Some(()),
            |_, _| {
                count += 1;
                State::Unknown
            },
        );
        (String::from_utf8(out).unwrap(), count)
    }
    #[test]
    fn strict_actions() {
        for invalid in [
            r#""kind":"focus-editor","text":null"#,
            r#""kind":"type","text":"abc\n""#,
            r#""kind":"type","text":"""#,
            r#""kind":"save""#,
            r#""kind":"type","text":"ok","file":"x""#,
        ] {
            assert_eq!(run(invalid, "invoke").1, 0);
        }
        assert_eq!(
            run(
                &format!(r#""kind":"type","text":"{}""#, "a".repeat(257)),
                "invoke"
            )
            .1,
            0
        );
    }
    #[test]
    fn one_shot() {
        let valid = r#""kind":"type","text":"hello""#;
        assert_eq!(run(valid, "cancel").1, 0);
        let (out, count) = run(valid, "invoke\ninvoke");
        assert_eq!(count, 1);
        assert!(!out.contains("hello"));
        assert!(out.contains("unknown"));
        assert_eq!(run(r#""kind":"focus-editor""#, "invoke").1, 1);
    }
}

//! Bounded, background-only ValuePattern access to an explicitly selected native document.
use super::{
    Maybe, RELEASE_FAILED, SENT, Target, alive, check, dangerous, interactive_desktop, window,
    window_details,
};
use std::{ffi::c_void, mem::ManuallyDrop, sync::atomic::Ordering};
use windows::{
    Win32::{
        Foundation::{HWND, LPARAM, WPARAM},
        System::{
            Com::{
                CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx,
                CoUninitialize, SAFEARRAY,
            },
            Ole::{
                SafeArrayDestroy, SafeArrayGetDim, SafeArrayGetElement, SafeArrayGetElemsize,
                SafeArrayGetLBound, SafeArrayGetUBound, SafeArrayGetVartype,
            },
            Variant::{
                VARIANT, VARIANT_0, VARIANT_0_0, VARIANT_0_0_0, VT_BOOL, VT_I4, VariantClear,
            },
        },
        UI::{
            Accessibility::{
                CUIAutomation8, IUIAutomation, IUIAutomation2, IUIAutomationElement,
                IUIAutomationValuePattern, TreeScope_Descendants, UIA_ControlTypePropertyId,
                UIA_DocumentControlTypeId, UIA_IsPasswordPropertyId, UIA_ValuePatternId,
            },
            Input::KeyboardAndMouse::{EnableWindow, IsWindowEnabled},
            WindowsAndMessaging::{
                EnumChildWindows, GA_ROOT, GetAncestor, GetClassNameW, GetForegroundWindow,
                GetParent, GetWindowThreadProcessId, IsWindow, IsWindowVisible, SMTO_ABORTIFHUNG,
                SMTO_BLOCK, SendMessageTimeoutW, WM_GETTEXTLENGTH, WM_SETTEXT,
            },
        },
    },
    core::{BOOL, Interface},
};

struct Com;
impl Com {
    fn init() -> Maybe<Self> {
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }
            .ok()
            .map_err(|_| ())?;
        Ok(Self)
    }
}
impl Drop for Com {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

struct Variant(VARIANT);
impl Variant {
    fn document_role() -> Self {
        Self(VARIANT {
            Anonymous: VARIANT_0 {
                Anonymous: ManuallyDrop::new(VARIANT_0_0 {
                    vt: VT_I4,
                    wReserved1: 0,
                    wReserved2: 0,
                    wReserved3: 0,
                    Anonymous: VARIANT_0_0_0 {
                        lVal: UIA_DocumentControlTypeId.0,
                    },
                }),
            },
        })
    }
}
impl Drop for Variant {
    fn drop(&mut self) {
        let _ = unsafe { VariantClear(&mut self.0) };
    }
}

struct RuntimeId(*mut SAFEARRAY);
impl Drop for RuntimeId {
    fn drop(&mut self) {
        let _ = unsafe { SafeArrayDestroy(self.0) };
    }
}
fn runtime_id(el: &IUIAutomationElement) -> Maybe<Vec<i32>> {
    unsafe {
        let raw = el.GetRuntimeId().map_err(|_| ())?;
        check(!raw.is_null())?;
        let array = RuntimeId(raw);
        check(
            SafeArrayGetDim(array.0) == 1
                && SafeArrayGetElemsize(array.0) == 4
                && SafeArrayGetVartype(array.0).map_err(|_| ())? == VT_I4,
        )?;
        let lo = SafeArrayGetLBound(array.0, 1).map_err(|_| ())?;
        let hi = SafeArrayGetUBound(array.0, 1).map_err(|_| ())?;
        check(
            hi.checked_sub(lo)
                .is_some_and(|last| (1..=31).contains(&last)),
        )?;
        let mut id = Vec::new();
        for index in lo..=hi {
            let mut value = 0i32;
            SafeArrayGetElement(array.0, &index, (&mut value as *mut i32).cast::<c_void>())
                .map_err(|_| ())?;
            id.push(value);
        }
        Ok(id)
    }
}

fn window_matches(expected: &Target, actual: &Target) -> bool {
    expected.hwnd == actual.hwnd
        && expected.pid == actual.pid
        && expected.process_start == actual.process_start
        && expected.app == actual.app
        && expected.window_class == actual.window_class
}
fn selected_window(target: &Target) -> Maybe<HWND> {
    interactive_desktop()?;
    let hwnd = HWND(target.hwnd as *mut c_void);
    let actual = window(hwnd).ok_or(())?;
    check(window_matches(target, &actual))?;
    let app = actual.app.to_ascii_lowercase();
    let class = actual.window_class.to_ascii_lowercase();
    check(
        !app.contains("firefly")
            && !matches!(
                app.as_str(),
                "electron.exe"
                    | "cmd.exe"
                    | "powershell.exe"
                    | "pwsh.exe"
                    | "conhost.exe"
                    | "wsl.exe"
                    | "bash.exe"
                    | "mintty.exe"
                    | "regedit.exe"
                    | "taskmgr.exe"
                    | "mmc.exe"
                    | "consent.exe"
                    | "credentialui.exe"
                    | "explorer.exe"
                    | "systemsettings.exe"
                    | "control.exe"
                    | "wt.exe"
                    | "windowsterminal.exe"
                    | "msiexec.exe"
                    | "logonui.exe"
                    | "runas.exe"
                    | "code.exe"
            )
            && !class.starts_with("chrome_widgetwin_")
            && !class.starts_with("mozillawindowclass")
            && !matches!(
                class.as_str(),
                "#32770" | "consolewindowclass" | "cascadia_hosting_window_class"
            ),
    )?;
    Ok(hwnd)
}

fn find_editor(automation: &IUIAutomation, target: &Target) -> Maybe<IUIAutomationElement> {
    let hwnd = selected_window(target)?;
    unsafe {
        let root = automation.ElementFromHandle(hwnd).map_err(|_| ())?;
        check(root.CurrentProcessId().map_err(|_| ())? == target.pid as i32)?;
        let filter = automation
            .CreatePropertyCondition(UIA_ControlTypePropertyId, &Variant::document_role().0)
            .map_err(|_| ())?;
        let items = root
            .FindAll(TreeScope_Descendants, &filter)
            .map_err(|_| ())?;
        check(items.Length().map_err(|_| ())? == 1)?;
        let el = items.GetElement(0).map_err(|_| ())?;
        check(
            el.CurrentProcessId().map_err(|_| ())? == target.pid as i32
                && el.CurrentControlType().map_err(|_| ())? == UIA_DocumentControlTypeId
                && !el.CurrentIsOffscreen().map_err(|_| ())?.as_bool(),
        )?;
        let child = el.CurrentNativeWindowHandle().map_err(|_| ())?;
        check(child.0.is_null() || GetAncestor(child, GA_ROOT) == hwnd)?;
        let password = Variant(
            el.GetCurrentPropertyValueEx(UIA_IsPasswordPropertyId, true)
                .map_err(|_| ())?,
        );
        check(
            password.0.Anonymous.Anonymous.vt == VT_BOOL
                && !password.0.Anonymous.Anonymous.Anonymous.boolVal.as_bool(),
        )?;
        // Refuse even a ValuePattern if the native control advertises a sensitive name.
        check(
            !dangerous(&el.CurrentName().map_err(|_| ())?.to_string())
                && !dangerous(&el.CurrentAutomationId().map_err(|_| ())?.to_string()),
        )?;
        Ok(el)
    }
}

fn writable_empty(el: &IUIAutomationElement) -> Maybe<IUIAutomationValuePattern> {
    unsafe {
        check(el.CurrentIsEnabled().map_err(|_| ())?.as_bool())?;
        let vp: IUIAutomationValuePattern =
            el.GetCurrentPatternAs(UIA_ValuePatternId).map_err(|_| ())?;
        check(
            !vp.CurrentIsReadOnly().map_err(|_| ())?.as_bool()
                && vp.CurrentValue().map_err(|_| ())?.is_empty(),
        )?;
        Ok(vp)
    }
}

fn bounded_automation() -> Maybe<IUIAutomation> {
    unsafe {
        let automation: IUIAutomation2 =
            CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER).map_err(|_| ())?;
        automation.SetConnectionTimeout(500).map_err(|_| ())?;
        automation.SetTransactionTimeout(800).map_err(|_| ())?;
        automation.cast().map_err(|_| ())
    }
}

fn is_supported_text_class(class: &str) -> bool {
    ["richeditd2dpt", "richedit50w", "richedit20w", "edit"]
        .iter()
        .any(|allowed| class.eq_ignore_ascii_case(allowed))
}

fn encode_wm_settext_utf16(text: &str) -> Maybe<Vec<u16>> {
    check(allowed_text(text))?;
    let mut wide: Vec<u16> = text.encode_utf16().collect();
    check(!wide.contains(&0))?;
    wide.push(0);
    Ok(wide)
}

fn window_class_name(hwnd: HWND) -> Maybe<String> {
    let mut buf = [0u16; 256];
    let len = unsafe { GetClassNameW(hwnd, &mut buf) };
    check(len > 0)?;
    String::from_utf16(&buf[..len as usize]).map_err(|_| ())
}

fn is_verified_text_child(root: HWND, child: HWND, target_pid: u32) -> bool {
    if child.0.is_null() {
        return false;
    }
    unsafe {
        if !IsWindow(Some(child)).as_bool()
            || !IsWindowVisible(child).as_bool()
            || GetAncestor(child, GA_ROOT) != root
        {
            return false;
        }
        let mut child_pid = 0;
        GetWindowThreadProcessId(child, Some(&mut child_pid));
        if child_pid != target_pid {
            return false;
        }
    }
    window_class_name(child).is_ok_and(|class| is_supported_text_class(&class))
}

struct ChildTextSearch {
    root: HWND,
    target_pid: u32,
    matches: Vec<HWND>,
}

unsafe extern "system" fn collect_text_child(child: HWND, lparam: LPARAM) -> BOOL {
    let search = unsafe { &mut *(lparam.0 as *mut ChildTextSearch) };
    if is_verified_text_child(search.root, child, search.target_pid) {
        let parent = unsafe { GetParent(child).unwrap_or_default() };
        if !parent.0.is_null() && unsafe { IsWindowVisible(parent).as_bool() } {
            search.matches.push(child);
        }
    }
    BOOL(1)
}

fn editor_identity_matches(
    compare_same: bool,
    child_is_document: bool,
    el_runtime_id: &[i32],
    child_runtime_id: Option<&[i32]>,
) -> bool {
    compare_same
        || (child_is_document
            && !el_runtime_id.is_empty()
            && child_runtime_id.is_some_and(|cid| cid == el_runtime_id))
}

fn verify_child_bound_to_editor(
    automation: &IUIAutomation,
    el: &IUIAutomationElement,
    child: HWND,
    target_pid: u32,
) -> bool {
    unsafe {
        let Ok(child_el) = automation.ElementFromHandle(child) else {
            return false;
        };
        if child_el.CurrentProcessId().ok() != Some(target_pid as i32) {
            return false;
        }
        let compare_same = automation
            .CompareElements(el, &child_el)
            .is_ok_and(|same| same.as_bool());
        if compare_same {
            return true;
        }
        let child_is_document = child_el.CurrentControlType().ok() == Some(UIA_DocumentControlTypeId);
        let Ok(el_rid) = runtime_id(el) else {
            return false;
        };
        let child_rid = runtime_id(&child_el).ok();
        editor_identity_matches(compare_same, child_is_document, &el_rid, child_rid.as_deref())
    }
}

fn resolve_direct_text_hwnd(
    automation: &IUIAutomation,
    root: HWND,
    el: &IUIAutomationElement,
    target: &Target,
) -> Maybe<HWND> {
    let candidate = unsafe { el.CurrentNativeWindowHandle() }.ok();
    let text_hwnd = if let Some(h) = candidate.filter(|h| is_verified_text_child(root, *h, target.pid))
    {
        h
    } else {
        let mut search = ChildTextSearch {
            root,
            target_pid: target.pid,
            matches: Vec::new(),
        };
        unsafe {
            let _ = EnumChildWindows(
                Some(root),
                Some(collect_text_child),
                LPARAM((&mut search as *mut ChildTextSearch) as isize),
            );
        }
        check(search.matches.len() == 1)?;
        let child = search.matches[0];
        check(verify_child_bound_to_editor(automation, el, child, target.pid))?;
        child
    };
    let mut len: usize = 0;
    let ok = unsafe {
        SendMessageTimeoutW(
            text_hwnd,
            WM_GETTEXTLENGTH,
            WPARAM(0),
            LPARAM(0),
            SMTO_ABORTIFHUNG | SMTO_BLOCK,
            500,
            Some(&mut len),
        )
    };
    check(ok.0 != 0 && len == 0)?;
    Ok(text_hwnd)
}

pub(super) fn probe(target: &Target) -> Maybe<Vec<i32>> {
    let _com = Com::init()?;
    let automation = bounded_automation()?;
    let hwnd = selected_window(target)?;
    let editor = find_editor(&automation, target)?;
    writable_empty(&editor)?;
    resolve_direct_text_hwnd(&automation, hwnd, &editor, target)?;
    alive()?;
    runtime_id(&editor)
}

fn foreground_conflicts_with_target(
    fg_hwnd: isize,
    fg_pid: u32,
    target_hwnd: isize,
    target_pid: u32,
) -> bool {
    fg_hwnd == 0 || fg_pid == 0 || fg_hwnd == target_hwnd || fg_pid == target_pid
}

fn target_conflicts_with_foreground(hwnd: HWND, target: &Target) -> bool {
    unsafe {
        let fg = GetForegroundWindow();
        let mut fg_pid = 0;
        fg.0.is_null()
            || GetWindowThreadProcessId(fg, Some(&mut fg_pid)) == 0
            || GetForegroundWindow() != fg
            || foreground_conflicts_with_target(fg.0 as isize, fg_pid, hwnd.0 as isize, target.pid)
    }
}

/// Never activate a window. Missing foreground identity blocks the write.
/// An already-foreground window (or any sibling window
/// sharing its PID, such as Win11 multi-window Notepad) is refused so the target
/// process cannot transfer focus within itself; UIA providers capable of raising
/// a background host see it disabled during the write.
struct BackgroundShield<'a> {
    hwnd: HWND,
    target: &'a Target,
}
impl<'a> BackgroundShield<'a> {
    fn arm(hwnd: HWND, target: &'a Target) -> Maybe<Self> {
        unsafe {
            check(!target_conflicts_with_foreground(hwnd, target) && IsWindowEnabled(hwnd).as_bool())?;
            check(selected_window(target)? == hwnd && !target_conflicts_with_foreground(hwnd, target))?;
            let _ = EnableWindow(hwnd, false);
            let shield = Self { hwnd, target };
            check(!IsWindowEnabled(hwnd).as_bool() && !target_conflicts_with_foreground(hwnd, target))?;
            Ok(shield)
        }
    }
}
impl Drop for BackgroundShield<'_> {
    fn drop(&mut self) {
        unsafe {
            if !IsWindow(Some(self.hwnd)).as_bool() {
                return;
            }
            if window_details(self.hwnd, false)
                .is_some_and(|actual| window_matches(self.target, &actual))
            {
                let _ = EnableWindow(self.hwnd, true);
                if IsWindow(Some(self.hwnd)).as_bool() && !IsWindowEnabled(self.hwnd).as_bool() {
                    RELEASE_FAILED.store(true, Ordering::Release);
                }
            } else {
                // Can't prove that restoring the enable state would hit the same window.
                RELEASE_FAILED.store(true, Ordering::Release);
            }
        }
    }
}

fn allowed_text(text: &str) -> bool {
    !text.is_empty()
        && text.encode_utf16().count() <= 1024
        && !text.chars().any(char::is_control)
        && !text.contains(['\u{2028}', '\u{2029}'])
        && !dangerous(text)
}

pub(super) fn insert(target: &Target, admitted_id: &[i32], text: &str) -> Maybe<()> {
    let wide = encode_wm_settext_utf16(text)?;
    check((2..=32).contains(&admitted_id.len()))?;
    let _com = Com::init()?;
    let automation = bounded_automation()?;
    let hwnd = selected_window(target)?;
    let editor = find_editor(&automation, target)?;
    check(runtime_id(&editor)? == admitted_id)?;
    let value = writable_empty(&editor)?;
    let text_hwnd = resolve_direct_text_hwnd(&automation, hwnd, &editor, target)?;
    let shield = BackgroundShield::arm(hwnd, target)?;
    let rebound = find_editor(&automation, target)?;
    check(
        runtime_id(&rebound)? == admitted_id
            && unsafe { automation.CompareElements(&editor, &rebound) }
                .map_err(|_| ())?
                .as_bool(),
    )?;
    let verified_hwnd = resolve_direct_text_hwnd(&automation, hwnd, &rebound, target)?;
    check(verified_hwnd == text_hwnd)?;
    unsafe {
        check(
            value.CurrentValue().map_err(|_| ())?.is_empty()
                && !value.CurrentIsReadOnly().map_err(|_| ())?.as_bool(),
        )?;
        alive()?;
        check(!target_conflicts_with_foreground(hwnd, target))?;
        SENT.store(true, Ordering::Release);
        // Bypass UIA ValuePattern::SetValue because UIAutomationCore invokes
        // SetFocus internally and bypasses ForegroundLockTimeout. WM_SETTEXT
        // updates the verified RichEdit/Edit buffer without activating it.
        let mut result: usize = 0;
        let ok = SendMessageTimeoutW(
            verified_hwnd,
            WM_SETTEXT,
            WPARAM(0),
            LPARAM(wide.as_ptr() as isize),
            SMTO_ABORTIFHUNG | SMTO_BLOCK,
            800,
            Some(&mut result),
        );
        check(ok.0 != 0 && result != 0)?;
    }
    drop(shield);
    check(!RELEASE_FAILED.load(Ordering::Acquire))?;
    check(!target_conflicts_with_foreground(hwnd, target))?;
    let same_editor = find_editor(&automation, target)?;
    check(
        runtime_id(&same_editor)? == admitted_id
            && unsafe { automation.CompareElements(&editor, &same_editor) }
                .map_err(|_| ())?
                .as_bool(),
    )?;
    let readback: IUIAutomationValuePattern =
        unsafe { same_editor.GetCurrentPatternAs(UIA_ValuePatternId) }.map_err(|_| ())?;
    check(exact_readback(
        &unsafe { readback.CurrentValue() }.map_err(|_| ())?,
        text,
    ))?;
    alive()
}

fn exact_readback(value: &[u16], requested: &str) -> bool {
    value.iter().copied().eq(requested.encode_utf16())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn input_accepts_plain_text_but_not_command_or_approval_sequences() {
        assert!(allowed_text("编辑完成"));
        for invalid in ["", "line\n", "提权", "confirm", "a\u{2028}b"] {
            assert!(!allowed_text(invalid), "{invalid}");
        }
        assert!(!allowed_text(&"x".repeat(1025)));
    }

    #[test]
    fn readback_is_exact_utf16_not_a_substring_or_normalized_value() {
        assert!(exact_readback(
            &"就绪🚀".encode_utf16().collect::<Vec<_>>(),
            "就绪🚀"
        ));
        for invalid in [
            "就绪",
            "就绪🚀
",
            "旧值就绪🚀",
            "就绪🚀 ",
        ] {
            assert!(!exact_readback(
                &invalid.encode_utf16().collect::<Vec<_>>(),
                "就绪🚀"
            ));
        }
    }

    #[test]
    fn hwnd_reuse_and_process_recreation_are_not_editor_identity() {
        let selected = Target {
            pid: 47,
            hwnd: 88,
            process_start: "700".into(),
            title: "Draft".into(),
            app: "Editor.exe".into(),
            window_class: "NativeDocument".into(),
        };
        let mut observed = selected.clone();
        observed.title = "Edited".into();
        assert!(window_matches(&selected, &observed));
        observed.process_start = "999".into();
        assert!(!window_matches(&selected, &observed));
        observed = selected.clone();
        observed.hwnd = 89;
        assert!(!window_matches(&selected, &observed));
    }

    #[test]
    fn same_process_sibling_window_in_foreground_is_refused() {
        assert!(foreground_conflicts_with_target(199174, 20016, 199174, 20016));
        assert!(foreground_conflicts_with_target(5113070, 20016, 199174, 20016));
        assert!(!foreground_conflicts_with_target(461218, 24764, 199174, 20016));
    }

    #[test]
    fn missing_foreground_identity_blocks_background_write() {
        assert!(foreground_conflicts_with_target(0, 0, 199174, 20016));
        assert!(foreground_conflicts_with_target(461218, 0, 199174, 20016));
    }

    #[test]
    fn supported_text_classes_are_narrow() {
        for ok in ["RichEditD2DPT", "richeditd2dpt", "RICHEDIT50W", "RichEdit20W", "Edit"] {
            assert!(is_supported_text_class(ok), "{ok}");
        }
        for bad in ["Chrome_WidgetWin_1", "NotepadTextBox", "InputSiteWindowClass", ""] {
            assert!(!is_supported_text_class(bad), "{bad}");
        }
    }

    #[test]
    fn wm_settext_utf16_encodes_nul_terminated_without_interior_nul() {
        let encoded = encode_wm_settext_utf16("床前明月光").expect("valid utf16");
        assert_eq!(encoded.last(), Some(&0));
        assert!(!encoded[..encoded.len() - 1].contains(&0));
        assert!(encode_wm_settext_utf16("a\0b").is_err());
        assert!(encode_wm_settext_utf16("line\n").is_err());
    }

    #[test]
    fn editor_identity_binding_rejects_unrelated_edit_controls() {
        let doc_rid = [42, 1001];
        let search_box_rid = [42, 2002];
        assert!(editor_identity_matches(true, false, &doc_rid, None));
        assert!(editor_identity_matches(false, true, &doc_rid, Some(&doc_rid)));
        assert!(!editor_identity_matches(false, false, &doc_rid, Some(&doc_rid)));
        assert!(!editor_identity_matches(false, true, &doc_rid, Some(&search_box_rid)));
        assert!(!editor_identity_matches(false, false, &doc_rid, Some(&search_box_rid)));
        assert!(!editor_identity_matches(false, true, &doc_rid, None));
    }
}

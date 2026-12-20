//! Bounded, background-only ValuePattern access to an explicitly selected native document.
use super::{
    Maybe, RELEASE_FAILED, SENT, Target, alive, check, dangerous, interactive_desktop, window,
    window_details,
};
use std::{ffi::c_void, mem::ManuallyDrop, sync::atomic::Ordering};
use windows::{
    Win32::{
        Foundation::HWND,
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
            WindowsAndMessaging::{GA_ROOT, GetAncestor, GetForegroundWindow, IsWindow},
        },
    },
    core::{BSTR, Interface},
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

pub(super) fn probe(target: &Target) -> Maybe<Vec<i32>> {
    let _com = Com::init()?;
    let automation = bounded_automation()?;
    let editor = find_editor(&automation, target)?;
    writable_empty(&editor)?;
    alive()?;
    runtime_id(&editor)
}

/// Never activate a window. An already-foreground window is not disabled; UIA
/// providers capable of raising a background host see it disabled during the write.
struct BackgroundShield<'a> {
    hwnd: HWND,
    target: &'a Target,
}
impl<'a> BackgroundShield<'a> {
    fn arm(hwnd: HWND, target: &'a Target) -> Maybe<Self> {
        unsafe {
            check(GetForegroundWindow() != hwnd && IsWindowEnabled(hwnd).as_bool())?;
            check(selected_window(target)? == hwnd && GetForegroundWindow() != hwnd)?;
            let _ = EnableWindow(hwnd, false);
            let shield = Self { hwnd, target };
            check(!IsWindowEnabled(hwnd).as_bool() && GetForegroundWindow() != hwnd)?;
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
    check(allowed_text(text) && (2..=32).contains(&admitted_id.len()))?;
    let _com = Com::init()?;
    let automation = bounded_automation()?;
    let editor = find_editor(&automation, target)?;
    check(runtime_id(&editor)? == admitted_id)?;
    let value = writable_empty(&editor)?;
    let hwnd = selected_window(target)?;
    let shield = BackgroundShield::arm(hwnd, target)?;
    let rebound = find_editor(&automation, target)?;
    check(
        runtime_id(&rebound)? == admitted_id
            && unsafe { automation.CompareElements(&editor, &rebound) }
                .map_err(|_| ())?
                .as_bool(),
    )?;
    unsafe {
        check(
            value.CurrentValue().map_err(|_| ())?.is_empty()
                && !value.CurrentIsReadOnly().map_err(|_| ())?.as_bool(),
        )?;
        alive()?;
        SENT.store(true, Ordering::Release);
        value.SetValue(&BSTR::from(text)).map_err(|_| ())?;
    }
    drop(shield);
    check(!RELEASE_FAILED.load(Ordering::Acquire))?;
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
}

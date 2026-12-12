//! Local synthetic controls only. These negative controls document why neither
//! a selection preflight nor a target HWND is a conditional-insert primitive.
//! No desktop enumeration, foreground activation, user files or live Notepad.
#![cfg(windows)]

use std::ffi::c_void;
type Handle = *mut c_void;
const EM_GETSEL: u32 = 0x00B0;
const EM_SETSEL: u32 = 0x00B1;
const EM_REPLACESEL: u32 = 0x00C2;
const WM_CHAR: u32 = 0x0102;
const WM_GETTEXT: u32 = 0x000D;
const WS_POPUP: u32 = 0x80000000;
const ES_MULTILINE: u32 = 0x0004;
const LOAD_LIBRARY_SEARCH_SYSTEM32: u32 = 0x00000800;

#[link(name = "user32")]
unsafe extern "system" {
    fn CreateWindowExW(
        ex: u32,
        class: *const u16,
        text: *const u16,
        style: u32,
        x: i32,
        y: i32,
        w: i32,
        h: i32,
        parent: Handle,
        menu: Handle,
        instance: Handle,
        data: Handle,
    ) -> Handle;
    fn DestroyWindow(hwnd: Handle) -> i32;
    fn SendMessageW(hwnd: Handle, msg: u32, w: usize, l: isize) -> isize;
}
#[link(name = "kernel32")]
unsafe extern "system" {
    fn LoadLibraryExW(name: *const u16, file: Handle, flags: u32) -> Handle;
    fn FreeLibrary(module: Handle) -> i32;
}
fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}
struct Fixture {
    editor: Handle,
    library: Handle,
}
impl Fixture {
    fn new(class: &str) -> Self {
        let null = std::ptr::null_mut();
        // SAFETY: strings live through the synchronous call. No WS_VISIBLE or focus APIs.
        let library = unsafe {
            LoadLibraryExW(
                wide("Msftedit.dll").as_ptr(),
                null,
                LOAD_LIBRARY_SEARCH_SYSTEM32,
            )
        };
        assert!(!library.is_null(), "system RichEdit unavailable");
        let editor = unsafe {
            CreateWindowExW(
                0,
                wide(class).as_ptr(),
                wide("abcd").as_ptr(),
                WS_POPUP | ES_MULTILINE,
                0,
                0,
                100,
                30,
                null,
                null,
                null,
                null,
            )
        };
        let fixture = Self { editor, library };
        assert!(!editor.is_null(), "cannot create synthetic {class}");
        fixture
    }
    fn message(&self, msg: u32, w: usize, l: isize) -> isize {
        // SAFETY: the sole recipient is this thread's own hidden test control;
        // any pointer argument outlives this synchronous call.
        unsafe { SendMessageW(self.editor, msg, w, l) }
    }
    fn selection(&self) -> (u32, u32) {
        let (mut start, mut end) = (u32::MAX, u32::MAX);
        self.message(
            EM_GETSEL,
            (&raw mut start) as usize,
            (&raw mut end) as isize,
        );
        (start, end)
    }
    fn synthetic_text(&self) -> String {
        let mut buf = [0u16; 32];
        let len = self.message(WM_GETTEXT, buf.len(), buf.as_mut_ptr() as isize);
        String::from_utf16(&buf[..len as usize]).unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        // SAFETY: these handles originate in Self::new, and are never shared.
        unsafe {
            if !self.editor.is_null() {
                DestroyWindow(self.editor);
            }
            FreeLibrary(self.library);
        }
    }
}
fn exercise(class: &str, changed: bool, message: u32) {
    let editor = Fixture::new(class);
    assert_eq!(editor.synthetic_text(), "abcd");
    editor.message(EM_SETSEL, 2, 2);
    assert_eq!(editor.selection(), (2, 2));
    if changed {
        // Deterministic interleaving after the last selection check, before delivery.
        editor.message(EM_SETSEL, 1, 3);
    }
    match message {
        EM_REPLACESEL => {
            editor.message(EM_REPLACESEL, 1, wide("X").as_ptr() as isize);
        }
        WM_CHAR => {
            editor.message(WM_CHAR, b'X' as usize, 1);
        }
        _ => unreachable!(),
    }
    assert_eq!(
        editor.synthetic_text(),
        if changed { "aXd" } else { "abXcd" }
    );
}
#[test]
fn edit_same_hwnd_and_collapsed_preflight_do_not_prevent_replacement() {
    for message in [EM_REPLACESEL, WM_CHAR] {
        for changed in [false, true] {
            exercise("Edit", changed, message);
        }
    }
}
#[test]
fn rich_edit_same_hwnd_and_collapsed_preflight_do_not_prevent_replacement() {
    for message in [EM_REPLACESEL, WM_CHAR] {
        for changed in [false, true] {
            exercise("RICHEDIT50W", changed, message);
        }
    }
}

#[cfg(feature = "cua-notepad")]
#[test]
fn tom_inserts_at_a_private_collapsed_range_without_replacing_changed_selection() {
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Com::{
        COINIT_APARTMENTTHREADED, COINIT_MULTITHREADED, CoInitializeEx, CoUninitialize,
    };
    use windows::Win32::UI::Accessibility::AccessibleObjectFromWindow;
    use windows::Win32::UI::Controls::RichEdit::ITextDocument;
    use windows::Win32::UI::WindowsAndMessaging::*;
    use windows::core::BSTR;
    use windows::core::Interface;

    let model = if std::env::var_os(MARKER).is_some() {
        COINIT_APARTMENTTHREADED
    } else {
        COINIT_MULTITHREADED
    };
    unsafe { CoInitializeEx(None, model).ok().unwrap() };
    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) {
            unsafe { CoUninitialize() }
        }
    }
    let _apartment = Apartment;
    const MARKER: &str = "FIREFLY_OWNED_RICHEDIT_TEST_CHILD";
    if std::env::var_os(MARKER).is_some() {
        let f = Fixture::new("RICHEDIT50W");
        f.message(EM_SETSEL, 2, 2);
        println!("\nowned-editor:{}", f.editor as usize);
        std::io::stdout().flush().unwrap();
        let started = Instant::now();
        loop {
            assert!(started.elapsed() < Duration::from_secs(15));
            let mut msg = MSG::default();
            while unsafe { PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE) }.as_bool() {
                if msg.message == WM_QUIT {
                    return;
                }
                unsafe {
                    DispatchMessageW(&msg);
                }
            }
            std::thread::sleep(Duration::from_millis(1));
        }
    }
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "tom_inserts_at_a_private_collapsed_range_without_replacing_changed_selection",
            "--nocapture",
            "--test-threads=1",
        ])
        .env(MARKER, "1")
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let hwnd = loop {
        let mut line = String::new();
        assert_ne!(stdout.read_line(&mut line).unwrap(), 0);
        if let Some(s) = line.trim().strip_prefix("owned-editor:") {
            break HWND(s.parse::<usize>().unwrap() as Handle);
        }
    };
    let mut pid = 0;
    let tid = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    assert_ne!(tid, 0);
    assert_eq!(pid, child.id());
    let mut raw = std::ptr::null_mut();
    unsafe {
        AccessibleObjectFromWindow(hwnd, OBJID_NATIVEOM.0 as u32, &ITextDocument::IID, &mut raw)
    }
    .unwrap();
    assert!(!raw.is_null());
    let document = unsafe { ITextDocument::from_raw(raw) };
    let mut second = std::ptr::null_mut();
    unsafe {
        AccessibleObjectFromWindow(
            hwnd,
            OBJID_NATIVEOM.0 as u32,
            &ITextDocument::IID,
            &mut second,
        )
    }
    .unwrap();
    assert!(!second.is_null());
    let other = unsafe { ITextDocument::from_raw(second) };
    assert_eq!(
        document.cast::<windows::core::IUnknown>().unwrap(),
        other.cast::<windows::core::IUnknown>().unwrap()
    );
    drop(other);
    let selection = unsafe { document.GetSelection() }.unwrap();
    assert_eq!(unsafe { selection.GetStart() }.unwrap(), 2);
    assert_eq!(unsafe { selection.GetEnd() }.unwrap(), 2);
    let range = unsafe { document.Range(2, 2) }.unwrap();
    assert_eq!(unsafe { range.GetStart() }.unwrap(), 2);
    assert_eq!(unsafe { range.GetEnd() }.unwrap(), 2);
    // The caller can no longer rely on the live selection.
    unsafe {
        SendMessageW(
            hwnd,
            EM_SETSEL,
            Some(windows::Win32::Foundation::WPARAM(1)),
            Some(windows::Win32::Foundation::LPARAM(3)),
        )
    };
    assert_eq!(unsafe { selection.GetStart() }.unwrap(), 1);
    assert_eq!(unsafe { selection.GetEnd() }.unwrap(), 3);
    assert_eq!(unsafe { range.GetStart() }.unwrap(), 2);
    assert_eq!(unsafe { range.GetEnd() }.unwrap(), 2);
    unsafe { range.SetText(&BSTR::from("X")) }.unwrap();
    let mut buf = [0u16; 32];
    let count = unsafe {
        SendMessageW(
            hwnd,
            WM_GETTEXT,
            Some(windows::Win32::Foundation::WPARAM(buf.len())),
            Some(windows::Win32::Foundation::LPARAM(buf.as_mut_ptr() as isize)),
        )
    }
    .0;
    assert_eq!(String::from_utf16(&buf[..count as usize]).unwrap(), "abXcd");
    drop((range, selection, document));
    unsafe {
        PostThreadMessageW(
            tid,
            WM_QUIT,
            windows::Win32::Foundation::WPARAM(0),
            windows::Win32::Foundation::LPARAM(0),
        )
    }
    .unwrap();
    assert!(child.wait().unwrap().success());
}

//! Narrow Windows UWP Calculator frame proof. Neither an executable basename nor a
//! child supplied by a caller can designate the target. Resolve it afresh from the OS.
use serde::{Deserialize, Serialize};
use std::os::windows::io::{FromRawHandle, OwnedHandle};
const PACKAGE: &str = "Microsoft.WindowsCalculator_11.2607.0.0_x64__8wekyb3d8bbwe";

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Identity {
    pub hwnd: String,
    pub pid: u32,
    pub process_start_time: u64,
    pub windows_session_id: u32,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Frame {
    pub host: Identity,
    pub child: Identity,
    pub image: String,
    pub focus: isize,
}

#[repr(C)]
#[derive(Default)]
struct Gui {
    size: u32,
    flags: u32,
    active: isize,
    focus: isize,
    capture: isize,
    menu: isize,
    moving: isize,
    caret: isize,
    rect: [i32; 4],
}
#[link(name = "user32")]
unsafe extern "system" {
    fn GetForegroundWindow() -> isize;
    fn GetWindowThreadProcessId(h: isize, pid: *mut u32) -> u32;
    fn GetClassNameW(h: isize, buf: *mut u16, n: i32) -> i32;
    fn GetAncestor(h: isize, kind: u32) -> isize;
    fn GetLastActivePopup(h: isize) -> isize;
    fn IsWindowVisible(h: isize) -> i32;
    fn IsWindowEnabled(h: isize) -> i32;
    fn IsIconic(h: isize) -> i32;
    fn FindWindowExW(h: isize, after: isize, class: *const u16, title: *const u16) -> isize;
    fn GetGUIThreadInfo(tid: u32, gui: *mut Gui) -> i32;
}
#[repr(C)]
#[derive(Default, Copy, Clone)]
struct FileTime {
    low: u32,
    high: u32,
}
type Handle = *mut std::ffi::c_void;
#[link(name = "kernel32")]
unsafe extern "system" {
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
    fn GetProcessTimes(
        h: Handle,
        a: *mut FileTime,
        b: *mut FileTime,
        c: *mut FileTime,
        d: *mut FileTime,
    ) -> i32;
    fn WaitForSingleObject(h: Handle, timeout: u32) -> u32;
    fn ProcessIdToSessionId(pid: u32, session: *mut u32) -> i32;
    fn QueryFullProcessImageNameW(h: Handle, flags: u32, buf: *mut u16, size: *mut u32) -> i32;
    fn GetSystemDirectoryW(buf: *mut u16, size: u32) -> u32;
    fn GetPackageFullName(h: Handle, size: *mut u32, buf: *mut u16) -> i32;
    fn GetPackagePathByFullName(name: *const u16, size: *mut u32, buf: *mut u16) -> i32;
}

fn session(pid: u32) -> Option<u32> {
    let mut s = 0;
    (unsafe { ProcessIdToSessionId(pid, &mut s) } != 0 && s != 0).then_some(s)
}

fn owner(hwnd: isize) -> Option<(u32, u32)> {
    let mut pid = 0;
    let tid = unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
    (tid != 0 && pid != 0).then_some((pid, tid))
}

fn identify(hwnd: isize, pid: u32, child: bool) -> Option<(Identity, String, OwnedHandle)> {
    unsafe {
        let h = OpenProcess(0x00101000, 0, pid);
        if h.is_null() {
            return None;
        }
        let pin = OwnedHandle::from_raw_handle(h);
        let [mut a, mut b, mut c, mut d] = [FileTime::default(); 4];
        if GetProcessTimes(h, &mut a, &mut b, &mut c, &mut d) == 0 {
            return None;
        }
        let start =
            ((u64::from(a.high) << 32) | u64::from(a.low)).checked_sub(116444736000000000)? / 10;
        let mut buf = vec![0u16; 32768];
        let mut n = buf.len() as u32;
        if QueryFullProcessImageNameW(h, 0, buf.as_mut_ptr(), &mut n) == 0 {
            return None;
        }
        let path = String::from_utf16(buf.get(..n as usize)?).ok()?;
        let mut name = [0u16; 256];
        let mut len = name.len() as u32;
        let package = GetPackageFullName(h, &mut len, name.as_mut_ptr());
        let expected = if child {
            if package != 0
                || !name
                    .get(..len as usize)?
                    .iter()
                    .copied()
                    .eq(PACKAGE.encode_utf16().chain([0]))
            {
                return None;
            }
            n = buf.len() as u32;
            if GetPackagePathByFullName(name.as_ptr(), &mut n, buf.as_mut_ptr()) != 0 {
                return None;
            }
            format!(
                "{}\\CalculatorApp.exe",
                String::from_utf16(buf.get(..n.checked_sub(1)? as usize)?).ok()?
            )
        } else {
            if package != 15700 {
                return None;
            }
            n = GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32);
            if n == 0 || n >= buf.len() as u32 {
                return None;
            }
            format!(
                "{}\\ApplicationFrameHost.exe",
                String::from_utf16(buf.get(..n as usize)?).ok()?
            )
        };
        if !path.eq_ignore_ascii_case(&expected) || start == 0 || WaitForSingleObject(h, 0) != 258 {
            return None;
        }
        Some((
            Identity {
                hwnd: hwnd.to_string(),
                pid,
                process_start_time: start,
                windows_session_id: session(pid)?,
            },
            path,
            pin,
        ))
    }
}

fn unique(first: isize, next: isize) -> Option<isize> {
    (first > 0 && next == 0).then_some(first)
}

fn single_child(root: isize) -> Option<isize> {
    let cls: Vec<_> = "Windows.UI.Core.CoreWindow"
        .encode_utf16()
        .chain([0])
        .collect();
    unsafe {
        let h = FindWindowExW(root, 0, cls.as_ptr(), std::ptr::null());
        if h <= 0 {
            return None;
        }
        unique(h, FindWindowExW(root, h, cls.as_ptr(), std::ptr::null()))
    }
}
fn checked_focus(root: isize, child: isize, tid: u32) -> bool {
    let mut g = Gui {
        size: std::mem::size_of::<Gui>() as u32,
        ..Default::default()
    };
    unsafe {
        GetGUIThreadInfo(tid, &mut g) != 0
            && g.active == root
            && g.focus == child
            && g.flags & !1 == 0
            && g.capture == 0
            && g.menu == 0
            && g.moving == 0
    }
}
pub fn read(root: isize) -> Option<Frame> {
    unsafe {
        let mut cls = [0u16; 64];
        let n = GetClassNameW(root, cls.as_mut_ptr(), 64);
        if root <= 0
            || GetForegroundWindow() != root
            || n <= 0
            || !cls
                .get(..n as usize)?
                .iter()
                .copied()
                .eq("ApplicationFrameWindow".encode_utf16())
        {
            return None;
        }
        let child = single_child(root)?;
        let host_owner = owner(root)?;
        let child_owner = owner(child)?;
        if host_owner.0 == child_owner.0 || host_owner.1 == child_owner.1 {
            return None;
        }
        let (host, _, _host_pin) = identify(root, host_owner.0, false)?;
        let (app, image, _app_pin) = identify(child, child_owner.0, true)?;
        if host.windows_session_id != app.windows_session_id
            || session(std::process::id())? != host.windows_session_id
            || GetAncestor(root, 3) != root
            || GetLastActivePopup(root) != root
            || GetAncestor(child, 2) != root
            || IsWindowVisible(root) == 0
            || IsWindowEnabled(root) == 0
            || IsIconic(root) != 0
            || IsWindowVisible(child) == 0
            || IsWindowEnabled(child) == 0
            || !checked_focus(root, child, host_owner.1)
            || !checked_focus(root, child, child_owner.1)
            || single_child(root)? != child
            || owner(root)? != host_owner
            || owner(child)? != child_owner
            || GetForegroundWindow() != root
        {
            return None;
        }
        Some(Frame {
            host,
            child: app,
            image,
            focus: child,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn refuses_ambiguous_or_absent_child() {
        assert_eq!(unique(11, 12), None);
        assert_eq!(unique(0, 0), None);
        assert_eq!(unique(11, 0), Some(11));
    }
}

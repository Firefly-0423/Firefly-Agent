//! Trusted per-execution helper for the command sandbox (Windows, offline MXC ProcessContainer).
//!
//! One helper process serves exactly one execution. It speaks the line-delimited JSON protocol
//! documented in `src/main/platform/command-sandbox/protocol.ts` on stdin/stdout, loads the MXC
//! native library (`mxc_ffi.dll`, built from the pinned MXC commit) from its own directory, and
//! never writes anything to stdout that is not a protocol frame. Receipts belong to the host.
//!
//! Developer builds are launched only by the probe script; production dispatch does not reach it.
#![cfg_attr(not(windows), allow(dead_code))]

use serde_json::{Value, json};

#[cfg(windows)]
#[path = "../command_acceptance.rs"]
mod acceptance;

const PROTOCOL_VERSION: u64 = 2;
const POLICY_VERSION: u64 = 2;
const SCRATCH_PARENT: &str = ".firefly-sandbox-tmp";
const MAX_FRAME_BYTES: usize = 256 * 1024;
/// Largest payload per output frame; keeps every frame far below the host's frame limit.
const OUTPUT_CHUNK_BYTES: usize = 16 * 1024;
/// Per stream cap on what the helper forwards; the rest is drained and dropped.
const MAX_OUTPUT_BYTES_PER_STREAM: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
struct Refusal {
    code: &'static str,
    message: String,
}

fn refuse<T>(code: &'static str, message: impl Into<String>) -> Result<T, Refusal> {
    Err(Refusal { code, message: message.into() })
}

/// Drive-letter absolute path in its canonical backslash form; no UNC, device, `..` or ADS forms.
fn is_plain_windows_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    if bytes.len() < 3 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' || bytes[2] != b'\\' {
        return false;
    }
    if path.contains('\0') || path.contains('/') {
        return false;
    }
    !path[3..].split('\\').any(|segment| {
        segment == ".." || segment == "." || segment.contains([':', '<', '>', '"', '|', '?', '*'])
    })
}

fn path_key(path: &str) -> String {
    path.trim_end_matches('\\').to_ascii_lowercase()
}

fn path_within(parent: &str, child: &str) -> bool {
    let (parent, child) = (path_key(parent), path_key(child));
    child == parent || child.starts_with(&format!("{parent}\\"))
}

/// Command-line quoting that `CommandLineToArgvW` / the MSVC runtime reverses.
fn quote_windows_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.contains([' ', '\t', '\n', '\x0b', '"']) {
        return arg.to_owned();
    }
    let mut out = String::from("\"");
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        match ch {
            '\\' => backslashes += 1,
            '"' => {
                out.push_str(&"\\".repeat(backslashes * 2 + 1));
                out.push('"');
                backslashes = 0;
            }
            _ => {
                out.push_str(&"\\".repeat(backslashes));
                backslashes = 0;
                out.push(ch);
            }
        }
    }
    out.push_str(&"\\".repeat(backslashes * 2));
    out.push('"');
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InterpreterKind {
    Cmd,
    PowerShell7,
    PowerShell5,
}

impl InterpreterKind {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "cmd" => Some(Self::Cmd),
            "powershell7" => Some(Self::PowerShell7),
            "powershell5" => Some(Self::PowerShell5),
            _ => None,
        }
    }
    fn file_name(self) -> &'static str {
        match self {
            Self::Cmd => "cmd.exe",
            Self::PowerShell7 => "pwsh.exe",
            Self::PowerShell5 => "powershell.exe",
        }
    }
}

impl InterpreterKind {
    /// PowerShell loads the GUI subsystem at start-up (user32 through .NET), so with MXC's default of no GUI system
    /// calls it dies with STATUS_DLL_INIT_FAILED (0xC0000142). cmd.exe does not need it and keeps the default.
    fn needs_win32k(self) -> bool {
        !matches!(self, Self::Cmd)
    }
}

/// GUI system calls on, everything that reaches outside the container off: no clipboard, no input injection, and
/// (by MXC default) USER handles and atoms isolated to the job. It grants no file or network access.
fn ui_policy_for_win32k_interpreters() -> Value {
    json!({ "disable": false, "clipboard": "none", "injection": false })
}

/// Everything the MXC request needs, already validated against the run frame.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PreparedRun {
    kind: InterpreterKind,
    execution_id: String,
    workspace: String,
    root_identity: Option<(String, String)>,
    scratch_dir: String,
    cwd: String,
    command_line: String,
    read_only: Vec<String>,
    read_write: Vec<String>,
}

fn string_list(value: &Value, field: &str) -> Result<Vec<String>, Refusal> {
    let Some(items) = value.get(field).and_then(Value::as_array) else {
        return refuse("invalid-request", format!("policy.{field} must be an array"));
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        match item.as_str() {
            Some(text) if is_plain_windows_path(text) => out.push(text.to_owned()),
            _ => return refuse("invalid-request", format!("policy.{field} holds a path that is not a plain drive path")),
        }
    }
    Ok(out)
}

/// Re-validates the host's run frame. The host already derived the policy; the helper refuses
/// anything that is not exactly the strict, offline, no-fallback shape it was built for.
fn prepare_run(frame: &Value) -> Result<PreparedRun, Refusal> {
    let execution_id = frame.get("executionId").and_then(Value::as_str).unwrap_or_default();
    if execution_id.is_empty()
        || execution_id.len() > 64
        || !execution_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return refuse("invalid-request", "executionId is not a plain identifier");
    }
    let Some(policy) = frame.get("policy") else {
        return refuse("invalid-request", "policy is missing");
    };
    if policy.get("version").and_then(Value::as_u64) != Some(POLICY_VERSION) {
        return refuse("policy-version-unsupported", "unsupported policy version");
    }
    if policy.get("lane").and_then(Value::as_str) != Some("strict")
        || policy.get("fallback").and_then(Value::as_str) != Some("never")
        || policy.pointer("/network/mode").and_then(Value::as_str) != Some("deny-all")
        || policy.get("executionId").and_then(Value::as_str) != Some(execution_id)
    {
        return refuse("invalid-request", "policy is not a strict offline policy for this execution");
    }
    let mut read_only = string_list(policy, "readOnlyPaths")?;
    let read_write = string_list(policy, "readWritePaths")?;
    if read_write.is_empty() {
        return refuse("invalid-request", "policy has no writable path");
    }
    let workspace_root = policy.pointer("/workspace/root").and_then(Value::as_str).unwrap_or_default();
    if !is_plain_windows_path(workspace_root) {
        return refuse("invalid-request", "workspace root is not a plain drive path");
    }
    let root_identity = if policy.get("profile").and_then(Value::as_str) == Some("unattended-workspace") {
        let ids = ["deviceId", "fileId"].map(|key| policy["workspace"]["identity"][key].as_str().unwrap_or_default());
        if ids.iter().any(|id| id.len() != 32 || !id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))) { return refuse("invalid-request", "grant root identity missing or malformed"); }
        Some((ids[0].to_owned(), ids[1].to_owned()))
    } else { None };
    let workspace_granted_rw = read_write.iter().any(|rw| path_key(rw) == path_key(workspace_root));
    match policy.pointer("/workspace/access").and_then(Value::as_str) {
        // Read-write: the root is granted writable; it must not also be listed read-only.
        Some("read-write") if workspace_granted_rw => {}
        // Read-only: the root becomes a read-only grant and is never writable (scratch below it is).
        Some("read-only") if !workspace_granted_rw => {
            if !read_only.iter().any(|ro| path_key(ro) == path_key(workspace_root)) {
                read_only.push(workspace_root.to_owned());
            }
        }
        _ => return refuse("invalid-request", "workspace access does not match the writable paths"),
    }
    if read_only.iter().any(|ro| read_write.iter().any(|rw| path_key(ro) == path_key(rw))) {
        return refuse("invalid-request", "a path is listed both read-only and read-write");
    }
    let workspace = workspace_root;
    let cwd = policy.get("cwd").and_then(Value::as_str).unwrap_or(workspace);
    let scratch = policy.get("scratchDir").and_then(Value::as_str).unwrap_or_default();
    if !path_within(workspace, cwd) { return refuse("cwd-outside-workspace", "cwd outside grant root"); }
    if ![workspace, cwd, scratch].iter().all(|p| is_plain_windows_path(p)) {
        return refuse("invalid-request", "workspace, cwd or scratch directory is not acceptable");
    }
    #[cfg(windows)]
    let expected_scratch = firefly_screenshot::command_scratch::ScratchDir::path(workspace, SCRATCH_PARENT, execution_id);
    #[cfg(not(windows))]
    let expected_scratch = format!("{}\\{SCRATCH_PARENT}\\{execution_id}", workspace.trim_end_matches('\\'));
    if path_key(scratch) != path_key(&expected_scratch) || !read_write.iter().any(|rw| path_key(rw) == path_key(scratch)) {
        return refuse("invalid-request", "scratch directory is not the per-execution directory granted read-write");
    }
    if frame.pointer("/interpreter/kind") != policy.pointer("/interpreter/kind")
        || frame.pointer("/interpreter/executable") != policy.pointer("/interpreter/executable")
    {
        return refuse("invalid-request", "interpreter differs from the policy");
    }
    let kind = policy.pointer("/interpreter/kind").and_then(Value::as_str).and_then(InterpreterKind::parse);
    let executable = policy.pointer("/interpreter/executable").and_then(Value::as_str).unwrap_or_default();
    let Some(kind) = kind else {
        return refuse("invalid-request", "interpreter kind is not supported by the restricted lane");
    };
    if !is_plain_windows_path(executable)
        || !executable.rsplit('\\').next().is_some_and(|name| name.eq_ignore_ascii_case(kind.file_name()))
    {
        return refuse("invalid-request", "interpreter executable does not match its kind");
    }
    let args: Vec<&str> = match frame.get("argv").and_then(Value::as_array) {
        Some(items) => {
            let collected: Vec<&str> = items.iter().filter_map(Value::as_str).collect();
            if collected.len() != items.len() || collected.iter().any(|a| a.contains('\0')) {
                return refuse("invalid-request", "argv must be strings without NUL");
            }
            collected
        }
        None => return refuse("invalid-request", "argv must be an array"),
    };
    let command_line = match kind {
        InterpreterKind::Cmd => {
            // cmd.exe does not use argv quoting: it receives the raw text after /c.
            if args.len() != 4 || args[..3] != ["/d", "/s", "/c"] {
                return refuse("invalid-request", "cmd argv must be exactly /d /s /c <line>");
            }
            format!("\"{executable}\" /d /s /c \"{}\"", args[3])
        }
        _ => {
            if args.is_empty() {
                return refuse("invalid-request", "argv must not be empty");
            }
            let mut line = quote_windows_arg(executable);
            for arg in &args {
                line.push(' ');
                line.push_str(&quote_windows_arg(arg));
            }
            line
        }
    };
    Ok(PreparedRun {
        kind,
        execution_id: execution_id.to_owned(),
        workspace: workspace.to_owned(),
        root_identity,
        scratch_dir: scratch.to_owned(),
        cwd: cwd.to_owned(),
        command_line,
        read_only,
        read_write,
    })
}

/// MXC exact-contract request, schema 1.0.0: per-exec ProcessContainer, offline, no proxy.
fn mxc_request(run: &PreparedRun, container_id: &str) -> Value {
    let mut request = json!({
        "version": "1.0.0",
        "containerId": container_id,
        "containment": "processcontainer",
        "lifecycle": { "destroyOnExit": true, "preservePolicy": false },
        "process": {
            "commandLine": run.command_line,
            "timeout": 0,
            "cwd": run.cwd,
            "env": [format!("TEMP={}", run.scratch_dir), format!("TMP={}", run.scratch_dir)],
            "inheritDefaultEnv": true
        },
        "filesystem": {
            "readwritePaths": run.read_write,
            "readonlyPaths": run.read_only,
            "deniedPaths": []
        },
        "network": {
            "egress": { "default": "deny" },
            "ingress": { "default": "deny", "hostLoopback": "deny" }
        },
        "processContainer": { "leastPrivilege": false, "capabilities": [] }
    });
    if run.kind.needs_win32k() {
        request["ui"] = ui_policy_for_win32k_interpreters();
    }
    request
}

/// The probe request carries the offline posture only; it never names a workspace.
fn probe_request() -> Value {
    json!({
        "version": "1.0.0",
        "containerId": "00000000000000000000000000000000",
        "containment": "processcontainer",
        "lifecycle": { "destroyOnExit": true, "preservePolicy": false },
        "process": { "commandLine": "cmd.exe", "timeout": 0 },
        "filesystem": { "readwritePaths": [], "readonlyPaths": [], "deniedPaths": [] },
        "network": {
            "egress": { "default": "deny" },
            "ingress": { "default": "deny", "hostLoopback": "deny" }
        },
        "processContainer": { "leastPrivilege": false, "capabilities": [] }
    })
}

/// Probe contract: native BaseContainer, no DACL augmentation, no probe error.
fn probe_is_acceptable(probe: &Value) -> bool {
    probe.get("error").is_none()
        && probe.get("tier").and_then(Value::as_str) == Some("base-container")
        && probe.get("needsDaclAugmentation").and_then(Value::as_bool) == Some(false)
        && probe.pointer("/probes/baseContainerApiPresent").and_then(Value::as_bool) == Some(true)
}

/// Standard base64 with padding. Output is forwarded as raw bytes: the host decodes each stream, because the
/// workload may print in a non-UTF-8 code page (for example CP936) and replacing bytes here would be irreversible.
fn base64_encode(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = chunk.get(1).copied().map_or(0, u32::from);
        let b2 = chunk.get(2).copied().map_or(0, u32::from);
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(ALPHABET[(n >> 18) as usize & 63] as char);
        out.push(ALPHABET[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { ALPHABET[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { ALPHABET[n as usize & 63] as char } else { '=' });
    }
    out
}

/// One step of an output reader: MXC reports end-of-stream as a successful zero-byte read and an I/O error as a
/// non-zero status. A failure after the host closed the streams on purpose is that cut-off, not lost output.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReadStep {
    Data,
    End,
    Failed,
}

fn classify_read(status: i32, read: usize, cut_off: bool) -> ReadStep {
    match (status, read) {
        (0, 0) => ReadStep::End,
        (0, _) => ReadStep::Data,
        _ if cut_off => ReadStep::End,
        _ => ReadStep::Failed,
    }
}

/// Per-stream forwarding budget. Bytes past the cap are dropped; the first drop is reported
/// exactly once so the host can mark the output as truncated.
struct OutputCap {
    limit: usize,
    forwarded: usize,
    reported: bool,
}

impl OutputCap {
    fn new(limit: usize) -> Self {
        Self { limit, forwarded: 0, reported: false }
    }
    /// Returns how many of `read` bytes to forward and whether this call must signal truncation.
    fn admit(&mut self, read: usize) -> (usize, bool) {
        let take = read.min(self.limit.saturating_sub(self.forwarded));
        self.forwarded += take;
        let signal = take < read && !self.reported;
        if signal {
            self.reported = true;
        }
        (take, signal)
    }
}

#[cfg(windows)]
mod host {
    use super::*;
    use std::ffi::{CStr, CString, c_char, c_void};
    use std::io::{BufRead, Write};
    use std::os::windows::ffi::OsStrExt;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread;
    use std::time::{Duration, Instant};
    use windows::Win32::Foundation::{CloseHandle, FILETIME};
    use windows::Win32::System::LibraryLoader::{
        GetProcAddress, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW,
    };
    use windows::Win32::System::Threading::{GetProcessTimes, GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    use windows::core::{PCSTR, PCWSTR};
    use firefly_screenshot::{command_scratch::ScratchDir, command_root::CommandRoot};

    #[repr(C)]
    struct ErrorDetail {
        message: *mut c_char,
        operation: *mut c_char,
        native_code: *mut c_char,
        remediation: *mut c_char,
    }
    impl ErrorDetail {
        fn empty() -> Self {
            Self { message: std::ptr::null_mut(), operation: std::ptr::null_mut(), native_code: std::ptr::null_mut(), remediation: std::ptr::null_mut() }
        }
    }

    type Handle = *mut c_void;
    type FnVersion = unsafe extern "C" fn() -> *const c_char;
    type FnStringFree = unsafe extern "C" fn(*mut c_char);
    type FnErrorFree = unsafe extern "C" fn(*mut ErrorDetail);
    type FnProbe = unsafe extern "C" fn(*const c_char, *mut *mut c_char, *mut ErrorDetail) -> i32;
    type FnSpawn = unsafe extern "C" fn(*const c_char, i32, *mut Handle, *mut ErrorDetail) -> i32;
    type FnHandleToHandle = unsafe extern "C" fn(Handle) -> Handle;
    type FnRead = unsafe extern "C" fn(Handle, *mut u8, usize, *mut usize) -> i32;
    type FnTryWait = unsafe extern "C" fn(Handle, *mut i32, *mut i32, *mut i32) -> i32;
    type FnStatus = unsafe extern "C" fn(Handle) -> i32;
    type FnId = unsafe extern "C" fn(Handle) -> u32;
    type FnFree = unsafe extern "C" fn(Handle);

    /// Function table resolved from the pinned `mxc_ffi.dll`; every entry is required.
    #[derive(Clone, Copy)]
    struct Ffi {
        version: FnVersion,
        string_free: FnStringFree,
        error_free: FnErrorFree,
        probe: FnProbe,
        spawn: FnSpawn,
        take_stdin: FnHandleToHandle,
        take_stdout: FnHandleToHandle,
        take_stderr: FnHandleToHandle,
        stdout_closer: FnHandleToHandle,
        stderr_closer: FnHandleToHandle,
        stream_read: FnRead,
        closer_close: FnStatus,
        try_wait: FnTryWait,
        kill: FnStatus,
        kill_for_timeout: FnStatus,
        sandbox_id: FnId,
        sandbox_free: FnFree,
        read_stream_free: FnFree,
        write_stream_free: FnFree,
        closer_free: FnFree,
    }

    fn load_ffi() -> Result<Ffi, String> {
        let exe = std::env::current_exe().map_err(|e| format!("current_exe: {e}"))?;
        let dll: PathBuf = exe.parent().ok_or("helper has no directory")?.join("mxc_ffi.dll");
        let wide: Vec<u16> = dll.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
        // Absolute path plus DLL_LOAD_DIR/SYSTEM32 only: the current directory and PATH are never searched.
        let module = unsafe {
            LoadLibraryExW(PCWSTR(wide.as_ptr()), None, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32)
        }
        .map_err(|e| format!("cannot load mxc_ffi.dll: {e}"))?;
        macro_rules! sym {
            ($name:literal, $ty:ty) => {{
                let proc = unsafe { GetProcAddress(module, PCSTR(concat!($name, "\0").as_ptr())) };
                match proc {
                    Some(p) => unsafe { std::mem::transmute::<unsafe extern "system" fn() -> isize, $ty>(p) },
                    None => return Err(format!("mxc_ffi.dll lacks {}", $name)),
                }
            }};
        }
        Ok(Ffi {
            version: sym!("mxc_version", FnVersion),
            string_free: sym!("mxc_string_free", FnStringFree),
            error_free: sym!("mxc_error_detail_free", FnErrorFree),
            probe: sym!("mxc_probe_request_json_with_error", FnProbe),
            spawn: sym!("mxc_spawn_json", FnSpawn),
            take_stdin: sym!("mxc_sandbox_take_stdin", FnHandleToHandle),
            take_stdout: sym!("mxc_sandbox_take_stdout", FnHandleToHandle),
            take_stderr: sym!("mxc_sandbox_take_stderr", FnHandleToHandle),
            stdout_closer: sym!("mxc_sandbox_stdout_closer", FnHandleToHandle),
            stderr_closer: sym!("mxc_sandbox_stderr_closer", FnHandleToHandle),
            stream_read: sym!("mxc_stream_read", FnRead),
            closer_close: sym!("mxc_stream_closer_close", FnStatus),
            try_wait: sym!("mxc_sandbox_try_wait", FnTryWait),
            kill: sym!("mxc_sandbox_kill", FnStatus),
            kill_for_timeout: sym!("mxc_sandbox_kill_for_timeout", FnStatus),
            sandbox_id: sym!("mxc_sandbox_id", FnId),
            sandbox_free: sym!("mxc_sandbox_free", FnFree),
            read_stream_free: sym!("mxc_read_stream_free", FnFree),
            write_stream_free: sym!("mxc_write_stream_free", FnFree),
            closer_free: sym!("mxc_stream_closer_free", FnFree),
        })
    }

    /// Raw FFI handles are used from one thread at a time by construction below.
    #[derive(Clone, Copy)]
    struct SendHandle(Handle);
    unsafe impl Send for SendHandle {}

    fn detail_message(ffi: &Ffi, detail: &mut ErrorDetail) -> String {
        let text = if detail.message.is_null() {
            String::from("no detail")
        } else {
            unsafe { CStr::from_ptr(detail.message) }.to_string_lossy().into_owned()
        };
        unsafe { (ffi.error_free)(detail) };
        text
    }

    /// Runs the native request probe and returns the parsed JSON.
    fn run_probe(ffi: &Ffi, request: &Value) -> Result<Value, String> {
        let request = CString::new(request.to_string()).map_err(|_| "probe request has NUL".to_owned())?;
        let mut out: *mut c_char = std::ptr::null_mut();
        let mut detail = ErrorDetail::empty();
        let status = unsafe { (ffi.probe)(request.as_ptr(), &mut out, &mut detail) };
        if status != 0 {
            return Err(detail_message(ffi, &mut detail));
        }
        if out.is_null() {
            return Err("probe returned no result".to_owned());
        }
        let text = unsafe { CStr::from_ptr(out) }.to_string_lossy().into_owned();
        unsafe { (ffi.string_free)(out) };
        serde_json::from_str(&text).map_err(|e| format!("probe result is not JSON: {e}"))
    }

    struct Emitter {
        out: Mutex<std::io::Stdout>,
        broken: AtomicBool,
        seq: AtomicU64,
        execution_id: String,
    }

    impl Emitter {
        fn frame(&self, mut body: Value) {
            body["v"] = json!(PROTOCOL_VERSION);
            body["executionId"] = json!(self.execution_id);
            let mut line = body.to_string();
            line.push('\n');
            let mut out = self.out.lock().unwrap_or_else(|e| e.into_inner());
            if out.write_all(line.as_bytes()).and_then(|_| out.flush()).is_err() {
                self.broken.store(true, Ordering::SeqCst);
            }
        }
        /// Sequence numbers are assigned under the writer lock so frames stay ordered.
        fn output(&self, stream: &str, data: &[u8]) {
            if data.is_empty() {
                return;
            }
            let mut out = self.out.lock().unwrap_or_else(|e| e.into_inner());
            let seq = self.seq.fetch_add(1, Ordering::SeqCst);
            let mut line = json!({ "v": PROTOCOL_VERSION, "executionId": self.execution_id, "type": "output", "stream": stream, "seq": seq, "dataBase64": base64_encode(data) }).to_string();
            line.push('\n');
            if out.write_all(line.as_bytes()).and_then(|_| out.flush()).is_err() {
                self.broken.store(true, Ordering::SeqCst);
            }
        }
        fn output_truncated(&self, stream: &str) {
            self.frame(json!({ "type": "output-truncated", "stream": stream }));
        }
        fn error(&self, code: &str, phase: &str, launched: bool, message: &str) {
            self.frame(json!({ "type": "error", "code": code, "phase": phase, "launched": launched, "message": message }));
        }
    }

    const STOP_NONE: u8 = 0;
    const STOP_TIMEOUT: u8 = 1;
    const STOP_CANCELLED: u8 = 2;

    /// Reads one bounded line from stdin; `None` means EOF or an oversized line.
    fn read_line_bounded(reader: &mut impl BufRead) -> Option<String> {
        let mut buf = Vec::new();
        loop {
            let available = reader.fill_buf().ok()?;
            if available.is_empty() {
                return None;
            }
            match available.iter().position(|b| *b == b'\n') {
                Some(pos) => {
                    buf.extend_from_slice(&available[..pos]);
                    reader.consume(pos + 1);
                    return String::from_utf8(buf).ok();
                }
                None => {
                    let len = available.len();
                    buf.extend_from_slice(available);
                    reader.consume(len);
                }
            }
            if buf.len() > MAX_FRAME_BYTES {
                return None;
            }
        }
    }

    fn process_creation_time(pid: u32) -> Option<String> {
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
            let (mut created, mut exited, mut kernel, mut user) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
            let ok = GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user).is_ok();
            let _ = CloseHandle(handle);
            ok.then(|| ((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime)).to_string())
        }
    }

    /// Query exit status and creation time on one handle so PID reuse cannot change the evidence.
    fn identity_alive(pid: u32, expected: &str) -> Result<bool, &'static str> {
        unsafe {
            let handle = match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
                Ok(handle) => handle,
                Err(error) if error.code().0 as u32 == 0x80070057 => return Ok(false),
                Err(_) => return Err("recovery-process-unverifiable"),
            };
            let (mut created, mut exited, mut kernel, mut user) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
            let mut code = 0;
            let queried = GetExitCodeProcess(handle, &mut code).is_ok()
                && GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user).is_ok();
            let _ = CloseHandle(handle);
            if !queried { return Err("recovery-process-unverifiable"); }
            let actual = ((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime)).to_string();
            Ok(code == 259 && actual == expected)
        }
    }

    fn recover_frame(frame: &Value) -> Result<bool, &'static str> {
        let invalid = "invalid-request";
        let id = frame["executionId"].as_str().ok_or(invalid)?;
        if frame["v"] != PROTOCOL_VERSION || frame["type"] != "run" || id.is_empty() || id.len() > 64
            || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') { return Err(invalid); }
        let policy = &frame["policy"];
        let root = policy["workspace"]["root"].as_str().ok_or(invalid)?;
        let scratch = policy["scratchDir"].as_str().ok_or(invalid)?;
        if !is_plain_windows_path(root) || !scratch.eq_ignore_ascii_case(&ScratchDir::path(root, SCRATCH_PARENT, id)) { return Err(invalid); }
        let device = policy["workspace"]["identity"]["deviceId"].as_str().ok_or(invalid)?;
        let file = policy["workspace"]["identity"]["fileId"].as_str().ok_or(invalid)?;
        // Main always supplies started; standalone recovery may omit this optional extension.
        let identities = match frame.get("recoverIdentities") {
            None => &[][..],
            Some(value) => value.as_array().filter(|ids| ids.len() <= 1024).ok_or(invalid)?.as_slice(),
        };
        let mut parsed = Vec::new();
        for identity in identities {
            let pid = identity["pid"].as_u64().and_then(|p| u32::try_from(p).ok()).filter(|p| *p > 0).ok_or(invalid)?;
            let time = identity["startTime"].as_str().filter(|s| !s.is_empty() && s.parse::<u64>().is_ok()).ok_or(invalid)?;
            parsed.push((pid, time));
        }
        let _root = CommandRoot::bind_hex(root, root, device, file).map_err(|e| e.0)?;
        for (pid, time) in parsed {
            if identity_alive(pid, time)? { return Err("recovery-process-alive"); }
        }
        ScratchDir::recover(root, SCRATCH_PARENT, id, scratch).map_err(|e| e.code())
    }

    #[cfg(test)]
    mod recovery_tests {
        use super::*;
        #[test]
        fn recovery_validates_path_root_and_live_identity_before_deletion() {
            let path = std::env::temp_dir().join(format!("firefly-recovery-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&path).unwrap();
            let canonical = std::fs::canonicalize(&path).unwrap().to_string_lossy().trim_start_matches(r"\\?\").to_owned();
            let (device, file) = CommandRoot::acceptance_identity(&canonical).unwrap();
            let scratch = ScratchDir::create(&canonical, SCRATCH_PARENT, "exec-1").unwrap();
            drop(scratch);
            let target = ScratchDir::path(&canonical, SCRATCH_PARENT, "exec-1");
            let sentinel = std::path::Path::new(&target).join("keep");
            std::fs::write(&sentinel, b"unchanged").unwrap();
            let pid = std::process::id();
            let time = process_creation_time(pid).unwrap();
            let mut frame = json!({"v":2,"type":"run","executionId":"exec-1", "policy":{"workspace":{"root":canonical,"identity":{"deviceId":device,"fileId":file}},"scratchDir":target},"recoverIdentities":[{"pid":pid,"startTime":time}]});
            assert_eq!(recover_frame(&frame), Err("recovery-process-alive"));
            assert_eq!(std::fs::read(&sentinel).unwrap(), b"unchanged");
            frame["recoverIdentities"][0]["startTime"] = json!("0");
            for bad in [format!("{target}-sibling"), canonical.clone(), ScratchDir::path(&canonical, SCRATCH_PARENT, "other")] {
                frame["policy"]["scratchDir"] = json!(bad);
                assert_eq!(recover_frame(&frame), Err("invalid-request"));
                assert_eq!(std::fs::read(&sentinel).unwrap(), b"unchanged");
            }
            frame["policy"]["scratchDir"] = json!(target);
            frame["policy"]["workspace"]["identity"]["fileId"] = json!("00000000000000000000000000000000");
            assert_eq!(recover_frame(&frame), Err("workspace-root-mismatch"));
            assert_eq!(std::fs::read(&sentinel).unwrap(), b"unchanged");
            frame["policy"]["workspace"]["identity"]["fileId"] = json!(file);
            assert_eq!(recover_frame(&frame), Ok(true));
            assert!(!std::path::Path::new(&target).exists());
            assert_eq!(recover_frame(&frame), Ok(false));
            std::fs::remove_dir(path.join(SCRATCH_PARENT)).unwrap();
            frame.as_object_mut().unwrap().remove("recoverIdentities");
            assert_eq!(recover_frame(&frame), Ok(false));
            std::fs::remove_dir(path).unwrap();
        }
    }

    fn recover_scratch() -> i32 {
        let mut reader = std::io::BufReader::new(std::io::stdin());
        let frame = read_line_bounded(&mut reader).and_then(|line| serde_json::from_str::<Value>(&line).ok()).unwrap_or(Value::Null);
        let id = frame["executionId"].as_str().unwrap_or("invalid");
        match recover_frame(&frame) {
            Ok(removed) => { println!("{}", json!({"v":2,"type":"scratch-recovered","executionId":id,"removed":removed})); 0 }
            Err(code) => { println!("{}", json!({"v":2,"type":"error","executionId":id,"code":code,"phase":"cleanup","launched":false,"message":code})); 2 }
        }
    }

    /// Returns true when a read failed before the host cut the streams off; the output is then incomplete.
    fn pump(ffi: Ffi, stream: SendHandle, emitter: Arc<Emitter>, name: &'static str, cut_off: Arc<AtomicBool>) -> bool {
        let mut buf = vec![0u8; OUTPUT_CHUNK_BYTES];
        let mut cap = OutputCap::new(MAX_OUTPUT_BYTES_PER_STREAM);
        loop {
            let mut read = 0usize;
            let status = unsafe { (ffi.stream_read)(stream.0, buf.as_mut_ptr(), buf.len(), &mut read) };
            match classify_read(status, read, cut_off.load(Ordering::SeqCst)) {
                ReadStep::Data => {}
                ReadStep::End => return false,
                ReadStep::Failed => return true,
            }
            let (take, truncated) = cap.admit(read);
            if take > 0 {
                emitter.output(name, &buf[..take]);
            }
            if truncated {
                emitter.output_truncated(name);
            }
        }
    }

    /// Handle-based, link-safe removal; false means cleanup is unverified (nothing is guessed).
    fn remove_scratch(scratch: ScratchDir) -> bool {
        match scratch.remove() {
            Ok(()) => true,
            Err(error) => {
                eprintln!("scratch cleanup unverified: {}", error.code());
                false
            }
        }
    }

    fn container_id() -> String {
        uuid::Uuid::new_v4().simple().to_string()
    }

    pub fn main() -> i32 {
        let arg = std::env::args().nth(1);
        // Offline acceptance payloads are copied into the fixture, not granted access to the stage.
        // They run inside MXC with the interpreter's existing policy (including CMD's no-Win32k policy).
        if arg.as_deref() == Some("--acceptance-workload") {
            return acceptance_workload();
        }
        if arg.as_deref() == Some("--unattended-identity") {
            let root = std::env::args().nth(2).unwrap_or_default();
            return match CommandRoot::acceptance_identity(&root) {
                Ok((device, file)) => { println!("{}", json!({"deviceId":device,"fileId":file})); 0 }
                Err(error) => { eprintln!("{}", error.0); 2 }
            };
        }
        if arg.as_deref() == Some("--acceptance-process") {
            let pid = std::env::args().nth(2).and_then(|x| x.parse::<u32>().ok()).unwrap_or(0);
            let expected = std::env::args().nth(3).unwrap_or_default();
            let alive = match identity_alive(pid, &expected) {
                Ok(alive) => alive,
                Err(code) => { eprintln!("{code}"); return 2; }
            };
            println!("{}", json!({"alive": alive}));
            return 0;
        }
        if arg.as_deref() == Some("--recover-scratch") { return recover_scratch(); }
        let ffi = match load_ffi() {
            Ok(ffi) => ffi,
            Err(message) => {
                println!("{}", json!({ "v": PROTOCOL_VERSION, "type": "probe", "ok": false, "error": message }));
                return if arg.as_deref() == Some("--probe") { 0 } else { 3 };
            }
        };
        if arg.as_deref() == Some("--probe") {
            let version = unsafe { CStr::from_ptr((ffi.version)()) }.to_string_lossy().into_owned();
            let line = match run_probe(&ffi, &probe_request()) {
                Ok(probe) => json!({ "v": PROTOCOL_VERSION, "type": "probe", "ok": true, "policyVersion": POLICY_VERSION, "rootBindingVersion": 1, "rootBindingMxcCompatible": acceptance::record(None).is_some(), "windowsBuild": acceptance::windows_build(), "unattendedAcceptance": acceptance::record(None), "mxcVersion": version, "probe": probe }),
                Err(error) => json!({ "v": PROTOCOL_VERSION, "type": "probe", "ok": false, "mxcVersion": version, "error": error }),
            };
            println!("{line}");
            return 0;
        }
        if arg.is_some() && arg.as_deref() != Some("--unattended-acceptance") {
            eprintln!("usage: firefly-command-host [--probe | --unattended-acceptance]");
            return 2;
        }
        run(ffi, arg.as_deref() == Some("--unattended-acceptance"))
    }

    fn acceptance_workload() -> i32 {
        use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
        let args: Vec<String> = std::env::args().skip(2).collect();
        let Some(mode) = args.first().map(String::as_str) else { return 2; };
        match mode {
            "network" | "network-child" => {
                let mut results = Vec::new();
                for target in args.iter().skip(1) {
                    let Ok(address) = target.parse::<SocketAddr>() else { return 2; };
                    match TcpStream::connect_timeout(&address, Duration::from_secs(3)) {
                        Ok(_) => results.push(json!({"target":target,"connected":true})),
                        Err(error) => results.push(json!({"target":target,"connected":false,"error":error.raw_os_error()})),
                    }
                }
                match ("example.com", 80).to_socket_addrs() {
                    Ok(addresses) => results.push(json!({"target":"dns","connected": addresses.count() > 0})),
                    Err(error) => results.push(json!({"target":"dns","connected":false,"error":error.raw_os_error()})),
                }
                println!("{}", json!({"role":mode,"results":results}));
                if mode == "network" {
                    let Ok(exe) = std::env::current_exe() else { return 2; };
                    return std::process::Command::new(exe).args(["--acceptance-workload", "network-child"]).args(args.iter().skip(1)).status().ok().and_then(|s| s.code()).unwrap_or(2);
                }
                0
            }
            "tree-child" => {
                let (Some(marker), Some(seconds)) = (args.get(1), args.get(2).and_then(|s| s.parse::<u64>().ok())) else { return 2; };
                if !acceptance_marker(marker) { return 2; }
                thread::sleep(Duration::from_secs(seconds.min(30)));
                0
            }
            "tree" => {
                let (Some(case), Some(marker)) = (args.get(1), args.get(2)) else { return 2; };
                if !acceptance_marker(&format!("{marker}.parent")) { return 2; }
                let Ok(exe) = std::env::current_exe() else { return 2; };
                let mut child = match std::process::Command::new(exe).args(["--acceptance-workload", "tree-child", marker, if case == "normal-exit" { "1" } else { "20" }]).spawn() { Ok(c) => c, Err(_) => return 2 };
                let deadline = Instant::now() + Duration::from_secs(5);
                while !std::path::Path::new(marker).exists() && Instant::now() < deadline { thread::sleep(Duration::from_millis(10)); }
                if !std::path::Path::new(marker).exists() { let _ = child.kill(); return 2; }
                if case == "parent-exits" { return 0; }
                child.wait().ok().and_then(|s| s.code()).unwrap_or(2)
            }
            _ => 2,
        }
    }

    fn acceptance_marker(marker: &str) -> bool {
        let pid = std::process::id();
        let Some(time) = process_creation_time(pid) else { return false; };
        let temporary = format!("{marker}.tmp");
        std::fs::write(&temporary, json!({"pid":pid,"startTime":time}).to_string()).is_ok()
            && std::fs::rename(&temporary, marker).is_ok()
    }

    fn run(ffi: Ffi, acceptance_only: bool) -> i32 {
        let mut reader = std::io::BufReader::new(std::io::stdin());
        let Some(first) = read_line_bounded(&mut reader) else {
            eprintln!("no run frame");
            return 2;
        };
        let frame: Value = match serde_json::from_str(&first) {
            Ok(v) => v,
            Err(_) => {
                eprintln!("malformed run frame");
                return 2;
            }
        };
        let execution_id = frame.get("executionId").and_then(Value::as_str).unwrap_or("invalid").to_owned();
        let emitter = Arc::new(Emitter { out: Mutex::new(std::io::stdout()), broken: AtomicBool::new(false), seq: AtomicU64::new(0), execution_id });
        if frame.get("v").and_then(Value::as_u64) != Some(PROTOCOL_VERSION) || frame.get("type").and_then(Value::as_str) != Some("run") {
            emitter.error("invalid-request", "setup", false, "first frame must be a v2 run frame");
            return 2;
        }
        let run = match prepare_run(&frame) {
            Ok(run) => run,
            Err(refusal) => {
                emitter.error(refusal.code, "setup", false, &refusal.message);
                return 2;
            }
        };
        if acceptance_only && run.root_identity.is_none() {
            emitter.error("invalid-request", "setup", false, "acceptance requires the unattended profile");
            return 2;
        }
        let expected = run.root_identity.clone();
        let launch = || run_workload(ffi, &run, emitter.clone(), reader, expected.is_some() && !acceptance_only);
        // No scratch or workload request reaches MXC before this boundary succeeds.
        match &expected {
            Some((device, file)) => match CommandRoot::with_launch(&run.workspace, &run.cwd, device, file, launch) {
                Ok(code) => code,
                Err(error) => { emitter.error(error.0, "setup", false, error.0); 2 }
            },
            None => launch(),
        }
    }

    fn run_workload(ffi: Ffi, run: &PreparedRun, emitter: Arc<Emitter>, mut reader: std::io::BufReader<std::io::Stdin>, strict_binding: bool) -> i32 {
        let kind = match run.kind { InterpreterKind::Cmd => "cmd", InterpreterKind::PowerShell5 => "powershell5", InterpreterKind::PowerShell7 => "powershell7" };
        if strict_binding && acceptance::record(Some(kind)).is_none() {
            emitter.error("root-binding-unavailable", "setup", false, "held-directory compatibility with pinned MXC is not accepted");
            return 1;
        }
        let request = mxc_request(&run, &container_id());
        match run_probe(&ffi, &request) {
            Ok(probe) if probe_is_acceptable(&probe) => {}
            Ok(_) => {
                emitter.error("backend-unavailable", "setup", false, "native capability check failed: base-container without DACL augmentation is required");
                return 1;
            }
            Err(message) => {
                emitter.error("backend-unavailable", "setup", false, &format!("capability probe failed: {message}"));
                return 1;
            }
        }
        // Created fresh by handle (never reused, never through a link); the handles live until cleanup.
        let scratch = match ScratchDir::create(&run.workspace, SCRATCH_PARENT, &run.execution_id) {
            Ok(scratch) => scratch,
            Err(error) => {
                emitter.error("launch-failed", "setup", false, &format!("cannot create the scratch directory ({})", error.code()));
                return 1;
            }
        };

        let Ok(request_text) = CString::new(request.to_string()) else {
            emitter.error("internal", "setup", false, "request contains NUL");
            return 1;
        };
        let mut sandbox: Handle = std::ptr::null_mut();
        let mut detail = ErrorDetail::empty();
        // experimental = 0: experimental backends are refused.
        let status = unsafe { (ffi.spawn)(request_text.as_ptr(), 0, &mut sandbox, &mut detail) };
        if status != 0 || sandbox.is_null() {
            let message = detail_message(&ffi, &mut detail);
            remove_scratch(scratch);
            emitter.error("launch-failed", "launch", false, &message);
            return 1;
        }
        // From here on user code may be running.
        let stdin_stream = unsafe { (ffi.take_stdin)(sandbox) };
        if !stdin_stream.is_null() {
            unsafe { (ffi.write_stream_free)(stdin_stream) }; // closes stdin: the workload sees EOF
        }
        let out_stream = unsafe { (ffi.take_stdout)(sandbox) };
        let err_stream = unsafe { (ffi.take_stderr)(sandbox) };
        let out_closer = unsafe { (ffi.stdout_closer)(sandbox) };
        let err_closer = unsafe { (ffi.stderr_closer)(sandbox) };

        let stop = Arc::new(AtomicU8::new(STOP_NONE));
        let host_gone = Arc::new(AtomicBool::new(false));
        {
            let (stop, host_gone) = (stop.clone(), host_gone.clone());
            let execution_id = emitter.execution_id.clone();
            thread::spawn(move || {
                while let Some(line) = read_line_bounded(&mut reader) {
                    let Ok(value) = serde_json::from_str::<Value>(&line) else { break };
                    if value.get("v").and_then(Value::as_u64) != Some(PROTOCOL_VERSION)
                        || value.get("type").and_then(Value::as_str) != Some("stop")
                        || value.get("executionId").and_then(Value::as_str) != Some(execution_id.as_str())
                    {
                        break;
                    }
                    let reason = if value.get("reason").and_then(Value::as_str) == Some("timeout") { STOP_TIMEOUT } else { STOP_CANCELLED };
                    let _ = stop.compare_exchange(STOP_NONE, reason, Ordering::SeqCst, Ordering::SeqCst);
                }
                // EOF, oversize or garbage on the control channel: the host is gone or untrustworthy.
                host_gone.store(true, Ordering::SeqCst);
            });
        }

        let pid = unsafe { (ffi.sandbox_id)(sandbox) };
        let identity = if pid == 0 { None } else { process_creation_time(pid) };
        let Some(start_time) = identity else {
            unsafe { (ffi.kill)(sandbox) };
            emitter.error("internal", "runtime", true, "cannot establish the process identity");
            finish_handles(&ffi, sandbox, [out_stream, err_stream], [out_closer, err_closer]);
            remove_scratch(scratch);
            return 1;
        };
        emitter.frame(json!({ "type": "started", "identity": { "pid": pid, "startTime": start_time }, "denialCoverage": "unavailable" }));

        let mut pumps = Vec::new();
        let cut_off = Arc::new(AtomicBool::new(false));
        for (stream, name) in [(out_stream, "stdout"), (err_stream, "stderr")] {
            if stream.is_null() {
                continue;
            }
            let (ffi, emitter, stream, cut_off) = (ffi, emitter.clone(), SendHandle(stream), cut_off.clone());
            pumps.push(thread::spawn(move || pump(ffi, stream, emitter, name, cut_off)));
        }

        // Single control thread: try_wait and kill share the sandbox handle, as MXC requires.
        let mut killed = false;
        let mut kill_at: Option<Instant> = None;
        let mut exit: Option<(i32, bool)> = None;
        let mut failure: Option<&str> = None;
        loop {
            let (mut code, mut running, mut timed_out) = (0i32, 1i32, 0i32);
            let status = unsafe { (ffi.try_wait)(sandbox, &mut code, &mut running, &mut timed_out) };
            if status != 0 {
                failure = Some("wait on the container failed");
                break;
            }
            if running == 0 {
                exit = Some((code, timed_out != 0));
                break;
            }
            if emitter.broken.load(Ordering::SeqCst) || host_gone.load(Ordering::SeqCst) {
                failure = Some("the host control channel closed");
                unsafe { (ffi.kill)(sandbox) };
                killed = true;
                break;
            }
            let requested = stop.load(Ordering::SeqCst);
            if requested != STOP_NONE && !killed {
                unsafe {
                    if requested == STOP_TIMEOUT { (ffi.kill_for_timeout)(sandbox) } else { (ffi.kill)(sandbox) };
                }
                killed = true;
                kill_at = Some(Instant::now());
            }
            if kill_at.is_some_and(|at| at.elapsed() > Duration::from_secs(10)) {
                failure = Some("the container did not exit after the kill request");
                break;
            }
            thread::sleep(Duration::from_millis(15));
        }
        if failure.is_some() {
            // Make sure the tree is gone before reporting; the final free kills it as well.
            unsafe { (ffi.kill)(sandbox) };
            let deadline = Instant::now() + Duration::from_secs(5);
            while Instant::now() < deadline {
                let (mut code, mut running, mut timed_out) = (0i32, 1i32, 0i32);
                if unsafe { (ffi.try_wait)(sandbox, &mut code, &mut running, &mut timed_out) } == 0 && running == 0 {
                    exit = Some((code, timed_out != 0));
                    break;
                }
                thread::sleep(Duration::from_millis(25));
            }
        }

        // Let the readers drain; descendants holding the pipes open are cut off by the closers.
        let drain_deadline = Instant::now() + Duration::from_secs(2);
        while pumps.iter().any(|p| !p.is_finished()) && Instant::now() < drain_deadline {
            thread::sleep(Duration::from_millis(10));
        }
        // From here a failed read is the cut-off we asked for, not lost output.
        cut_off.store(true, Ordering::SeqCst);
        for closer in [out_closer, err_closer] {
            if !closer.is_null() {
                unsafe { (ffi.closer_close)(closer) };
            }
        }
        let settle_deadline = Instant::now() + Duration::from_secs(2);
        while pumps.iter().any(|p| !p.is_finished()) && Instant::now() < settle_deadline {
            thread::sleep(Duration::from_millis(10));
        }
        let readers_done = pumps.iter().all(|p| p.is_finished());
        let mut joined = true;
        let mut read_failed = false;
        for pump in pumps {
            if pump.is_finished() {
                match pump.join() {
                    Ok(failed) => read_failed |= failed,
                    Err(_) => joined = false,
                }
            }
        }
        if read_failed && failure.is_none() {
            failure = Some("reading the command output failed; the output is incomplete");
        }

        match (exit, failure) {
            (Some((code, timed_out)), None) => {
                let was_killed = killed || timed_out;
                emitter.frame(json!({ "type": "exit", "code": if was_killed { Value::Null } else { json!(code) }, "signal": if was_killed { json!("killed") } else { Value::Null } }));
            }
            (_, failure) => {
                emitter.error("internal", "runtime", true, failure.unwrap_or("the container did not report an exit"));
            }
        }

        // Streams are only freed when no read can still be in flight.
        let free_streams: Vec<Handle> = if readers_done && joined { vec![out_stream, err_stream] } else { Vec::new() };
        finish_handles(&ffi, sandbox, free_streams, [out_closer, err_closer]);
        let cleaned = remove_scratch(scratch) && readers_done && joined && exit.is_some();
        emitter.frame(json!({ "type": "cleanup", "verified": cleaned }));
        if cleaned { 0 } else { 1 }
    }

    /// Frees the sandbox (which kills any remaining tree), streams and closers.
    fn finish_handles(ffi: &Ffi, sandbox: Handle, streams: impl IntoIterator<Item = Handle>, closers: [Handle; 2]) {
        for closer in closers {
            if !closer.is_null() {
                unsafe { (ffi.closer_free)(closer) };
            }
        }
        for stream in streams {
            if !stream.is_null() {
                unsafe { (ffi.read_stream_free)(stream) };
            }
        }
        unsafe { (ffi.sandbox_free)(sandbox) };
    }
}

#[cfg(windows)]
fn main() {
    std::process::exit(host::main());
}

#[cfg(not(windows))]
fn main() {
    eprintln!("firefly-command-host runs on Windows only");
    std::process::exit(2);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_frame() -> Value {
        json!({
            "v": 2, "type": "run", "executionId": "exec-1",
            "policy": {
                "version": 2, "lane": "strict", "fallback": "never", "profile": "per-action", "executionId": "exec-1",
                "workspace": { "root": "C:\\Work", "access": "read-write" },
                "cwd": "C:\\Work\\sub",
                "scratchDir": "C:\\Work\\.firefly-sandbox-tmp\\exec-1",
                "readOnlyPaths": ["C:\\Program Files\\PowerShell\\7"],
                "readWritePaths": ["C:\\Work", "C:\\Work\\.firefly-sandbox-tmp\\exec-1"],
                "network": { "mode": "deny-all" },
                "interpreter": { "kind": "powershell7", "executable": "C:\\Program Files\\PowerShell\\7\\pwsh.exe" }
            },
            "interpreter": { "kind": "powershell7", "executable": "C:\\Program Files\\PowerShell\\7\\pwsh.exe" },
            "argv": ["-NoLogo", "-NoProfile", "-Command", "Write-Output \"hi\""]
        })
    }

    fn refusal_code(frame: &Value) -> &'static str {
        prepare_run(frame).expect_err("must be refused").code
    }

    #[test]
    fn accepted_frame_maps_paths_and_quotes_the_command_line() {
        let run = prepare_run(&valid_frame()).expect("valid");
        assert_eq!(run.read_only, vec!["C:\\Program Files\\PowerShell\\7"]);
        assert_eq!(run.read_write, vec!["C:\\Work", "C:\\Work\\.firefly-sandbox-tmp\\exec-1"]);
        assert_eq!(
            run.command_line,
            "\"C:\\Program Files\\PowerShell\\7\\pwsh.exe\" -NoLogo -NoProfile -Command \"Write-Output \\\"hi\\\"\""
        );
    }

    #[test]
    fn read_only_workspace_becomes_a_read_only_grant_and_only_scratch_is_writable() {
        let mut frame = valid_frame();
        frame["policy"]["workspace"]["access"] = json!("read-only");
        frame["policy"]["readWritePaths"] = json!([r"C:\Work\.firefly-sandbox-tmp\exec-1"]);
        let run = prepare_run(&frame).expect("valid");
        assert_eq!(run.read_only, vec![r"C:\Program Files\PowerShell\7", r"C:\Work"]);
        assert_eq!(run.read_write, vec![r"C:\Work\.firefly-sandbox-tmp\exec-1"]);
        // A read-only claim while the root is also writable is contradictory.
        let mut contradictory = valid_frame();
        contradictory["policy"]["workspace"]["access"] = json!("read-only");
        assert_eq!(refusal_code(&contradictory), "invalid-request");
    }

    #[test]
    fn request_is_offline_processcontainer_without_proxy_and_with_exact_paths() {
        let run = prepare_run(&valid_frame()).expect("valid");
        let request = mxc_request(&run, "abc");
        assert_eq!(request["version"], "1.0.0");
        assert_eq!(request["containment"], "processcontainer");
        assert_eq!(request["filesystem"]["readwritePaths"], json!(run.read_write));
        assert_eq!(request["filesystem"]["readonlyPaths"], json!(run.read_only));
        assert_eq!(request["network"]["egress"]["default"], "deny");
        assert_eq!(request["network"]["ingress"]["default"], "deny");
        assert_eq!(request["processContainer"]["capabilities"], json!([]));
        assert!(request.get("runtimeConfig").is_none(), "no proxy configuration");
    }

    #[test]
    fn powershell_gets_gui_system_calls_without_clipboard_or_injection_and_cmd_keeps_the_default() {
        for kind in ["powershell7", "powershell5"] {
            let mut frame = valid_frame();
            let executable = if kind == "powershell7" {
                r"C:\Program Files\PowerShell\7\pwsh.exe"
            } else {
                r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"
            };
            frame["policy"]["interpreter"] = json!({ "kind": kind, "executable": executable });
            frame["interpreter"] = frame["policy"]["interpreter"].clone();
            let request = mxc_request(&prepare_run(&frame).expect("valid"), "abc");
            assert_eq!(request["ui"], json!({ "disable": false, "clipboard": "none", "injection": false }), "{kind}");
        }
        let mut frame = valid_frame();
        frame["policy"]["interpreter"] = json!({ "kind": "cmd", "executable": r"C:\Windows\System32\cmd.exe" });
        frame["interpreter"] = frame["policy"]["interpreter"].clone();
        frame["argv"] = json!(["/d", "/s", "/c", "echo hi"]);
        let request = mxc_request(&prepare_run(&frame).expect("valid"), "abc");
        assert!(request.get("ui").is_none(), "cmd keeps MXC's default of no GUI system calls");
    }

    #[test]
    fn a_read_error_before_the_cut_off_is_a_failure_and_after_it_is_the_end() {
        let cases = [
            (0, 5, false, ReadStep::Data),
            (0, 0, false, ReadStep::End),
            (0, 0, true, ReadStep::End),
            (2, 0, false, ReadStep::Failed),
            (2, 0, true, ReadStep::End),
            (-1, 0, false, ReadStep::Failed),
        ];
        for (status, read, cut_off, expected) in cases {
            assert_eq!(classify_read(status, read, cut_off), expected, "status={status} read={read} cut_off={cut_off}");
        }
    }

    #[test]
    fn cmd_uses_raw_line_after_c() {
        let mut frame = valid_frame();
        frame["policy"]["interpreter"] = json!({ "kind": "cmd", "executable": "C:\\Windows\\System32\\cmd.exe" });
        frame["interpreter"] = frame["policy"]["interpreter"].clone();
        frame["argv"] = json!(["/d", "/s", "/c", "echo \"a b\" & dir"]);
        assert_eq!(prepare_run(&frame).expect("valid").command_line, "\"C:\\Windows\\System32\\cmd.exe\" /d /s /c \"echo \"a b\" & dir\"");
        frame["argv"] = json!(["/c", "echo"]);
        assert_eq!(refusal_code(&frame), "invalid-request");
    }

    #[test]
    fn unattended_launch_requires_two_lowercase_opaque_ids() {
        for identity in [Value::Null, json!({ "deviceId": "0".repeat(32) }), json!({ "deviceId": "0".repeat(32), "fileId": "A".repeat(32) }), json!({ "deviceId": "0".repeat(31), "fileId": "1".repeat(32) })] {
            let mut frame = valid_frame();
            frame["policy"]["profile"] = json!("unattended-workspace");
            frame["policy"]["workspace"]["identity"] = identity;
            assert_eq!(refusal_code(&frame), "invalid-request");
        }
    }

    #[test]
    fn unattended_launch_preserves_the_grant_ids_and_defaults_cwd_to_root() {
        let mut frame = valid_frame();
        frame["policy"]["profile"] = json!("unattended-workspace");
        frame["policy"]["workspace"]["identity"] = json!({ "deviceId": "0".repeat(32), "fileId": "1".repeat(32) });
        frame["policy"].as_object_mut().unwrap().remove("cwd");
        let run = prepare_run(&frame).unwrap();
        assert_eq!(run.root_identity, Some(("0".repeat(32), "1".repeat(32))));
        assert_eq!(run.cwd, run.workspace);
    }

    #[test]
    fn refuses_frames_that_are_not_strict_offline_for_this_execution() {
        let cases: Vec<(&str, Box<dyn Fn(&mut Value)>)> = vec![
            ("network", Box::new(|f| f["policy"]["network"]["mode"] = json!("allow"))),
            ("fallback", Box::new(|f| f["policy"]["fallback"] = json!("direct"))),
            ("lane", Box::new(|f| f["policy"]["lane"] = json!("legacy"))),
            ("id", Box::new(|f| f["policy"]["executionId"] = json!("other"))),
            ("ro-and-rw", Box::new(|f| f["policy"]["readOnlyPaths"] = json!(["c:\\work"]))),
            ("unc", Box::new(|f| f["policy"]["readOnlyPaths"] = json!(["\\\\server\\share"]))),
            ("dotdot", Box::new(|f| f["policy"]["readOnlyPaths"] = json!(["C:\\a\\..\\b"]))),
            ("cwd-outside", Box::new(|f| f["policy"]["cwd"] = json!("C:\\Workshop"))),
            ("scratch-elsewhere", Box::new(|f| f["policy"]["scratchDir"] = json!("C:\\Work\\other"))),
            ("interpreter-mismatch", Box::new(|f| f["interpreter"]["executable"] = json!("C:\\x\\pwsh.exe"))),
            ("interpreter-kind", Box::new(|f| {
                f["policy"]["interpreter"] = json!({ "kind": "git-bash", "executable": "C:\\Git\\bash.exe" });
                f["interpreter"] = f["policy"]["interpreter"].clone();
            })),
            ("interpreter-name", Box::new(|f| {
                f["policy"]["interpreter"]["executable"] = json!("C:\\Program Files\\PowerShell\\7\\evil.exe");
                f["interpreter"] = f["policy"]["interpreter"].clone();
            })),
            ("argv-empty", Box::new(|f| f["argv"] = json!([]))),
            ("argv-nul", Box::new(|f| f["argv"] = json!(["a\u{0}b"]))),
        ];
        for (name, mutate) in cases {
            let mut frame = valid_frame();
            mutate(&mut frame);
            assert_eq!(refusal_code(&frame), if name == "cwd-outside" { "cwd-outside-workspace" } else { "invalid-request" }, "case {name}");
        }
        let mut frame = valid_frame();
        frame["policy"]["version"] = json!(99);
        assert_eq!(refusal_code(&frame), "policy-version-unsupported");
    }

    #[test]
    fn probe_acceptance_requires_base_container_without_dacl() {
        let good = json!({ "tier": "base-container", "needsDaclAugmentation": false, "warnings": [], "probes": { "baseContainerApiPresent": true } });
        assert!(probe_is_acceptable(&good));
        let mut dacl = good.clone();
        dacl["needsDaclAugmentation"] = json!(true);
        assert!(!probe_is_acceptable(&dacl));
        let mut tier = good.clone();
        tier["tier"] = json!("appcontainer-dacl");
        assert!(!probe_is_acceptable(&tier));
        let mut missing = good.clone();
        missing["probes"]["baseContainerApiPresent"] = json!(false);
        assert!(!probe_is_acceptable(&missing));
        assert!(!probe_is_acceptable(&json!({ "error": "no", "probes": {} })));
        assert!(!probe_is_acceptable(&json!({})));
    }

    #[test]
    fn base64_forwards_raw_bytes_losslessly_including_non_utf8() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foob"), "Zm9vYg==");
        // CP936 bytes of two Chinese characters, and bytes that are invalid in any UTF-8 reading.
        assert_eq!(base64_encode(&[0xd6, 0xd0, 0xce, 0xc4]), "1tDOxA==");
        assert_eq!(base64_encode(&[0xff, 0x00, 0xfe]), "/wD+");
        let every: Vec<u8> = (0..=255u8).collect();
        assert_eq!(base64_encode(&every).len(), 344);
    }

    #[test]
    fn output_cap_reports_truncation_exactly_once_and_stops_forwarding() {
        let mut cap = OutputCap::new(10);
        assert_eq!(cap.admit(4), (4, false));
        assert_eq!(cap.admit(6), (6, false), "filling the cap exactly drops nothing");
        assert_eq!(cap.admit(3), (0, true), "first dropped bytes are reported");
        assert_eq!(cap.admit(5), (0, false), "later drops are not reported again");
        let mut straddle = OutputCap::new(10);
        assert_eq!(straddle.admit(7), (7, false));
        assert_eq!(straddle.admit(8), (3, true), "a chunk crossing the cap forwards the remainder and reports once");
        assert_eq!(straddle.admit(1), (0, false));
    }

    #[test]
    fn quoting_round_trips_backslashes_and_quotes() {
        assert_eq!(quote_windows_arg("plain"), "plain");
        assert_eq!(quote_windows_arg(""), "\"\"");
        assert_eq!(quote_windows_arg("a b"), "\"a b\"");
        assert_eq!(quote_windows_arg("a\\\"b"), "\"a\\\\\\\"b\"");
        assert_eq!(quote_windows_arg("end\\ "), "\"end\\ \"");
        assert_eq!(quote_windows_arg("C:\\dir with space\\"), "\"C:\\dir with space\\\\\"");
    }
}
    #[test]
    fn base64_forwards_raw_bytes_losslessly_including_non_utf8() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foob"), "Zm9vYg==");
        // CP936 bytes of two Chinese characters, and bytes that are invalid in any UTF-8 reading.
        assert_eq!(base64_encode(&[0xd6, 0xd0, 0xce, 0xc4]), "1tDOxA==");
        assert_eq!(base64_encode(&[0xff, 0x00, 0xfe]), "/wD+");
        let every: Vec<u8> = (0..=255u8).collect();
        assert_eq!(base64_encode(&every).len(), 344);
    }



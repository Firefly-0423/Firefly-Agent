//! Windows-only trusted implementation. The native helper is deliberately a
//! separate OS principal boundary (ordinary current user, never elevated).
//! It receives a host-captured initial directory, never a command or env.
//! All child execution is contained by an outer lifetime job and an inner
//! shell job. A failed/unknown cleanup never generates a Reaped packet.
use crate::wire::{self, CleanupFacts, ControlState, Frame, RootEvidence, Tag};
use serde::Deserialize;
use std::ffi::{OsString, c_void};
use std::fs::File;
use std::io::{self, Read, Write};
use std::mem::{ManuallyDrop, size_of};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{CloseHandle, DUPLICATE_SAME_ACCESS, DuplicateHandle, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows::Win32::Security::{GetTokenInformation, TOKEN_ELEVATION, TOKEN_QUERY, TokenElevation};
use windows::Win32::System::Console::{COORD, ClosePseudoConsole, CreatePseudoConsole, HPCON, ResizePseudoConsole};
use windows::Win32::System::IO::CancelSynchronousIo;
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
    JOBOBJECT_BASIC_PROCESS_ID_LIST, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOB_OBJECT_LIMIT_BREAKAWAY_OK, JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
    JobObjectBasicAccountingInformation, JobObjectBasicProcessIdList, JobObjectExtendedLimitInformation,
    QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
};
use windows::Win32::System::Pipes::CreatePipe;
use windows::Win32::System::SystemInformation::GetSystemDirectoryW;
use windows::Win32::System::Threading::{
    CREATE_SUSPENDED, CreateProcessW, DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT,
    GetCurrentProcess, GetExitCodeProcess, InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST,
    OpenProcess, OpenProcessToken, PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    PROC_THREAD_ATTRIBUTE_JOB_LIST, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, ResumeThread, STARTF_USESTDHANDLES,
    STARTUPINFOEXW, TerminateProcess, UpdateProcThreadAttribute, WaitForSingleObject,
};
use windows::core::{BOOL, PCWSTR, PWSTR};

type NativeResult<T> = Result<T, &'static str>;
type Writer = Arc<Mutex<io::Stdout>>;
const TICK: Duration = Duration::from_millis(20);
const CLOSE_LIMIT: Duration = Duration::from_secs(8);
const CANCELED: u32 = 1223;
const MAX_OBSERVED_MEMBERS: usize = 4096;

#[link(name = "ucrt")]
unsafe extern "C" {
    fn _get_osfhandle(fd: i32) -> isize;
    fn _close(fd: i32) -> i32;
}

struct Handle(HANDLE);
impl Handle {
    fn new(handle: HANDLE) -> NativeResult<Self> {
        if handle.is_invalid() { Err("invalid-handle") } else { Ok(Self(handle)) }
    }
    fn raw(&self) -> HANDLE { self.0 }
    fn into_file(self) -> File {
        let raw = self.0.0;
        std::mem::forget(self);
        // This owned, non-inheritable handle transfers to File exactly once.
        unsafe { File::from_raw_handle(raw) }
    }
}
impl Drop for Handle {
    fn drop(&mut self) { let _ = unsafe { CloseHandle(self.0) }; }
}

struct Job(Handle);
impl Job {
    fn create() -> NativeResult<Self> {
        let handle = Handle::new(unsafe { CreateJobObjectW(None, PCWSTR::null()) }
            .map_err(|_| "job-create")?)?;
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        // Unnamed job; no inheritable handle, no permitted breakaway flags.
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        unsafe {
            SetInformationJobObject(handle.raw(), JobObjectExtendedLimitInformation,
                (&raw const limits).cast(), size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32)
        }.map_err(|_| "job-limits")?;
        let mut observed = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        unsafe {
            QueryInformationJobObject(Some(handle.raw()), JobObjectExtendedLimitInformation,
                (&raw mut observed).cast(), size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32, None)
        }.map_err(|_| "job-limit-readback")?;
        let flags = observed.BasicLimitInformation.LimitFlags.0;
        if flags & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.0 == 0 ||
            flags & (JOB_OBJECT_LIMIT_BREAKAWAY_OK.0 | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK.0) != 0 {
            return Err("job-limits-unverified");
        }
        Ok(Self(handle))
    }
    fn raw(&self) -> HANDLE { self.0.raw() }
    fn contains(&self, process: HANDLE) -> NativeResult<bool> {
        let mut belongs = BOOL(0);
        unsafe { IsProcessInJob(process, Some(self.raw()), &mut belongs) }
            .map_err(|_| "job-membership")?;
        Ok(belongs.as_bool())
    }
    fn assign_self(&self) -> NativeResult<()> {
        let process = unsafe { GetCurrentProcess() };
        unsafe { AssignProcessToJobObject(self.raw(), process) }.map_err(|_| "job-self")?;
        if !self.contains(process)? { return Err("job-self-unverified"); }
        Ok(())
    }
    fn active(&self) -> NativeResult<u32> {
        let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        unsafe {
            QueryInformationJobObject(Some(self.raw()), JobObjectBasicAccountingInformation,
                (&raw mut accounting).cast(), size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32, None)
        }.map_err(|_| "job-accounting")?;
        Ok(accounting.ActiveProcesses)
    }
    fn terminate(&self) -> NativeResult<()> {
        unsafe { TerminateJobObject(self.raw(), CANCELED) }.map_err(|_| "job-terminate")
    }
    fn capture_members(&self, root_pid: Option<u32>) -> NativeResult<Vec<Handle>> {
        // Query a bounded, properly aligned variable-length ProcessIdList.
        let offset = std::mem::offset_of!(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList);
        let capacity_bytes = offset + MAX_OBSERVED_MEMBERS * size_of::<usize>();
        let mut words = vec![0usize; capacity_bytes.div_ceil(size_of::<usize>())];
        unsafe {
            QueryInformationJobObject(Some(self.raw()), JobObjectBasicProcessIdList,
                words.as_mut_ptr().cast(), capacity_bytes as u32, None)
        }.map_err(|_| "job-members")?;
        let list = words.as_ptr().cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>();
        let assigned = unsafe { (*list).NumberOfAssignedProcesses } as usize;
        let count = unsafe { (*list).NumberOfProcessIdsInList } as usize;
        if assigned != count || count > MAX_OBSERVED_MEMBERS { return Err("job-member-overflow"); }
        // The returned count was validated against the allocated list length.
        let ids = unsafe {
            std::slice::from_raw_parts(words.as_ptr().cast::<u8>().add(offset).cast::<usize>(), count)
        };
        let mut handles = Vec::with_capacity(count);
        for &id in ids {
            let pid = u32::try_from(id).map_err(|_| "job-member-id")?;
            if Some(pid) == root_pid { continue; } // already retaining the root process handle
            let handle = Handle::new(unsafe {
                OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
            }.map_err(|_| "job-member-unobserved")?)?;
            // A PID is not identity; verify the retained handle still belongs.
            if !self.contains(handle.raw())? { return Err("job-member-changed"); }
            handles.push(handle);
        }
        Ok(handles)
    }
}
fn wait_active(job: &Job, desired: u32, deadline: Instant) -> bool {
    loop {
        match job.active() {
            Ok(active) if active == desired => return true,
            Ok(_) if Instant::now() < deadline => thread::sleep(TICK),
            _ => return false,
        }
    }
}
fn wait_process(process: HANDLE, deadline: Instant) -> bool {
    let wait = deadline.saturating_duration_since(Instant::now()).as_millis().min(u32::MAX as u128) as u32;
    (unsafe { WaitForSingleObject(process, wait) }) == WAIT_OBJECT_0
}
fn exit_code(process: HANDLE) -> Option<u32> {
    let mut exit = 0u32;
    unsafe { GetExitCodeProcess(process, &mut exit) }.ok().map(|_| exit)
}

fn non_elevated() -> NativeResult<()> {
    let mut token = HANDLE::default();
    unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) }.map_err(|_| "token-open")?;
    let token = Handle::new(token)?;
    let mut elevation = TOKEN_ELEVATION::default();
    let mut written = 0u32;
    unsafe {
        GetTokenInformation(token.raw(), TokenElevation, Some((&raw mut elevation).cast()),
            size_of::<TOKEN_ELEVATION>() as u32, &mut written)
    }.map_err(|_| "token-elevation")?;
    if written < size_of::<TOKEN_ELEVATION>() as u32 || elevation.TokenIsElevated != 0 {
        return Err("token-not-ordinary");
    }
    Ok(())
}

/// Node's extra private stdio pipe, verified in real Windows acceptance before
/// enabling. Duplicate to a Rust-owned handle and close the original CRT fd;
/// never adopt the same CRT handle twice or fall back to a shared control pipe.
fn input_channel() -> NativeResult<File> {
    let original = unsafe { _get_osfhandle(3) };
    if original <= 0 { return Err("input-fd"); }
    let process = unsafe { GetCurrentProcess() };
    let mut duplicate = HANDLE::default();
    unsafe {
        DuplicateHandle(process, HANDLE(original as *mut c_void), process, &mut duplicate,
            0, false, DUPLICATE_SAME_ACCESS)
    }.map_err(|_| "input-duplicate")?;
    let handle = Handle::new(duplicate)?;
    if unsafe { _close(3) } != 0 { return Err("input-fd-close"); }
    Ok(handle.into_file())
}
fn system_shell() -> NativeResult<PathBuf> {
    let mut units = vec![0u16; 32_768];
    let size = unsafe { GetSystemDirectoryW(Some(&mut units)) } as usize;
    if size == 0 || size >= units.len() { return Err("system-directory"); }
    let path = PathBuf::from(OsString::from_wide(&units[..size]))
        .join("WindowsPowerShell").join("v1.0").join("powershell.exe");
    if !path.is_absolute() || !path.is_file() { return Err("system-powershell"); }
    Ok(path)
}
fn wide(path: &Path) -> NativeResult<Vec<u16>> {
    let mut units: Vec<u16> = path.as_os_str().encode_wide().collect();
    if units.is_empty() || units.len() >= 32_767 || units.contains(&0) { return Err("path"); }
    units.push(0);
    Ok(units)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PrepareRequest { root: String, cols: u16, rows: u16 }
struct Prepared {
    root: PathBuf,
    shell: PathBuf,
    cols: u16,
    rows: u16,
    input_source: Option<File>,
}
fn prepare(data: &[u8]) -> NativeResult<Prepared> {
    let args: PrepareRequest = serde_json::from_slice(data).map_err(|_| "prepare-shape")?;
    if !(2..=300).contains(&args.cols) || !(2..=200).contains(&args.rows) { return Err("viewport"); }
    let root = PathBuf::from(args.root);
    if !root.is_absolute() || !root.is_dir() || wide(&root).is_err() { return Err("root"); }
    non_elevated()?;
    Ok(Prepared {
        root, shell: system_shell()?, cols: args.cols, rows: args.rows, input_source: Some(input_channel()?),
    })
}

fn pipe() -> NativeResult<(Handle, Handle)> {
    let mut read = HANDLE::default();
    let mut write = HANDLE::default();
    unsafe { CreatePipe(&mut read, &mut write, None, 0) }.map_err(|_| "conpty-pipe")?;
    Ok((Handle::new(read)?, Handle::new(write)?))
}
struct Pty {
    console: Option<HPCON>,
    input: Option<File>,
    output: Option<File>,
}
impl Pty {
    fn create(cols: u16, rows: u16) -> NativeResult<Self> {
        let (input_read, input_write) = pipe()?;
        let (output_read, output_write) = pipe()?;
        let console = unsafe {
            CreatePseudoConsole(COORD { X: cols as i16, Y: rows as i16 }, input_read.raw(), output_write.raw(), 0)
        }.map_err(|_| "conpty-create")?;
        // Only the hosting ends remain. ConPTY owns the opposite ends.
        drop(input_read);
        drop(output_write);
        Ok(Self { console: Some(console), input: Some(input_write.into_file()), output: Some(output_read.into_file()) })
    }
    fn resize(&self, cols: u16, rows: u16) -> NativeResult<()> {
        let console = self.console.ok_or("conpty-closed")?;
        unsafe { ResizePseudoConsole(console, COORD { X: cols as i16, Y: rows as i16 }) }.map_err(|_| "conpty-resize")
    }
}

/// Backing memory must outlive CreateProcessW and DeleteProcThreadAttributeList.
struct Attributes {
    raw: LPPROC_THREAD_ATTRIBUTE_LIST,
    _memory: Vec<usize>,
}
impl Attributes {
    fn create(console: HPCON) -> NativeResult<Self> {
        let mut bytes = 0usize;
        // Sizing call is expected to fail with insufficient buffer.
        let _ = unsafe { InitializeProcThreadAttributeList(None, 2, None, &mut bytes) };
        if bytes == 0 || bytes > 65_536 { return Err("attributes-size"); }
        let mut memory = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        let raw = LPPROC_THREAD_ATTRIBUTE_LIST(memory.as_mut_ptr().cast());
        unsafe { InitializeProcThreadAttributeList(Some(raw), 2, None, &mut bytes) }.map_err(|_| "attributes-init")?;
        let this = Self { raw, _memory: memory };
        // Microsoft's ConPTY example passes HPCON itself as lpValue, not a
        // pointer to a caller-supplied handle or a generic inherited handle.
        unsafe {
            UpdateProcThreadAttribute(this.raw, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
                Some(console.0 as *const c_void), size_of::<HPCON>(), None, None)
        }.map_err(|_| "attributes-console")?;
        // The call-site Job List cell lives until after this attribute list.
        Ok(this)
    }
    fn add_job(&self, jobs: &[HANDLE; 1]) -> NativeResult<()> {
        unsafe {
            UpdateProcThreadAttribute(self.raw, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST as usize,
                Some(jobs.as_ptr().cast()), size_of::<[HANDLE; 1]>(), None, None)
        }.map_err(|_| "attributes-job")
    }
}
impl Drop for Attributes {
    fn drop(&mut self) { unsafe { DeleteProcThreadAttributeList(self.raw) }; }
}

struct RootProcess { process: Handle, thread: Handle, pid: u32 }
fn create_suspended(spec: &Prepared, pty: &Pty, inner: &Job) -> NativeResult<RootProcess> {
    let console = pty.console.ok_or("conpty-closed")?;
    let application = wide(&spec.shell)?;
    let cwd = wide(&spec.root)?;
    // Fixed application path + fixed interactive arguments. No shell: true,
    // profile, script, user-supplied switches or environment expansion.
    let mut command = vec![b'"' as u16];
    command.extend_from_slice(&application[..application.len() - 1]);
    command.extend("\" -NoLogo -NoProfile".encode_utf16());
    command.push(0);
    let jobs = [inner.raw()];
    let attrs = Attributes::create(console)?;
    attrs.add_job(&jobs)?;
    let mut startup = STARTUPINFOEXW::default();
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    // Prevent Windows from copying this helper's redirected frame-protocol stdio
    // pipes into the child PEB; with STARTF_USESTDHANDLES and null handles the
    // child binds its standard streams to the attached ConPTY instead.
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.lpAttributeList = attrs.raw;
    let mut process = PROCESS_INFORMATION::default();
    unsafe {
        CreateProcessW(PCWSTR(application.as_ptr()), Some(PWSTR(command.as_mut_ptr())),
            None, None, false, CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT, None,
            PCWSTR(cwd.as_ptr()), &startup.StartupInfo, &mut process)
    }.map_err(|_| "shell-create")?;
    // Both handles refer to the actual suspended process. Adopt before checking
    // membership so incomplete startup still has a retained process witness.
    let process_handle = Handle::new(process.hProcess)?;
    let thread_handle = match Handle::new(process.hThread) {
        Ok(handle) => handle,
        Err(error) => {
            // Never drop a created suspended process solely because its
            // thread handle was unusable; terminate the exact process.
            let _ = unsafe { TerminateProcess(process_handle.raw(), CANCELED) };
            let _ = wait_process(process_handle.raw(), Instant::now() + CLOSE_LIMIT);
            return Err(error);
        }
    };
    Ok(RootProcess { process: process_handle, thread: thread_handle, pid: process.dwProcessId })
}

fn send(writer: &Writer, tag: Tag, data: &[u8]) -> bool {
    writer.lock().ok().is_some_and(|mut stdout| wire::write_frame(&mut *stdout, tag, data).is_ok())
}
struct StopGate {
    stopped: AtomicBool,
    resume_lock: Mutex<()>,
}
impl StopGate {
    fn new() -> Self {
        Self { stopped: AtomicBool::new(false), resume_lock: Mutex::new(()) }
    }
    fn is_stopped(&self) -> bool { self.stopped.load(Ordering::SeqCst) }
    fn stop(&self) {
        // The kernel ResumeThread call and STOP linearize under one native lock.
        // If STOP won, a suspended shell can never resume later.
        let _guard = self.resume_lock.lock().unwrap_or_else(|poison| poison.into_inner());
        self.stopped.store(true, Ordering::SeqCst);
    }
    fn resume(&self, child_thread: HANDLE) -> Option<u32> {
        let _guard = self.resume_lock.lock().ok()?;
        if self.is_stopped() { None } else { Some(unsafe { ResumeThread(child_thread) }) }
    }
}
fn fail_flag(stopping: &StopGate, fault: &AtomicBool) {
    fault.store(true, Ordering::SeqCst);
    stopping.stop();
}
fn control_reader(sender: SyncSender<Frame>, stopping: Arc<StopGate>, fault: Arc<AtomicBool>) {
    let stdin = io::stdin();
    let mut reader = stdin.lock();
    loop {
        match wire::read_frame(&mut reader) {
            Ok(Some(frame)) if frame.tag == Tag::Stop => {
                stopping.stop();
                break;
            }
            Ok(Some(frame)) if matches!(frame.tag, Tag::Prepare | Tag::Commit | Tag::Resize) => {
                if stopping.is_stopped() { break; }
                if sender.try_send(frame).is_err() { fail_flag(&stopping, &fault); break; }
            }
            Ok(None) => { stopping.stop(); break; }
            _ => { fail_flag(&stopping, &fault); break; }
        }
    }
}
fn input_worker(mut source: File, mut target: File, writer: Writer, stopping: Arc<StopGate>,
    running: Arc<AtomicBool>, fault: Arc<AtomicBool>) {
    let mut expected = 1u32;
    while !stopping.is_stopped() {
        let mut packet = match wire::read_frame(&mut source) {
            Ok(Some(packet)) => packet,
            Ok(None) => { stopping.stop(); break; }
            Err(_) => {
                if !stopping.is_stopped() { fail_flag(&stopping, &fault); }
                break;
            }
        };
        let Some((seq, data)) = wire::decode_input(&packet.data) else {
            packet.data.fill(0); fail_flag(&stopping, &fault); break;
        };
        if packet.tag != Tag::Input || seq != expected || !running.load(Ordering::SeqCst) {
            packet.data.fill(0); fail_flag(&stopping, &fault); break;
        }
        if stopping.is_stopped() { packet.data.fill(0); break; }
        // An input already handed to the OS cannot be recalled. Do not begin a
        // new write after observing STOP, and never ACK a partial/failing write.
        let len = data.len();
        let written = target.write_all(data);
        packet.data.fill(0);
        if written.is_err() {
            if !stopping.is_stopped() { fail_flag(&stopping, &fault); }
            break;
        }
        if stopping.is_stopped() { break; }
        if !send(&writer, Tag::InputAck, &wire::encode_ack(seq, len).unwrap()) {
            fail_flag(&stopping, &fault); break;
        }
        let Some(next) = expected.checked_add(1) else { fail_flag(&stopping, &fault); break; };
        expected = next;
    }
    // Both input handles are owned by this worker and drop on exit.
}
fn output_worker(mut source: File, writer: Writer, stopping: Arc<StopGate>, fault: Arc<AtomicBool>) -> bool {
    let mut buffer = vec![0u8; wire::MAX_TERMINAL_BYTES];
    loop {
        match source.read(&mut buffer) {
            Ok(0) => { stopping.stop(); return true; },
            Ok(n) => {
                // Always drain regardless of stop; ClosePseudoConsole can depend
                // on an independent reader. Main decides what is still visible.
                let ok = send(&writer, Tag::Output, &buffer[..n]);
                buffer[..n].fill(0);
                if !ok { fail_flag(&stopping, &fault); return false; }
            }
            Err(error) if error.kind() == io::ErrorKind::BrokenPipe || error.raw_os_error() == Some(109) => {
                stopping.stop(); return true;
            },
            Err(_) => { fail_flag(&stopping, &fault); return false; }
        }
    }
}
fn join_input(worker: JoinHandle<()>, deadline: Instant) -> bool {
    // Private data FD may still be blocked reading/writing after STOP. The
    // dedicated worker is cancelled, not the control or output drain thread.
    while !worker.is_finished() && Instant::now() < deadline {
        let _ = unsafe { CancelSynchronousIo(HANDLE(worker.as_raw_handle())) };
        thread::sleep(TICK);
    }
    worker.is_finished() && worker.join().is_ok()
}
fn join_output(worker: JoinHandle<bool>, deadline: Instant) -> bool {
    while !worker.is_finished() && Instant::now() < deadline { thread::sleep(TICK); }
    worker.is_finished() && worker.join().unwrap_or(false)
}
fn close_console(console: HPCON, deadline: Instant) -> bool {
    // Close may block while conhost sends final output. Keep its output worker
    // draining and wait with a bounded deadline; absence of proof is failure.
    let Ok(worker) = thread::Builder::new().name("terminal-console-close".into()).spawn(move || unsafe {
        ClosePseudoConsole(console);
    }) else { return false; };
    while !worker.is_finished() && Instant::now() < deadline { thread::sleep(TICK); }
    worker.is_finished() && worker.join().is_ok()
}

pub fn run() -> i32 {
    let writer = Arc::new(Mutex::new(io::stdout()));
    // Before any possible shell creation, put the helper itself in its lifetime
    // job (all children inherit it). On nesting/assignment failure do not use
    // another launcher or assign a running child afterwards.
    let outer = match Job::create() {
        Ok(job) => job, Err(_) => { send(&writer, Tag::Failed, &[]); return 1; }
    };
    if outer.assign_self().is_err() { send(&writer, Tag::Failed, &[]); return 1; }
    // Closing this handle would kill the helper too. Keep the unnamed,
    // non-inherited handle until actual process exit, including abnormal exit.
    let outer = ManuallyDrop::new(outer);
    let inner = match Job::create() {
        Ok(job) => job, Err(_) => { send(&writer, Tag::Failed, &[]); return 1; }
    };

    let stopping = Arc::new(StopGate::new());
    let running = Arc::new(AtomicBool::new(false));
    let fault = Arc::new(AtomicBool::new(false));
    let (control_tx, control_rx): (SyncSender<Frame>, Receiver<Frame>) = mpsc::sync_channel(4);
    let control = thread::Builder::new().name("terminal-control".into()).spawn({
        let stopping = stopping.clone(); let fault = fault.clone();
        move || control_reader(control_tx, stopping, fault)
    });
    if control.is_err() { fail_flag(&stopping, &fault); }

    let mut state = ControlState::new();
    let mut spec: Option<Prepared> = None;
    let mut pty: Option<Pty> = None;
    let mut root: Option<RootProcess> = None;
    let mut attempted_create = false;
    let mut verified_child_membership = false;
    let mut input: Option<JoinHandle<()>> = None;
    let mut output: Option<JoinHandle<bool>> = None;
    let mut root_exit: Option<u32> = None;

    while !stopping.is_stopped() {
        if let Some(child) = &root {
            match unsafe { WaitForSingleObject(child.process.raw(), 0) } {
                WAIT_OBJECT_0 => {
                    root_exit = exit_code(child.process.raw());
                    if let Some(code) = root_exit { let _ = send(&writer, Tag::RootExited, &code.to_le_bytes()); }
                    else { fault.store(true, Ordering::SeqCst); }
                    break;
                }
                WAIT_TIMEOUT => {},
                _ => { fail_flag(&stopping, &fault); break; }
            }
        }
        let packet = match control_rx.recv_timeout(TICK) {
            Ok(packet) => packet,
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => break,
        };
        if stopping.is_stopped() { break; }
        if !state.accept(packet.tag) { fail_flag(&stopping, &fault); break; }
        match packet.tag {
            Tag::Prepare => {
                match prepare(&packet.data) {
                    Ok(prepared) if !stopping.is_stopped() && state.mark_prepared() => {
                        spec = Some(prepared);
                        if !send(&writer, Tag::Prepared, &[]) { fail_flag(&stopping, &fault); }
                    }
                    _ => fail_flag(&stopping, &fault),
                }
            }
            Tag::Commit => {
                let Some(prepared) = spec.as_mut() else { fail_flag(&stopping, &fault); break; };
                let Ok(mut terminal) = Pty::create(prepared.cols, prepared.rows) else {
                    fail_flag(&stopping, &fault); break;
                };
                let Some(reader) = terminal.output.take() else { fail_flag(&stopping, &fault); pty = Some(terminal); break; };
                let drain = thread::Builder::new().name("terminal-output".into()).spawn({
                    let writer = writer.clone(); let stopping = stopping.clone(); let fault = fault.clone();
                    move || output_worker(reader, writer, stopping, fault)
                });
                pty = Some(terminal);
                let Ok(drain) = drain else { fail_flag(&stopping, &fault); break; };
                output = Some(drain);
                if stopping.is_stopped() { break; }

                // All possible command execution remains suspended until actual
                // outer AND inner job membership is observed.
                attempted_create = true;
                let Ok(child) = create_suspended(prepared, pty.as_ref().unwrap(), &inner) else {
                    fail_flag(&stopping, &fault); break;
                };
                root = Some(child);
                let child = root.as_ref().unwrap();
                if outer.contains(child.process.raw()) != Ok(true) || inner.contains(child.process.raw()) != Ok(true) {
                    // Still suspended: terminate the exact retained process handle
                    // even if the expected Job membership was not established.
                    let _ = unsafe { TerminateProcess(child.process.raw(), CANCELED) };
                    fail_flag(&stopping, &fault); break;
                }
                verified_child_membership = true;
                if stopping.is_stopped() { break; }
                let (Some(source), Some(target)) = (prepared.input_source.take(), pty.as_mut().unwrap().input.take()) else {
                    fail_flag(&stopping, &fault); break;
                };
                let input_thread = thread::Builder::new().name("terminal-input".into()).spawn({
                    let writer = writer.clone(); let stopping = stopping.clone(); let running = running.clone(); let fault = fault.clone();
                    move || input_worker(source, target, writer, stopping, running, fault)
                });
                let Ok(input_thread) = input_thread else { fail_flag(&stopping, &fault); break; };
                input = Some(input_thread);
                if stopping.is_stopped() { break; }
                let Some(previous_suspend_count) = stopping.resume(child.thread.raw()) else { break; };
                if previous_suspend_count != 1 { fail_flag(&stopping, &fault); break; }
                if stopping.is_stopped() || !state.mark_running() { break; }
                running.store(true, Ordering::SeqCst);
                if !send(&writer, Tag::Running, &[]) { fail_flag(&stopping, &fault); }
            }
            Tag::Resize => {
                let Some((cols, rows)) = wire::decode_viewport(&packet.data) else {
                    fail_flag(&stopping, &fault); break;
                };
                let Some(terminal) = &pty else { fail_flag(&stopping, &fault); break; };
                if terminal.resize(cols, rows).is_err() || !send(&writer, Tag::Resized, &packet.data) {
                    fail_flag(&stopping, &fault);
                }
            }
            Tag::Stop => break,
            _ => { fail_flag(&stopping, &fault); break; }
        }
    }
    stopping.stop();
    running.store(false, Ordering::SeqCst);
    let _ = state.accept(Tag::Stop);
    if fault.load(Ordering::SeqCst) { let _ = send(&writer, Tag::Failed, &[]); }

    // Capture actual member handles BEFORE terminating. PID lookup alone does
    // not count as evidence; if a member cannot be retained or membership
    // cannot be verified we still terminate but refuse a settled receipt.
    let members = inner.capture_members(root.as_ref().map(|root| root.pid));
    let terminated = if inner.active() == Ok(0) { true } else { inner.terminate().is_ok() };
    let cleanup_deadline = Instant::now() + CLOSE_LIMIT;
    let root_evidence = match &root {
        Some(child) if wait_process(child.process.raw(), cleanup_deadline) => {
            match exit_code(child.process.raw()) {
                Some(exit) if root_exit.is_none() || root_exit == Some(exit) => RootEvidence::Exited(exit),
                _ => RootEvidence::Unknown,
            }
        }
        Some(_) => RootEvidence::Unknown,
        None if !attempted_create => RootEvidence::NotCreated,
        None => RootEvidence::Unknown,
    };
    let members_exited = match members {
        Ok(handles) => handles.iter().all(|handle| wait_process(handle.raw(), cleanup_deadline)),
        Err(_) => false,
    };
    let inner_empty = terminated && wait_active(&inner, 0, cleanup_deadline);

    let input_closed = match input {
        Some(worker) => join_input(worker, cleanup_deadline),
        None => {
            // No input worker was launched; these unconsumed handles close here.
            if let Some(prepared) = &mut spec { drop(prepared.input_source.take()); }
            if let Some(terminal) = &mut pty { drop(terminal.input.take()); }
            true
        }
    };
    let (console_closed, output_drained) = match &mut pty {
        Some(terminal) => {
            let drained_worker = output.is_some();
            let closed = match terminal.console.take() {
                Some(console) => close_console(console, cleanup_deadline),
                None => false,
            };
            let drained = match output {
                Some(worker) => join_output(worker, cleanup_deadline),
                None => { drop(terminal.output.take()); false },
            };
            (closed, drained_worker && drained)
        }
        None => (true, true), // no console, hence no output worker or pending bytes
    };
    // The lifetime job must contain only this helper after closing ConPTY and
    // the inner job members. Extra/unobserved active members cannot be reported
    // as settled. Process exit subsequently closes the outer kill-on-close job.
    let outer_verified = outer.contains(unsafe { GetCurrentProcess() }) == Ok(true)
        && (root.is_none() || verified_child_membership)
        && wait_active(&outer, 1, cleanup_deadline);
    let facts = CleanupFacts {
        outer_verified, inner_empty: inner_empty && inner.active() == Ok(0), root: root_evidence,
        members_exited, console_closed, input_closed, output_drained,
    };
    match wire::reaped_payload(facts) {
        Some(payload) if send(&writer, Tag::Reaped, &payload) => 0,
        _ => 1,
    }
}

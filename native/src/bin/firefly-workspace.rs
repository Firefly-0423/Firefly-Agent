//! Private Main-to-helper protocol. stdin/stdout only; no shell, path-based leaf I/O or test hooks.
use firefly_screenshot::workspace_access::{
    self, BatchCommitStatus, BatchItemSpec, Identity, OpaqueId, Snapshot, WorkspaceBackend,
    WorkspaceBatch, WorkspaceFile, WorkspaceRoot, WriteMode,
};
use serde::Deserialize;
use serde_json::json;
use std::{
    ffi::OsString,
    io::{self, BufRead, Read, Write},
    path::PathBuf,
};
#[derive(Debug)]
struct Failure { code: &'static str, reason: workspace_access::ErrorReason }
impl From<&'static str> for Failure {
    fn from(code: &'static str) -> Self {
        use workspace_access::ErrorReason;
        Self { code, reason: match code {
            "workspace-budget" => ErrorReason::Budget,
            "workspace-unsupported-platform" => ErrorReason::UnsupportedPlatform,
            "workspace-input" | "workspace-output" | "workspace-parent" => ErrorReason::Io,
            _ => ErrorReason::Protocol,
        } }
    }
}
impl From<workspace_access::WorkspaceError> for Failure {
    fn from(error: workspace_access::WorkspaceError) -> Self {
        Self { code: error.code(), reason: error.reason() }
    }
}
#[derive(serde::Serialize)]
struct ErrorFrame {
    #[serde(rename = "type")]
    kind: &'static str,
    version: u8,
    code: &'static str,
    reason: workspace_access::ErrorReason,
}
fn error_frame(version: u8, failure: Failure) -> serde_json::Value {
    serde_json::to_value(ErrorFrame { kind: "error", version, code: failure.code, reason: failure.reason }).expect("fixed error frame")
}
const MAX_FRAME: usize = workspace_access::MAX_BYTES * 2 + 128 * 1024;
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case", rename_all_fields = "camelCase", deny_unknown_fields)]
enum Command {
    Read { version: u8, components: Vec<String>, max_bytes: usize },
    PinLessonSources { version: u8, sources: Vec<Vec<String>>, max_bytes: usize },
    PrepareLessonRules { version: u8 },
    Stat { version: u8, components: Vec<String> },
    List { version: u8, components: Vec<String> },
    PrepareWrite { version: u8, components: Vec<String>, create_parents: bool },
    Commit { version: u8, mode: WriteMode, bytes_hex: String },
    PrepareBatch { version: u8, items: Vec<BatchItemSpec> },
    ReadBatchBefore { version: u8, index: usize },
    CommitBatchItem { version: u8, index: usize, bytes_hex: Option<String> },
    Release { version: u8 },
}
impl Command {
    fn version(&self) -> u8 { match self {
        Self::PinLessonSources { version, .. } | Self::PrepareLessonRules { version, .. } | Self::Read { version, .. } | Self::Stat { version, .. } | Self::List { version, .. } |
        Self::PrepareWrite { version, .. } | Self::Commit { version, .. } |
        Self::PrepareBatch { version, .. } | Self::ReadBatchBefore { version, .. } | Self::CommitBatchItem { version, .. } |
        Self::Release { version } => *version,
    } }
}
fn command(reader: &mut impl BufRead, expected_version: u8) -> Result<Command, &'static str> {
    let mut line = Vec::new();
    reader.take((MAX_FRAME+1) as u64).read_until(b'\n', &mut line).map_err(|_| "workspace-input")?;
    if line.len() > MAX_FRAME || line.last() != Some(&b'\n') { return Err("workspace-protocol"); }
    let command: Command = serde_json::from_slice(&line).map_err(|_| "workspace-protocol")?;
    if command.version() != expected_version { return Err("workspace-protocol"); }
    Ok(command)
}
fn emit(event: serde_json::Value) -> Result<(), &'static str> {
    let mut bytes = serde_json::to_vec(&event).map_err(|_| "workspace-output")?;
    if bytes.len() > MAX_FRAME { return Err("workspace-budget"); }
    bytes.push(b'\n');
    io::stdout().lock().write_all(&bytes).and_then(|_| io::stdout().flush()).map_err(|_| "workspace-output")
}
fn snapshot(version: u8, value: Snapshot) -> Result<(), &'static str> {
    emit(json!({"type":"snapshot", "version":version, "snapshot":value}))
}
#[cfg(windows)]
fn watchdog(parent: u32, deadline: u32) -> Result<(), &'static str> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows::Win32::{Foundation::{HANDLE, WAIT_TIMEOUT}, System::Threading::{OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject}};
    let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, parent) }.map_err(|_| "workspace-parent")?;
    let handle = unsafe { OwnedHandle::from_raw_handle(handle.0) };
    if unsafe { WaitForSingleObject(HANDLE(handle.as_raw_handle()), 0) } != WAIT_TIMEOUT { return Err("workspace-parent"); }
    std::thread::spawn(move || {
        let _ = unsafe { WaitForSingleObject(HANDLE(handle.as_raw_handle()), deadline) };
        // OS process teardown closes leases even during blocked stdin/stdout or native I/O.
        std::process::exit(75);
    });
    Ok(())
}
#[cfg(not(windows))]
fn watchdog(_: u32, _: u32) -> Result<(), &'static str> { Err("workspace-unsupported-platform") }

struct CliConfig {
    root: PathBuf,
    parent: u32,
    deadline: u32,
    strict: Option<Identity>,
}
fn parse_cli(args: &[OsString]) -> Result<CliConfig, (u8, Failure)> {
    let has_strict_flag = args.iter().any(|a| a.to_str() == Some("--strict"));
    let version = if has_strict_flag { 2 } else { 1 };
    let expected_len = if has_strict_flag { 11 } else { 6 };
    if args.len() != expected_len { return Err((version, "workspace-cli".into())); }
    let mut root = None;
    let mut parent = None;
    let mut deadline = None;
    let mut strict_seen = false;
    let mut expected_device = None;
    let mut expected_file = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].to_str() {
            Some("--strict") if !strict_seen => { strict_seen = true; i += 1; }
            Some("--root") if root.is_none() && i + 1 < args.len() => { root = Some(PathBuf::from(&args[i + 1])); i += 2; }
            Some("--parent-pid") if parent.is_none() && i + 1 < args.len() => { parent = args[i + 1].to_str().and_then(|s| s.parse::<u32>().ok()); i += 2; }
            Some("--deadline-ms") if deadline.is_none() && i + 1 < args.len() => { deadline = args[i + 1].to_str().and_then(|s| s.parse::<u32>().ok()); i += 2; }
            Some("--expected-device-id") if has_strict_flag && expected_device.is_none() && i + 1 < args.len() => {
                expected_device = args[i + 1].to_str().and_then(|s| OpaqueId::parse_hex(s).ok()); i += 2;
            }
            Some("--expected-file-id") if has_strict_flag && expected_file.is_none() && i + 1 < args.len() => {
                expected_file = args[i + 1].to_str().and_then(|s| OpaqueId::parse_hex(s).ok()); i += 2;
            }
            _ => return Err((version, "workspace-cli".into())),
        }
    }
    let root = root.ok_or_else(|| (version, Failure::from("workspace-cli")))?;
    let parent = parent.ok_or_else(|| (version, Failure::from("workspace-cli")))?;
    let deadline = deadline.ok_or_else(|| (version, Failure::from("workspace-cli")))?;
    if parent == 0 || parent == std::process::id() || !(1..=30000).contains(&deadline) {
        return Err((version, "workspace-cli".into()));
    }
    let strict = if has_strict_flag {
        let device_id = expected_device.ok_or_else(|| (version, Failure::from("workspace-cli")))?;
        let file_id = expected_file.ok_or_else(|| (version, Failure::from("workspace-cli")))?;
        Some(Identity { device_id, file_id })
    } else { None };
    Ok(CliConfig { root, parent, deadline, strict })
}

fn run_session(version: u8, mut root: WorkspaceRoot) -> Result<(), Failure> {
    let mut reader = io::stdin().lock();
    match command(&mut reader, version)? {
        Command::PrepareBatch { items, .. } if version == 2 => {
            let mut batch = root.prepare_batch(&items)?;
            let total = batch.prepared().len();
            let mut metadata = Vec::with_capacity(total);
            for item in batch.prepared() {
                let before = &item.before;
                if before.bytes.as_ref().is_some_and(|bytes| bytes.len() > workspace_access::MAX_BYTES) {
                    return Err("workspace-budget".into());
                }
                metadata.push(json!({
                    "index":item.index, "op":item.op,
                    "before":{
                        "exists":before.exists, "kind":before.kind, "size":before.size,
                        "identity":before.identity, "canonicalPath":before.canonical_path, "bytesHex":null,
                    },
                    "destinationCanonicalPath":item.destination_canonical_path,
                }));
            }
            emit(json!({"type":"batch-prepared", "version":2, "items":metadata}))?;
            let mut next_before_index = 0usize;
            let mut commit_started = false;
            let mut expected_index = 0usize;
            let mut sealed = false;
            loop {
                match command(&mut reader, 2)? {
                    Command::Release { .. } => break,
                    Command::ReadBatchBefore { index, .. } => {
                        if commit_started || index != next_before_index || index >= total {
                            return Err("workspace-protocol".into());
                        }
                        let bytes_hex = batch.prepared()[index].before.bytes.as_deref().map(workspace_access::encode_hex);
                        emit(json!({"type":"batch-item-before", "version":2, "index":index, "bytesHex":bytes_hex}))?;
                        next_before_index += 1;
                    }
                    Command::CommitBatchItem { index, bytes_hex, .. } => {
                        commit_started = true;
                        if sealed || index != expected_index || index >= total {
                            return Err("workspace-protocol".into());
                        }
                        let bytes = match bytes_hex {
                            Some(hex) => Some(workspace_access::decode_hex(&hex).map_err(|_| "workspace-protocol")?),
                            None => None,
                        };
                        let mut receipt = batch.commit_item(index, bytes.as_deref())?;
                        let committed = receipt.status == BatchCommitStatus::Committed;
                        // Preimages were prepared already; callers retain the sent after-bytes.
                        // Two bodies can exceed MAX_FRAME after a successful mutation.
                        receipt.before.bytes = None;
                        if let Some(after) = receipt.after.as_mut() { after.bytes = None; }
                        emit(json!({
                            "type": "batch-item-receipt",
                            "version": 2,
                            "index": receipt.index,
                            "op": receipt.op,
                            "status": receipt.status,
                            "before": receipt.before,
                            "after": receipt.after,
                            "error": receipt.error,
                        }))?;
                        if committed { expected_index += 1; } else { sealed = true; }
                    }
                    _ => return Err("workspace-protocol".into()),
                }
            }
            drop(batch); drop(root);
            emit(json!({"type":"released", "version":2})).map_err(Into::into)
        }
        Command::PinLessonSources { sources, max_bytes, .. } if version == 2 => {
            if sources.is_empty() || sources.len() > 16 {
                return Err("workspace-budget".into());
            }
            let mut pins = Vec::with_capacity(sources.len());
            let mut observed = Vec::with_capacity(sources.len());
            for names in &sources {
                let (snapshot, pin) = root.pin_lesson_source(names, max_bytes)?;
                observed.push(snapshot);
                pins.push(pin);
            }
            emit(json!({"type":"lesson-sources", "version":2, "sources":observed}))?;
            match command(&mut reader, 2)? {
                Command::Release { .. } => {}
                Command::PrepareLessonRules { .. } => {
                    let mut lease = root.prepare_lesson_rules()?;
                    snapshot(2, lease.before().clone())?;
                    match command(&mut reader, 2)? {
                        Command::Release { .. } => {}
                        Command::Commit { mode: WriteMode::Replace, bytes_hex, .. } => {
                            if bytes_hex.len() > 32_768 { return Err("workspace-budget".into()); }
                            let bytes = workspace_access::decode_hex(&bytes_hex).map_err(|_| "workspace-protocol")?;
                            snapshot(2, lease.commit(WriteMode::Replace, &bytes)?)?;
                            if !matches!(command(&mut reader, 2)?, Command::Release { .. }) {
                                return Err("workspace-protocol".into());
                            }
                        }
                        _ => return Err("workspace-protocol".into()),
                    }
                }
                _ => return Err("workspace-protocol".into()),
            }
            drop(pins); drop(root);
            emit(json!({"type":"released", "version":2})).map_err(Into::into)
        }
        first => {
            let mut lease = match first {
                Command::Read { components, max_bytes, .. } => { snapshot(version, root.read(&components, max_bytes)?)?; None },
                Command::Stat { components, .. } => { snapshot(version, root.stat(&components)?)?; None },
                Command::List { components, .. } => { emit(json!({"type":"entries", "version":version, "entries":root.list(&components)?}))?; None },
                Command::PrepareWrite { components, create_parents, .. } => {
                    let lease = root.prepare_write(&components, create_parents)?;
                    snapshot(version, lease.before().clone())?; Some(lease)
                },
                _ => return Err("workspace-protocol".into()),
            };
            let next = command(&mut reader, version)?;
            let next = match next {
                Command::Commit { mode, bytes_hex, .. } => {
                    let bytes = workspace_access::decode_hex(&bytes_hex).map_err(|_| "workspace-protocol")?;
                    let file = lease.as_mut().ok_or("workspace-protocol")?;
                    snapshot(version, file.commit(mode, &bytes)?)?;
                    command(&mut reader, version)?
                },
                other => other,
            };
            if !matches!(next, Command::Release { .. }) { return Err("workspace-protocol".into()); }
            drop(lease); drop(root);
            emit(json!({"type":"released", "version":version})).map_err(Into::into)
        }
    }
}

fn run() -> Result<(), (u8, Failure)> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let cfg = parse_cli(&args)?;
    let version = if cfg.strict.is_some() { 2 } else { 1 };
    watchdog(cfg.parent, cfg.deadline).map_err(|e| (version, e.into()))?;
    let root = match cfg.strict {
        Some(expected) => {
            let root = WorkspaceRoot::open_strict(&cfg.root, expected).map_err(|e| (2, e.into()))?;
            let canonical_root = root.canonical_root().map_err(|e| (2, e.into()))?;
            emit(json!({
                "type": "ready",
                "version": 2,
                "mode": "strict",
                "rootIdentity": root.root_identity(),
                "canonicalRoot": canonical_root,
            })).map_err(|e| (2, e.into()))?;
            root
        }
        None => {
            let root = WorkspaceRoot::open(&cfg.root).map_err(|e| (1, e.into()))?;
            emit(json!({"type":"ready", "version":1})).map_err(|e| (1, e.into()))?;
            root
        }
    };
    run_session(version, root).map_err(|e| (version, e))
}
fn main() {
    if let Err((version, failure)) = run() {
        let _ = emit(error_frame(version, failure));
        std::process::exit(78);
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn errors_have_exact_typed_frames() {
        use workspace_access::WorkspaceError;
        for (error, code, reason) in [
            (WorkspaceError::ReparsePoint, "workspace-boundary", "reparse-point"),
            (WorkspaceError::HardLink, "workspace-boundary", "hard-link"),
            (WorkspaceError::Boundary, "workspace-boundary", "outside-root"),
            (WorkspaceError::SharingViolation, "workspace-busy", "sharing-violation"),
            (WorkspaceError::Missing, "workspace-missing", "missing"),
            (WorkspaceError::RootMissing, "workspace-root-missing", "root-missing"),
            (WorkspaceError::RootIdentityMismatch, "workspace-root-mismatch", "root-identity-mismatch"),
            (WorkspaceError::AlreadyExists, "workspace-conflict", "already-exists"),
            (WorkspaceError::BatchOverlap, "workspace-conflict", "batch-overlap"),
            (WorkspaceError::Io, "workspace-io", "io"),
        ] {
            assert_eq!(error_frame(1, error.into()), json!({"type":"error", "version":1, "code":code, "reason":reason}));
        }
        assert_eq!(error_frame(1, "workspace-protocol".into()), json!({"type":"error", "version":1, "code":"workspace-protocol", "reason":"protocol"}));
        assert_eq!(error_frame(2, WorkspaceError::RootIdentityMismatch.into()), json!({"type":"error", "version":2, "code":"workspace-root-mismatch", "reason":"root-identity-mismatch"}));
    }
    #[test]
    fn strict_commands_and_version() {
        for bytes in [b"{\"type\":\"release\",\"version\":2}\n".as_slice(),
            b"{\"type\":\"release\",\"version\":1,\"path\":\"outside\"}\n",
            b"{\"type\":\"release\",\"version\":1}",
            b"{\"type\":\"read\",\"version\":1,\"components\":[],\"maxBytes\":1,\"maxBytes\":2}\n"] {
            assert!(command(&mut std::io::Cursor::new(bytes), 1).is_err());
        }
        // Version 2 commands reject version 1 and unknown fields.
        for bytes in [
            b"{\"type\":\"release\",\"version\":1}\n".as_slice(),
            b"{\"type\":\"prepare-batch\",\"version\":2,\"items\":[],\"extra\":true}\n",
            b"{\"type\":\"commit-batch-item\",\"version\":2,\"index\":0,\"bytesHex\":null,\"extra\":1}\n",
        ] {
            assert!(command(&mut std::io::Cursor::new(bytes), 2).is_err());
        }
        assert!(command(&mut std::io::Cursor::new(b"{\"type\":\"prepare-batch\",\"version\":2,\"items\":[{\"op\":\"delete\",\"components\":[\"a.txt\"]}]}\n"), 2).is_ok());
        assert!(command(&mut std::io::Cursor::new(b"{\"type\":\"commit-batch-item\",\"version\":2,\"index\":0,\"bytesHex\":null}\n"), 2).is_ok());
        assert!(workspace_access::decode_hex("0g").is_err());
        assert!(workspace_access::decode_hex("0").is_err());
        assert_eq!(workspace_access::decode_hex("00ff").unwrap(), [0, 255]);
    }
    #[test]
    fn strict_cli_requires_exact_flags_and_valid_ids() {
        let valid_id = "0123456789abcdef0123456789abcdef";
        let args: Vec<OsString> = [
            "--root", "C:\\ws", "--parent-pid", "999999", "--deadline-ms", "5000",
            "--strict", "--expected-device-id", valid_id, "--expected-file-id", valid_id,
        ].into_iter().map(OsString::from).collect();
        let cfg = parse_cli(&args).unwrap();
        assert!(cfg.strict.is_some());
        // Missing expected-file-id or uppercase hex rejected with version 2.
        let bad_hex: Vec<OsString> = [
            "--root", "C:\\ws", "--parent-pid", "999999", "--deadline-ms", "5000",
            "--strict", "--expected-device-id", "0123456789ABCDEF0123456789ABCDEF", "--expected-file-id", valid_id,
        ].into_iter().map(OsString::from).collect();
        let (v, f) = parse_cli(&bad_hex).err().unwrap();
        assert_eq!(v, 2);
        assert_eq!(f.code, "workspace-cli");
    }
}

#![cfg(all(windows, feature = "workspace-handle"))]
use firefly_screenshot::workspace_access::{
    encode_hex, Identity, WorkspaceBackend, WorkspaceFile, WorkspaceRoot, WriteMode,
};
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
};
#[path = "support/workspace_links.rs"]
mod links;

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let base = PathBuf::from(std::env::var_os("FF_WORKSPACE_TEST_ROOT").expect("isolated test root"));
        assert!(base.is_absolute());
        let path = base.join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let (Ok(canonical), Ok(base)) = (fs::canonicalize(&self.0), fs::canonicalize(self.0.parent().unwrap())) else {
            eprintln!("fixture retained: cannot verify cleanup target {}", self.0.display());
            return;
        };
        assert_eq!(canonical.parent(), Some(base.as_path()));
        assert_eq!(canonical.file_name(), self.0.file_name());
        fs::remove_dir_all(&self.0).unwrap();
    }
}
fn parts(names: &[&str]) -> Vec<String> { names.iter().map(|s| s.to_string()).collect() }
#[test]
fn reader_writer_contention_is_not_boundary() {
    let f = Fixture::new();
    fs::write(f.0.join("file"), b"before").unwrap();
    let writer = WorkspaceRoot::open(&f.0).unwrap();
    let mut lease = writer.prepare_write(&parts(&["file"]), false).unwrap();
    let reader = WorkspaceRoot::open(&f.0).unwrap();
    let error = reader.read(&parts(&["file"]), 32).unwrap_err();
    assert_eq!(error.to_string(), "workspace-busy");
    assert_eq!(serde_json::to_value(error.reason()).unwrap(), "sharing-violation");
    assert_eq!(lease.commit(WriteMode::Replace, b"after").unwrap().bytes.unwrap(), b"after");
    drop(lease);
    assert_eq!(reader.read(&parts(&["file"]), 32).unwrap().bytes.unwrap(), b"after");
}
fn junction(link: &std::path::Path, target: &std::path::Path) {
    links::junction(link, target).expect("junction fixture creation");
}
#[test]
fn read_write_append_stat_and_handle_listing() {
    let f = Fixture::new();
    fs::write(f.0.join("Mixed.txt"), b"original").unwrap();
    let root = WorkspaceRoot::open(&f.0).unwrap();
    assert_eq!(root.read(&[], 32).unwrap().kind, firefly_screenshot::workspace_access::Kind::Directory);
    let mut file = root.prepare_write(&parts(&["mixed.TXT"]), false).unwrap();
    assert_eq!(file.before().bytes.as_deref(), Some(b"original".as_slice()));
    let id = file.before().identity;
    let after = file.commit(WriteMode::Replace, b"new").unwrap();
    assert_eq!(after.identity, id);
    assert_eq!(after.bytes.as_deref(), Some(b"new".as_slice()));
    drop(file);
    let mut file = root.prepare_write(&parts(&["Mixed.txt"]), false).unwrap();
    let after = file.commit(WriteMode::Append, b" tail").unwrap();
    assert_eq!(after.bytes.as_deref(), Some(b"new tail".as_slice()));
    drop(file);
    assert_eq!(root.stat(&parts(&["Mixed.txt"])).unwrap().size, 8);
    let entries = root.list(&[]).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].name, "Mixed.txt");
    assert_eq!(entries[0].size, 8);
    assert_eq!(root.read(&parts(&["Mixed.txt"]), 32).unwrap().bytes.unwrap(), b"new tail");
}
#[test]
fn create_missing_parents_and_file_without_truncation_during_prepare() {
    let f = Fixture::new();
    fs::write(f.0.join("keep"), b"do not truncate").unwrap();
    let root = WorkspaceRoot::open(&f.0).unwrap();
    let file = root.prepare_write(&parts(&["keep"]), true).unwrap();
    assert_eq!(fs::read(f.0.join("keep")).unwrap(), b"do not truncate");
    drop(file);
    let mut file = root.prepare_write(&parts(&["a", "b", "new"]), true).unwrap();
    assert!(!file.before().exists);
    assert!(!f.0.join("a").exists(), "prepare cannot create parents");
    assert_eq!(file.commit(WriteMode::Replace, b"created").unwrap().bytes.unwrap(), b"created");
    drop(file);
    assert_eq!(fs::read(f.0.join("a/b/new")).unwrap(), b"created");
}
#[test]
fn root_mid_leaf_reparse_fail_before_io_or_truncate() {
    let f = Fixture::new(); let outside = Fixture::new();
    fs::write(outside.0.join("sentinel"), b"external").unwrap();
    junction(&f.0.join("link"), &outside.0);
    assert!(WorkspaceRoot::open(&f.0.join("link")).is_err());
    let root = WorkspaceRoot::open(&f.0).unwrap();
    assert!(root.read(&parts(&["link", "sentinel"]), 32).is_err());
    assert!(root.list(&parts(&["link"])).is_err());
    assert!(root.stat(&parts(&["link"])).is_err());
    assert!(root.prepare_write(&parts(&["link", "sentinel"]), true).is_err());
    assert!(root.read(&parts(&["link"]), 32).is_err());
    assert!(root.prepare_write(&parts(&["link"]), false).is_err());
    assert!(root.list(&[]).is_err());
    assert_eq!(fs::read(outside.0.join("sentinel")).unwrap(), b"external");
    drop(root); fs::remove_dir(f.0.join("link")).unwrap();
}
#[test]
fn existing_hardlinks_fail_read_stat_list_and_write_without_truncation() {
    let f = Fixture::new(); let outside = Fixture::new();
    fs::write(outside.0.join("sentinel"), b"external").unwrap();
    links::hard_link(&outside.0.join("sentinel"), &f.0.join("alias")).unwrap();
    let root = WorkspaceRoot::open(&f.0).unwrap();
    assert!(root.read(&parts(&["alias"]), 32).is_err());
    assert!(root.prepare_write(&parts(&["alias"]), false).is_err());
    assert!(root.stat(&parts(&["alias"])).is_err());
    assert!(root.list(&[]).is_err());
    assert_eq!(fs::read(outside.0.join("sentinel")).unwrap(), b"external");
}
#[test]
fn names_ads_devices_trailing_characters_and_long_prefixed_paths() {
    let f = Fixture::new();
    let root = WorkspaceRoot::open(&f.0).unwrap();
    for name in ["", ".", "..", "file:stream", "CON", "nul.txt", "LPT9", "COM¹", "x.", "x ", "x/y", "x\\y", "x\0"] {
        assert!(root.prepare_write(&parts(&[name]), true).is_err(), "accepted {name:?}");
    }
    drop(root);
    let long = f.0.join("a".repeat(120)).join("b".repeat(120));
    fs::create_dir_all(&long).unwrap(); fs::write(long.join("file"), b"long").unwrap();
    let prefixed = PathBuf::from(format!("\\\\?\\{}", long.display()));
    let root = WorkspaceRoot::open(&prefixed).unwrap();
    assert_eq!(root.read(&parts(&["FILE"]), 8).unwrap().bytes.unwrap(), b"long");
}

struct HelperProc {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}
impl HelperProc {
    fn spawn(root: &Path, strict: Option<Identity>) -> Self { Self::spawn_with_deadline(root, strict, 15000) }
    fn spawn_with_deadline(root: &Path, strict: Option<Identity>, deadline_ms: u32) -> Self {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_firefly-workspace"));
        cmd.args([
            "--root",
            root.to_str().unwrap(),
            "--parent-pid",
            &std::process::id().to_string(),
            "--deadline-ms",
            &deadline_ms.to_string(),
        ]);
        if let Some(id) = strict {
            cmd.args([
                "--strict",
                "--expected-device-id",
                &format!("{:032x}", id.device_id.0),
                "--expected-file-id",
                &format!("{:032x}", id.file_id.0),
            ]);
        }
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn firefly-workspace");
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        Self { child, stdin, stdout }
    }
    fn send(&mut self, value: Value) {
        let line = format!("{}\n", serde_json::to_string(&value).unwrap());
        self.stdin.write_all(line.as_bytes()).unwrap();
        self.stdin.flush().unwrap();
    }
    fn recv(&mut self) -> Value {
        let mut line = String::new();
        let n = self.stdout.read_line(&mut line).unwrap();
        assert!(n > 0, "unexpected EOF from helper");
        serde_json::from_str(line.trim_end()).unwrap()
    }
    fn wait_code(mut self) -> i32 {
        drop(self.stdin);
        self.child.wait().unwrap().code().unwrap_or(-1)
    }
}

#[test]
fn binary_v1_protocol_remains_unchanged() {
    let f = Fixture::new();
    fs::write(f.0.join("hello.txt"), b"v1 bytes").unwrap();
    let mut proc = HelperProc::spawn(&f.0, None);
    assert_eq!(proc.recv(), json!({"type":"ready", "version":1}));
    proc.send(json!({"type":"read", "version":1, "components":["hello.txt"], "maxBytes":64}));
    let snap = proc.recv();
    assert_eq!(snap["type"], "snapshot");
    assert_eq!(snap["version"], 1);
    assert_eq!(snap["snapshot"]["bytesHex"], encode_hex(b"v1 bytes"));
    proc.send(json!({"type":"release", "version":1}));
    assert_eq!(proc.recv(), json!({"type":"released", "version":1}));
    assert_eq!(proc.wait_code(), 0);
}

#[test]
fn binary_strict_handshake_rejects_mismatch_missing_and_replaced_root() {
    let f = Fixture::new();
    fs::write(f.0.join("secret.txt"), b"do not touch").unwrap();
    let expected = WorkspaceRoot::open(&f.0).unwrap().root_identity();

    // 1. Wrong expected identity -> exact error frame, exit 78, refuses further commands.
    let wrong = Identity { device_id: expected.device_id, file_id: firefly_screenshot::workspace_access::OpaqueId(expected.file_id.0 ^ 1) };
    let mut proc = HelperProc::spawn(&f.0, Some(wrong));
    assert_eq!(
        proc.recv(),
        json!({"type":"error", "version":2, "code":"workspace-root-mismatch", "reason":"root-identity-mismatch"})
    );
    assert_eq!(proc.wait_code(), 78);

    // 2. Root removed -> root-missing, exit 78, root not recreated.
    fs::remove_dir_all(&f.0).unwrap();
    let mut proc = HelperProc::spawn(&f.0, Some(expected));
    assert_eq!(
        proc.recv(),
        json!({"type":"error", "version":2, "code":"workspace-root-missing", "reason":"root-missing"})
    );
    assert_eq!(proc.wait_code(), 78);
    assert!(!f.0.exists());

    // 3. Root replaced by same-name dir -> root-identity-mismatch, exit 78, replacement untouched.
    fs::create_dir(&f.0).unwrap();
    fs::write(f.0.join("secret.txt"), b"replacement content").unwrap();
    let mut proc = HelperProc::spawn(&f.0, Some(expected));
    assert_eq!(
        proc.recv(),
        json!({"type":"error", "version":2, "code":"workspace-root-mismatch", "reason":"root-identity-mismatch"})
    );
    assert_eq!(proc.wait_code(), 78);
    assert_eq!(fs::read(f.0.join("secret.txt")).unwrap(), b"replacement content");
}

#[test]
fn binary_strict_batch_wire_protocol_commits_and_reports_receipts() {
    let f = Fixture::new();
    fs::write(f.0.join("edit.txt"), b"before edit").unwrap();
    fs::write(f.0.join("drop.txt"), b"before drop").unwrap();
    fs::write(f.0.join("mv.txt"), b"before mv").unwrap();
    let expected = WorkspaceRoot::open(&f.0).unwrap().root_identity();

    let mut proc = HelperProc::spawn(&f.0, Some(expected));
    let ready = proc.recv();
    assert_eq!(ready["type"], "ready");
    assert_eq!(ready["version"], 2);
    assert_eq!(ready["mode"], "strict");
    assert_eq!(ready["rootIdentity"]["deviceId"], format!("{:032x}", expected.device_id.0));
    assert_eq!(ready["rootIdentity"]["fileId"], format!("{:032x}", expected.file_id.0));

    proc.send(json!({
        "type": "prepare-batch",
        "version": 2,
        "items": [
            {"op": "add", "components": ["sub", "created.txt"], "createParents": true},
            {"op": "update", "components": ["edit.txt"]},
            {"op": "delete", "components": ["drop.txt"]},
            {"op": "move", "components": ["mv.txt"], "destinationComponents": ["sub", "moved.txt"], "createParents": true}
        ]
    }));
    let prepared = proc.recv();
    assert_eq!(prepared["type"], "batch-prepared");
    assert_eq!(prepared["version"], 2);
    assert_eq!(prepared["items"].as_array().unwrap().len(), 4);
    assert!(!f.0.join("sub").exists(), "prepare-batch must not create parent dirs");
    for (index, body) in [None, Some(b"before edit".as_slice()), Some(b"before drop".as_slice()), Some(b"before mv".as_slice())].into_iter().enumerate() {
        assert_eq!(prepared["items"][index]["before"]["bytesHex"], Value::Null);
        proc.send(json!({"type":"read-batch-before", "version":2, "index":index}));
        assert_eq!(proc.recv(), json!({"type":"batch-item-before", "version":2, "index":index, "bytesHex":body.map(encode_hex)}));
    }

    proc.send(json!({"type": "commit-batch-item", "version": 2, "index": 0, "bytesHex": encode_hex(b"created body")}));
    let r0 = proc.recv();
    assert_eq!(r0["type"], "batch-item-receipt");
    assert_eq!(r0["status"], "committed");
    assert_eq!(r0["after"]["bytesHex"], Value::Null);

    proc.send(json!({"type": "commit-batch-item", "version": 2, "index": 1, "bytesHex": encode_hex(b"after edit")}));
    let r1 = proc.recv();
    assert_eq!(r1["status"], "committed");
    assert_eq!(r1["after"]["bytesHex"], Value::Null);

    proc.send(json!({"type": "commit-batch-item", "version": 2, "index": 2, "bytesHex": null}));
    let r2 = proc.recv();
    assert_eq!(r2["status"], "committed");
    assert_eq!(r2["after"]["exists"], false);

    proc.send(json!({"type": "commit-batch-item", "version": 2, "index": 3, "bytesHex": encode_hex(b"after mv")}));
    let r3 = proc.recv();
    assert_eq!(r3["status"], "committed");
    assert_eq!(r3["after"]["bytesHex"], Value::Null);
    assert_eq!(r3["after"]["identity"], r3["before"]["identity"]);
    for receipt in [&r0, &r1, &r2, &r3] {
        assert_eq!(receipt["before"]["bytesHex"], Value::Null);
        assert_eq!(receipt["after"]["bytesHex"], Value::Null);
    }

    proc.send(json!({"type": "release", "version": 2}));
    assert_eq!(proc.recv(), json!({"type":"released", "version":2}));
    assert_eq!(proc.wait_code(), 0);

    assert_eq!(fs::read(f.0.join("sub/created.txt")).unwrap(), b"created body");
    assert_eq!(fs::read(f.0.join("edit.txt")).unwrap(), b"after edit");
    assert!(!f.0.join("drop.txt").exists());
    assert!(!f.0.join("mv.txt").exists());
    assert_eq!(fs::read(f.0.join("sub/moved.txt")).unwrap(), b"after mv");
}

#[test]
fn binary_strict_two_large_preimages_and_update_receipts_fit_frame_budget() {
    let f = Fixture::new();
    let mut bytes = vec![b'a'; 17 * 1024 * 1024];
    assert!(bytes.len() * 4 > firefly_screenshot::workspace_access::MAX_BYTES * 2 + 128 * 1024);
    fs::write(f.0.join("large.txt"), &bytes).unwrap();
    fs::write(f.0.join("second.txt"), &bytes).unwrap();
    let expected = WorkspaceRoot::open(&f.0).unwrap().root_identity();
    // Two 17 MiB bodies hex-encoded both ways take over 15 s on slow CI runners; use the CLI maximum.
    let mut proc = HelperProc::spawn_with_deadline(&f.0, Some(expected), 30000);
    assert_eq!(proc.recv()["type"], "ready");
    proc.send(json!({"type":"prepare-batch", "version":2, "items":[{"op":"update", "components":["large.txt"]}, {"op":"update", "components":["second.txt"]}]}));
    let prepared = proc.recv();
    assert_eq!(prepared["type"], "batch-prepared");
    for index in 0..2 {
        assert_eq!(prepared["items"][index]["before"]["bytesHex"], Value::Null);
        proc.send(json!({"type":"read-batch-before", "version":2, "index":index}));
        assert_eq!(proc.recv(), json!({"type":"batch-item-before", "version":2, "index":index, "bytesHex":encode_hex(&bytes)}));
    }
    bytes[0] = b'b';
    proc.send(json!({"type":"commit-batch-item", "version":2, "index":0, "bytesHex":encode_hex(&bytes)}));
    let receipt = proc.recv();
    assert_eq!(receipt["type"], "batch-item-receipt");
    assert_eq!(receipt["status"], "committed");
    assert_eq!(receipt["before"]["bytesHex"], Value::Null);
    assert_eq!(receipt["after"]["bytesHex"], Value::Null);
    assert_eq!(receipt["after"]["size"], bytes.len());
    proc.send(json!({"type":"commit-batch-item", "version":2, "index":1, "bytesHex":encode_hex(&bytes)}));
    assert_eq!(proc.recv()["status"], "committed");
    proc.send(json!({"type":"release", "version":2}));
    assert_eq!(proc.recv(), json!({"type":"released", "version":2}));
    assert_eq!(proc.wait_code(), 0);
    assert_eq!(fs::read(f.0.join("large.txt")).unwrap(), bytes);
    assert_eq!(fs::read(f.0.join("second.txt")).unwrap(), bytes);
}

#[test]
fn binary_strict_preimage_reads_reject_out_of_order_duplicate_and_after_commit() {
    for misuse in ["out-of-order", "duplicate", "after-commit"] {
        let f = Fixture::new();
        fs::write(f.0.join("file.txt"), b"before").unwrap();
        fs::write(f.0.join("second.txt"), b"second").unwrap();
        let expected = WorkspaceRoot::open(&f.0).unwrap().root_identity();
        let mut proc = HelperProc::spawn(&f.0, Some(expected));
        assert_eq!(proc.recv()["type"], "ready");
        proc.send(json!({"type":"prepare-batch", "version":2, "items":[{"op":"update", "components":["file.txt"]}, {"op":"update", "components":["second.txt"]}]}));
        assert_eq!(proc.recv()["type"], "batch-prepared");
        if misuse != "out-of-order" {
            proc.send(json!({"type":"read-batch-before", "version":2, "index":0}));
            assert_eq!(proc.recv(), json!({"type":"batch-item-before", "version":2, "index":0, "bytesHex":encode_hex(b"before")}));
        }
        if misuse == "after-commit" {
            proc.send(json!({"type":"commit-batch-item", "version":2, "index":0, "bytesHex":encode_hex(b"after")}));
            assert_eq!(proc.recv()["status"], "committed");
        }
        proc.send(json!({"type":"read-batch-before", "version":2, "index":if misuse == "duplicate" { 0 } else { 1 }}));
        assert_eq!(proc.recv(), json!({"type":"error", "version":2, "code":"workspace-protocol", "reason":"protocol"}));
        assert_eq!(proc.wait_code(), 78);
        assert_eq!(fs::read(f.0.join("file.txt")).unwrap(), if misuse == "after-commit" { b"after".as_slice() } else { b"before".as_slice() });
        assert_eq!(fs::read(f.0.join("second.txt")).unwrap(), b"second");
    }
}

#[test]
fn binary_strict_batch_rejects_single_oversize_preimage_before_commit() {
    let f = Fixture::new();
    let bytes = vec![b'a'; firefly_screenshot::workspace_access::MAX_BYTES + 1];
    fs::write(f.0.join("large.txt"), &bytes).unwrap();
    let expected = WorkspaceRoot::open(&f.0).unwrap().root_identity();
    let mut proc = HelperProc::spawn(&f.0, Some(expected));
    assert_eq!(proc.recv()["type"], "ready");
    proc.send(json!({"type":"prepare-batch", "version":2, "items":[{"op":"update", "components":["large.txt"]}]}));
    assert_eq!(proc.recv(), json!({"type":"error", "version":2, "code":"workspace-budget", "reason":"budget"}));
    assert_eq!(proc.wait_code(), 78);
    assert_eq!(fs::read(f.0.join("large.txt")).unwrap(), bytes);
}

#[test]
fn binary_strict_batch_handles_early_release_and_mid_batch_collision() {
    // 1. Early release (simulating grant revocation before item 1) leaves item 1 uncommitted.
    let f = Fixture::new();
    fs::write(f.0.join("a.txt"), b"a0").unwrap();
    fs::write(f.0.join("b.txt"), b"b0").unwrap();
    let expected = WorkspaceRoot::open(&f.0).unwrap().root_identity();

    let mut proc = HelperProc::spawn(&f.0, Some(expected));
    assert_eq!(proc.recv()["type"], "ready");
    proc.send(json!({
        "type": "prepare-batch",
        "version": 2,
        "items": [
            {"op": "update", "components": ["a.txt"]},
            {"op": "update", "components": ["b.txt"]}
        ]
    }));
    assert_eq!(proc.recv()["type"], "batch-prepared");
    for (index, body) in [b"a0", b"b0"].into_iter().enumerate() {
        proc.send(json!({"type":"read-batch-before", "version":2, "index":index}));
        assert_eq!(proc.recv(), json!({"type":"batch-item-before", "version":2, "index":index, "bytesHex":encode_hex(body)}));
    }
    proc.send(json!({"type": "commit-batch-item", "version": 2, "index": 0, "bytesHex": encode_hex(b"a1")}));
    assert_eq!(proc.recv()["status"], "committed");
    proc.send(json!({"type": "release", "version": 2}));
    assert_eq!(proc.recv(), json!({"type":"released", "version":2}));
    assert_eq!(proc.wait_code(), 0);
    assert_eq!(fs::read(f.0.join("a.txt")).unwrap(), b"a1");
    assert_eq!(fs::read(f.0.join("b.txt")).unwrap(), b"b0");

    // 2. Racing move collision returns not-applied receipt and seals batch.
    let mut proc2 = HelperProc::spawn(&f.0, Some(expected));
    assert_eq!(proc2.recv()["type"], "ready");
    proc2.send(json!({
        "type": "prepare-batch",
        "version": 2,
        "items": [
            {"op": "update", "components": ["a.txt"]},
            {"op": "move", "components": ["b.txt"], "destinationComponents": ["dst.txt"], "createParents": false}
        ]
    }));
    assert_eq!(proc2.recv()["type"], "batch-prepared");
    for (index, body) in [b"a1", b"b0"].into_iter().enumerate() {
        proc2.send(json!({"type":"read-batch-before", "version":2, "index":index}));
        assert_eq!(proc2.recv(), json!({"type":"batch-item-before", "version":2, "index":index, "bytesHex":encode_hex(body)}));
    }
    proc2.send(json!({"type": "commit-batch-item", "version": 2, "index": 0, "bytesHex": encode_hex(b"a2")}));
    assert_eq!(proc2.recv()["status"], "committed");

    fs::write(f.0.join("dst.txt"), b"colliding").unwrap();
    proc2.send(json!({"type": "commit-batch-item", "version": 2, "index": 1, "bytesHex": encode_hex(b"b2")}));
    let r1 = proc2.recv();
    assert_eq!(r1["type"], "batch-item-receipt");
    assert_eq!(r1["status"], "not-applied");
    assert_eq!(r1["after"], Value::Null);
    assert_eq!(r1["error"], json!({"code": "workspace-conflict", "reason": "already-exists"}));

    proc2.send(json!({"type": "release", "version": 2}));
    assert_eq!(proc2.recv(), json!({"type":"released", "version":2}));
    assert_eq!(proc2.wait_code(), 0);
    assert_eq!(fs::read(f.0.join("a.txt")).unwrap(), b"a2");
    assert_eq!(fs::read(f.0.join("b.txt")).unwrap(), b"b0");
    assert_eq!(fs::read(f.0.join("dst.txt")).unwrap(), b"colliding");
}

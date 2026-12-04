use super::*;
use std::{fs, os::windows::fs::OpenOptionsExt, path::{Path, PathBuf}, sync::mpsc, thread};
#[path = "../../tests/support/workspace_links.rs"]
mod links;

struct Fixture { base: PathBuf, root: PathBuf, outside: PathBuf }
impl Fixture {
    fn new() -> Self {
        testing::HOOK.with(|v| *v.borrow_mut() = None);
        testing::IOS.with(|v| v.borrow_mut().clear());
        testing::TARGET_OPENS.with(|v| v.borrow_mut().clear());
        testing::WRITE_LIMIT.with(|v| v.set(None));
        let base = PathBuf::from(std::env::var_os("FF_WORKSPACE_TEST_ROOT").expect("isolated test root")).join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&base).unwrap();
        let root = base.join("workspace"); let outside = base.join("external");
        fs::create_dir(&root).unwrap(); fs::create_dir(&outside).unwrap();
        let probe = root.join("unheld-rename-probe"); fs::create_dir(&probe).unwrap();
        fs::rename(&probe, root.join("unheld-rename-moved")).expect("unheld directory renames must work for the race fixture");
        fs::remove_dir(root.join("unheld-rename-moved")).unwrap();
        fs::write(outside.join("sentinel"), b"external sentinel").unwrap();
        Self { base, root, outside }
    }
    fn sentinel(&self) -> (Vec<u8>, Vec<String>, Identity, Identity) {
        let mut names: Vec<String> = fs::read_dir(&self.outside).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect(); names.sort();
        (fs::read(self.outside.join("sentinel")).unwrap(), names,
            identity(inspect(&File::open(self.outside.join("sentinel")).unwrap()).unwrap()),
            identity(inspect(&fs::OpenOptions::new().read(true).custom_flags(0x02000000).open(&self.outside).unwrap()).unwrap()))
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        testing::HOOK.with(|v| *v.borrow_mut() = None);
        let (Ok(canonical), Ok(parent)) = (fs::canonicalize(&self.base), fs::canonicalize(self.base.parent().unwrap())) else {
            eprintln!("fixture retained: cannot verify cleanup target {}", self.base.display());
            return;
        };
        assert_eq!(canonical.parent(), Some(parent.as_path()));
        assert_eq!(canonical.file_name(), self.base.file_name());
        fs::remove_dir_all(&self.base).unwrap();
    }
}
fn names(v: &[&str]) -> Vec<String> { v.iter().map(|s| s.to_string()).collect() }
#[test]
fn history_reader_retains_native_open_error_contract() {
    let f = Fixture::new();
    fs::write(f.root.join("file"), b"before").unwrap();
    let root = WindowsRoot::open(&f.root).unwrap();
    let _writer = root.prepare_write(&names(&["file"]), false).unwrap();
    let history = crate::history_read::AuthorizedHistoryRoot::open(&f.root).unwrap();
    let error = history.open_snapshot(&names(&["file"]), 32).unwrap_err();
    assert!(matches!(error, HandleError::OpenFailed(code) if code == 0xc0000043u32 as i32), "{error:?}");
    assert_eq!(error.code(), "history-native-open-failed");
}
#[test]
fn replace_failure_preserves_unwritten_tail() {
    let f = Fixture::new();
    fs::write(f.root.join("file"), b"original tail").unwrap();
    let root = WindowsRoot::open(&f.root).unwrap();
    let mut lease = root.prepare_write(&names(&["file"]), false).unwrap();
    let id = lease.before().identity;
    testing::WRITE_LIMIT.with(|v| v.set(Some(3)));
    assert!(lease.commit(WriteMode::Replace, b"replacement").is_err());
    testing::WRITE_LIMIT.with(|v| v.set(None));
    let file = lease.file.as_mut().unwrap();
    assert_eq!(Some(identity(inspect(file).unwrap())), id);
    file.seek(SeekFrom::Start(0)).unwrap();
    let mut bytes = Vec::new(); file.read_to_end(&mut bytes).unwrap();
    assert_eq!(bytes, b"repginal tail");
}
fn junction(link: &Path, target: &Path) {
    links::junction(link, target).expect("junction fixture creation");
}
fn relative_junction(parent: &Path, name: &str, target: &Path, create: bool) -> std::io::Result<()> {
    let parent = crate::handle_fs::open_with_disposition(None, &format!("\\??\\{}", parent.display()), Some(true), FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE, FILE_OPEN)
        .map_err(std::io::Error::other)?;
    let child = crate::handle_fs::open_with_disposition(Some(&parent), name, Some(true), FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE, if create { FILE_CREATE } else { FILE_OPEN })
        .map_err(std::io::Error::other)?;
    links::set_junction(&child, target)
}
/// Channels are a deterministic two-party barrier. Only cfg(test) contains it;
/// the attacker runs on an independent OS thread, not inside the I/O thread.
fn attack_at<T: Send + 'static>(stage: testing::Stage, attack: impl FnOnce() -> T + Send + 'static) -> thread::JoinHandle<T> {
    let (start, wait) = mpsc::sync_channel(0); let (done, resume) = mpsc::sync_channel(0);
    let attacker = thread::spawn(move || {
        wait.recv_timeout(std::time::Duration::from_secs(5)).unwrap(); let outcome = attack(); done.send(()).unwrap(); outcome
    });
    let mut fired = false;
    testing::HOOK.with(|v| *v.borrow_mut() = Some(Box::new(move |seen| {
        if seen == stage && !fired { fired = true; start.send(()).unwrap(); resume.recv_timeout(std::time::Duration::from_secs(5)).unwrap(); }
    })));
    attacker
}
fn assert_no_external_io(outside: Identity) {
    testing::IOS.with(|v| assert!(v.borrow().iter().all(|(_, id)| *id != outside), "external handle entered I/O"));
}
#[test]
fn swapped_unopened_component_fails_read_stat_list_image_and_write_prepare() {
    for op in ["read", "image", "stat", "list", "replace", "append"] {
        let f = Fixture::new(); let sentinel = f.sentinel();
        let probe = f.root.join("junction-probe"); junction(&probe, &f.outside); fs::remove_dir(probe).unwrap();
        fs::create_dir_all(f.root.join("anchor/target")).unwrap();
        let root = WindowsRoot::open(&f.root).unwrap();
        let parent = f.root.join("anchor"); let outside = f.outside.clone();
        let attacker = attack_at(testing::Stage::Ancestor, move || {
            relative_junction(&parent, "target", &outside, false).expect("native attacker must inject an unheld reparse point"); true
        });
        let path = names(&["anchor", "target", "sentinel"]);
        let failed = match op {
            "read" | "image" => root.read(&path, 64).is_err(),
            "stat" => root.stat(&path).is_err(),
            "list" => root.list(&names(&["anchor", "target"])).is_err(),
            _ => match root.prepare_write(&path, true) {
                Ok(mut file) => file.commit(if op == "append" { WriteMode::Append } else { WriteMode::Replace }, b"local").is_err(),
                Err(_) => true,
            },
        };
        let swapped = attacker.join().unwrap();
        if swapped { assert!(failed, "{op} followed swapped junction"); }
        else { assert!(!failed, "a denied attack must still operate on the pinned local object"); }
        assert_eq!(f.sentinel(), sentinel); assert_no_external_io(sentinel.2);
        if swapped { assert!(testing::IOS.with(|v| v.borrow().is_empty())); }
        drop(root); if swapped { fs::remove_dir(f.root.join("anchor/target")).unwrap(); }
    }
}
#[test]
fn parent_open_create_race_cannot_create_in_external_directory() {
    for parent_creation in [false, true] {
        let f = Fixture::new(); let sentinel = f.sentinel();
        let probe = f.root.join("junction-probe"); junction(&probe, &f.outside); fs::remove_dir(probe).unwrap();
        fs::create_dir(f.root.join("anchor")).unwrap();
        let root = WindowsRoot::open(&f.root).unwrap();
        let path = if parent_creation { names(&["anchor", "missing", "new"]) } else { names(&["anchor", "new"]) };
        let mut file = root.prepare_write(&path, true).unwrap();
        let parent = f.root.join("anchor"); let outside = f.outside.clone();
        let attacker = attack_at(testing::Stage::ParentCreate, move || {
            relative_junction(&parent, if parent_creation { "missing" } else { "new" }, &outside, true).expect("native attacker must insert the junction"); true
        });
        let result = file.commit(WriteMode::Replace, b"must not escape"); let swapped = attacker.join().unwrap();
        match result {
            Ok(after) => { assert!(!swapped); assert_eq!(after.bytes.unwrap(), b"must not escape"); assert_ne!(after.identity, Some(sentinel.2)); },
            Err(_) => { assert!(testing::IOS.with(|v| v.borrow().is_empty()), "rejected create must perform no content I/O"); },
        }
        assert_eq!(f.sentinel(), sentinel); assert_no_external_io(sentinel.2);
        assert!(!f.outside.join("new").exists());
        drop(file); drop(root); if swapped { fs::remove_dir(f.root.join(if parent_creation { "anchor/missing" } else { "anchor/new" })).unwrap(); }
    }
}
#[test]
fn leaf_open_io_race_denies_swap_and_rechecks_links_before_truncation() {
    for mode in [WriteMode::Replace, WriteMode::Append] {
        let f = Fixture::new(); let sentinel = f.sentinel();
        fs::create_dir(f.root.join("anchor")).unwrap(); fs::write(f.root.join("anchor/file"), b"keep inside").unwrap();
        let root = WindowsRoot::open(&f.root).unwrap();
        let mut file = root.prepare_write(&names(&["anchor", "file"]), false).unwrap();
        testing::IOS.with(|v| v.borrow_mut().clear());
        let anchor = f.root.join("anchor"); let leaf = anchor.join("file"); let alias = f.root.join("alias");
        let attacker = attack_at(testing::Stage::BeforeIo, move || {
            assert!(fs::rename(&anchor, anchor.with_extension("moved")).is_err());
            assert!(fs::rename(&leaf, leaf.with_extension("moved")).is_err());
            match links::hard_link(&leaf, &alias) {
                Ok(()) => true,
                Err(error) => { assert_eq!(error.raw_os_error(), Some(32)); false },
            }
        });
        let result = file.commit(mode, b"bad"); let alias_created = attacker.join().unwrap();
        if alias_created {
            assert!(result.is_err());
            assert_eq!(fs::read(f.root.join("anchor/file")).unwrap(), b"keep inside");
            assert!(testing::IOS.with(|v| v.borrow().is_empty()));
        } else {
            let after = result.unwrap(); assert_eq!(after.identity, file.before().identity);
            assert_eq!(after.bytes.unwrap(), if matches!(mode, WriteMode::Append) { b"keep insidebad".to_vec() } else { b"bad".to_vec() });
        }
        assert_eq!(f.sentinel(), sentinel); assert_no_external_io(sentinel.2);
    }
}
#[test]
fn pinned_parent_creation_and_handle_listing_resist_directory_replacement() {
    let f = Fixture::new(); let sentinel = f.sentinel();
    fs::create_dir(f.root.join("anchor")).unwrap();
    let root = WindowsRoot::open(&f.root).unwrap();
    let mut file = root.prepare_write(&names(&["anchor", "new"]), false).unwrap();
    let anchor = f.root.join("anchor");
    let attacker = attack_at(testing::Stage::ParentCreate, move || { assert!(fs::rename(&anchor, anchor.with_extension("moved")).is_err()); });
    let after = file.commit(WriteMode::Replace, b"local").unwrap(); attacker.join().unwrap();
    assert_ne!(after.identity, Some(sentinel.2)); drop(file);
    let anchor = f.root.join("anchor");
    let attacker = attack_at(testing::Stage::Leaf, move || { assert!(fs::rename(&anchor, anchor.with_extension("moved")).is_err()); });
    let entries = root.list(&names(&["anchor"])).unwrap(); attacker.join().unwrap();
    assert_eq!(entries.len(), 1); assert_eq!(entries[0].name, "new");
    assert_eq!(f.sentinel(), sentinel); assert_no_external_io(sentinel.2);
    assert!(testing::IOS.with(|v| v.borrow().iter().any(|(op, _)| *op == "list")));
}
#[test]
fn research_double_swap_is_rejected_before_external_open_then_second_swap_is_denied() {
    let f = Fixture::new(); let sentinel = f.sentinel();
    fs::create_dir(f.root.join("ordinary")).unwrap(); fs::write(f.root.join("ordinary/sentinel"), b"inside").unwrap();
    junction(&f.root.join("d"), &f.outside);
    let root = WindowsRoot::open(&f.root).unwrap();
    // Report's first step would obtain an external fd. Our first relative open rejects it.
    assert!(root.read(&names(&["d", "sentinel"]), 64).is_err());
    assert!(testing::IOS.with(|v| v.borrow().is_empty()));
    drop(root); // The rejected acquisition produced no external descriptor to retain.
    let d = f.root.join("d"); let ordinary = f.root.join("ordinary");
    thread::spawn(move || { fs::remove_dir(&d).unwrap(); fs::rename(ordinary, d).unwrap(); }).join().unwrap();
    let root = WindowsRoot::open(&f.root).unwrap();
    let d = f.root.join("d");
    let attacker = attack_at(testing::Stage::Ancestor, move || {
        // Report's second swap, after a path check, cannot move this held ancestor.
        assert!(fs::rename(&d, d.with_extension("saved")).is_err());
    });
    assert_eq!(root.read(&names(&["d", "sentinel"]), 64).unwrap().bytes.unwrap(), b"inside"); attacker.join().unwrap();
    assert_eq!(f.sentinel(), sentinel); assert_no_external_io(sentinel.2);
}
#[test]
fn root_swap_is_denied_while_root_and_ancestors_are_pinned() {
    let f = Fixture::new(); let sentinel = f.sentinel(); let root_path = f.root.clone();
    let attacker = attack_at(testing::Stage::Root, move || { assert!(fs::rename(&root_path, root_path.with_extension("moved")).is_err()); });
    let root = WindowsRoot::open(&f.root).unwrap(); attacker.join().unwrap();
    assert!(root.list(&[]).unwrap().is_empty()); assert_eq!(f.sentinel(), sentinel);
}
#[test]
fn canonical_name_is_queried_from_the_pinned_handle() {
    use windows::Win32::Storage::FileSystem::{GetFinalPathNameByHandleW, VOLUME_NAME_NONE};
    let f = Fixture::new(); fs::write(f.root.join("MiXeD"), b"inside").unwrap();
    let root = WindowsRoot::open(&f.root).unwrap();
    let (_ancestors, file) = root.entry(&names(&["mixed"]), FILE_READ_DATA).unwrap();
    let mut buffer = vec![0u16; 32768];
    let count = unsafe { GetFinalPathNameByHandleW(raw(&file), &mut buffer, VOLUME_NAME_NONE) };
    assert!(count > 0 && count < buffer.len() as u32, "handle name query failed: {:?}", std::io::Error::last_os_error());
    let name = String::from_utf16(&buffer[..count as usize]).unwrap();
    assert!(name.ends_with("\\MiXeD"), "{name}");
}

#[test]
fn strict_root_missing_mismatch_and_replacement_fail_with_zero_target_io() {
    let f = Fixture::new();
    fs::write(f.root.join("target.txt"), b"original").unwrap();
    let expected = WindowsRoot::open(&f.root).unwrap().root_identity();
    testing::IOS.with(|v| v.borrow_mut().clear());
    testing::TARGET_OPENS.with(|v| v.borrow_mut().clear());

    // 1. Mismatched expected identity fails before any target open or I/O.
    let wrong = Identity { device_id: expected.device_id, file_id: OpaqueId(expected.file_id.0 ^ 1) };
    let err = WindowsRoot::open_strict(&f.root, wrong).err().unwrap();
    assert_eq!(err.code(), "workspace-root-mismatch");
    assert_eq!(err.reason(), ErrorReason::RootIdentityMismatch);
    assert!(testing::IOS.with(|v| v.borrow().is_empty()));
    assert!(testing::TARGET_OPENS.with(|v| v.borrow().is_empty()));

    // 2. Removed root fails with root-missing and does not recreate the root.
    fs::remove_dir_all(&f.root).unwrap();
    let err = WindowsRoot::open_strict(&f.root, expected).err().unwrap();
    assert_eq!(err.code(), "workspace-root-missing");
    assert_eq!(err.reason(), ErrorReason::RootMissing);
    assert!(!f.root.exists(), "strict open must never recreate a missing root");
    assert!(testing::IOS.with(|v| v.borrow().is_empty()));
    assert!(testing::TARGET_OPENS.with(|v| v.borrow().is_empty()));

    // 3. Same-name replacement directory fails with root-identity-mismatch and zero target I/O.
    fs::create_dir(&f.root).unwrap();
    fs::write(f.root.join("target.txt"), b"replacement sentinel").unwrap();
    let err = WindowsRoot::open_strict(&f.root, expected).err().unwrap();
    assert_eq!(err.code(), "workspace-root-mismatch");
    assert_eq!(err.reason(), ErrorReason::RootIdentityMismatch);
    assert_eq!(fs::read(f.root.join("target.txt")).unwrap(), b"replacement sentinel");
    assert!(testing::IOS.with(|v| v.borrow().is_empty()));
    assert!(testing::TARGET_OPENS.with(|v| v.borrow().is_empty()));
}

#[test]
fn strict_allows_workspace_hard_links_and_rejects_reparse_and_outside_paths() {
    let f = Fixture::new();
    let sentinel = f.sentinel();
    let root_id = WindowsRoot::open(&f.root).unwrap().root_identity();

    // Two hard-linked names inside workspace are allowed in strict mode (Owner Rule 1).
    fs::write(f.root.join("alpha.txt"), b"shared v1").unwrap();
    links::hard_link(&f.root.join("alpha.txt"), &f.root.join("beta.txt")).unwrap();
    // Hard link whose other name is outside workspace is also allowed when accessed via workspace name.
    fs::write(f.outside.join("shared_ext.txt"), b"ext v1").unwrap();
    links::hard_link(&f.outside.join("shared_ext.txt"), &f.root.join("in_alias.txt")).unwrap();

    let strict = WindowsRoot::open_strict(&f.root, root_id).unwrap();
    let alpha_snap = strict.read(&names(&["alpha.txt"]), 64).unwrap();
    let beta_snap = strict.read(&names(&["beta.txt"]), 64).unwrap();
    assert_eq!(alpha_snap.bytes.as_deref(), Some(b"shared v1".as_slice()));
    assert_eq!(beta_snap.identity, alpha_snap.identity);

    let mut lease = strict.prepare_write(&names(&["beta.txt"]), false).unwrap();
    let after = lease.commit(WriteMode::Replace, b"shared v2").unwrap();
    assert_eq!(after.identity, alpha_snap.identity);
    drop(lease);
    assert_eq!(fs::read(f.root.join("alpha.txt")).unwrap(), b"shared v2");

    let mut ext_lease = strict.prepare_write(&names(&["in_alias.txt"]), false).unwrap();
    ext_lease.commit(WriteMode::Replace, b"ext v2").unwrap();
    drop(ext_lease);
    assert_eq!(fs::read(f.outside.join("shared_ext.txt")).unwrap(), b"ext v2");

    // Directory listing succeeds with hard-linked entries in strict mode.
    let mut listed: Vec<String> = strict.list(&[]).unwrap().into_iter().map(|e| e.name).collect();
    listed.sort();
    assert_eq!(listed, vec!["alpha.txt", "beta.txt", "in_alias.txt"]);

    // Outside path traversal is still rejected.
    let err = strict.read(&names(&["..", "external", "sentinel"]), 64).unwrap_err();
    assert_eq!(err.code(), "workspace-boundary");
    assert_eq!(err.reason(), ErrorReason::InvalidPath);

    // Reparse points (junctions) at root, ancestor, and leaf are strictly rejected with zero external I/O.
    fs::create_dir(f.root.join("sub")).unwrap();
    junction(&f.root.join("leaf_junc"), &f.outside);
    junction(&f.root.join("sub").join("mid_junc"), &f.outside);
    testing::IOS.with(|v| v.borrow_mut().clear());
    testing::TARGET_OPENS.with(|v| v.borrow_mut().clear());

    let root_junc_err = WindowsRoot::open_strict(&f.root.join("leaf_junc"), root_id).err().unwrap();
    assert_eq!(root_junc_err.code(), "workspace-boundary");
    assert_eq!(root_junc_err.reason(), ErrorReason::ReparsePoint);

    for bad_path in [names(&["leaf_junc"]), names(&["leaf_junc", "sentinel"]), names(&["sub", "mid_junc", "sentinel"])] {
        let err = strict.read(&bad_path, 64).unwrap_err();
        assert_eq!(err.code(), "workspace-boundary");
        assert_eq!(err.reason(), ErrorReason::ReparsePoint);
    }
    assert!(testing::IOS.with(|v| v.borrow().is_empty()));
    assert!(testing::TARGET_OPENS.with(|v| v.borrow().is_empty()));
    assert_eq!(fs::read(f.outside.join("sentinel")).unwrap(), sentinel.0);
    drop(strict);
    fs::remove_dir(f.root.join("leaf_junc")).unwrap();
    fs::remove_dir(f.root.join("sub").join("mid_junc")).unwrap();
}

#[test]
fn strict_batch_add_update_delete_move_commits_with_exact_bytes_identities_and_open_counts() {
    let f = Fixture::new();
    fs::write(f.root.join("upd.txt"), b"old upd").unwrap();
    fs::write(f.root.join("del.txt"), b"to delete").unwrap();
    fs::write(f.root.join("src.txt"), b"old move").unwrap();
    let root_id = WindowsRoot::open(&f.root).unwrap().root_identity();
    let strict = WindowsRoot::open_strict(&f.root, root_id).unwrap();
    let upd_id = strict.stat(&names(&["upd.txt"])).unwrap().identity.unwrap();
    let del_id = strict.stat(&names(&["del.txt"])).unwrap().identity.unwrap();
    let src_id = strict.stat(&names(&["src.txt"])).unwrap().identity.unwrap();

    testing::TARGET_OPENS.with(|v| v.borrow_mut().clear());
    let specs = vec![
        BatchItemSpec::Add { components: names(&["newdir", "a.txt"]), create_parents: true },
        BatchItemSpec::Add { components: names(&["newdir", "b.txt"]), create_parents: true },
        BatchItemSpec::Update { components: names(&["upd.txt"]) },
        BatchItemSpec::Delete { components: names(&["del.txt"]) },
        BatchItemSpec::Move { components: names(&["src.txt"]), destination_components: names(&["moved", "dst.txt"]), create_parents: true },
    ];
    let mut batch = strict.prepare_batch(&specs).unwrap();
    assert_eq!(batch.prepared().len(), 5);
    assert!(!f.root.join("newdir").exists(), "prepare_batch must not create directories");
    assert!(!f.root.join("moved").exists(), "prepare_batch must not create move destination dirs");
    assert_eq!(testing::TARGET_OPENS.with(|v| v.borrow().clone()), vec![upd_id, del_id, src_id]);

    let r0 = batch.commit_item(0, Some(b"added a")).unwrap();
    let r1 = batch.commit_item(1, Some(b"added b")).unwrap();
    let r2 = batch.commit_item(2, Some(b"new upd")).unwrap();
    let r3 = batch.commit_item(3, None).unwrap();
    let r4 = batch.commit_item(4, Some(b"new move")).unwrap();

    for r in [&r0, &r1, &r2, &r3, &r4] {
        assert_eq!(r.status, BatchCommitStatus::Committed);
        assert!(r.error.is_none());
    }
    assert_eq!(r0.after.as_ref().unwrap().bytes.as_deref(), Some(b"added a".as_slice()));
    assert_eq!(r1.after.as_ref().unwrap().bytes.as_deref(), Some(b"added b".as_slice()));
    assert_eq!(r2.after.as_ref().unwrap().identity, Some(upd_id));
    assert_eq!(r2.after.as_ref().unwrap().bytes.as_deref(), Some(b"new upd".as_slice()));
    assert!(!r3.after.as_ref().unwrap().exists);
    assert_eq!(r4.after.as_ref().unwrap().identity, Some(src_id));
    assert_eq!(r4.after.as_ref().unwrap().bytes.as_deref(), Some(b"new move".as_slice()));
    assert!(r4.after.as_ref().unwrap().canonical_path.as_deref().unwrap().ends_with("\\moved\\dst.txt"));

    drop(batch);
    assert_eq!(fs::read(f.root.join("newdir/a.txt")).unwrap(), b"added a");
    assert_eq!(fs::read(f.root.join("newdir/b.txt")).unwrap(), b"added b");
    assert_eq!(fs::read(f.root.join("upd.txt")).unwrap(), b"new upd");
    assert!(!f.root.join("del.txt").exists());
    assert!(!f.root.join("src.txt").exists());
    assert_eq!(fs::read(f.root.join("moved/dst.txt")).unwrap(), b"new move");
    // Exactly 3 source opens + 2 newly created file opens = 5 total target opens.
    assert_eq!(testing::TARGET_OPENS.with(|v| v.borrow().len()), 5);
}

#[test]
fn strict_batch_preflight_rejects_last_item_failure_and_overlaps_with_zero_mutations() {
    let f = Fixture::new();
    fs::write(f.root.join("a.txt"), b"keep a").unwrap();
    fs::write(f.root.join("b.txt"), b"keep b").unwrap();
    fs::write(f.root.join("taken.txt"), b"already here").unwrap();
    links::hard_link(&f.root.join("a.txt"), &f.root.join("a_alias.txt")).unwrap();
    let root_id = WindowsRoot::open(&f.root).unwrap().root_identity();
    let strict = WindowsRoot::open_strict(&f.root, root_id).unwrap();

    // 1. Last item fails preflight (move collision) -> zero mutations, no parent dir created.
    testing::IOS.with(|v| v.borrow_mut().clear());
    let err = strict.prepare_batch(&[
        BatchItemSpec::Add { components: names(&["never_created", "x.txt"]), create_parents: true },
        BatchItemSpec::Update { components: names(&["a.txt"]) },
        BatchItemSpec::Move { components: names(&["b.txt"]), destination_components: names(&["taken.txt"]), create_parents: true },
    ]).err().unwrap();
    assert_eq!(err.code(), "workspace-conflict");
    assert_eq!(err.reason(), ErrorReason::AlreadyExists);
    assert!(!f.root.join("never_created").exists());
    assert_eq!(fs::read(f.root.join("a.txt")).unwrap(), b"keep a");
    assert_eq!(fs::read(f.root.join("b.txt")).unwrap(), b"keep b");
    assert_eq!(fs::read(f.root.join("taken.txt")).unwrap(), b"already here");
    assert!(testing::IOS.with(|v| v.borrow().iter().all(|(op, _)| *op == "read")));

    // 2. Overlapping operations rejected in preflight with BatchOverlap.
    let overlap_cases: Vec<Vec<BatchItemSpec>> = vec![
        // Same file updated twice (case-insensitive)
        vec![
            BatchItemSpec::Update { components: names(&["a.txt"]) },
            BatchItemSpec::Update { components: names(&["A.TXT"]) },
        ],
        // Chained/dependent move
        vec![
            BatchItemSpec::Move { components: names(&["a.txt"]), destination_components: names(&["mid.txt"]), create_parents: true },
            BatchItemSpec::Move { components: names(&["mid.txt"]), destination_components: names(&["end.txt"]), create_parents: true },
        ],
        // Self move
        vec![
            BatchItemSpec::Move { components: names(&["a.txt"]), destination_components: names(&["a.txt"]), create_parents: true },
        ],
        // Ancestor/descendant path overlap
        vec![
            BatchItemSpec::Add { components: names(&["sub", "node"]), create_parents: true },
            BatchItemSpec::Add { components: names(&["sub", "node", "child"]), create_parents: true },
        ],
        // Hard-link alias duplicate identity in same patch
        vec![
            BatchItemSpec::Update { components: names(&["a.txt"]) },
            BatchItemSpec::Update { components: names(&["a_alias.txt"]) },
        ],
    ];
    for case in overlap_cases {
        let err = strict.prepare_batch(&case).err().unwrap();
        assert_eq!(err.code(), "workspace-conflict");
        assert_eq!(err.reason(), ErrorReason::BatchOverlap);
    }
    assert_eq!(fs::read(f.root.join("a.txt")).unwrap(), b"keep a");
    assert_eq!(fs::read(f.root.join("b.txt")).unwrap(), b"keep b");
}

#[test]
fn strict_batch_commit_failure_separates_committed_unknown_not_applied_and_uncommitted() {
    // Case A: injected mid-write I/O failure produces Committed -> Unknown -> sealed (Uncommitted).
    let f = Fixture::new();
    fs::write(f.root.join("f1.txt"), b"one").unwrap();
    fs::write(f.root.join("f2.txt"), b"original tail").unwrap();
    fs::write(f.root.join("f3.txt"), b"three").unwrap();
    let root_id = WindowsRoot::open(&f.root).unwrap().root_identity();
    let strict = WindowsRoot::open_strict(&f.root, root_id).unwrap();

    let mut batch = strict.prepare_batch(&[
        BatchItemSpec::Update { components: names(&["f1.txt"]) },
        BatchItemSpec::Update { components: names(&["f2.txt"]) },
        BatchItemSpec::Update { components: names(&["f3.txt"]) },
    ]).unwrap();

    let r0 = batch.commit_item(0, Some(b"ONE")).unwrap();
    assert_eq!(r0.status, BatchCommitStatus::Committed);

    testing::WRITE_LIMIT.with(|v| v.set(Some(3)));
    let r1 = batch.commit_item(1, Some(b"replacement")).unwrap();
    testing::WRITE_LIMIT.with(|v| v.set(None));
    assert_eq!(r1.status, BatchCommitStatus::Unknown);
    assert!(r1.after.is_none());
    assert_eq!(r1.error, Some(ReceiptError { code: "workspace-io", reason: ErrorReason::Io }));

    // Batch is sealed; item 2 cannot commit and f3.txt remains untouched.
    assert!(batch.commit_item(2, Some(b"THREE")).is_err());
    drop(batch);
    assert_eq!(fs::read(f.root.join("f1.txt")).unwrap(), b"ONE");
    assert_eq!(fs::read(f.root.join("f2.txt")).unwrap(), b"repginal tail");
    assert_eq!(fs::read(f.root.join("f3.txt")).unwrap(), b"three");

    // Case B: racing move collision fails with NotApplied (zero damage to source or colliding dst).
    let f2 = Fixture::new();
    fs::write(f2.root.join("m1.txt"), b"first").unwrap();
    fs::write(f2.root.join("m2.txt"), b"source bytes").unwrap();
    fs::write(f2.root.join("m3.txt"), b"third").unwrap();
    let root_id2 = WindowsRoot::open(&f2.root).unwrap().root_identity();
    let strict2 = WindowsRoot::open_strict(&f2.root, root_id2).unwrap();

    let mut batch2 = strict2.prepare_batch(&[
        BatchItemSpec::Update { components: names(&["m1.txt"]) },
        BatchItemSpec::Move { components: names(&["m2.txt"]), destination_components: names(&["dst.txt"]), create_parents: false },
        BatchItemSpec::Update { components: names(&["m3.txt"]) },
    ]).unwrap();

    let c0 = batch2.commit_item(0, Some(b"FIRST")).unwrap();
    assert_eq!(c0.status, BatchCommitStatus::Committed);

    // Attacker creates dst.txt before item 1 commits.
    fs::write(f2.root.join("dst.txt"), b"existing dst").unwrap();
    let c1 = batch2.commit_item(1, Some(b"moved bytes")).unwrap();
    assert_eq!(c1.status, BatchCommitStatus::NotApplied);
    assert!(c1.after.is_none());
    assert_eq!(c1.error, Some(ReceiptError { code: "workspace-conflict", reason: ErrorReason::AlreadyExists }));
    assert!(batch2.commit_item(2, Some(b"THIRD")).is_err());
    drop(batch2);

    assert_eq!(fs::read(f2.root.join("m1.txt")).unwrap(), b"FIRST");
    assert_eq!(fs::read(f2.root.join("m2.txt")).unwrap(), b"source bytes");
    assert_eq!(fs::read(f2.root.join("dst.txt")).unwrap(), b"existing dst");
    assert_eq!(fs::read(f2.root.join("m3.txt")).unwrap(), b"third");
}

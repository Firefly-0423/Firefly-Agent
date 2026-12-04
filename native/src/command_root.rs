//! Pins every directory handed to MXC. No delete sharing, no reparse traversal.
use crate::handle_fs::{self, HandleError, FileIdentity, inspect, validate_type, validate_local_ntfs};
use std::os::windows::io::OwnedHandle;
use windows::{Wdk::Storage::FileSystem::FILE_OPEN, Win32::Storage::FileSystem::{FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE, SYNCHRONIZE, GetFinalPathNameByHandleW, VOLUME_NAME_NONE}};

#[derive(Debug, PartialEq, Eq)]
pub struct BindingError(pub &'static str);

pub struct CommandRoot {
    // Ancestors of the root must also stay pinned: MXC receives DOS paths.
    _directories: Vec<OwnedHandle>,
}

fn components(path: &str) -> Result<(String, Vec<&str>), BindingError> {
    let b = path.as_bytes();
    if b.len() < 3 || !b[0].is_ascii_alphabetic() || &b[1..3] != b":\\" || path.contains('/') {
        return Err(BindingError("cwd-outside-workspace"));
    }
    let names: Vec<_> = path[3..].trim_end_matches('\\').split('\\').collect();
    if names.is_empty() || names.iter().any(|name| !handle_fs::valid_component(name)) {
        return Err(BindingError("cwd-outside-workspace"));
    }
    Ok((path[..3].to_owned(), names))
}

fn open(parent: Option<&OwnedHandle>, name: &str, missing: &'static str, redirected: &'static str) -> Result<OwnedHandle, BindingError> {
    // Attribute-only handles do not enforce the required share-delete exclusion.
    // Directory data access + no FILE_SHARE_DELETE pins rename/delete, as in #169.
    // MXC must share this read access; until accepted, the strict capability stays false.
    let h = handle_fs::open_entry(parent, name, Some(true), FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE, FILE_OPEN, FILE_SHARE_READ | FILE_SHARE_WRITE, false)
        .map_err(|e| BindingError(match e {
            HandleError::OpenFailed(code) if [0xc000000fu32 as i32, 0xc0000034u32 as i32, 0xc000003au32 as i32].contains(&code) => missing,
            HandleError::ReparsePoint | HandleError::UnsafeAttributes => redirected,
            _ => "root-binding-unavailable",
        }))?;
    validate_type(inspect(&h).map_err(|_| BindingError("root-binding-unavailable"))?, true).map_err(|_| BindingError(redirected))?;
    Ok(h)
}

impl CommandRoot {
    /// Acceptance fixture identity, using the same no-reparse native identity as launch.
    pub fn acceptance_identity(root: &str) -> Result<(String, String), BindingError> {
        let h = open(None, &format!("\\??\\{root}"), "workspace-root-missing", "workspace-root-redirected")?;
        validate_local_ntfs(&h).map_err(|_| BindingError("root-binding-unavailable"))?;
        let identity = inspect(&h).map_err(|_| BindingError("root-binding-unavailable"))?.identity;
        Ok((format!("{:032x}", identity.volume_serial), format!("{:032x}", identity.file_index)))
    }

    /// The launch continuation cannot create scratch or call MXC until binding succeeds.
    /// The guard outlives the entire continuation, including tree teardown and cleanup.
    pub fn with_launch<T>(root: &str, cwd: &str, device: &str, file: &str, launch: impl FnOnce() -> T) -> Result<T, BindingError> {
        let _held = Self::bind_hex(root, cwd, device, file)?;
        Ok(launch())
    }
    pub fn bind_hex(root: &str, cwd: &str, device: &str, file: &str) -> Result<Self, BindingError> {
        fn id(text: &str) -> Result<u128, BindingError> {
            if text.len() != 32 || !text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) { return Err(BindingError("invalid-request")); }
            u128::from_str_radix(text, 16).map_err(|_| BindingError("invalid-request"))
        }
        let volume_serial = u32::try_from(id(device)?).map_err(|_| BindingError("workspace-root-mismatch"))?;
        let file_index = u64::try_from(id(file)?).map_err(|_| BindingError("workspace-root-mismatch"))?;
        Self::bind(root, cwd, FileIdentity { volume_serial, file_index })
    }
    pub fn bind(root: &str, cwd: &str, expected: FileIdentity) -> Result<Self, BindingError> {
        let (drive, names) = components(root)?;
        let (cwd_drive, cwd_names) = components(cwd)?;
        if !drive.eq_ignore_ascii_case(&cwd_drive) || cwd_names.len() < names.len()
            || names.iter().zip(&cwd_names).any(|(a,b)| !a.eq_ignore_ascii_case(b)) {
            return Err(BindingError("cwd-outside-workspace"));
        }
        let mut directories = vec![open(None, &format!("\\??\\{drive}"), "workspace-root-missing", "workspace-root-redirected")?];
        validate_local_ntfs(&directories[0]).map_err(|_| BindingError("root-binding-unavailable"))?;
        for name in &names {
            let h = open(directories.last(), name, "workspace-root-missing", "workspace-root-redirected")?;
            directories.push(h);
        }
        let actual = inspect(directories.last().unwrap()).map_err(|_| BindingError("root-binding-unavailable"))?.identity;
        if actual != expected { return Err(BindingError("workspace-root-mismatch")); }
        // Match #169's canonical-root check; reject SUBST and short-name aliases.
        let mut wide = vec![0u16; 32768];
        let length = unsafe { GetFinalPathNameByHandleW(handle_fs::raw(directories.last().unwrap()), &mut wide, VOLUME_NAME_NONE) } as usize;
        if length == 0 || length >= wide.len() { return Err(BindingError("root-binding-unavailable")); }
        let canonical = String::from_utf16(&wide[..length]).map_err(|_| BindingError("root-binding-unavailable"))?;
        if canonical.to_uppercase() != root[2..].trim_end_matches('\\').to_uppercase() { return Err(BindingError("workspace-root-redirected")); }
        for name in &cwd_names[names.len()..] {
            let h = open(directories.last(), name, "cwd-missing", "cwd-redirected")?;
            let metadata = inspect(&h).map_err(|_| BindingError("root-binding-unavailable"))?;
            if metadata.identity.volume_serial != expected.volume_serial { return Err(BindingError("cwd-redirected")); }
            directories.push(h);
        }
        Ok(Self { _directories: directories })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, path::PathBuf};

    struct Fixture { base: PathBuf, parent: PathBuf }
    impl Fixture {
        // These tests are #[ignore]d by default and run explicitly with --ignored; a missing root then fails loudly.
        fn new() -> Self {
            let parent = PathBuf::from(std::env::var_os("FF_WORKSPACE_TEST_ROOT").expect("FF_WORKSPACE_TEST_ROOT: isolated local NTFS directory required"));
            assert!(parent.is_absolute() && !parent.components().any(|c| c == std::path::Component::ParentDir));
            let canonical_parent = fs::canonicalize(&parent).unwrap();
            let base = parent.join(format!("command-root-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&base).unwrap();
            fs::create_dir(base.join("root")).unwrap();
            fs::create_dir(base.join("outside")).unwrap();
            Self { base, parent: canonical_parent }
        }
        fn root(&self) -> PathBuf { self.base.join("root") }
        fn identity(&self) -> FileIdentity {
            let h = open(None, &format!("\\??\\{}", self.root().display()), "missing", "redirected").unwrap();
            inspect(&h).unwrap().identity
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let junction = self.root().join("junction");
            if fs::symlink_metadata(&junction).is_ok() { fs::remove_dir(junction).unwrap(); }
            let resolved = fs::canonicalize(&self.base).unwrap();
            assert_eq!(resolved.parent(), Some(self.parent.as_path()));
            fs::remove_dir_all(&self.base).unwrap();
        }
    }

    #[test]
    #[ignore = "needs FF_WORKSPACE_TEST_ROOT on local NTFS; run with --ignored"]
    fn refuses_replaced_root_or_redirected_cwd_before_scratch_or_spawn() {
        let f = Fixture::new();
        let root = f.root();
        let text = root.to_str().unwrap();
        let expected = f.identity();
        let launches = std::cell::Cell::new(0);
        let attempt = |cwd: &str, identity: FileIdentity| {
            CommandRoot::with_launch(text, cwd, &format!("{:032x}", identity.volume_serial), &format!("{:032x}", identity.file_index), || {
                launches.set(launches.get() + 1);
                crate::command_scratch::ScratchDir::create(text, ".firefly-sandbox-tmp", "refusal-test").unwrap()
            }).err()
        };
        fs::rename(&root, f.base.join("original")).unwrap();
        assert_eq!(attempt(text, expected), Some(BindingError("workspace-root-missing")));
        fs::create_dir(&root).unwrap();
        fs::write(root.join("sentinel"), b"unchanged").unwrap();
        assert_eq!(attempt(text, expected), Some(BindingError("workspace-root-mismatch")));
        let current = f.identity();
        assert_eq!(attempt(f.base.join("outside").to_str().unwrap(), current), Some(BindingError("cwd-outside-workspace")));
        assert_eq!(attempt(root.join("missing").to_str().unwrap(), current), Some(BindingError("cwd-missing")));
        assert_eq!(launches.get(), 0);
        assert_eq!(fs::read(root.join("sentinel")).unwrap(), b"unchanged");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        assert!(!root.join(".firefly-sandbox-tmp").exists());
    }

    #[test]
    #[ignore = "needs FF_WORKSPACE_TEST_ROOT on local NTFS; run with --ignored"]
    fn junction_cwd_is_refused_before_any_scratch_is_created() {
        let f = Fixture::new();
        let root = f.root();
        let junction = root.join("junction");
        let status = std::process::Command::new("cmd.exe").args(["/d", "/c", "mklink", "/J"]).arg(&junction).arg(f.base.join("outside")).output().unwrap();
        assert!(status.status.success(), "junction creation unavailable: {}", String::from_utf8_lossy(&status.stderr));
        let identity = f.identity();
        let launches = std::cell::Cell::new(0);
        assert_eq!(CommandRoot::with_launch(root.to_str().unwrap(), junction.to_str().unwrap(), &format!("{:032x}", identity.volume_serial), &format!("{:032x}", identity.file_index), || { launches.set(launches.get() + 1); }).err(), Some(BindingError("cwd-redirected")));
        assert_eq!(launches.get(), 0);
        assert!(!root.join(".firefly-sandbox-tmp").exists());
        assert_eq!(fs::read_dir(f.base.join("outside")).unwrap().count(), 0);
    }

    #[test]
    #[ignore = "needs FF_WORKSPACE_TEST_ROOT on local NTFS; run with --ignored"]
    fn root_ancestors_and_cwd_cannot_be_renamed_while_the_binding_is_held() {
        let f = Fixture::new();
        let root = f.root();
        let cwd = root.join("sub").join("cwd");
        fs::create_dir_all(&cwd).unwrap();
        // Establish that the environment permits each rename without our handles.
        for directory in [&f.base, &root, &root.join("sub"), &cwd] {
            let moved = directory.with_extension("moved");
            fs::rename(directory, &moved).unwrap();
            fs::rename(&moved, directory).unwrap();
        }
        let held = CommandRoot::bind(root.to_str().unwrap(), cwd.to_str().unwrap(), f.identity()).unwrap();
        for directory in [&f.base, &root, &root.join("sub"), &cwd] {
            let error = fs::rename(directory, directory.with_extension("moved")).unwrap_err();
            // MoveFileEx may surface a pinned directory as ACCESS_DENIED or SHARING_VIOLATION.
            assert!(matches!(error.raw_os_error(), Some(5 | 32)), "{}: {error}", directory.display());
        }
        drop(held);
        fs::rename(&cwd, cwd.with_extension("moved")).unwrap();
    }
}

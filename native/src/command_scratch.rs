//! Per-execution scratch directory for the command sandbox, created and removed by handle.
//!
//! The trusted helper (not the MXC container) owns this directory, so every step is handle-relative
//! and never follows a reparse point: the workspace root is opened once with `OBJ_DONT_REPARSE`, the
//! scratch parent and the per-execution directory are opened or created relative to it, and the
//! per-execution directory is created with `FILE_CREATE` (a pre-existing directory is refused, never
//! reused). The handles stay open until cleanup, which re-checks the recorded file identity and then
//! deletes the tree through handles. A link found inside the tree (the workload may create one) is
//! deleted as the link itself; its target is never opened.
use crate::handle_fs::{self, FileIdentity, HandleError, inspect, raw, valid_component, validate_local_ntfs};
use std::{mem::size_of, os::windows::io::OwnedHandle};
use windows::{
    Wdk::Storage::FileSystem::{
        FILE_CREATE, FILE_OPEN, FILE_OPEN_IF, FileNamesInformation, NTCREATEFILE_CREATE_DISPOSITION, NtQueryDirectoryFile,
    },
    Win32::{
        Storage::FileSystem::{
            DELETE, FILE_ACCESS_RIGHTS, FILE_ADD_SUBDIRECTORY, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
            FILE_DISPOSITION_FLAG_DELETE, FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE, FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
            FILE_DISPOSITION_INFO_EX, FILE_DISPOSITION_INFO_EX_FLAGS, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_MODE,
            FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_WRITE_ATTRIBUTES, FileDispositionInfoEx, SYNCHRONIZE,
            SetFileInformationByHandle,
        },
        System::IO::IO_STATUS_BLOCK,
    },
};

const MAX_DEPTH: usize = 128;
const MAX_ENTRIES: usize = 1_000_000;
const STATUS_OBJECT_NAME_COLLISION: i32 = 0xC000_0035_u32 as i32;
const STATUS_OBJECT_NAME_NOT_FOUND: i32 = 0xC000_0034_u32 as i32;
const STATUS_OBJECT_PATH_NOT_FOUND: i32 = 0xC000_003A_u32 as i32;
const STATUS_NO_MORE_FILES: i32 = 0x8000_0006_u32 as i32;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScratchError {
    /// The workspace root, the scratch parent or an entry is a reparse point.
    ReparsePoint,
    /// The per-execution directory already exists.
    AlreadyExists,
    InvalidPath,
    UnsupportedFilesystem,
    Io,
    /// A recorded directory no longer is the one this helper created; nothing was deleted.
    IdentityChanged,
    /// Cleanup could not remove everything (in use, too deep, too many entries).
    Incomplete,
}

impl ScratchError {
    pub fn code(self) -> &'static str {
        match self {
            Self::ReparsePoint => "scratch-reparse-point",
            Self::AlreadyExists => "scratch-already-exists",
            Self::InvalidPath => "scratch-invalid-path",
            Self::UnsupportedFilesystem => "scratch-unsupported-filesystem",
            Self::Io => "scratch-io",
            Self::IdentityChanged => "scratch-identity-changed",
            Self::Incomplete => "scratch-cleanup-incomplete",
        }
    }
}

fn map(error: HandleError) -> ScratchError {
    match error {
        HandleError::ReparsePoint => ScratchError::ReparsePoint,
        HandleError::UnsupportedFilesystem => ScratchError::UnsupportedFilesystem,
        HandleError::InvalidPath | HandleError::InvalidRoot => ScratchError::InvalidPath,
        HandleError::OpenFailed(STATUS_OBJECT_NAME_COLLISION) => ScratchError::AlreadyExists,
        _ => ScratchError::Io,
    }
}

fn is_missing(error: &HandleError) -> bool {
    matches!(error, HandleError::OpenFailed(STATUS_OBJECT_NAME_NOT_FOUND | STATUS_OBJECT_PATH_NOT_FOUND))
}

const SHARE_ALL: FILE_SHARE_MODE = FILE_SHARE_MODE(FILE_SHARE_READ.0 | FILE_SHARE_WRITE.0 | FILE_SHARE_DELETE.0);

/// Opens (or FILE_CREATEs, per `disposition`) a directory relative to `parent`, refusing links, and
/// returns it with its identity.
fn open_dir(
    parent: Option<&OwnedHandle>,
    name: &str,
    access: FILE_ACCESS_RIGHTS,
    disposition: NTCREATEFILE_CREATE_DISPOSITION,
    volume: Option<u32>,
) -> Result<(OwnedHandle, FileIdentity), ScratchError> {
    let handle = handle_fs::open_entry(parent, name, Some(true), access | FILE_READ_ATTRIBUTES | SYNCHRONIZE, disposition, SHARE_ALL, false)
        .map_err(map)?;
    let meta = inspect(&handle).map_err(map)?;
    if meta.attrs & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
        return Err(ScratchError::ReparsePoint);
    }
    if meta.attrs & FILE_ATTRIBUTE_DIRECTORY.0 == 0 || volume.is_some_and(|v| v != meta.identity.volume_serial) {
        return Err(ScratchError::InvalidPath);
    }
    Ok((handle, meta.identity))
}

/// Records the per-execution scratch directory for the whole execution.
///
/// Share mode trade-off: MXC opens these directories itself while granting access, and a held handle
/// whose access (list/add/delete) its share mode forbids fails the launch with a sharing violation. So
/// only an attribute-only anchor handle (no data or delete access, full sharing) stays open during the
/// run; it conflicts with nothing and pins the file identity. Cleanup re-resolves the names by handle
/// with no-follow opens, requires every identity to match the recorded one, and deletes only through
/// those verified handles. A moved or swapped name makes cleanup refuse (unverified), never redirect.
pub struct ScratchDir {
    root_path: String,
    parent_name: String,
    name: String,
    root_identity: FileIdentity,
    parent_identity: FileIdentity,
    identity: FileIdentity,
    _anchor: OwnedHandle,
}

impl ScratchDir {
    /// The same derivation is used by launch and post-crash recovery.
    pub fn path(workspace: &str, parent: &str, execution_id: &str) -> String {
        format!("{}\\{parent}\\{execution_id}", workspace.trim_end_matches('\\'))
    }

    /// Caller must pin and verify the root and prove the recorded processes dead first.
    pub fn recover(workspace: &str, parent: &str, execution_id: &str, scratch: &str) -> Result<bool, ScratchError> {
        if !valid_component(parent) || !valid_component(execution_id)
            || !scratch.eq_ignore_ascii_case(&Self::path(workspace, parent, execution_id)) {
            return Err(ScratchError::InvalidPath);
        }
        let root_path = format!("\\??\\{}", workspace.trim_end_matches('\\'));
        let (root, root_identity) = open_dir(None, &root_path, FILE_LIST_DIRECTORY, FILE_OPEN, None)?;
        validate_local_ntfs(&root).map_err(map)?;
        let volume = Some(root_identity.volume_serial);
        let (parent_handle, _) = match open_dir(Some(&root), parent, FILE_LIST_DIRECTORY, FILE_OPEN, volume) {
            Ok(value) => value,
            Err(ScratchError::Io) => {
                // Distinguish absence from access errors without creating anything.
                return match handle_fs::open_entry(Some(&root), parent, Some(true), FILE_READ_ATTRIBUTES | SYNCHRONIZE, FILE_OPEN, SHARE_ALL, false) {
                    Err(e) if is_missing(&e) => Ok(false),
                    _ => Err(ScratchError::Io),
                };
            }
            Err(e) => return Err(e),
        };
        let dir = match handle_fs::open_entry(Some(&parent_handle), execution_id, Some(true), FILE_LIST_DIRECTORY | DELETE | FILE_WRITE_ATTRIBUTES | FILE_READ_ATTRIBUTES | SYNCHRONIZE, FILE_OPEN, SHARE_ALL, false) {
            Ok(dir) => dir,
            Err(e) if is_missing(&e) => return Ok(false),
            Err(e) => return Err(map(e)),
        };
        let meta = inspect(&dir).map_err(map)?;
        if meta.attrs & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 { return Err(ScratchError::ReparsePoint); }
        if meta.identity.volume_serial != root_identity.volume_serial { return Err(ScratchError::IdentityChanged); }
        let mut budget = MAX_ENTRIES;
        delete_contents(&dir, meta.identity.volume_serial, 0, &mut budget)?;
        dispose(&dir).map_err(|_| ScratchError::Incomplete)?;
        Ok(true)
    }

    /// `workspace` must be a plain drive path. Creates `<workspace>\<parent_name>` if absent and
    /// then `<parent_name>\<execution_id>`, which must not exist yet.
    pub fn create(workspace: &str, parent_name: &str, execution_id: &str) -> Result<Self, ScratchError> {
        if !valid_component(parent_name) || !valid_component(execution_id) {
            return Err(ScratchError::InvalidPath);
        }
        let text = workspace.trim_end_matches('\\');
        let bytes = text.as_bytes();
        if bytes.len() < 2 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' || text.encode_utf16().count() > 16_000 {
            return Err(ScratchError::InvalidPath);
        }
        // OBJ_DONT_REPARSE covers the whole absolute path, ancestors included.
        let root_path = if text.len() == 2 { format!("\\??\\{text}\\") } else { format!("\\??\\{text}") };
        let (root, root_identity) = open_dir(None, &root_path, FILE_LIST_DIRECTORY | FILE_ADD_SUBDIRECTORY, FILE_OPEN, None)?;
        validate_local_ntfs(&root).map_err(map)?;
        let volume = Some(root_identity.volume_serial);
        // FILE_OPEN_IF keeps this race free: an existing real directory is opened, a link is refused.
        let (parent, parent_identity) =
            open_dir(Some(&root), parent_name, FILE_LIST_DIRECTORY | FILE_ADD_SUBDIRECTORY, FILE_OPEN_IF, volume)?;
        let (anchor, identity) = open_dir(Some(&parent), execution_id, FILE_ACCESS_RIGHTS(0), FILE_CREATE, volume)?;
        // root and parent handles close here, before MXC opens anything.
        Ok(Self {
            root_path,
            parent_name: parent_name.to_owned(),
            name: execution_id.to_owned(),
            root_identity,
            parent_identity,
            identity,
            _anchor: anchor,
        })
    }

    /// Re-resolves root, parent and scratch dir without following links, requires the recorded
    /// identities, then deletes the tree through the verified handles. Links inside are removed as links.
    pub fn remove(self) -> Result<(), ScratchError> {
        let changed = |e: ScratchError| if matches!(e, ScratchError::Io | ScratchError::InvalidPath) { ScratchError::IdentityChanged } else { e };
        let (root, root_identity) = open_dir(None, &self.root_path, FILE_LIST_DIRECTORY, FILE_OPEN, None).map_err(changed)?;
        let volume = Some(self.identity.volume_serial);
        let (parent, parent_identity) = open_dir(Some(&root), &self.parent_name, FILE_LIST_DIRECTORY, FILE_OPEN, volume).map_err(changed)?;
        let (dir, identity) =
            open_dir(Some(&parent), &self.name, FILE_LIST_DIRECTORY | DELETE | FILE_WRITE_ATTRIBUTES, FILE_OPEN, volume).map_err(changed)?;
        if root_identity != self.root_identity || parent_identity != self.parent_identity || identity != self.identity {
            return Err(ScratchError::IdentityChanged);
        }
        let mut budget = MAX_ENTRIES;
        delete_contents(&dir, identity.volume_serial, 0, &mut budget)?;
        dispose(&dir).map_err(|_| ScratchError::Incomplete)
    }
}

fn dispose(handle: &OwnedHandle) -> windows::core::Result<()> {
    let info = FILE_DISPOSITION_INFO_EX {
        Flags: FILE_DISPOSITION_INFO_EX_FLAGS(
            FILE_DISPOSITION_FLAG_DELETE.0 | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS.0 | FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE.0,
        ),
    };
    unsafe {
        SetFileInformationByHandle(
            raw(handle),
            FileDispositionInfoEx,
            (&info as *const FILE_DISPOSITION_INFO_EX).cast(),
            size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
        )
    }
}

fn delete_contents(dir: &OwnedHandle, volume: u32, depth: usize, budget: &mut usize) -> Result<(), ScratchError> {
    if depth > MAX_DEPTH {
        return Err(ScratchError::Incomplete);
    }
    for name in list_names(dir)? {
        *budget = budget.checked_sub(1).ok_or(ScratchError::Incomplete)?;
        let child = match handle_fs::open_entry(
            Some(dir),
            &name,
            None,
            DELETE | FILE_WRITE_ATTRIBUTES | FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
            FILE_OPEN,
            SHARE_ALL,
            true,
        ) {
            Ok(child) => child,
            Err(e) if is_missing(&e) => continue,
            Err(_) => return Err(ScratchError::Incomplete),
        };
        let meta = inspect(&child).map_err(|_| ScratchError::Incomplete)?;
        if meta.identity.volume_serial != volume {
            return Err(ScratchError::Incomplete);
        }
        // The handle is the link itself (FILE_OPEN_REPARSE_POINT); deleting it never touches the target.
        let is_link = meta.attrs & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0;
        if !is_link && meta.attrs & FILE_ATTRIBUTE_DIRECTORY.0 != 0 {
            delete_contents(&child, volume, depth + 1, budget)?;
        }
        dispose(&child).map_err(|_| ScratchError::Incomplete)?;
    }
    Ok(())
}

/// Entry names of a directory handle (without `.` and `..`); names are never used as paths.
fn list_names(dir: &OwnedHandle) -> Result<Vec<String>, ScratchError> {
    let mut names = Vec::new();
    let mut storage = vec![0u64; 8192];
    let mut restart = true;
    loop {
        let mut status = IO_STATUS_BLOCK::default();
        let result = unsafe {
            NtQueryDirectoryFile(
                raw(dir),
                None,
                None,
                None,
                &mut status,
                storage.as_mut_ptr().cast(),
                (storage.len() * 8) as u32,
                FileNamesInformation,
                false,
                None,
                restart,
            )
        };
        restart = false;
        if result.0 == STATUS_NO_MORE_FILES {
            break;
        }
        let length = status.Information;
        if result.0 != 0 || length == 0 || length > storage.len() * 8 {
            return Err(ScratchError::Incomplete);
        }
        // SAFETY: the call initialized exactly `Information` bytes of this buffer.
        let bytes = unsafe { std::slice::from_raw_parts(storage.as_ptr().cast::<u8>(), length) };
        let mut offset = 0;
        loop {
            let record = bytes.get(offset..).ok_or(ScratchError::Incomplete)?;
            if record.len() < 12 {
                return Err(ScratchError::Incomplete);
            }
            let next = u32::from_le_bytes(record[0..4].try_into().unwrap()) as usize;
            let size = u32::from_le_bytes(record[8..12].try_into().unwrap()) as usize;
            let encoded = record.get(12..12 + size).filter(|_| size.is_multiple_of(2)).ok_or(ScratchError::Incomplete)?;
            let wide: Vec<u16> = encoded.as_chunks::<2>().0.iter().map(|c| u16::from_le_bytes(*c)).collect();
            let name = String::from_utf16(&wide).map_err(|_| ScratchError::Incomplete)?;
            if name != "." && name != ".." {
                if name.is_empty() || name.contains(['\\', '/', '\0']) {
                    return Err(ScratchError::Incomplete);
                }
                names.push(name);
            }
            if next == 0 {
                break;
            }
            if next < 12 + size || !next.is_multiple_of(4) || offset + next >= length {
                return Err(ScratchError::Incomplete);
            }
            offset += next;
        }
    }
    Ok(names)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, path::{Path, PathBuf}, process::Command};

    const PARENT: &str = ".firefly-sandbox-tmp";

    struct Sandbox(PathBuf);
    impl Sandbox {
        fn new(label: &str) -> Self {
            let base = fs::canonicalize(std::env::temp_dir()).expect("temp dir");
            let base = PathBuf::from(base.to_string_lossy().trim_start_matches(r"\\?\").to_owned());
            let root = base.join(format!("firefly-scratch-{label}-{}", uuid::Uuid::new_v4().simple()));
            fs::create_dir_all(root.join("ws")).unwrap();
            fs::create_dir_all(root.join("outside")).unwrap();
            Self(root)
        }
        fn ws(&self) -> PathBuf { self.0.join("ws") }
        fn ws_str(&self) -> String { self.ws().to_string_lossy().into_owned() }
        fn outside(&self) -> PathBuf { self.0.join("outside") }
    }
    impl Drop for Sandbox {
        fn drop(&mut self) {
            // Remove junctions first so this test cleanup can never reach their targets.
            for link in walk_links(&self.0) {
                let _ = fs::remove_dir(&link);
            }
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn walk_links(dir: &Path) -> Vec<PathBuf> {
        let mut found = Vec::new();
        if let Ok(read) = fs::read_dir(dir) {
            for entry in read.flatten() {
                let path = entry.path();
                let Ok(meta) = fs::symlink_metadata(&path) else { continue };
                if std::os::windows::fs::MetadataExt::file_attributes(&meta) & 0x400 != 0 {
                    found.push(path);
                } else if meta.is_dir() {
                    found.extend(walk_links(&path));
                }
            }
        }
        found
    }
    /// Junctions need no privilege. If one cannot be created the security assertions cannot run, so the
    /// test fails, unless FIREFLY_SKIP_JUNCTION_TESTS=1 opts out; then it prints a visible SKIPPED line
    /// and returns false (Rust has no runtime skip).
    fn junction(test: &str, link: &Path, target: &Path) -> bool {
        let reason = match Command::new("cmd").args(["/c", "mklink", "/J"]).arg(link).arg(target).output() {
            Ok(out) if out.status.success() => return true,
            Ok(out) => format!("mklink /J refused: {}", String::from_utf8_lossy(&out.stdout).trim()),
            Err(e) => format!("cannot run cmd.exe: {e}"),
        };
        if std::env::var("FIREFLY_SKIP_JUNCTION_TESTS").as_deref() == Ok("1") {
            eprintln!("SKIPPED: {test}: {reason}");
            return false;
        }
        panic!("{test}: junction creation unavailable ({reason}); set FIREFLY_SKIP_JUNCTION_TESTS=1 to skip explicitly");
    }
    fn outside_with_victim(sb: &Sandbox, id: &str) -> PathBuf {
        let victim = sb.outside().join(id);
        fs::create_dir_all(victim.join("nested")).unwrap();
        fs::write(victim.join("keep.txt"), "precious").unwrap();
        fs::write(victim.join("nested").join("deep.txt"), "precious").unwrap();
        victim
    }
    fn assert_victim_intact(victim: &Path) {
        assert_eq!(fs::read_to_string(victim.join("keep.txt")).unwrap(), "precious");
        assert_eq!(fs::read_to_string(victim.join("nested").join("deep.txt")).unwrap(), "precious");
    }

    #[test]
    fn recovery_refuses_other_paths_without_deletion_and_is_idempotent() {
        let sb = Sandbox::new("recovery");
        let root = sb.ws_str();
        let target = ScratchDir::path(&root, PARENT, "exec-1");
        drop(ScratchDir::create(&root, PARENT, "exec-1").unwrap());
        let sentinel = Path::new(&target).join("keep");
        fs::write(&sentinel, b"unchanged").unwrap();
        for bad in [format!("{target}-sibling"), format!("{root}\\{PARENT}"), ScratchDir::path(&root, PARENT, "exec-2")] {
            assert_eq!(ScratchDir::recover(&root, PARENT, "exec-1", &bad), Err(ScratchError::InvalidPath));
            assert_eq!(fs::read(&sentinel).unwrap(), b"unchanged");
        }
        assert_eq!(ScratchDir::recover(&root, PARENT, "exec-1", &target), Ok(true));
        assert!(!Path::new(&target).exists());
        assert_eq!(ScratchDir::recover(&root, PARENT, "exec-1", &target), Ok(false));
    }

    #[test]
    fn creates_a_fresh_scratch_dir_and_removes_the_whole_tree() {
        let sb = Sandbox::new("normal");
        let scratch = ScratchDir::create(&sb.ws_str(), PARENT, "exec-1").expect("create");
        let dir = sb.ws().join(PARENT).join("exec-1");
        assert!(dir.is_dir());
        fs::create_dir_all(dir.join("a").join("b")).unwrap();
        fs::write(dir.join("a").join("b").join("f.txt"), "x").unwrap();
        let readonly = dir.join("ro.txt");
        fs::write(&readonly, "x").unwrap();
        let mut perm = fs::metadata(&readonly).unwrap().permissions();
        perm.set_readonly(true);
        fs::set_permissions(&readonly, perm).unwrap();
        scratch.remove().expect("remove");
        assert!(!dir.exists());
        assert!(sb.ws().join(PARENT).is_dir(), "the shared parent stays");
    }

    #[test]
    fn scratch_parent_junction_to_an_outside_dir_is_refused_and_the_outside_data_is_untouched() {
        let sb = Sandbox::new("parent-link");
        let victim = outside_with_victim(&sb, "exec-1");
        if !junction("scratch_parent_junction_to_an_outside_dir_is_refused_and_the_outside_data_is_untouched", &sb.ws().join(PARENT), &sb.outside()) { return; }
        let error = ScratchDir::create(&sb.ws_str(), PARENT, "exec-1").err().expect("must refuse");
        assert_eq!(error, ScratchError::ReparsePoint);
        assert_victim_intact(&victim);
        assert_eq!(fs::read_dir(&victim).unwrap().count(), 2, "nothing was added to the victim");
    }

    #[test]
    fn workspace_root_below_a_junction_is_refused() {
        let sb = Sandbox::new("root-link");
        let real = sb.outside().join("real-ws");
        fs::create_dir_all(&real).unwrap();
        let via = sb.0.join("via");
        if !junction("workspace_root_below_a_junction_is_refused", &via, &real) { return; }
        let error = ScratchDir::create(&via.to_string_lossy(), PARENT, "exec-1").err().expect("must refuse");
        assert_eq!(error, ScratchError::ReparsePoint);
        assert!(!real.join(PARENT).exists(), "nothing was created through the link");
    }

    #[test]
    fn a_pre_existing_scratch_dir_is_refused_and_left_untouched() {
        let sb = Sandbox::new("exists");
        let existing = sb.ws().join(PARENT).join("exec-1");
        fs::create_dir_all(&existing).unwrap();
        fs::write(existing.join("keep.txt"), "precious").unwrap();
        let error = ScratchDir::create(&sb.ws_str(), PARENT, "exec-1").err().expect("must refuse");
        assert_eq!(error, ScratchError::AlreadyExists);
        assert_eq!(fs::read_to_string(existing.join("keep.txt")).unwrap(), "precious");
    }

    #[test]
    fn a_junction_inside_scratch_is_removed_as_a_link_and_its_target_survives() {
        let sb = Sandbox::new("inner-link");
        let victim = outside_with_victim(&sb, "victim");
        let scratch = ScratchDir::create(&sb.ws_str(), PARENT, "exec-1").expect("create");
        let dir = sb.ws().join(PARENT).join("exec-1");
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::write(dir.join("sub").join("own.txt"), "x").unwrap();
        if !junction("a_junction_inside_scratch_is_removed_as_a_link_and_its_target_survives", &dir.join("link"), &victim) || !junction("a_junction_inside_scratch_is_removed_as_a_link_and_its_target_survives", &dir.join("sub").join("deeper"), &sb.outside()) {
            return;
        }
        scratch.remove().expect("remove");
        assert!(!dir.exists());
        assert_victim_intact(&victim);
        assert!(sb.outside().is_dir());
    }

    #[test]
    fn held_anchor_blocks_nothing_and_a_moved_or_swapped_name_makes_cleanup_refuse() {
        use std::os::windows::fs::OpenOptionsExt;
        let sb = Sandbox::new("swap");
        let victim = outside_with_victim(&sb, "victim");
        let scratch = ScratchDir::create(&sb.ws_str(), PARENT, "exec-1").expect("create");
        let dir = sb.ws().join(PARENT).join("exec-1");
        fs::write(dir.join("own.txt"), "x").unwrap();
        // What MXC does while launching: open the directories with read access and an exclusive share
        // mode (0). The state held between create and remove must not conflict with that.
        for held in [sb.ws().join(PARENT), dir.clone()] {
            fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .custom_flags(0x0200_0000) // FILE_FLAG_BACKUP_SEMANTICS: open a directory
                .open(&held)
                .expect("an exclusive open of a held directory must not hit a sharing violation");
        }
        // A moved directory (names are not trusted) makes cleanup refuse and delete nothing.
        let moved = sb.ws().join(PARENT).join("moved");
        fs::rename(&dir, &moved).expect("the anchor must share delete");
        if !junction("held_anchor_blocks_nothing_and_a_moved_or_swapped_name_makes_cleanup_refuse", &dir, &victim) { return; }
        let error = scratch.remove().expect_err("must refuse");
        assert!(matches!(error, ScratchError::ReparsePoint | ScratchError::IdentityChanged), "{error:?}");
        assert!(moved.join("own.txt").exists(), "nothing was deleted");
        assert_victim_intact(&victim);
    }

    #[test]
    fn invalid_names_and_paths_are_refused_before_anything_is_created() {
        let sb = Sandbox::new("invalid");
        for (workspace, parent, id) in [
            (sb.ws_str(), PARENT, "..\\x"),
            (sb.ws_str(), PARENT, ""),
            (sb.ws_str(), "a\\b", "exec-1"),
            ("relative\\path".to_owned(), PARENT, "exec-1"),
        ] {
            let error = ScratchDir::create(&workspace, parent, id).err().expect("must refuse");
            assert_eq!(error, ScratchError::InvalidPath, "{workspace} {parent} {id}");
        }
        assert!(!sb.ws().join(PARENT).exists());
    }
}

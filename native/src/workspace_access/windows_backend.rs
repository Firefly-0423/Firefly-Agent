use super::*;
use crate::handle_fs::{self, HandleError, Metadata, inspect, raw, valid_component, validate_local_ntfs, validate_type};
use std::{
    collections::{HashMap, HashSet},
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
    mem::{offset_of, size_of},
    os::windows::io::{AsRawHandle, OwnedHandle},
    sync::Arc,
};
use windows::{
    Wdk::Storage::FileSystem::{
        FILE_CREATE, FILE_DISPOSITION_INFORMATION, FILE_OPEN, FILE_RENAME_INFORMATION,
        FileDispositionInformation, FileNamesInformation, FileRenameInformation,
        NTCREATEFILE_CREATE_DISPOSITION, NtQueryDirectoryFile, NtSetInformationFile,
    },
    Win32::Storage::FileSystem::{
        DELETE, FILE_ACCESS_RIGHTS, FILE_ATTRIBUTE_DIRECTORY, FILE_LIST_DIRECTORY,
        FILE_READ_ATTRIBUTES, FILE_READ_DATA, FILE_SHARE_READ, FILE_SHARE_WRITE,
        FILE_WRITE_DATA, GetFinalPathNameByHandleW, SYNCHRONIZE, VOLUME_NAME_NONE,
    },
    Win32::System::IO::IO_STATUS_BLOCK,
};

impl From<HandleError> for WorkspaceError {
    fn from(error: HandleError) -> Self {
        match error {
            HandleError::OpenFailed(code) if [0xc000000fu32 as i32, 0xc0000034u32 as i32, 0xc000003au32 as i32].contains(&code) => Self::Missing,
            HandleError::OpenFailed(code) if code == 0xc0000035u32 as i32 => Self::AlreadyExists,
            HandleError::ReparsePoint => Self::ReparsePoint,
            HandleError::MultipleLinks => Self::HardLink,
            HandleError::SharingViolation => Self::SharingViolation,
            HandleError::UnsupportedFilesystem => Self::UnsupportedFilesystem,
            HandleError::Io | HandleError::OpenFailed(_) => Self::Io,
            HandleError::MissingLeaf => Self::Missing,
            _ => Self::Boundary,
        }
    }
}
fn identity(m: Metadata) -> Identity { Identity { device_id: OpaqueId(m.identity.volume_serial as u128), file_id: OpaqueId(m.identity.file_index as u128) } }
fn kind(m: Metadata) -> Kind { if m.attrs & FILE_ATTRIBUTE_DIRECTORY.0 != 0 { Kind::Directory } else { Kind::File } }
fn components(names: &[String], allow_empty: bool) -> Result<()> {
    if (!allow_empty && names.is_empty()) || names.len() > MAX_COMPONENTS || names.iter().any(|s| !valid_component(s)) {
        return Err(WorkspaceError::InvalidPath);
    }
    Ok(())
}
fn open(parent: Option<&OwnedHandle>, name: &str, directory: Option<bool>, access: FILE_ACCESS_RIGHTS, disposition: NTCREATEFILE_CREATE_DISPOSITION) -> Result<OwnedHandle> {
    // Directories allow FILE_SHARE_WRITE (never FILE_SHARE_DELETE) so handle-relative
    // FileRenameInformation can target a pinned parent while still blocking directory rename/delete.
    let share = if directory == Some(true) { FILE_SHARE_READ | FILE_SHARE_WRITE } else { FILE_SHARE_READ };
    handle_fs::open_entry(parent, name, directory, access | FILE_READ_ATTRIBUTES | SYNCHRONIZE, disposition, share, false).map_err(Into::into)
}
fn checked(handle: &impl AsRawHandle, volume: u32, expected: Option<bool>, allow_hard_links: bool) -> Result<Metadata> {
    let m = inspect(handle)?;
    let directory = kind(m) == Kind::Directory;
    validate_type(m, expected.unwrap_or(directory))?;
    if m.identity.volume_serial != volume { return Err(WorkspaceError::Boundary); }
    if !directory && !allow_hard_links && m.links != 1 { return Err(WorkspaceError::HardLink); }
    Ok(m)
}
fn normalized_name(handle: &impl AsRawHandle) -> Result<String> {
    let mut wide = vec![0u16; 32768];
    // VOLUME_NAME_NONE avoids a DOS-device namespace lookup. The normalized
    // filesystem name (including long names/casing) comes from this exact handle.
    // https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-getfinalpathnamebyhandlew
    let length = unsafe { GetFinalPathNameByHandleW(raw(handle), &mut wide, VOLUME_NAME_NONE) } as usize;
    if length == 0 || length >= wide.len() { return Err(WorkspaceError::Boundary); }
    let name = String::from_utf16(&wide[..length]).map_err(|_| WorkspaceError::Boundary)?;
    if !name.starts_with('\\') || name.contains('\0') { return Err(WorkspaceError::Boundary); }
    Ok(name)
}
fn canonical_name(handle: &impl AsRawHandle, drive: char) -> Result<String> { Ok(format!("{drive}:{}", normalized_name(handle)?)) }
fn observation(handle: &impl AsRawHandle, volume: u32, drive: char, allow_hard_links: bool) -> Result<Snapshot> {
    let m = checked(handle, volume, None, allow_hard_links)?;
    Ok(Snapshot { exists: true, kind: kind(m), size: m.size, identity: Some(identity(m)), canonical_path: Some(canonical_name(handle, drive)?), bytes: None })
}
fn file_snapshot(file: &mut File, volume: u32, drive: char, max_bytes: usize, allow_hard_links: bool) -> Result<Snapshot> {
    let before = checked(file, volume, Some(false), allow_hard_links)?;
    let mut snap = observation(file, volume, drive, allow_hard_links)?;
    if before.size > max_bytes as u64 { return Ok(snap); }
    file.seek(SeekFrom::Start(0)).map_err(|_| WorkspaceError::Io)?;
    let mut bytes = vec![0; before.size as usize];
    for chunk in bytes.chunks_mut(64 * 1024) {
        checked(file, volume, Some(false), allow_hard_links)?;
        #[cfg(test)] testing::io("read", file);
        file.read_exact(chunk).map_err(|_| WorkspaceError::Io)?;
    }
    if checked(file, volume, Some(false), allow_hard_links)? != before { return Err(WorkspaceError::Boundary); }
    snap.bytes = Some(bytes);
    Ok(snap)
}
fn delete_handle(handle: &impl AsRawHandle) -> Result<()> {
    let info = FILE_DISPOSITION_INFORMATION { DeleteFile: true };
    let mut status = IO_STATUS_BLOCK::default();
    let result = unsafe {
        NtSetInformationFile(
            raw(handle),
            &mut status,
            (&info as *const FILE_DISPOSITION_INFORMATION).cast(),
            size_of::<FILE_DISPOSITION_INFORMATION>() as u32,
            FileDispositionInformation,
        )
    };
    match result.0 as u32 {
        0 => Ok(()),
        0xc0000043 => Err(WorkspaceError::SharingViolation),
        0xc000050b => Err(WorkspaceError::ReparsePoint),
        _ => Err(WorkspaceError::Io),
    }
}
fn rename_handle_no_overwrite(source: &impl AsRawHandle, dst_parent: &OwnedHandle, dst_name: &str) -> Result<()> {
    if !valid_component(dst_name) { return Err(WorkspaceError::InvalidPath); }
    let wide: Vec<u16> = dst_name.encode_utf16().collect();
    let offset = offset_of!(FILE_RENAME_INFORMATION, FileName);
    let length = offset + wide.len() * 2;
    let mut words = vec![0u64; length.div_ceil(8)];
    let info = words.as_mut_ptr().cast::<FILE_RENAME_INFORMATION>();
    // Zero-initialized storage leaves ReplaceIfExists = false, so NTFS rejects any existing destination.
    unsafe {
        (*info).RootDirectory = raw(dst_parent);
        (*info).FileNameLength = (wide.len() * 2) as u32;
        std::ptr::copy_nonoverlapping(wide.as_ptr(), words.as_mut_ptr().cast::<u8>().add(offset).cast::<u16>(), wide.len());
    }
    let mut status = IO_STATUS_BLOCK::default();
    let result = unsafe {
        NtSetInformationFile(raw(source), &mut status, info.cast(), length as u32, FileRenameInformation)
    };
    match result.0 as u32 {
        0 => Ok(()),
        0xc0000035 => Err(WorkspaceError::AlreadyExists), // STATUS_OBJECT_NAME_COLLISION
        0xc0000043 => Err(WorkspaceError::SharingViolation),
        0xc000050b => Err(WorkspaceError::ReparsePoint),
        _ => Err(WorkspaceError::Io),
    }
}

fn normalized_components(names: &[String]) -> Vec<String> {
    names.iter().map(|s| s.to_lowercase()).collect()
}
fn is_strict_prefix(a: &[String], b: &[String]) -> bool {
    a.len() < b.len() && b[..a.len()] == *a
}
fn canonical_missing_path(parent: &OwnedHandle, drive: char, pending: &[String], leaf_name: &str) -> Result<String> {
    let parent_name = canonical_name(parent, drive)?;
    let suffix = pending.iter().chain(std::iter::once(&leaf_name.to_string())).cloned().collect::<Vec<_>>().join("\\");
    Ok(format!("{}\\{suffix}", parent_name.trim_end_matches('\\')))
}
fn write_replace_handle(file: &mut File, volume: u32, drive: char, allow_hard_links: bool, bytes: &[u8]) -> Result<Snapshot> {
    #[cfg(test)] testing::hook(testing::Stage::BeforeIo);
    checked(file, volume, Some(false), allow_hard_links)?;
    #[cfg(test)] testing::io("write", file);
    file.seek(SeekFrom::Start(0)).map_err(|_| WorkspaceError::Io)?;
    #[cfg(test)]
    testing::write(file, bytes).map_err(|_| WorkspaceError::Io)?;
    #[cfg(not(test))]
    file.write_all(bytes).map_err(|_| WorkspaceError::Io)?;
    file.set_len(bytes.len() as u64).map_err(|_| WorkspaceError::Io)?;
    file.sync_all().map_err(|_| WorkspaceError::Io)?;
    let after = file_snapshot(file, volume, drive, MAX_BYTES, allow_hard_links)?;
    if after.bytes.is_none() { return Err(WorkspaceError::Budget); }
    Ok(after)
}
fn create_pending_dirs(
    directories: &mut Vec<Arc<OwnedHandle>>,
    base_components: &mut Vec<String>,
    pending: &[String],
    created_dirs: &mut HashMap<Vec<String>, Arc<OwnedHandle>>,
    volume: u32,
    allow_hard_links: bool,
) -> std::result::Result<bool, (WorkspaceError, bool)> {
    let mut created_any = false;
    for name in pending {
        let mut key = base_components.clone();
        key.push(name.to_lowercase());
        if let Some(existing) = created_dirs.get(&key) {
            if let Err(e) = checked(existing.as_ref(), volume, Some(true), allow_hard_links) {
                return Err((e, created_any));
            }
            directories.push(existing.clone());
        } else {
            let parent = directories.last().unwrap().as_ref();
            if let Err(e) = checked(parent, volume, Some(true), allow_hard_links) {
                return Err((e, created_any));
            }
            #[cfg(test)] testing::hook(testing::Stage::ParentCreate);
            let child = match open(Some(parent), name, Some(true), FILE_LIST_DIRECTORY, FILE_CREATE) {
                Ok(h) => Arc::new(h),
                Err(e) => return Err((e, created_any)),
            };
            created_any = true;
            if let Err(e) = checked(child.as_ref(), volume, Some(true), allow_hard_links) {
                return Err((e, created_any));
            }
            created_dirs.insert(key, child.clone());
            directories.push(child);
        }
        base_components.push(name.to_lowercase());
    }
    Ok(created_any)
}

pub struct WindowsRoot {
    // Authorized root and every traversed workspace ancestor remain held.
    directories: Vec<Arc<OwnedHandle>>,
    volume: u32,
    drive: char,
    root_identity: Identity,
    allow_hard_links: bool,
}
impl WindowsRoot {
    fn open_inner(root: &Path, expected: Option<Identity>, allow_hard_links: bool) -> Result<Self> {
        let text = root.to_str().ok_or(WorkspaceError::InvalidPath)?;
        // Accept only local drive paths (including the standard long-path prefix).
        let text = text.strip_prefix("\\\\?\\").unwrap_or(text);
        let b = text.as_bytes();
        if b.len() < 3 || !b[0].is_ascii_alphabetic() || b[1] != b':' || b[2] != b'\\' || text.encode_utf16().count() > 16_000 {
            return Err(WorkspaceError::InvalidPath);
        }
        let suffix = text[3..].trim_end_matches('\\');
        let names: Vec<String> = if suffix.is_empty() { vec![] } else { suffix.split('\\').map(str::to_owned).collect() };
        components(&names, true)?;
        // As in history_read, OBJ_DONT_REPARSE applies to the entire absolute
        // root acquisition, including its ancestors. Subsequent opens are relative.
        let root_handle = match open(None, &format!("\\??\\{text}"), Some(true), FILE_LIST_DIRECTORY, FILE_OPEN) {
            Ok(h) => Arc::new(h),
            Err(WorkspaceError::Missing) if expected.is_some() => return Err(WorkspaceError::RootMissing),
            Err(e) => return Err(e),
        };
        let m = inspect(root_handle.as_ref())?;
        validate_type(m, true)?;
        validate_local_ntfs(root_handle.as_ref())?;
        // Reject SUBST/short-root aliases rather than inventing a drive mapping.
        // Case differences are harmless on the case-insensitive NT opens above.
        let root_name = normalized_name(root_handle.as_ref())?;
        let requested_name = if text.len() == 3 { "\\" } else { text[2..].trim_end_matches('\\') };
        if root_name.to_uppercase() != requested_name.to_uppercase() { return Err(WorkspaceError::InvalidPath); }
        let actual = identity(m);
        if let Some(expected_id) = expected {
            if actual != expected_id { return Err(WorkspaceError::RootIdentityMismatch); }
        }
        let root = Self {
            directories: vec![root_handle],
            volume: m.identity.volume_serial,
            drive: (b[0] as char).to_ascii_uppercase(),
            root_identity: actual,
            allow_hard_links,
        };
        #[cfg(test)] testing::hook(testing::Stage::Root);
        Ok(root)
    }
    fn parent(&self) -> &OwnedHandle { self.directories.last().unwrap().as_ref() }
    fn walk(&self, names: &[String]) -> Result<Vec<Arc<OwnedHandle>>> {
        let mut dirs = self.directories.clone();
        for name in names {
            let h = open(Some(dirs.last().unwrap()), name, Some(true), FILE_LIST_DIRECTORY, FILE_OPEN)?;
            checked(&h, self.volume, Some(true), self.allow_hard_links)?;
            dirs.push(Arc::new(h));
            #[cfg(test)] testing::hook(testing::Stage::Ancestor);
        }
        Ok(dirs)
    }
    fn walk_parents_for_create(&self, parent_names: &[String], create_parents: bool) -> Result<(Vec<Arc<OwnedHandle>>, Vec<String>, Vec<String>)> {
        let mut dirs = self.directories.clone();
        let mut existing_components = Vec::new();
        let mut pending = Vec::new();
        for (index, name) in parent_names.iter().enumerate() {
            let h = match open(Some(dirs.last().unwrap()), name, Some(true), FILE_LIST_DIRECTORY, FILE_OPEN) {
                Ok(h) => h,
                Err(WorkspaceError::Missing) if create_parents => {
                    pending.extend_from_slice(&parent_names[index..]);
                    break;
                }
                Err(e) => return Err(e),
            };
            checked(&h, self.volume, Some(true), self.allow_hard_links)?;
            dirs.push(Arc::new(h));
            existing_components.push(name.to_lowercase());
            #[cfg(test)] testing::hook(testing::Stage::Ancestor);
        }
        Ok((dirs, existing_components, pending))
    }
    fn entry(&self, names: &[String], access: FILE_ACCESS_RIGHTS) -> Result<(Vec<Arc<OwnedHandle>>, OwnedHandle)> {
        components(names, false)?;
        let dirs = self.walk(&names[..names.len()-1])?;
        let leaf = open(Some(dirs.last().unwrap()), names.last().unwrap(), None, access, FILE_OPEN)?;
        let _m = checked(&leaf, self.volume, None, self.allow_hard_links)?;
        #[cfg(test)] testing::target_open(identity(_m));
        #[cfg(test)] testing::hook(testing::Stage::Leaf);
        Ok((dirs, leaf))
    }
}
impl WorkspaceBackend for WindowsRoot {
    type File = WindowsFile;
    type Batch = WindowsBatch;
    fn open(root: &Path) -> Result<Self> {
        Self::open_inner(root, None, false)
    }
    fn open_strict(root: &Path, expected: Identity) -> Result<Self> {
        Self::open_inner(root, Some(expected), true)
    }
    fn root_identity(&self) -> Identity { self.root_identity }
    fn canonical_root(&self) -> Result<String> { canonical_name(self.directories[0].as_ref(), self.drive) }
    fn read(&self, names: &[String], max_bytes: usize) -> Result<Snapshot> {
        if max_bytes == 0 || max_bytes > MAX_BYTES { return Err(WorkspaceError::Budget); }
        components(names, true)?;
        if names.is_empty() { return observation(self.parent(), self.volume, self.drive, self.allow_hard_links); }
        let (_dirs, leaf) = match self.entry(names, FILE_READ_DATA) { Ok(v) => v, Err(WorkspaceError::Missing) => return Ok(Snapshot::missing()), Err(e) => return Err(e) };
        let mut file = File::from(leaf);
        let snap = observation(&file, self.volume, self.drive, self.allow_hard_links)?;
        if snap.kind != Kind::File { return Ok(snap); }
        file_snapshot(&mut file, self.volume, self.drive, max_bytes, self.allow_hard_links)
    }
    fn pin_lesson_source(&self, names: &[String], max_bytes: usize) -> Result<(Snapshot, Box<dyn std::any::Any>)> {
        if max_bytes == 0 || max_bytes > 262_144 { return Err(WorkspaceError::Budget); }
        components(names, false)?;
        let (parents, leaf) = self.entry(names, FILE_READ_DATA)?;
        let mut file = File::from(leaf);
        let snapshot = file_snapshot(&mut file, self.volume, self.drive, max_bytes, false)?;
        if snapshot.bytes.is_none() { return Err(WorkspaceError::Budget); }
        Ok((snapshot, Box::new((parents, file))))
    }
    fn prepare_lesson_rules(&mut self) -> Result<Self::File> {
        self.allow_hard_links = false;
        self.prepare_write(&[".firefly".to_string(), "learned-rules.md".to_string()], true)
    }
    fn stat(&self, names: &[String]) -> Result<Snapshot> {
        components(names, true)?;
        if names.is_empty() { return observation(self.parent(), self.volume, self.drive, self.allow_hard_links); }
        let (_dirs, leaf) = match self.entry(names, FILE_READ_ATTRIBUTES) { Ok(v) => v, Err(WorkspaceError::Missing) => return Ok(Snapshot::missing()), Err(e) => return Err(e) };
        observation(&leaf, self.volume, self.drive, self.allow_hard_links)
    }
    fn list(&self, names: &[String]) -> Result<Vec<Entry>> {
        components(names, true)?;
        let dirs = self.walk(names)?;
        let directory = dirs.last().unwrap().as_ref();
        checked(directory, self.volume, Some(true), self.allow_hard_links)?;
        #[cfg(test)] testing::hook(testing::Stage::Leaf);
        let mut entries = Vec::new();
        // Aligned storage, bounded records; names are never interpreted as paths.
        let mut storage = vec![0u64; 8192];
        let mut restart = true;
        loop {
            checked(directory, self.volume, Some(true), self.allow_hard_links)?;
            #[cfg(test)] testing::io("list", directory);
            let mut status = IO_STATUS_BLOCK::default();
            // Source: https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/nf-ntifs-ntquerydirectoryfile
            let result = unsafe { NtQueryDirectoryFile(raw(directory), None, None, None, &mut status,
                storage.as_mut_ptr().cast(), (storage.len()*8) as u32, FileNamesInformation, false, None, restart) };
            restart = false;
            if result.0 == 0x80000006u32 as i32 { break; } // STATUS_NO_MORE_FILES
            if result.0 != 0 { return Err(WorkspaceError::Boundary); }
            let length = status.Information;
            if length == 0 || length > storage.len()*8 { return Err(WorkspaceError::Boundary); }
            // SAFETY: the NT call initialized precisely Information bytes in this buffer.
            let bytes = unsafe { std::slice::from_raw_parts(storage.as_ptr().cast::<u8>(), length) };
            let mut offset = 0;
            loop {
                let record = bytes.get(offset..).ok_or(WorkspaceError::Boundary)?;
                if record.len() < 12 { return Err(WorkspaceError::Boundary); }
                let next = u32::from_le_bytes(record[0..4].try_into().unwrap()) as usize;
                let size = u32::from_le_bytes(record[8..12].try_into().unwrap()) as usize;
                if size == 0 || size % 2 != 0 { return Err(WorkspaceError::Boundary); }
                let encoded = record.get(12..12+size).ok_or(WorkspaceError::Boundary)?;
                let wide: Vec<u16> = encoded.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
                let name = String::from_utf16(&wide).map_err(|_| WorkspaceError::InvalidPath)?;
                if name != "." && name != ".." {
                    if !valid_component(&name) || entries.len() >= MAX_ENTRIES { return Err(WorkspaceError::Budget); }
                    // Child metadata is opened RELATIVE to the same enumerated directory.
                    // Reparse entries fail closed instead of being followed.
                    let child = open(Some(directory), &name, None, FILE_READ_ATTRIBUTES, FILE_OPEN)?;
                    let m = checked(&child, self.volume, None, self.allow_hard_links)?;
                    entries.push(Entry { name, kind: kind(m), size: m.size, identity: identity(m) });
                }
                if next == 0 { break; }
                if next < 12+size || next % 4 != 0 || offset+next >= length { return Err(WorkspaceError::Boundary); }
                offset += next;
            }
        }
        Ok(entries)
    }
    fn prepare_write(&self, names: &[String], create_parents: bool) -> Result<WindowsFile> {
        components(names, false)?;
        let (dirs, _existing, pending) = self.walk_parents_for_create(&names[..names.len()-1], create_parents)?;
        let leaf_name = names.last().unwrap().clone();
        let leaf = if pending.is_empty() {
            match open(Some(dirs.last().unwrap()), &leaf_name, Some(false), FILE_READ_DATA | FILE_WRITE_DATA, FILE_OPEN) {
                Ok(h) => {
                    let _m = checked(&h, self.volume, Some(false), self.allow_hard_links)?;
                    #[cfg(test)] testing::target_open(identity(_m));
                    Some(File::from(h))
                },
                Err(WorkspaceError::Missing) => None,
                Err(e) => return Err(e),
            }
        } else { None };
        #[cfg(test)] testing::hook(testing::Stage::Leaf);
        let mut file = WindowsFile {
            directories: dirs,
            volume: self.volume,
            drive: self.drive,
            allow_hard_links: self.allow_hard_links,
            pending,
            leaf_name,
            file: leaf,
            before: Snapshot::missing(),
            committed: false,
        };
        if let Some(leaf) = &mut file.file {
            file.before = file_snapshot(leaf, self.volume, self.drive, MAX_BYTES, self.allow_hard_links)?;
            if file.before.bytes.is_none() { return Err(WorkspaceError::Budget); }
        } else {
            file.before.canonical_path = Some(canonical_missing_path(
                file.directories.last().unwrap().as_ref(),
                self.drive,
                &file.pending,
                &file.leaf_name,
            )?);
        }
        Ok(file)
    }
    fn prepare_batch(&self, specs: &[BatchItemSpec]) -> Result<WindowsBatch> {
        if specs.is_empty() { return Err(WorkspaceError::InvalidPath); }
        if specs.len() > MAX_BATCH_ITEMS { return Err(WorkspaceError::Budget); }

        // Pass 1: lexical validation and overlap/conflict detection before opening any target handle.
        let mut touched: Vec<Vec<String>> = Vec::new();
        let mut seen_paths: HashSet<Vec<String>> = HashSet::new();
        for spec in specs {
            match spec {
                BatchItemSpec::Add { components: c, .. }
                | BatchItemSpec::Update { components: c }
                | BatchItemSpec::Delete { components: c } => {
                    components(c, false)?;
                    let norm = normalized_components(c);
                    if !seen_paths.insert(norm.clone()) { return Err(WorkspaceError::BatchOverlap); }
                    touched.push(norm);
                }
                BatchItemSpec::Move { components: src, destination_components: dst, .. } => {
                    components(src, false)?;
                    components(dst, false)?;
                    let norm_src = normalized_components(src);
                    let norm_dst = normalized_components(dst);
                    if !seen_paths.insert(norm_src.clone()) { return Err(WorkspaceError::BatchOverlap); }
                    if !seen_paths.insert(norm_dst.clone()) { return Err(WorkspaceError::BatchOverlap); }
                    touched.push(norm_src);
                    touched.push(norm_dst);
                }
            }
        }
        for i in 0..touched.len() {
            for j in (i + 1)..touched.len() {
                if is_strict_prefix(&touched[i], &touched[j]) || is_strict_prefix(&touched[j], &touched[i]) {
                    return Err(WorkspaceError::BatchOverlap);
                }
            }
        }

        // Pass 2: open and retain all source file handles and target parent directory handles.
        let mut seen_identities: HashSet<Identity> = HashSet::new();
        let mut prepared = Vec::with_capacity(specs.len());
        let mut entries = Vec::with_capacity(specs.len());

        for (index, spec) in specs.iter().enumerate() {
            match spec {
                BatchItemSpec::Add { components: names, create_parents } => {
                    let (dirs, base_components, pending) = self.walk_parents_for_create(&names[..names.len()-1], *create_parents)?;
                    let leaf_name = names.last().unwrap().clone();
                    if pending.is_empty() {
                        match open(Some(dirs.last().unwrap()), &leaf_name, None, FILE_READ_ATTRIBUTES, FILE_OPEN) {
                            Ok(_) => return Err(WorkspaceError::AlreadyExists),
                            Err(WorkspaceError::Missing) => {}
                            Err(e) => return Err(e),
                        }
                    }
                    let mut before = Snapshot::missing();
                    before.canonical_path = Some(canonical_missing_path(
                        dirs.last().unwrap().as_ref(),
                        self.drive,
                        &pending,
                        &leaf_name,
                    )?);
                    prepared.push(BatchPreparedItem {
                        index,
                        op: BatchOp::Add,
                        before: before.clone(),
                        destination_canonical_path: None,
                    });
                    entries.push(Some(PreparedBatchEntry::Add {
                        directories: dirs,
                        base_components,
                        pending,
                        leaf_name,
                        before,
                    }));
                }
                BatchItemSpec::Update { components: names } => {
                    let dirs = self.walk(&names[..names.len()-1])?;
                    let probe = open(Some(dirs.last().unwrap()), names.last().unwrap(), Some(false), FILE_READ_ATTRIBUTES, FILE_OPEN)?;
                    let probe_id = identity(checked(&probe, self.volume, Some(false), self.allow_hard_links)?);
                    drop(probe);
                    if !seen_identities.insert(probe_id) { return Err(WorkspaceError::BatchOverlap); }
                    let leaf = open(Some(dirs.last().unwrap()), names.last().unwrap(), Some(false), FILE_READ_DATA | FILE_WRITE_DATA, FILE_OPEN)?;
                    let m = checked(&leaf, self.volume, Some(false), self.allow_hard_links)?;
                    let id = identity(m);
                    if id != probe_id { return Err(WorkspaceError::Boundary); }
                    #[cfg(test)] testing::target_open(id);
                    let mut file = File::from(leaf);
                    let before = file_snapshot(&mut file, self.volume, self.drive, MAX_BYTES, self.allow_hard_links)?;
                    if before.bytes.is_none() { return Err(WorkspaceError::Budget); }
                    prepared.push(BatchPreparedItem {
                        index,
                        op: BatchOp::Update,
                        before: before.clone(),
                        destination_canonical_path: None,
                    });
                    entries.push(Some(PreparedBatchEntry::Update {
                        _directories: dirs,
                        file,
                        before,
                    }));
                }
                BatchItemSpec::Delete { components: names } => {
                    let dirs = self.walk(&names[..names.len()-1])?;
                    let probe = open(Some(dirs.last().unwrap()), names.last().unwrap(), Some(false), FILE_READ_ATTRIBUTES, FILE_OPEN)?;
                    let probe_id = identity(checked(&probe, self.volume, Some(false), self.allow_hard_links)?);
                    drop(probe);
                    if !seen_identities.insert(probe_id) { return Err(WorkspaceError::BatchOverlap); }
                    let leaf = open(Some(dirs.last().unwrap()), names.last().unwrap(), Some(false), FILE_READ_DATA | DELETE, FILE_OPEN)?;
                    let m = checked(&leaf, self.volume, Some(false), self.allow_hard_links)?;
                    let id = identity(m);
                    if id != probe_id { return Err(WorkspaceError::Boundary); }
                    #[cfg(test)] testing::target_open(id);
                    let mut file = File::from(leaf);
                    let before = file_snapshot(&mut file, self.volume, self.drive, MAX_BYTES, self.allow_hard_links)?;
                    if before.bytes.is_none() { return Err(WorkspaceError::Budget); }
                    prepared.push(BatchPreparedItem {
                        index,
                        op: BatchOp::Delete,
                        before: before.clone(),
                        destination_canonical_path: None,
                    });
                    entries.push(Some(PreparedBatchEntry::Delete {
                        _directories: dirs,
                        file,
                        before,
                    }));
                }
                BatchItemSpec::Move { components: src, destination_components: dst, create_parents } => {
                    let src_dirs = self.walk(&src[..src.len()-1])?;
                    let probe = open(Some(src_dirs.last().unwrap()), src.last().unwrap(), Some(false), FILE_READ_ATTRIBUTES, FILE_OPEN)?;
                    let probe_id = identity(checked(&probe, self.volume, Some(false), self.allow_hard_links)?);
                    drop(probe);
                    if !seen_identities.insert(probe_id) { return Err(WorkspaceError::BatchOverlap); }
                    let leaf = open(Some(src_dirs.last().unwrap()), src.last().unwrap(), Some(false), FILE_READ_DATA | FILE_WRITE_DATA | DELETE, FILE_OPEN)?;
                    let m = checked(&leaf, self.volume, Some(false), self.allow_hard_links)?;
                    let id = identity(m);
                    if id != probe_id { return Err(WorkspaceError::Boundary); }
                    #[cfg(test)] testing::target_open(id);
                    let mut file = File::from(leaf);
                    let before = file_snapshot(&mut file, self.volume, self.drive, MAX_BYTES, self.allow_hard_links)?;
                    if before.bytes.is_none() { return Err(WorkspaceError::Budget); }

                    let (dst_dirs, dst_base_components, dst_pending) = self.walk_parents_for_create(&dst[..dst.len()-1], *create_parents)?;
                    let dst_leaf_name = dst.last().unwrap().clone();
                    if dst_pending.is_empty() {
                        match open(Some(dst_dirs.last().unwrap()), &dst_leaf_name, None, FILE_READ_ATTRIBUTES, FILE_OPEN) {
                            Ok(_) => return Err(WorkspaceError::AlreadyExists),
                            Err(WorkspaceError::Missing) => {}
                            Err(e) => return Err(e),
                        }
                    }
                    let destination_canonical_path = canonical_missing_path(
                        dst_dirs.last().unwrap().as_ref(),
                        self.drive,
                        &dst_pending,
                        &dst_leaf_name,
                    )?;
                    prepared.push(BatchPreparedItem {
                        index,
                        op: BatchOp::Move,
                        before: before.clone(),
                        destination_canonical_path: Some(destination_canonical_path),
                    });
                    entries.push(Some(PreparedBatchEntry::Move {
                        _src_directories: src_dirs,
                        file,
                        dst_directories: dst_dirs,
                        dst_base_components,
                        dst_pending,
                        dst_leaf_name,
                        before,
                    }));
                }
            }
        }

        Ok(WindowsBatch {
            volume: self.volume,
            drive: self.drive,
            allow_hard_links: self.allow_hard_links,
            prepared,
            items: entries,
            created_dirs: HashMap::new(),
            next_index: 0,
            sealed: false,
        })
    }
}
pub struct WindowsFile {
    directories: Vec<Arc<OwnedHandle>>,
    volume: u32,
    drive: char,
    allow_hard_links: bool,
    pending: Vec<String>,
    leaf_name: String,
    file: Option<File>,
    before: Snapshot,
    committed: bool,
}
impl WorkspaceFile for WindowsFile {
    fn before(&self) -> &Snapshot { &self.before }
    fn commit(&mut self, mode: WriteMode, bytes: &[u8]) -> Result<Snapshot> {
        let size = if matches!(mode, WriteMode::Append) { self.before.size } else { 0 };
        if self.committed || size.saturating_add(bytes.len() as u64) > MAX_BYTES as u64 { return Err(WorkspaceError::Budget); }
        self.committed = true;
        for name in &self.pending {
            let parent = self.directories.last().unwrap().as_ref();
            checked(parent, self.volume, Some(true), self.allow_hard_links)?;
            #[cfg(test)] testing::hook(testing::Stage::ParentCreate);
            // FILE_CREATE is exclusive: an attacker racing a new entry wins only a rejection.
            let child = open(Some(parent), name, Some(true), FILE_LIST_DIRECTORY, FILE_CREATE)?;
            checked(&child, self.volume, Some(true), self.allow_hard_links)?;
            self.directories.push(Arc::new(child));
        }
        if self.file.is_none() {
            let parent = self.directories.last().unwrap().as_ref();
            checked(parent, self.volume, Some(true), self.allow_hard_links)?;
            #[cfg(test)] testing::hook(testing::Stage::ParentCreate);
            let leaf = open(Some(parent), &self.leaf_name, Some(false), FILE_READ_DATA | FILE_WRITE_DATA, FILE_CREATE)?;
            let _m = checked(&leaf, self.volume, Some(false), self.allow_hard_links)?;
            #[cfg(test)] testing::target_open(identity(_m));
            self.file = Some(File::from(leaf));
        }
        let file = self.file.as_mut().unwrap();
        #[cfg(test)] testing::hook(testing::Stage::BeforeIo);
        checked(file, self.volume, Some(false), self.allow_hard_links)?;
        // No overwrite/supersede disposition. Truncation occurs ONLY after handle verification.
        #[cfg(test)] testing::io("write", file);
        match mode {
            WriteMode::Replace => { file.seek(SeekFrom::Start(0)).map_err(|_| WorkspaceError::Io)?; },
            WriteMode::Append => { file.seek(SeekFrom::End(0)).map_err(|_| WorkspaceError::Io)?; },
        }
        #[cfg(test)]
        testing::write(file, bytes).map_err(|_| WorkspaceError::Io)?;
        #[cfg(not(test))]
        file.write_all(bytes).map_err(|_| WorkspaceError::Io)?;
        // Same validated handle/identity/ACLs. This is not atomic: an interrupted
        // write can leave a new prefix mixed with the old, untruncated tail.
        if matches!(mode, WriteMode::Replace) { file.set_len(bytes.len() as u64).map_err(|_| WorkspaceError::Io)?; }
        file.sync_all().map_err(|_| WorkspaceError::Io)?;
        let after = file_snapshot(file, self.volume, self.drive, MAX_BYTES, self.allow_hard_links)?;
        if after.bytes.is_none() { return Err(WorkspaceError::Budget); }
        Ok(after)
    }
}

enum PreparedBatchEntry {
    Add {
        directories: Vec<Arc<OwnedHandle>>,
        base_components: Vec<String>,
        pending: Vec<String>,
        leaf_name: String,
        before: Snapshot,
    },
    Update {
        _directories: Vec<Arc<OwnedHandle>>,
        file: File,
        before: Snapshot,
    },
    Delete {
        _directories: Vec<Arc<OwnedHandle>>,
        file: File,
        before: Snapshot,
    },
    Move {
        _src_directories: Vec<Arc<OwnedHandle>>,
        file: File,
        dst_directories: Vec<Arc<OwnedHandle>>,
        dst_base_components: Vec<String>,
        dst_pending: Vec<String>,
        dst_leaf_name: String,
        before: Snapshot,
    },
}

pub struct WindowsBatch {
    volume: u32,
    drive: char,
    allow_hard_links: bool,
    prepared: Vec<BatchPreparedItem>,
    items: Vec<Option<PreparedBatchEntry>>,
    created_dirs: HashMap<Vec<String>, Arc<OwnedHandle>>,
    next_index: usize,
    sealed: bool,
}
impl WindowsBatch {
    fn failure_receipt(index: usize, op: BatchOp, before: Snapshot, mutated: bool, error: WorkspaceError) -> BatchCommitReceipt {
        BatchCommitReceipt {
            index,
            op,
            status: if mutated { BatchCommitStatus::Unknown } else { BatchCommitStatus::NotApplied },
            before,
            after: None,
            error: Some(ReceiptError { code: error.code(), reason: error.reason() }),
        }
    }
}
impl WorkspaceBatch for WindowsBatch {
    fn prepared(&self) -> &[BatchPreparedItem] { &self.prepared }
    fn commit_item(&mut self, index: usize, bytes: Option<&[u8]>) -> Result<BatchCommitReceipt> {
        if self.sealed || index != self.next_index || index >= self.items.len() {
            return Err(WorkspaceError::Boundary);
        }
        let op = self.prepared[index].op;
        match (op, bytes) {
            (BatchOp::Delete, None) => {}
            (BatchOp::Add | BatchOp::Update | BatchOp::Move, Some(b)) if b.len() <= MAX_BYTES => {}
            (BatchOp::Add | BatchOp::Update | BatchOp::Move, Some(_)) => return Err(WorkspaceError::Budget),
            _ => return Err(WorkspaceError::InvalidPath),
        }
        let entry = self.items[index].take().ok_or(WorkspaceError::Boundary)?;
        let receipt = match entry {
            PreparedBatchEntry::Add { mut directories, mut base_components, pending, leaf_name, before } => {
                let data = bytes.unwrap();
                let created_any = match create_pending_dirs(
                    &mut directories,
                    &mut base_components,
                    &pending,
                    &mut self.created_dirs,
                    self.volume,
                    self.allow_hard_links,
                ) {
                    Ok(v) => v,
                    Err((e, created)) => {
                        self.sealed = true;
                        return Ok(Self::failure_receipt(index, BatchOp::Add, before, created, e));
                    }
                };
                let parent = directories.last().unwrap().as_ref();
                if let Err(e) = checked(parent, self.volume, Some(true), self.allow_hard_links) {
                    self.sealed = true;
                    return Ok(Self::failure_receipt(index, BatchOp::Add, before, created_any, e));
                }
                #[cfg(test)] testing::hook(testing::Stage::ParentCreate);
                let leaf = match open(Some(parent), &leaf_name, Some(false), FILE_READ_DATA | FILE_WRITE_DATA, FILE_CREATE) {
                    Ok(h) => h,
                    Err(e) => {
                        self.sealed = true;
                        return Ok(Self::failure_receipt(index, BatchOp::Add, before, created_any, e));
                    }
                };
                let _m = match checked(&leaf, self.volume, Some(false), self.allow_hard_links) {
                    Ok(m) => m,
                    Err(e) => {
                        self.sealed = true;
                        return Ok(Self::failure_receipt(index, BatchOp::Add, before, true, e));
                    }
                };
                #[cfg(test)] testing::target_open(identity(_m));
                let mut file = File::from(leaf);
                match write_replace_handle(&mut file, self.volume, self.drive, self.allow_hard_links, data) {
                    Ok(after) => BatchCommitReceipt {
                        index,
                        op: BatchOp::Add,
                        status: BatchCommitStatus::Committed,
                        before,
                        after: Some(after),
                        error: None,
                    },
                    Err(e) => Self::failure_receipt(index, BatchOp::Add, before, true, e),
                }
            }
            PreparedBatchEntry::Update { _directories, mut file, before } => {
                let data = bytes.unwrap();
                if let Err(e) = checked(&file, self.volume, Some(false), self.allow_hard_links) {
                    self.sealed = true;
                    return Ok(Self::failure_receipt(index, BatchOp::Update, before, false, e));
                }
                match write_replace_handle(&mut file, self.volume, self.drive, self.allow_hard_links, data) {
                    Ok(after) => BatchCommitReceipt {
                        index,
                        op: BatchOp::Update,
                        status: BatchCommitStatus::Committed,
                        before,
                        after: Some(after),
                        error: None,
                    },
                    Err(e) => Self::failure_receipt(index, BatchOp::Update, before, true, e),
                }
            }
            PreparedBatchEntry::Delete { _directories, file, before } => {
                if let Err(e) = checked(&file, self.volume, Some(false), self.allow_hard_links) {
                    self.sealed = true;
                    return Ok(Self::failure_receipt(index, BatchOp::Delete, before, false, e));
                }
                #[cfg(test)] testing::io("delete", &file);
                if let Err(e) = delete_handle(&file) {
                    self.sealed = true;
                    return Ok(Self::failure_receipt(index, BatchOp::Delete, before, false, e));
                }
                drop(file);
                let mut after = Snapshot::missing();
                after.canonical_path = before.canonical_path.clone();
                BatchCommitReceipt {
                    index,
                    op: BatchOp::Delete,
                    status: BatchCommitStatus::Committed,
                    before,
                    after: Some(after),
                    error: None,
                }
            }
            PreparedBatchEntry::Move { _src_directories, mut file, mut dst_directories, mut dst_base_components, dst_pending, dst_leaf_name, before } => {
                let data = bytes.unwrap();
                let created_any = match create_pending_dirs(
                    &mut dst_directories,
                    &mut dst_base_components,
                    &dst_pending,
                    &mut self.created_dirs,
                    self.volume,
                    self.allow_hard_links,
                ) {
                    Ok(v) => v,
                    Err((e, created)) => {
                        self.sealed = true;
                        return Ok(Self::failure_receipt(index, BatchOp::Move, before, created, e));
                    }
                };
                let dst_parent = dst_directories.last().unwrap().as_ref();
                if let Err(e) = checked(&file, self.volume, Some(false), self.allow_hard_links) {
                    self.sealed = true;
                    return Ok(Self::failure_receipt(index, BatchOp::Move, before, created_any, e));
                }
                if let Err(e) = checked(dst_parent, self.volume, Some(true), self.allow_hard_links) {
                    self.sealed = true;
                    return Ok(Self::failure_receipt(index, BatchOp::Move, before, created_any, e));
                }
                #[cfg(test)] testing::io("move", &file);
                if let Err(e) = rename_handle_no_overwrite(&file, dst_parent, &dst_leaf_name) {
                    self.sealed = true;
                    return Ok(Self::failure_receipt(index, BatchOp::Move, before, created_any, e));
                }
                match write_replace_handle(&mut file, self.volume, self.drive, self.allow_hard_links, data) {
                    Ok(after) => BatchCommitReceipt {
                        index,
                        op: BatchOp::Move,
                        status: BatchCommitStatus::Committed,
                        before,
                        after: Some(after),
                        error: None,
                    },
                    Err(e) => Self::failure_receipt(index, BatchOp::Move, before, true, e),
                }
            }
        };
        if receipt.status == BatchCommitStatus::Committed {
            self.next_index += 1;
        } else {
            self.sealed = true;
        }
        Ok(receipt)
    }
}

#[cfg(test)]
mod testing {
    use super::*;
    use std::cell::RefCell;
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub(super) enum Stage { Root, Ancestor, Leaf, ParentCreate, BeforeIo }
    type Hook = Box<dyn FnMut(Stage)>;
    thread_local! {
        pub(super) static WRITE_LIMIT: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
        pub(super) static HOOK: RefCell<Option<Hook>> = RefCell::new(None);
        pub(super) static IOS: RefCell<Vec<(&'static str, Identity)>> = const { RefCell::new(Vec::new()) };
        pub(super) static TARGET_OPENS: RefCell<Vec<Identity>> = const { RefCell::new(Vec::new()) };
    }
    pub(super) fn write(file: &mut File, bytes: &[u8]) -> std::io::Result<()> {
        match WRITE_LIMIT.with(|v| v.take()) {
            Some(limit) => { file.write_all(&bytes[..bytes.len().min(limit)])?; Err(std::io::Error::other("injected partial write failure")) },
            None => file.write_all(bytes),
        }
    }
    pub(super) fn hook(stage: Stage) { HOOK.with(|slot| { if let Some(h) = slot.borrow_mut().as_mut() { h(stage); } }); }
    pub(super) fn io(op: &'static str, handle: &impl AsRawHandle) { IOS.with(|v| v.borrow_mut().push((op, identity(inspect(handle).unwrap())))); }
    pub(super) fn target_open(id: Identity) { TARGET_OPENS.with(|v| v.borrow_mut().push(id)); }
}
#[cfg(test)]
#[path = "windows_tests.rs"]
mod tests;

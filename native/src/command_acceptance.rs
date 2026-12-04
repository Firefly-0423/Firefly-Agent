//! Build-specific qualification. No dependency on a writable workspace or process cwd.
use serde_json::Value;
use std::{ffi::c_void, path::Path};

const MXC_COMMIT: &str = "28fbad40e17415c3c08eed8a4bbba0aac48725f5";

#[link(name = "bcrypt")]
unsafe extern "system" {
    fn BCryptOpenAlgorithmProvider(out: *mut *mut c_void, name: *const u16, provider: *const u16, flags: u32) -> i32;
    fn BCryptHash(algorithm: *mut c_void, secret: *const u8, secret_len: u32, input: *const u8, len: u32, output: *mut u8, output_len: u32) -> i32;
    fn BCryptCloseAlgorithmProvider(algorithm: *mut c_void, flags: u32) -> i32;
}
#[link(name = "advapi32")]
unsafe extern "system" {
    fn RegGetValueW(key: isize, subkey: *const u16, value: *const u16, flags: u32, kind: *mut u32, data: *mut c_void, size: *mut u32) -> i32;
}
fn wide(s: &str) -> Vec<u16> { s.encode_utf16().chain(Some(0)).collect() }

// https://learn.microsoft.com/en-us/windows/win32/api/winreg/nf-winreg-reggetvaluew
pub fn windows_build() -> Option<String> {
    let key = wide("SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion");
    let mut build = [0u16; 32];
    let mut size = std::mem::size_of_val(&build) as u32;
    let mut ubr = 0u32;
    let mut ubr_size = 4;
    unsafe {
        let hklm = 0x80000002u32 as i32 as isize;
        if RegGetValueW(hklm, key.as_ptr(), wide("CurrentBuild").as_ptr(), 0x10002, std::ptr::null_mut(), build.as_mut_ptr().cast(), &mut size) != 0
            || RegGetValueW(hklm, key.as_ptr(), wide("UBR").as_ptr(), 0x10010, std::ptr::null_mut(), (&mut ubr as *mut u32).cast(), &mut ubr_size) != 0 { return None; }
    }
    let build: u32 = String::from_utf16(&build[..build.iter().position(|x| *x == 0)?]).ok()?.parse().ok()?;
    (build >= 22000).then(|| format!("10.0.{build}.{ubr}"))
}

// Windows CNG, no shell or additional package. SHA-256 has a fixed 32-byte result.
// https://learn.microsoft.com/en-us/windows/win32/api/bcrypt/nf-bcrypt-bcrypthash
fn hash(file: &Path) -> Option<String> {
    let bytes = std::fs::read(file).ok()?;
    let len = u32::try_from(bytes.len()).ok()?;
    let mut algorithm = std::ptr::null_mut();
    let mut digest = [0u8; 32];
    unsafe {
        if BCryptOpenAlgorithmProvider(&mut algorithm, wide("SHA256").as_ptr(), std::ptr::null(), 0) < 0 { return None; }
        let status = BCryptHash(algorithm, std::ptr::null(), 0, bytes.as_ptr(), len, digest.as_mut_ptr(), 32);
        BCryptCloseAlgorithmProvider(algorithm, 0);
        if status < 0 { return None; }
    }
    Some(digest.iter().map(|x| format!("{x:02x}")).collect())
}

fn matches(record: &Value, build: &str, helper: &str, library: &str, kind: Option<&str>) -> bool {
    record["schema"] == 1 && record["mxcCommit"] == MXC_COMMIT
        && record["policyVersion"] == super::POLICY_VERSION && record["rootBindingVersion"] == 1
        && record["windowsBuild"] == build
        && record["artifacts"]["firefly-command-host.exe"] == helper
        && record["artifacts"]["mxc_ffi.dll"] == library
        && record["timestamp"].as_str().is_some_and(|x| x.len() >= 20 && x.ends_with('Z'))
        && ["cmd", "powershell5", "powershell7"].iter().all(|k| matches!(record["interpreters"][k]["status"].as_str(), Some("qualified" | "skipped")))
        && ["cmd", "powershell5"].iter().all(|k| record["interpreters"][k]["status"] == "qualified")
        && kind.is_none_or(|k| record["interpreters"][k]["status"] == "qualified")
}

pub fn record(kind: Option<&str>) -> Option<Value> {
    let executable = std::env::current_exe().ok()?;
    let directory = executable.parent()?;
    let record: Value = serde_json::from_slice(&std::fs::read(directory.join("unattended-acceptance.json")).ok()?).ok()?;
    matches(&record, &windows_build()?, &hash(&executable)?, &hash(&directory.join("mxc_ffi.dll"))?, kind).then_some(record)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn only_matching_build_artifacts_versions_and_interpreter_qualify() {
        let record = json!({"schema":1,"mxcCommit":MXC_COMMIT,"policyVersion":2,"rootBindingVersion":1,
            "windowsBuild":"10.0.26100.123", "artifacts":{"firefly-command-host.exe":"a","mxc_ffi.dll":"b"},
            "timestamp":"2026-12-03T00:00:00Z", "interpreters":{"cmd":{"status":"qualified"},"powershell5":{"status":"qualified"},"powershell7":{"status":"skipped"}}});
        assert!(matches(&record, "10.0.26100.123", "a", "b", Some("cmd")));
        assert!(!matches(&record, "10.0.26100.124", "a", "b", None));
        assert!(!matches(&record, "10.0.26100.123", "changed", "b", None));
        assert!(!matches(&record, "10.0.26100.123", "a", "b", Some("powershell7")));
        for field in ["schema", "policyVersion", "rootBindingVersion"] {
            let mut bad = record.clone(); bad[field] = json!(99);
            assert!(!matches(&bad, "10.0.26100.123", "a", "b", None), "{field}");
        }
    }
    #[test]
    fn cng_hashes_actual_bytes() {
        let file = std::env::temp_dir().join(format!("acceptance-hash-{}", uuid::Uuid::new_v4()));
        std::fs::write(&file, b"abc").unwrap();
        assert_eq!(hash(&file).as_deref(), Some("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"));
        std::fs::remove_file(file).unwrap();
    }
}

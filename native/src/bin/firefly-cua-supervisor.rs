//! Process-tree supervisor for the Cua computer-use driver (Windows Job Object).
//!
//! Spawns the target command inside an unnamed Windows Job Object configured with
//! `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`. When the supervisor exits or is terminated,
//! the kernel closes the job handle and immediately reaps the entire descendant tree.
//! Uses direct `kernel32` FFI so `native/Cargo.toml` features remain unchanged.

use std::env;
use std::process::{Command, ExitCode, Stdio};

#[cfg(windows)]
mod win_job {
    use std::ffi::c_void;
    use std::ptr;

    type Handle = *mut c_void;
    type Bool = i32;

    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: u32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateJobObjectW(lp_job_attributes: *const c_void, lp_name: *const u16) -> Handle;
        fn SetInformationJobObject(
            h_job: Handle,
            job_object_information_class: u32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: u32,
        ) -> Bool;
        fn AssignProcessToJobObject(h_job: Handle, h_process: Handle) -> Bool;
        fn TerminateJobObject(h_job: Handle, u_exit_code: u32) -> Bool;
        fn CloseHandle(h_object: Handle) -> Bool;
        fn GetCurrentProcess() -> Handle;
    }

    pub struct JobGuard {
        handle: Handle,
    }

    impl JobGuard {
        pub fn create_kill_on_close() -> Result<Self, String> {
            let handle = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
            if handle.is_null() {
                return Err(format!("CreateJobObjectW failed: {}", std::io::Error::last_os_error()));
            }
            let mut info = JobObjectExtendedLimitInformation::default();
            info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = unsafe {
                SetInformationJobObject(
                    handle,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    (&raw const info).cast::<c_void>(),
                    std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
                )
            };
            if ok == 0 {
                let err = std::io::Error::last_os_error();
                unsafe { CloseHandle(handle) };
                return Err(format!("SetInformationJobObject failed: {err}"));
            }
            Ok(Self { handle })
        }

        /// Puts this supervisor in the job before it starts anything, so every descendant is born inside the job
        /// (assigning the child after spawn leaves a window in which it could start processes outside it).
        pub fn assign_self(&self) -> Result<(), String> {
            let ok = unsafe { AssignProcessToJobObject(self.handle, GetCurrentProcess()) };
            if ok == 0 {
                return Err(format!("AssignProcessToJobObject(self) failed: {}", std::io::Error::last_os_error()));
            }
            Ok(())
        }


        pub fn terminate(&self, exit_code: u32) {
            unsafe {
                TerminateJobObject(self.handle, exit_code);
            }
        }
    }

    impl Drop for JobGuard {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.handle);
            }
        }
    }
}

fn parse_target_command(args: &[String]) -> Option<(&str, &[String])> {
    let slice = match args.first().map(String::as_str) {
        Some("--") => args.get(1..)?,
        Some(_) => args,
        None => return None,
    };
    let (cmd, rest) = slice.split_first()?;
    if cmd.is_empty() {
        return None;
    }
    Some((cmd.as_str(), rest))
}

fn main() -> ExitCode {
    let raw_args: Vec<String> = env::args().skip(1).collect();
    let Some((cmd, cmd_args)) = parse_target_command(&raw_args) else {
        eprintln!("usage: firefly-cua-supervisor -- <command> [args...]");
        return ExitCode::from(2);
    };

    #[cfg(windows)]
    let job = match win_job::JobGuard::create_kill_on_close() {
        Ok(job) => job,
        Err(err) => {
            eprintln!("firefly-cua-supervisor: {err}");
            return ExitCode::from(1);
        }
    };

    #[cfg(windows)]
    if let Err(err) = job.assign_self() {
        eprintln!("firefly-cua-supervisor: {err}");
        return ExitCode::from(1);
    }

    let mut child = match Command::new(cmd)
        .args(cmd_args)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn()
    {
        Ok(child) => child,
        Err(err) => {
            eprintln!("firefly-cua-supervisor: failed to spawn {cmd}: {err}");
            return ExitCode::from(1);
        }
    };


    let status = match child.wait() {
        Ok(status) => status,
        Err(err) => {
            eprintln!("firefly-cua-supervisor: wait failed: {err}");
            #[cfg(windows)]
            job.terminate(1);
            return ExitCode::from(1);
        }
    };

    let code = status.code().unwrap_or(1) as u8;
    #[cfg(windows)]
    job.terminate(u32::from(code));
    ExitCode::from(code)
}

#[cfg(test)]
mod tests {
    use super::parse_target_command;

    #[test]
    fn parses_command_after_double_dash_or_direct() {
        let with_dash = vec!["--".into(), "node".into(), "-v".into()];
        assert_eq!(parse_target_command(&with_dash), Some(("node", &with_dash[2..])));

        let direct = vec!["node".into(), "-v".into()];
        assert_eq!(parse_target_command(&direct), Some(("node", &direct[1..])));

        assert_eq!(parse_target_command(&[]), None);
        assert_eq!(parse_target_command(&["--".into()]), None);
    }
}

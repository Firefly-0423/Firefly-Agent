//! Trusted, user-only Windows pseudoconsole helper. This is NOT an Agent
//! command runner: no executable/arguments/env are accepted from its wire.
//! A verified prepared Windows Job pair + explicit Main COMMIT is the only
//! route to the fixed PowerShell executable.
#[path = "../user_terminal/wire.rs"]
mod wire;

#[cfg(all(windows, target_arch = "x86_64"))]
#[path = "../user_terminal/windows_host.rs"]
mod windows_host;

fn main() {
    #[cfg(all(windows, target_arch = "x86_64"))]
    {
        // The outer job is deliberately retained until actual process exit.
        // Normal teardown has already verified and closed the inner shell job.
        std::process::exit(windows_host::run());
    }
    #[cfg(not(all(windows, target_arch = "x86_64")))]
    std::process::exit(1);
}

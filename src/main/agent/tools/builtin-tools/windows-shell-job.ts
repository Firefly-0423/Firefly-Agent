import { spawn, type ChildProcess } from "child_process";
import { buildMinimalHelperEnv, buildToolExecutionEnv } from "../../../base/security/child-process-env";
import * as path from "path";
import { Transform } from "node:stream";
import type { ShellSpawnSpec } from "./shell-job-manager";

const READY = "FIREFLY_WINDOWS_JOB_READY_V1";
const START = "FIREFLY_WINDOWS_JOB_START_V1";
const ENVELOPE_VERSION = "FFJ1";
const MAX_ENVELOPE_CHARS = 1024 * 1024;
const committedWindowsShellJobs = new WeakSet<ChildProcess>();
const readyFrame = Buffer.from("\x1e" + READY + "\n", "ascii");

// A PID tree cannot recover descendants whose intermediate parents have exited.
// Windows 10+ assigns JOB_LIST at process creation, before any user code runs:
// https://devblogs.microsoft.com/oldnewthing/20230209-00/?p=107812
// The supervisor alone owns the non-inheritable KILL_ON_JOB_CLOSE handle. It
// reaps the job on root exit, control-pipe EOF (including Main crash), or death.
// Keep this in the compiled module so packaged builds need no extra asset/tool.
const supervisor = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  $source = @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class FireflyShellJob {
  [StructLayout(LayoutKind.Sequential)] struct Limits {
    public long UserTime, JobTime;
    public uint Flags;
    public UIntPtr MinWorkingSet, MaxWorkingSet;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint Priority, Scheduling;
    public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
    public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Startup {
    public int Size;
    public string Reserved, Desktop, Title;
    public uint X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
    public ushort Show, ReservedSize;
    public IntPtr ReservedBytes, Input, Output, Error, Attributes;
  }
  [StructLayout(LayoutKind.Sequential)] struct ProcessInfo {
    public IntPtr Process, Thread;
    public uint Pid, Tid;
  }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr a, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr j, int c, ref Limits l, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr j, int c, IntPtr p, int size, IntPtr length);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr j, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool InitializeProcThreadAttributeList(IntPtr p, int count, int flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool UpdateProcThreadAttribute(IntPtr p, uint flags, IntPtr attr, IntPtr value, IntPtr size, IntPtr old, IntPtr length);
  [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr p);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcess(string app, StringBuilder command, IntPtr pa, IntPtr ta, bool inherit, uint flags, string env, string cwd, ref Startup startup, out ProcessInfo info);
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int id);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess, out IntPtr target, uint access, bool inherit, uint options);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
  static IntPtr Inheritable(IntPtr h) {
    IntPtr copy;
    Check(DuplicateHandle(new IntPtr(-1), h, new IntPtr(-1), out copy, 0, true, 2));
    return copy;
  }
  // Read a bounded wire envelope from the private Main pipe. Keep it data,
  // never PowerShell or compiler input. A missing LF means an incomplete request.
  static string ReadEnvelope() {
    var value = new StringBuilder();
    int c;
    while ((c = Console.In.Read()) >= 0 && c != '\n') {
      if (value.Length == ${MAX_ENVELOPE_CHARS}
        || !(c == '.' || c == '+' || c == '/' || c == '=' || (c >= 'A' && c <= 'Z')
          || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9'))) throw new FormatException();
      value.Append((char)c);
    }
    if (c < 0) throw new FormatException();
    return value.ToString();
  }
  static string DecodeField(string wire) {
    byte[] bytes = Convert.FromBase64String(wire);
    if (bytes.Length % 2 != 0) throw new FormatException();
    // Windows APIs consume UTF-16 code units, including synthetic env boundaries.
    var text = new char[bytes.Length / 2];
    Buffer.BlockCopy(bytes, 0, text, 0, bytes.Length);
    return new string(text);
  }
  public static int RunFromControl() {
    string errorFile = null;
    string executable, command, cwd, env;
    try {
      string[] fields = ReadEnvelope().Split(new[] {'.'}, 7);
      if (fields.Length != 6 || fields[0] != "${ENVELOPE_VERSION}") throw new FormatException();
      errorFile = DecodeField(fields[1]);
      executable = DecodeField(fields[2]);
      command = DecodeField(fields[3]);
      cwd = DecodeField(fields[4]);
      env = DecodeField(fields[5]);
      if (String.IsNullOrEmpty(errorFile) || errorFile.Contains("\0") || executable.Contains("\0")
        || String.IsNullOrEmpty(command) || command.Contains("\0")
        || String.IsNullOrEmpty(cwd) || cwd.Contains("\0")
        || !env.EndsWith("\0\0", StringComparison.Ordinal)) throw new FormatException();
    } catch (FormatException) {
      Console.Error.WriteLine("Invalid Windows shell startup frame");
      return 1;
    }
    try {
      return Run(executable, command, cwd, env);
    } catch (Exception error) {
      System.IO.File.WriteAllText(errorFile, error.Message);
      return 1;
    }
  }
  static int Run(string executable, string command, string cwd, string env) {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
    IntPtr attributes = IntPtr.Zero, handles = IntPtr.Zero, jobList = IntPtr.Zero;
    IntPtr input = IntPtr.Zero, output = IntPtr.Zero, error = IntPtr.Zero;
    IntPtr accounting = IntPtr.Zero;
    ProcessInfo process = new ProcessInfo();
    object gate = new object();
    bool stopped = false, initialized = false;
    try {
      Limits limits = new Limits();
      limits.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE; no breakaway.
      Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)));
      IntPtr nul = CreateFile("NUL", 0x80000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
      if (nul == new IntPtr(-1)) throw new Win32Exception(Marshal.GetLastWin32Error());
      try { input = Inheritable(nul); } finally { CloseHandle(nul); }
      output = Inheritable(GetStdHandle(-11));
      error = Inheritable(GetStdHandle(-12));
      IntPtr size = IntPtr.Zero;
      InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
      attributes = Marshal.AllocHGlobal(size);
      Check(InitializeProcThreadAttributeList(attributes, 2, 0, ref size));
      initialized = true;
      jobList = Marshal.AllocHGlobal(IntPtr.Size);
      Marshal.WriteIntPtr(jobList, job);
      Check(UpdateProcThreadAttribute(attributes, 0, new IntPtr(0x2000D), jobList, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
      // Only stdio is inherited: never leak the job or the control pipe.
      handles = Marshal.AllocHGlobal(3 * IntPtr.Size);
      Marshal.WriteIntPtr(handles, 0, input);
      Marshal.WriteIntPtr(handles, IntPtr.Size, output);
      Marshal.WriteIntPtr(handles, 2 * IntPtr.Size, error);
      Check(UpdateProcThreadAttribute(attributes, 0, new IntPtr(0x20002), handles, new IntPtr(3 * IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
      Startup startup = new Startup();
      startup.Size = Marshal.SizeOf(startup);
      startup.Flags = 0x100; // STARTF_USESTDHANDLES
      startup.Input = input; startup.Output = output; startup.Error = error;
      startup.Attributes = attributes;
      // An open pipe alone is not permission to launch. Main commits only
      // after this private frame; a stop before commitment leaves only EOF.
      byte[] ready = Encoding.ASCII.GetBytes("\u001e${READY}\n");
      var diagnostics = Console.OpenStandardError();
      diagnostics.Write(ready, 0, ready.Length);
      diagnostics.Flush();
      if (Console.In.ReadLine() != "${START}") return 1;
      Thread control = new Thread(() => {
        // 父进程关闭控制管道时会抛 IOException，这和读到结尾一样，都表示该结束作业了。
        try { while (Console.In.Read() >= 0) {} } catch (System.IO.IOException) {}
        lock (gate) { stopped = true; TerminateJobObject(job, 1); }
      });
      control.IsBackground = true;
      control.Start();
      lock (gate) {
        if (stopped) return 1;
        // JOB_LIST closes even the create-suspended/assign crash window.
        Check(CreateProcess(String.IsNullOrEmpty(executable) ? null : executable, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, true,
          0x08080400, env, cwd, ref startup, out process)); // NO_WINDOW | EXTENDED_STARTUPINFO | UNICODE_ENVIRONMENT
      }
      if (WaitForSingleObject(process.Process, 0xFFFFFFFF) != 0) throw new Win32Exception(Marshal.GetLastWin32Error());
      uint exitCode;
      Check(GetExitCodeProcess(process.Process, out exitCode));
      Check(TerminateJobObject(job, 1));
      // Termination is asynchronous. Do not release Main's permit while any
      // detached descendant still executes, even with disconnected stdio.
      accounting = Marshal.AllocHGlobal(48);
      do {
        Check(QueryInformationJobObject(job, 1, accounting, 48, IntPtr.Zero));
        if (Marshal.ReadInt32(accounting, 40) == 0) break;
        Thread.Sleep(10);
      } while (true);
      return unchecked((int)exitCode);
    } finally {
      // Synchronize the EOF thread with handle closure (no reused-handle kill).
      lock (gate) { CloseHandle(job); job = IntPtr.Zero; }
      if (process.Thread != IntPtr.Zero) CloseHandle(process.Thread);
      if (process.Process != IntPtr.Zero) CloseHandle(process.Process);
      if (input != IntPtr.Zero) CloseHandle(input);
      if (output != IntPtr.Zero) CloseHandle(output);
      if (error != IntPtr.Zero) CloseHandle(error);
      if (initialized) DeleteProcThreadAttributeList(attributes);
      if (attributes != IntPtr.Zero) Marshal.FreeHGlobal(attributes);
      if (handles != IntPtr.Zero) Marshal.FreeHGlobal(handles);
      if (jobList != IntPtr.Zero) Marshal.FreeHGlobal(jobList);
      if (accounting != IntPtr.Zero) Marshal.FreeHGlobal(accounting);
    }
  }
}
'@
  # Windows PowerShell 5.1 ships this .NET Framework compiler. Compile only
  # the fixed source, without cold Utility-module command discovery/import.
  $provider = [Microsoft.CSharp.CSharpCodeProvider]::new()
  $options = [CodeDom.Compiler.CompilerParameters]::new()
  $options.GenerateInMemory = $true
  $null = $options.ReferencedAssemblies.Add([ComponentModel.Win32Exception].Assembly.Location)
  try { $compiled = $provider.CompileAssemblyFromSource($options, $source) }
  finally { $provider.Dispose() }
  if ($compiled.Errors.HasErrors) { throw 'Windows shell supervisor compilation failed' }
  exit [int]$compiled.CompiledAssembly.GetType('FireflyShellJob').GetMethod('RunFromControl').Invoke($null, $null)
} catch {
  [Console]::Error.WriteLine('Windows shell supervisor initialization failed')
  exit 1
}
`;

/** Consume only the supervisor's initial private frame, before any target can emit bytes. */
function hideReadyFrame(child: ChildProcess, beforeSandboxStart?: () => void): void {
  const stderr = child.stderr!;
  const control = child.stdin!;
  let matched = 0;
  let settled = false;
  const filtered = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      if (settled) return done(null, chunk);
      const prefix = chunk.subarray(0, readyFrame.length - matched);
      if (!prefix.equals(readyFrame.subarray(matched, matched + prefix.length))) {
        settled = true;
        control.end();
        return done(null, matched ? Buffer.concat([readyFrame.subarray(0, matched), chunk]) : chunk);
      }
      matched += prefix.length;
      if (matched !== readyFrame.length) return done();
      settled = true;
      // This synchronous check/write pair is the Main-side launch commit.
      // Writable.end() marks writableEnded immediately, even with writes queued.
      if (!control.writableEnded && !control.destroyed) {
        // The child cannot launch before START. Repeat the host-owned checks at this boundary.
        try { beforeSandboxStart?.(); }
        catch { control.end(); return done(); }
        if (control.writableEnded || control.destroyed) return done();
        committedWindowsShellJobs.add(child);
        control.write(START + "\n");
      }
      return done(null, chunk.subarray(prefix.length));
    },
  });
  stderr.once("error", () => {
    if (!settled) control.end();
    stderr.unpipe(filtered);
    filtered.end();
  });
  child.stderr = filtered;
  stderr.pipe(filtered);
}

/** MSVCRT argument quoting, matching Node/libuv when verbatim is disabled. */
function quoteArgument(value: string): string {
  if (value && !/[\s"]/.test(value)) return value;
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, "$1$1")}"`;
}

export function hasWindowsShellLaunchCommit(child: ChildProcess): boolean {
  return committedWindowsShellJobs.has(child);
}

export function spawnWindowsShellJob(spec: ShellSpawnSpec, errorFile: string): ChildProcess {
  // CreateProcess truncates NUL; retain Node spawn's rejection of these inputs.
  if ([spec.command, ...spec.args].some((value) => value.includes("\0"))) {
    throw new TypeError("Shell command and arguments must not contain null bytes");
  }
  const jobEnv = buildToolExecutionEnv(spec.env, { platform: "win32" });
  const command = [quoteArgument(spec.command), ...spec.args.map((arg) => spec.windowsVerbatimArguments ? arg : quoteArgument(arg))].join(" ");
  // Preserve the explicit allowlisted environment rather than PowerShell's.
  const env = Object.entries(jobEnv).map(([key, value]) => `${key}=${value}`).join("\0") + "\0\0";
  const fields = [errorFile, path.isAbsolute(spec.command) ? spec.command : "", command, spec.cwd || process.cwd(), env];
  // All field contents stay on the private pipe. Separators cannot occur in base64.
  const size = ENVELOPE_VERSION.length + fields.reduce((size, field) =>
    size + 1 + 4 * Math.ceil(Buffer.byteLength(field, "utf16le") / 3), 0);
  if (size > MAX_ENVELOPE_CHARS) throw new RangeError("Windows shell startup frame is too large");
  const frame = [ENVELOPE_VERSION, ...fields.map((field) => Buffer.from(field, "utf16le").toString("base64"))].join(".");
  const child = spawn(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(supervisor, "utf16le").toString("base64")],
    { cwd: spec.cwd || undefined, env: buildMinimalHelperEnv(jobEnv, "win32"), windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin!.on("error", () => { /* supervisor may fail/exit before reading */ });
  hideReadyFrame(child, spec.ranViaSandbox ? spec.beforeSandboxStart : undefined);
  child.stdin!.write(frame + "\n");
  return child;
}

// Synthetic-only Windows adapter. It cannot address other credentials or issue shell commands.
// The parent chooses a fresh GUID and verifies that both exact targets are absent before use.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

class WinProbe {
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct Credential {
        public uint flags, type;
        public string target, comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME last;
        public uint length;
        public IntPtr bytes;
        public uint persist, attributesCount;
        public IntPtr attributes;
        public string alias, user;
    }
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool CredReadW(string target,uint type,uint flags,out IntPtr result);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool CredWriteW(ref Credential value,uint flags);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool CredDeleteW(string target,uint type,uint flags);
    [DllImport("advapi32.dll")] static extern void CredFree(IntPtr allocation);
    const uint Generic=1, LocalMachine=2;
    static readonly UTF8Encoding Utf8=new UTF8Encoding(false,true);
    static int Main(string[] args) {
        try {
            Guid run;
            if(args.Length!=3 || !Guid.TryParseExact(args[0],"D",out run)) return 2;
            string domain="Firefly.Synthetic.WorkspaceRestartProbe."+run.ToString("D");
            string op=args[1], role=args[2];
            if(role=="lock" && (op=="hold" || op=="try")) {
                bool created;
                using(var h=new EventWaitHandle(false,EventResetMode.ManualReset,"Global\\"+domain,out created)) {
                    Console.WriteLine((created?"created":"existing")+":"+Process.GetCurrentProcess().SessionId);
                    if(created && op=="hold") {
                        Console.Out.Flush(); if(Console.ReadLine()!="close") return 3;
                    }
                    return 0;
                }
            }
            if(role!="active" && role!="seal") return 2;
            string target=domain+"."+role, prefix=run.ToString("D")+":";
            if(op!="exists" && op!="get" && op!="set" && op!="delete") return 2;
            IntPtr ptr; string prior=null;
            if(!CredReadW(target,Generic,0,out ptr)) {
                int error=Marshal.GetLastWin32Error();
                if(error!=1168) throw new Win32Exception(error);
            } else {
                try {
                    // Preflight can detect a collision without touching its contents.
                    if(op=="exists") { Console.WriteLine("present");return 0; }
                    Credential c=(Credential)Marshal.PtrToStructure(ptr,typeof(Credential));
                    if(c.type!=Generic || c.persist!=LocalMachine || c.length>768 ||
                        c.length<36 || c.bytes==IntPtr.Zero ||
                        !String.Equals(c.target,target,StringComparison.OrdinalIgnoreCase)) return 4;
                    byte[] data=new byte[c.length]; Marshal.Copy(c.bytes,data,0,data.Length);
                    string value=Utf8.GetString(data); Array.Clear(data,0,data.Length);
                    if(!value.StartsWith(prefix,StringComparison.Ordinal)) return 4;
                    prior=value.Substring(prefix.Length);
                } finally { CredFree(ptr); }
            }
            if(op=="exists") { Console.WriteLine("absent");return 0; }
            if(op=="get") { Console.WriteLine(prior==null?"missing":"value:"+prior);return 0; }
            if(op=="delete") {
                if(prior==null) { Console.WriteLine("absent");return 0; }
                if(!CredDeleteW(target,Generic,0)) throw new Win32Exception(Marshal.GetLastWin32Error());
                Console.WriteLine("deleted");return 0;
            }
            string input=Console.ReadLine();
            if(String.IsNullOrEmpty(input) || input.Length>512 || input.IndexOf('\0')>=0) return 2;
            byte[] payload=Utf8.GetBytes(prefix+input);
            if(payload.Length>768)return 2;
            var pinned=GCHandle.Alloc(payload,GCHandleType.Pinned);
            try {
                Credential c=new Credential {target=target,type=Generic,persist=LocalMachine,
                    length=(uint)payload.Length,bytes=pinned.AddrOfPinnedObject()};
                if(!CredWriteW(ref c,0))throw new Win32Exception(Marshal.GetLastWin32Error());
            } finally { pinned.Free();Array.Clear(payload,0,payload.Length); }
            Console.WriteLine("saved");return 0;
        }catch(Win32Exception e){Console.Error.WriteLine("win32="+e.NativeErrorCode);return 5;}
        catch(Exception e){Console.Error.WriteLine(e.GetType().Name);return 6;}
    }
}

// Development-only candidate. Fixed Firefly isolated namespace; never opens another credential.
// On successful lock acquisition a non-inheritable HANDLE stays in the actual Main process
// until its OS process exits, even if this short-lived helper ends or later calls fail.
#![cfg(windows)]
use std::{ffi::c_void, io::{self, Read}, ptr::null_mut};
type Handle=*mut c_void;
#[repr(C)]
struct Credential {
    flags:u32, kind:u32, target:*mut u16, comment:*mut u16, last:[u32;2],
    len:u32, blob:*mut u8, persist:u32, count:u32, attributes:*mut c_void,
    alias:*mut u16, username:*mut u16,
}
#[link(name="Advapi32")]
unsafe extern "system" {
    fn CredReadW(target:*const u16, kind:u32, flags:u32, out:*mut *mut Credential)->i32;
    fn CredWriteW(cred:*const Credential, flags:u32)->i32;
    fn CredDeleteW(target:*const u16, kind:u32, flags:u32)->i32;
    fn CredFree(value:*mut c_void);
    fn OpenProcessToken(process:Handle,access:u32,token:*mut Handle)->i32;
    fn GetTokenInformation(token:Handle, class:u32, out:*mut c_void, len:u32, needed:*mut u32)->i32;
    fn GetLengthSid(sid:*mut c_void)->u32;
}
#[link(name="Kernel32")]
unsafe extern "system" {
    fn GetCurrentProcess()->Handle;
    fn OpenProcess(access:u32, inherit:i32, pid:u32)->Handle;
    fn CloseHandle(handle:Handle)->i32;
    fn CreateEventW(security:*const c_void,manual:i32,initial:i32,name:*const u16)->Handle;
    fn GetLastError()->u32;
    fn DuplicateHandle(source:Handle,handle:Handle,target:Handle,result:*mut Handle,access:u32,inherit:i32,options:u32)->i32;
}
struct Owned(Handle);
impl Drop for Owned { fn drop(&mut self){unsafe{CloseHandle(self.0);}} }
fn opened(h:Handle)->Result<Owned,()> { if h.is_null(){Err(())}else{Ok(Owned(h))} }
fn wide(value:&str)->Vec<u16>{value.encode_utf16().chain([0]).collect()}
fn hex(value:&str,n:usize)->bool {value.len()==n&&value.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b))}
fn session_sid()->Result<String,()> {
    unsafe {
        let mut raw=null_mut();
        if OpenProcessToken(GetCurrentProcess(),8,&mut raw)==0{return Err(())}
        let token=opened(raw)?;
        let mut needed=0;
        // TOKEN_USER begins with SID_AND_ATTRIBUTES, whose first field is the SID pointer.
        let mut storage=[0usize;128];
        if GetTokenInformation(token.0,1,storage.as_mut_ptr().cast(),std::mem::size_of_val(&storage) as u32,&mut needed)==0{return Err(())}
        let sid=storage[0] as *mut c_void;
        if sid.is_null(){return Err(())}
        let len=GetLengthSid(sid) as usize;
        let start=storage.as_ptr() as usize;
        if len<8||len>68||(sid as usize)<start||(sid as usize).checked_add(len).ok_or(())?>start+std::mem::size_of_val(&storage){return Err(())}
        Ok(std::slice::from_raw_parts(sid.cast::<u8>(),len).iter().map(|b|format!("{b:02x}")).collect())
    }
}
fn lock(domain:&str,pid:u32)->Result<(),()> {
    unsafe {
        let process=opened(OpenProcess(0x40,0,pid))?; // PROCESS_DUP_HANDLE
        let name=wide(&format!("Global\\{domain}"));
        let raw=CreateEventW(std::ptr::null(),1,0,name.as_ptr());
        let existed=GetLastError()==183;
        let event=opened(raw)?;
        if existed{return Err(())}
        let mut duplicate=null_mut();
        if DuplicateHandle(GetCurrentProcess(),event.0,process.0,&mut duplicate,0,0,2)==0||duplicate.is_null(){return Err(())}
        // The target's handle belongs to Main; Windows closes it when Main actually exits.
    }
    Ok(())
}
fn valid(value:&str,slot:&str)->bool{
    let mut pieces=value.split(':');
    let run=pieces.next().unwrap_or_default();
    if run.len()!=36 || !run.bytes().enumerate().all(|(i,b)| if [8,13,18,23].contains(&i){b==b'-'}else{b.is_ascii_digit()||(b'a'..=b'f').contains(&b)}){return false}
    match slot { "active"=>pieces.next().is_none(), "seal"=>pieces.next().is_some_and(|tag|hex(tag,64))&&pieces.next().is_none(), _=>false }
}
fn get(target:&[u16],slot:&str)->Result<Option<String>,()> {
    unsafe {
        let mut raw=null_mut();
        if CredReadW(target.as_ptr(),1,0,&mut raw)==0{
            return if GetLastError()==1168{Ok(None)}else{Err(())}
        }
        if raw.is_null(){return Err(())}
        let result=(||{
            let cred=&*raw;
            if cred.kind!=1||cred.persist!=2||cred.blob.is_null()||cred.len>128||cred.len<6{return Err(())}
            let bytes=std::slice::from_raw_parts(cred.blob,cred.len as usize);
            let value=std::str::from_utf8(bytes).map_err(|_|())?.strip_prefix("FFWR1|").ok_or(())?;
            if !valid(value,slot){return Err(())}
            Ok(Some(value.to_owned()))
        })();
        CredFree(raw.cast());result
    }
}
fn set(target:&mut[u16],slot:&str)->Result<(),()>{
    let mut input=String::new();
    io::stdin().take(112).read_to_string(&mut input).map_err(|_|())?;
    if !valid(&input,slot){return Err(())}
    let mut value=format!("FFWR1|{input}").into_bytes();
    let mut cred:Credential=unsafe{std::mem::zeroed()};
    cred.kind=1;cred.target=target.as_mut_ptr();cred.persist=2;cred.blob=value.as_mut_ptr();cred.len=value.len() as u32;
    let ok=unsafe{CredWriteW(&cred,0)};
    value.fill(0);
    if ok==0{return Err(())}Ok(())
}
fn main_impl()->Result<(),()>{
    let args:Vec<String>=std::env::args().collect();
    if args.len()<3 || !hex(&args[1],64){return Err(())}
    let domain=format!("Firefly.WorkspaceRestart.Isolated.v1.{}.{}",session_sid()?,args[1]);
    if args[2]=="lock"{
        if args.len()!=4{return Err(())}
        let pid=args[3].parse::<u32>().map_err(|_|())?;
        lock(&domain,pid)?;println!("locked");return Ok(())
    }
    if args.len()!=4||!(args[3]=="active"||args[3]=="seal"){return Err(())}
    let slot=&args[3];let mut target=wide(&format!("{domain}.{slot}"));
    let prior=get(&target,slot)?;
    match args[2].as_str(){
        "get"=>{match prior{Some(value)=>println!("value:{value}"),None=>println!("missing")}},
        "set"=>{set(&mut target,slot)?;println!("saved")},
        "delete"=>{
            // Isolated candidate also permits exact-target cleanup after synthetic verification.
            if prior.is_some()&&unsafe{CredDeleteW(target.as_ptr(),1,0)}==0{return Err(())}
            println!("removed");
        },
        _=>return Err(())
    }Ok(())
}
fn main(){if main_impl().is_err(){eprintln!("WORKSPACE_RESTART_NATIVE_FAILED");std::process::exit(1)}}

//! Private native terminal wire shared with Main's terminal-native-protocol.
//! This module is pure std; no Windows APIs, process creation, or I/O beyond
//! caller-supplied readers/writers. Raw PTY bytes are only a data-frame payload.
use std::io::{self, Read, Write};

pub const MAX_PREPARE_BYTES: usize = 8192;
pub const MAX_TERMINAL_BYTES: usize = 16 * 1024;

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tag {
    Prepare = 0x01,
    Commit = 0x02,
    Resize = 0x03,
    Stop = 0x04,
    Input = 0x05,
    Prepared = 0x81,
    Running = 0x82,
    Output = 0x83,
    InputAck = 0x84,
    RootExited = 0x85,
    Reaped = 0x86,
    Failed = 0x87,
    Resized = 0x88,
}

impl TryFrom<u8> for Tag {
    type Error = io::Error;
    fn try_from(value: u8) -> io::Result<Self> {
        match value {
            0x01 => Ok(Self::Prepare),
            0x02 => Ok(Self::Commit),
            0x03 => Ok(Self::Resize),
            0x04 => Ok(Self::Stop),
            0x05 => Ok(Self::Input),
            0x81 => Ok(Self::Prepared),
            0x82 => Ok(Self::Running),
            0x83 => Ok(Self::Output),
            0x84 => Ok(Self::InputAck),
            0x85 => Ok(Self::RootExited),
            0x86 => Ok(Self::Reaped),
            0x87 => Ok(Self::Failed),
            0x88 => Ok(Self::Resized),
            _ => Err(invalid()),
        }
    }
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid terminal frame")
}
fn allowed(tag: Tag, len: usize) -> bool {
    match tag {
        Tag::Prepare => (1..=MAX_PREPARE_BYTES).contains(&len),
        Tag::Commit | Tag::Stop | Tag::Prepared | Tag::Running | Tag::Failed => len == 0,
        Tag::Resize | Tag::Resized | Tag::RootExited => len == 4,
        Tag::Input => (5..=4 + MAX_TERMINAL_BYTES).contains(&len),
        Tag::Output => (1..=MAX_TERMINAL_BYTES).contains(&len),
        Tag::InputAck | Tag::Reaped => len == 8,
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct Frame {
    pub tag: Tag,
    pub data: Vec<u8>,
}

/// Only a clean EOF between frames is absence of a frame. Validate the fixed
/// header before allocating the payload; partial frames are protocol failures.
pub fn read_frame(reader: &mut impl Read) -> io::Result<Option<Frame>> {
    let mut header = [0u8; 5];
    loop {
        match reader.read(&mut header[..1]) {
            Ok(0) => return Ok(None),
            Ok(1) => break,
            Ok(_) => return Err(invalid()),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
    reader.read_exact(&mut header[1..])?;
    let tag = Tag::try_from(header[0])?;
    let len = u32::from_le_bytes(header[1..5].try_into().unwrap()) as usize;
    if !allowed(tag, len) {
        return Err(invalid());
    }
    let mut data = vec![0u8; len];
    reader.read_exact(&mut data)?;
    Ok(Some(Frame { tag, data }))
}

/// All output frames are serialized by the owning writer. Never interpret raw
/// PowerShell output as a tag even if it happens to contain these exact bytes.
pub fn write_frame(writer: &mut impl Write, tag: Tag, data: &[u8]) -> io::Result<()> {
    if !allowed(tag, data.len()) {
        return Err(invalid());
    }
    let mut header = [0u8; 5];
    header[0] = tag as u8;
    header[1..5].copy_from_slice(&(data.len() as u32).to_le_bytes());
    writer.write_all(&header)?;
    writer.write_all(data)?;
    writer.flush()
}

pub fn decode_viewport(data: &[u8]) -> Option<(u16, u16)> {
    if data.len() != 4 {
        return None;
    }
    let cols = u16::from_le_bytes(data[..2].try_into().ok()?);
    let rows = u16::from_le_bytes(data[2..].try_into().ok()?);
    if !(2..=300).contains(&cols) || !(2..=200).contains(&rows) {
        return None;
    }
    Some((cols, rows))
}
pub fn decode_input(data: &[u8]) -> Option<(u32, &[u8])> {
    if !(5..=4 + MAX_TERMINAL_BYTES).contains(&data.len()) {
        return None;
    }
    let seq = u32::from_le_bytes(data[..4].try_into().ok()?);
    if seq == 0 {
        return None;
    }
    Some((seq, &data[4..]))
}
pub fn encode_ack(seq: u32, bytes: usize) -> Option<[u8; 8]> {
    if seq == 0 || !(1..=MAX_TERMINAL_BYTES).contains(&bytes) {
        return None;
    }
    let mut frame = [0u8; 8];
    frame[..4].copy_from_slice(&seq.to_le_bytes());
    frame[4..].copy_from_slice(&(bytes as u32).to_le_bytes());
    Some(frame)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ControlPhase {
    AwaitPrepare,
    Preparing,
    Prepared,
    Starting,
    Running,
    Stopping,
}
pub struct ControlState {
    phase: ControlPhase,
}
impl ControlState {
    pub fn new() -> Self {
        Self { phase: ControlPhase::AwaitPrepare }
    }
    pub fn phase(&self) -> ControlPhase {
        self.phase
    }
    /// This is the control stream only. A child input frame cannot commit or
    /// prepare even if it contains the same bytes.
    pub fn accept(&mut self, tag: Tag) -> bool {
        match (self.phase, tag) {
            (_, Tag::Stop) => self.phase = ControlPhase::Stopping,
            (ControlPhase::AwaitPrepare, Tag::Prepare) => self.phase = ControlPhase::Preparing,
            (ControlPhase::Prepared, Tag::Commit) => self.phase = ControlPhase::Starting,
            (ControlPhase::Running, Tag::Resize) => {},
            _ => return false,
        }
        true
    }
    /// Must only be called after the actual native preparation succeeded.
    pub fn mark_prepared(&mut self) -> bool {
        if self.phase != ControlPhase::Preparing {
            return false;
        }
        self.phase = ControlPhase::Prepared;
        true
    }
    /// Must only be called after the verified child membership and actual start.
    pub fn mark_running(&mut self) -> bool {
        if self.phase != ControlPhase::Starting {
            return false;
        }
        self.phase = ControlPhase::Running;
        true
    }
}

/// Outcome derived from actual native observation, not child exit text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RootEvidence {
    NotCreated,
    Exited(u32),
    Unknown,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CleanupFacts {
    pub outer_verified: bool,
    pub inner_empty: bool,
    pub root: RootEvidence,
    pub members_exited: bool,
    pub console_closed: bool,
    pub input_closed: bool,
    pub output_drained: bool,
}
/// Fixed eight-byte receipt. Only the native lifecycle owner can supply the
/// facts, and Main separately requires helper process + stream close.
pub fn reaped_payload(facts: CleanupFacts) -> Option<[u8; 8]> {
    if !(facts.outer_verified && facts.inner_empty && facts.members_exited
        && facts.console_closed && facts.input_closed && facts.output_drained) {
        return None;
    }
    let mut payload = [1, 0, 0, 0, 0, 0, 0, 0];
    match facts.root {
        RootEvidence::NotCreated => payload[1] = 0xf3,
        RootEvidence::Exited(code) => {
            payload[1] = 0xff;
            payload[2] = 1;
            payload[4..].copy_from_slice(&code.to_le_bytes());
        }
        RootEvidence::Unknown => return None,
    }
    Some(payload)
}

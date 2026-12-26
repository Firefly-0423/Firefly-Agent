//! Pure private-wire tests. Compile with rustc --test; no Windows API, helper,
//! subprocess, network, or PowerShell are used.
#[path = "../src/user_terminal/wire.rs"]
mod wire;

use std::io::{Cursor, Read};
use wire::{CleanupFacts, ControlPhase, ControlState, RootEvidence, Tag, decode_input, decode_viewport, encode_ack, read_frame, reaped_payload, write_frame};

struct ByteReader(Cursor<Vec<u8>>);
impl Read for ByteReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let length = buf.len().min(1);
        self.0.read(&mut buf[..length])
    }
}

#[test]
fn exact_wire_fragmentation_and_uninterpreted_vt_bytes() {
    let mut raw = Vec::new();
    write_frame(&mut raw, Tag::Output, &[0, 0xff, 0x1b, 0xe4, 0xb8, 0xad]).unwrap();
    write_frame(&mut raw, Tag::Prepared, &[]).unwrap();
    assert_eq!(&raw[..5], &[0x83, 6, 0, 0, 0]); // shared TS little-endian framing
    let mut reader = ByteReader(Cursor::new(raw));
    let first = read_frame(&mut reader).unwrap().unwrap();
    assert_eq!(first.tag, Tag::Output);
    assert_eq!(first.data, vec![0, 0xff, 0x1b, 0xe4, 0xb8, 0xad]);
    let next = read_frame(&mut reader).unwrap().unwrap();
    assert_eq!(next.tag, Tag::Prepared);
    assert!(next.data.is_empty());
    assert!(read_frame(&mut reader).unwrap().is_none());
}

#[test]
fn rejects_huge_unknown_and_incomplete_frames_before_reading_any_body() {
    let mut huge = Cursor::new(vec![0x83, 0xff, 0xff, 0xff, 0xff, 0x41]);
    assert!(read_frame(&mut huge).is_err());
    assert_eq!(huge.position(), 5);
    let mut unknown = Cursor::new(vec![0xfe, 0, 0, 0, 0]);
    assert!(read_frame(&mut unknown).is_err());
    assert!(read_frame(&mut Cursor::new(vec![0x83, 2, 0])).is_err());
    assert!(read_frame(&mut Cursor::new(vec![0x83, 2, 0, 0, 0, 0x41])).is_err());
    assert!(read_frame(&mut Cursor::new(vec![0x81, 1, 0, 0, 0, 0x41])).is_err());
    let mut illegal = Vec::new();
    assert!(write_frame(&mut illegal, Tag::Output, &vec![0; 16_385]).is_err());
    assert!(illegal.is_empty());
}

#[test]
fn rejects_commit_before_native_prepared_and_duplicate_commit() {
    let mut state = ControlState::new();
    assert_eq!(state.phase(), ControlPhase::AwaitPrepare);
    assert!(!state.accept(Tag::Commit));
    assert!(!state.accept(Tag::Input));
    assert!(state.accept(Tag::Prepare));
    assert_eq!(state.phase(), ControlPhase::Preparing);
    assert!(!state.accept(Tag::Commit));
    assert!(state.mark_prepared());
    assert!(state.accept(Tag::Commit));
    assert_eq!(state.phase(), ControlPhase::Starting);
    assert!(!state.accept(Tag::Commit));
    assert!(!state.accept(Tag::Resize));
    assert!(state.mark_running());
    assert_eq!(state.phase(), ControlPhase::Running);
    assert!(state.accept(Tag::Resize));
    assert!(!state.accept(Tag::Input)); // input must stay on its dedicated FD
    assert!(!state.accept(Tag::Prepare));
}

#[test]
fn stop_is_sticky_even_before_prepare_or_during_native_start() {
    let mut state = ControlState::new();
    assert!(state.accept(Tag::Stop));
    assert_eq!(state.phase(), ControlPhase::Stopping);
    assert!(!state.accept(Tag::Prepare));
    assert!(!state.mark_prepared());
    assert!(!state.accept(Tag::Commit));
    assert!(state.accept(Tag::Stop));
    let mut state = ControlState::new();
    assert!(state.accept(Tag::Prepare));
    assert!(state.mark_prepared());
    assert!(state.accept(Tag::Commit));
    assert!(state.accept(Tag::Stop));
    assert!(!state.mark_running());
    assert!(!state.accept(Tag::Resize));
}

#[test]
fn validates_input_sequence_and_viewport_limits_and_ack_matches_ts() {
    assert_eq!(decode_viewport(&[80, 0, 24, 0]), Some((80, 24)));
    assert_eq!(decode_viewport(&[44, 1, 200, 0]), Some((300, 200)));
    for invalid in [&[0, 0, 24, 0][..], &[45, 1, 200, 0], &[80, 0, 201, 0], &[80, 0]] {
        assert!(decode_viewport(invalid).is_none());
    }
    assert_eq!(decode_input(&[1, 0, 0, 0, 0x03, 0x0d]), Some((1, &[0x03, 0x0d][..])));
    assert!(decode_input(&[0, 0, 0, 0, 0x03]).is_none());
    assert!(decode_input(&[1, 0, 0, 0]).is_none());
    assert!(decode_input(&vec![1; 16_389]).is_none());
    assert_eq!(encode_ack(2, 16_384), Some([2, 0, 0, 0, 0, 64, 0, 0]));
    assert!(encode_ack(0, 1).is_none());
    assert!(encode_ack(2, 0).is_none());
}

fn complete(root: RootEvidence) -> CleanupFacts {
    CleanupFacts {
        outer_verified: true, inner_empty: true, root, members_exited: true,
        console_closed: true, input_closed: true, output_drained: true,
    }
}

#[test]
fn proof_is_exact_binary_and_requires_all_independent_cleanup_evidence() {
    let known = complete(RootEvidence::Exited(7));
    assert_eq!(reaped_payload(known), Some([1, 0xff, 1, 0, 7, 0, 0, 0]));
    let no_root = complete(RootEvidence::NotCreated);
    assert_eq!(reaped_payload(no_root), Some([1, 0xf3, 0, 0, 0, 0, 0, 0]));
    assert!(reaped_payload(complete(RootEvidence::Unknown)).is_none());
    let missing = [
        CleanupFacts { outer_verified: false, ..known },
        CleanupFacts { inner_empty: false, ..known },
        CleanupFacts { members_exited: false, ..known },
        CleanupFacts { console_closed: false, ..known },
        CleanupFacts { input_closed: false, ..known },
        CleanupFacts { output_drained: false, ..known },
    ];
    for facts in missing {
        assert!(reaped_payload(facts).is_none());
    }
}

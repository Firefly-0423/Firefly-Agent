//! Built as a binary in the pinned TinyASR crate. No network, temp audio files or dynamic-library lookup.
use std::{
    env, fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::ExitCode,
};
use tinyasr::{DEFAULT_BEAM, Models, Transcription, lid};

const MAX_PCM: usize = 3_840_000;
const MAX_TEXT: usize = 128_000;
const INVALID: u8 = 2;
const MISSING: u8 = 3;
const FAILED: u8 = 4;

fn pcm(reader: impl Read) -> Result<Vec<f32>, u8> {
    let mut bytes = Vec::new();
    reader
        .take((MAX_PCM + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| INVALID)?;
    if bytes.len() > MAX_PCM || bytes.len() % 2 != 0 {
        return Err(INVALID);
    }
    Ok(bytes
        .chunks_exact(2)
        .map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0)
        .collect())
}

fn safe_tag(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 48
        && s.split('-')
            .all(|p| !p.is_empty() && p.bytes().all(|c| c.is_ascii_alphanumeric()))
}
fn model_path(spec: &str, base: &Path, cache: &Path) -> Result<PathBuf, u8> {
    let (origin, name) = spec.split_once(':').ok_or(INVALID)?;
    if !name.strip_suffix(".tzf").is_some_and(safe_tag) {
        return Err(INVALID);
    }
    // The main process already chose and checked one location. Do not silently substitute another.
    let root = match origin {
        "bundled" => base,
        "installed" => cache,
        _ => return Err(INVALID),
    };
    Ok(root.join(name))
}
fn run() -> Result<(), u8> {
    // Paths come only from the main process, never an IPC argument or environment override.
    let args: Vec<_> = env::args_os().skip(1).collect();
    if args.len() != 6
        || args[0] != "--language"
        || args[2] != "--optional-models"
        || args[4] != "--pack"
    {
        return Err(INVALID);
    }
    let mode = args[1].to_str().ok_or(INVALID)?;
    let cache = Path::new(&args[3]);
    let pack = args[5].to_str().ok_or(INVALID)?;
    if !cache.is_absolute() || !safe_tag(mode) {
        return Err(INVALID);
    }
    let exe = env::current_exe().map_err(|_| MISSING)?;
    let base = exe.parent().ok_or(MISSING)?.join("models");
    let audio = pcm(io::stdin().lock())?;
    if audio.is_empty() {
        return Ok(());
    }
    let vad = base.join("silero_vad.onnx");
    let (lang, file) = if mode == "auto" {
        if !matches!(pack, "auto" | "auto-yue") {
            return Err(INVALID);
        }
        let mut classifier =
            lid::Model::from_file(base.join("tinylid.bin")).map_err(|_| MISSING)?;
        classifier
            .set_vad(&fs::read(&vad).map_err(|_| MISSING)?)
            .map_err(|_| MISSING)?;
        // Even when the optional Cantonese pack is absent, don't silently transcribe it as Mandarin.
        let Some((lang, _)) = classifier.detect(&audio, &["zh", "yue", "en"]) else {
            return Ok(());
        };
        let file = match lang.as_str() {
            "zh" => "bundled:zh.tzf",
            "yue" if pack == "auto-yue" => "installed:yue.tzf",
            "yue" => return Err(MISSING),
            "en" => "bundled:en-ru-uk.tzf",
            _ => return Err(FAILED),
        };
        (lang, file)
    } else {
        (mode.to_owned(), pack)
    };
    let model = Models::load_file(model_path(file, &base, cache)?, vad).map_err(|_| MISSING)?;
    let mut rec = Transcription::new(&model, &lang, DEFAULT_BEAM).map_err(|_| FAILED)?;
    rec.push(&audio);
    rec.finish();
    let mut text = String::new();
    for word in rec.flatten() {
        if !word.join && !text.is_empty() {
            text.push(' ');
        }
        text.push_str(&word.text);
        if text.len() > MAX_TEXT {
            return Err(FAILED);
        }
    }
    io::stdout()
        .lock()
        .write_all(text.as_bytes())
        .map_err(|_| FAILED)
}
fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(code) => ExitCode::from(code),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn signed_pcm_and_odd_bytes() {
        assert_eq!(
            pcm(&[0, 128, 0, 0, 0, 64][..]).unwrap(),
            vec![-1.0, 0.0, 0.5]
        );
        assert!(pcm(&[1][..]).is_err());
    }
    #[test]
    fn reject_oversize_and_paths() {
        assert!(pcm(io::repeat(0)).is_err());
        assert!(!safe_tag("../model"));
        assert!(!safe_tag("a:b"));
        assert!(safe_tag("zh-Hant"));
    }
    #[test]
    fn path_follows_verified_origin() {
        let base = Path::new("bundle");
        let cache = Path::new("cache");
        assert_eq!(
            model_path("bundled:zh.tzf", base, cache),
            Ok(base.join("zh.tzf"))
        );
        assert_eq!(
            model_path("installed:yue.tzf", base, cache),
            Ok(cache.join("yue.tzf"))
        );
        assert!(model_path("yue.tzf", base, cache).is_err());
        assert!(model_path("installed:../yue.tzf", base, cache).is_err());
    }
}

use std::io::{self, Read, Write};
fn take_u32(input: &mut &[u8]) -> Result<usize, ()> {
    let (n, tail) = input.split_at_checked(4).ok_or(())?;
    *input = tail;
    Ok(u32::from_le_bytes(n.try_into().map_err(|_| ())?) as usize)
}
fn take_text<'a>(input: &mut &'a [u8], len: usize) -> Result<&'a str, ()> {
    let (s, tail) = input.split_at_checked(len).ok_or(())?;
    *input = tail;
    std::str::from_utf8(s).map_err(|_| ())
}
// No filesystem/search-path interface: the parent sends only already-authorized bounded UTF-8.
fn search(data: &[u8]) -> Result<String, ()> {
    if data.len() > 20 * 1024 * 1024 || !data.starts_with(b"FFS1") {
        return Err(());
    }
    let mut input = &data[4..];
    let case = take_u32(&mut input)?;
    let limit = take_u32(&mut input)?;
    let size = take_u32(&mut input)?;
    let docs = take_u32(&mut input)?;
    if case > 1 || !(1..=101).contains(&limit) || size == 0 || size > 4096 || docs > 1024 {
        return Err(());
    }
    let query = take_text(&mut input, size)?;
    let pattern = if case == 0 {
        query.to_lowercase()
    } else {
        query.into()
    };
    let mut out = String::new();
    let mut count = 0;
    for doc in 0..docs {
        let len = take_u32(&mut input)?;
        let text = take_text(&mut input, len)?;
        if count >= limit {
            continue;
        }
        for (line, raw) in text.split('\n').enumerate() {
            if raw.len() > 2000 || raw.encode_utf16().count() > 500 {
                continue;
            }
            let col = if case == 1 {
                raw.find(&pattern).map(|i| raw[..i].encode_utf16().count())
            } else if raw.is_ascii() {
                raw.to_ascii_lowercase().find(&pattern)
            } else {
                let folded = raw.to_lowercase();
                folded.find(&pattern).map(|i| {
                    let mut pos = 0;
                    let mut u16 = 0;
                    for ch in raw.chars() {
                        if pos >= i {
                            break;
                        }
                        pos += ch.to_lowercase().map(char::len_utf8).sum::<usize>();
                        u16 += ch.len_utf16();
                    }
                    u16
                })
            };
            if let Some(col) = col {
                use std::fmt::Write;
                writeln!(&mut out, "{doc},{},{}", line + 1, col + 1).map_err(|_| ())?;
                count += 1;
                if count >= limit {
                    break;
                }
            }
        }
    }
    if !input.is_empty() {
        return Err(());
    }
    Ok(out)
}
fn main() {
    if std::env::args().nth(1).as_deref() == Some("--protocol") {
        println!("firefly.text-search/1");
        return;
    }
    let mut data = Vec::new();
    if io::stdin()
        .take(20 * 1024 * 1024 + 1)
        .read_to_end(&mut data)
        .is_err()
    {
        std::process::exit(2)
    }
    match search(&data) {
        Ok(out) => {
            if io::stdout().write_all(out.as_bytes()).is_err() {
                std::process::exit(2)
            }
        }
        Err(()) => std::process::exit(2),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn packet(query: &str, d: &str, case: u32, max: u32) -> Vec<u8> {
        let mut v = b"FFS1".to_vec();
        for n in [case, max, query.len() as u32, 1] {
            v.extend(n.to_le_bytes());
        }
        v.extend(query.as_bytes());
        v.extend((d.len() as u32).to_le_bytes());
        v.extend(d.as_bytes());
        v
    }
    #[test]
    fn finds_utf16_columns_and_caps_results() {
        assert_eq!(
            search(&packet("Needle", "no\n🧭 needle\nNeedle\nNeedle", 0, 2)),
            Ok("0,2,4\n0,3,1\n".into())
        );
    }
    #[test]
    fn honors_exact_case() {
        assert_eq!(
            search(&packet("Needle", "needle\nNeedle", 1, 5)),
            Ok("0,2,1\n".into())
        );
    }
    #[test]
    fn rejects_unknown_or_partial_frames() {
        assert!(search(b"invalid").is_err());
        let mut b = packet("a", "a", 0, 1);
        b.pop();
        assert!(search(&b).is_err());
    }
}

#![cfg(test)]

use prost::Message as _;

use crate::proto::{LogLevel, LogLine, LogSource};

use super::*;

fn split_with(input: &[u8], chunk: usize) -> Vec<(String, String, String, bool)> {
    let mut lines = Vec::new();
    let mut splitter = LineSplitter::default();
    for piece in input.chunks(chunk) {
        splitter.push(piece, |line| {
            lines.push((line.text, line.before, line.after, line.continues))
        });
    }
    splitter.finish(|line| lines.push((line.text, line.before, line.after, line.continues)));
    lines
}

fn split(input: &[u8]) -> Vec<(String, String, String, bool)> {
    split_with(input, input.len().max(1))
}

/// 一行被拆成几段之后的不变量：每段不超过一段的最大字节数；文字接起来就是原来的行；前后的上下文和相邻的段对得上；
/// 两端都落在字符边界上（原来的行是合法的 UTF-8 时，每一段、每个上下文也是，没有替换字符），拆分处不落在字素簇内部；
/// `continues` 第一段是 false、之后每一段是 true。
fn check_pieces(original: &str, pieces: &[(String, String, String, bool)]) {
    assert!(pieces.len() >= 2, "没有拆开");
    let joined: String = pieces.iter().map(|(t, _, _, _)| t.as_str()).collect();
    assert_eq!(joined, original);
    let mut seen = String::new();
    for (i, (text, before, after, continues)) in pieces.iter().enumerate() {
        assert_eq!(*continues, i > 0, "第 {i} 段的 continues");
        // 拆分处不在字素簇内部：后一段不以组合字符（这里是组合附加符号）开头。原来的行是合法的 UTF-8 时才有意义。
        if i > 0 {
            let first = text.chars().next().unwrap();
            assert!(
                !(('\u{0300}'..='\u{036F}').contains(&first) || first == '\u{200D}'),
                "第 {i} 段以组合字符 {first:?} 开头"
            );
        }
        assert!(
            text.len() <= MAX_LINE_BYTES,
            "第 {i} 段 {} 字节",
            text.len()
        );
        assert!(
            !text.contains('\u{FFFD}')
                && !before.contains('\u{FFFD}')
                && !after.contains('\u{FFFD}')
        );
        assert!(before.len() <= SPLIT_CONTEXT_BYTES && after.len() <= SPLIT_CONTEXT_BYTES);
        // before：前面所有段接起来的结尾，最多 SPLIT_CONTEXT_BYTES 字节，从字符边界开始
        let mut start = seen.len().saturating_sub(SPLIT_CONTEXT_BYTES);
        while !seen.is_char_boundary(start) {
            start += 1;
        }
        assert_eq!(before, &seen[start..], "第 {i} 段的 before");
        seen.push_str(text);
        // after：后面所有段接起来的开头，最多 SPLIT_CONTEXT_BYTES 字节，到字符边界结束
        let rest = &original[seen.len()..];
        let mut end = rest.len().min(SPLIT_CONTEXT_BYTES);
        while !rest.is_char_boundary(end) {
            end -= 1;
        }
        assert_eq!(after, &rest[..end], "第 {i} 段的 after");
    }
    assert_eq!(pieces[0].1, "");
    assert_eq!(pieces[pieces.len() - 1].2, "");
    assert!(!pieces[0].3);
    assert!(pieces.iter().skip(1).all(|piece| piece.3));
}

#[test]
fn short_lines_carry_no_context_and_empty_lines_are_lines() {
    let lines = split(b"a\nbb\r\n\nlast");
    let texts: Vec<_> = lines.iter().map(|(t, _, _, _)| t.as_str()).collect();
    assert_eq!(texts, ["a", "bb", "", "last"]);
    assert!(
        lines
            .iter()
            .all(|(_, b, a, continues)| b.is_empty() && a.is_empty() && !continues)
    );
}

#[test]
fn a_line_of_exactly_the_maximum_is_one_piece_and_one_byte_more_is_two() {
    let exact = "x".repeat(MAX_LINE_BYTES);
    assert_eq!(
        split(format!("{exact}\n").as_bytes()),
        [(exact.clone(), String::new(), String::new(), false)]
    );
    let over = format!("{exact}y");
    let pieces = split(format!("{over}\n").as_bytes());
    check_pieces(&over, &pieces);
    assert_eq!(pieces.len(), 2);
    assert_eq!(pieces[1].0, "y");
    assert_eq!(pieces[0].2, "y");
}

#[test]
fn long_ascii_lines_split_with_context_that_matches_the_neighbours() {
    for len in [
        MAX_LINE_BYTES + 1,
        MAX_LINE_BYTES + SPLIT_CONTEXT_BYTES - 1,
        MAX_LINE_BYTES + SPLIT_CONTEXT_BYTES,
        MAX_LINE_BYTES + SPLIT_CONTEXT_BYTES + 1,
        2 * MAX_LINE_BYTES,
        2 * MAX_LINE_BYTES + 5,
        5 * MAX_LINE_BYTES + 12345,
    ] {
        let original: String = (0..len)
            .map(|i| char::from(b'a' + (i % 26) as u8))
            .collect();
        check_pieces(&original, &split(format!("{original}\n").as_bytes()));
    }
}

#[test]
fn nothing_carries_over_from_one_line_to_the_next() {
    // 两条超长行挨着：第二条的第一段没有 before（不带上一条的结尾），第一条的最后一段没有 after
    let first: String = (0..2 * MAX_LINE_BYTES)
        .map(|i| char::from(b'a' + (i % 26) as u8))
        .collect();
    let second: String = (0..2 * MAX_LINE_BYTES)
        .map(|i| char::from(b'A' + (i % 26) as u8))
        .collect();
    let input = format!("{first}\n{second}\nshort\n");
    let lines = split(input.as_bytes());
    let split_at = lines
        .iter()
        .position(|(t, _, _, _)| t.starts_with('A'))
        .unwrap();
    check_pieces(&first, &lines[..split_at]);
    check_pieces(&second, &lines[split_at..lines.len() - 1]);
    assert_eq!(
        lines.last().unwrap(),
        &("short".to_string(), String::new(), String::new(), false)
    );
}

#[test]
fn where_a_line_is_split_does_not_depend_on_how_much_is_read_at_a_time() {
    let original: String = (0..3 * MAX_LINE_BYTES + 777)
        .map(|i| char::from(b'a' + (i % 26) as u8))
        .collect();
    let input = format!("short\n{original}\ntail\r\n{original}");
    let whole = split(input.as_bytes());
    for chunk in [
        1,
        7,
        4096,
        16 * 1024,
        MAX_LINE_BYTES,
        MAX_LINE_BYTES + SPLIT_CONTEXT_BYTES,
    ] {
        assert_eq!(
            split_with(input.as_bytes(), chunk),
            whole,
            "每次读 {chunk} 字节"
        );
    }
}

/// 分块读取：每次读到的字节数不影响拆在哪里、上下文是什么，也不影响上下文的两端：多字节的字符、行尾的 `\r` 正好落在
/// 一段加上下文的结尾时，和整行一次给的结果相同，没有半个字符（替换字符），也没有 `\r`。
#[test]
fn chunked_reading_gives_the_same_pieces_for_multi_byte_characters_and_a_trailing_carriage_return()
{
    let cjk: String = std::iter::once('z')
        .chain(std::iter::repeat_n('中', 60_000))
        .collect();
    let emoji: String = std::iter::repeat_n('😀', 50_000).collect();
    // 行尾的 `\r\n` 正好在一段加上下文的最后一个字节上
    let carriage = "q".repeat(MAX_LINE_BYTES + SPLIT_CONTEXT_BYTES - 1);
    let ascii = "x".repeat(3 * MAX_LINE_BYTES + 5);
    for (name, line, ending) in [
        ("cjk", &cjk, "\n"),
        ("emoji", &emoji, "\n"),
        ("carriage return", &carriage, "\r\n"),
        ("ascii", &ascii, "\n"),
    ] {
        let input = format!("{line}{ending}");
        let whole = split(input.as_bytes());
        for piece in &whole {
            assert!(
                ![&piece.0, &piece.1, &piece.2]
                    .iter()
                    .any(|t| t.contains('\u{FFFD}') || t.contains('\r')),
                "{name}: 一次给整行时就有半个字符或 \\r"
            );
        }
        for chunk in [
            1,
            7,
            4096,
            16 * 1024,
            MAX_LINE_BYTES,
            MAX_LINE_BYTES + SPLIT_CONTEXT_BYTES,
        ] {
            assert_eq!(
                split_with(input.as_bytes(), chunk),
                whole,
                "{name}：每次读 {chunk} 字节"
            );
        }
    }
}

#[test]
fn multi_byte_characters_are_never_cut_in_the_middle() {
    // 3 字节的字符，65536 不是 3 的倍数；4 字节的字符；混着 1、2、3、4 字节的
    let sets: [&[char]; 3] = [&['中'], &['😀'], &['a', 'é', '中', '😀']];
    for chars in sets {
        let original: String = (0..(2 * MAX_LINE_BYTES) / 2)
            .map(|i| chars[i % chars.len()])
            .collect();
        for offset in 0..5 {
            let line = format!("{}{original}", "z".repeat(offset));
            check_pieces(&line, &split(format!("{line}\n").as_bytes()));
        }
    }
}

/// 拆分处正好落在一个组合字符前面时（`a` 和 U+0301 是一个字素簇），退到字素簇的开头，不让后一段以组合字符开头
/// 单独显示（#739）：只按字符边界切的话，这里第一段以 `a` 结尾、后一段以 U+0301 开头。
#[test]
fn a_combining_character_at_the_split_point_stays_with_its_base_character() {
    // 组合字符的第一个字节正好在 MAX_LINE_BYTES：只按字符边界切时第一段会以 `a` 结尾、U+0301 落到下一段的开头。
    const COMBINING_ACUTE: char = '\u{0301}';
    let original = format!(
        "{}{COMBINING_ACUTE}{}",
        "a".repeat(MAX_LINE_BYTES),
        "b".repeat(SPLIT_CONTEXT_BYTES + 10)
    );
    let pieces = split(original.as_bytes());
    check_pieces(&original, &pieces);
    // 第一段退到了组合字符前面：缩短了一个字节，`a` 和它后面的 U+0301 都在后一段里。
    assert_eq!(pieces[0].0.len(), MAX_LINE_BYTES - 1);
    assert!(pieces[1].0.starts_with("a\u{0301}"));
}

/// 连着零宽连接符的 emoji 序列也不拆开：拆分处落到 `👨` 和 ZWJ 之间时，退到 `👨` 前面。
#[test]
fn a_zero_width_joiner_sequence_at_the_split_point_is_not_cut() {
    let family = "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}";
    let original = format!(
        "{}{family}👩{family}{}",
        "a".repeat(MAX_LINE_BYTES - 4),
        "b".repeat(2 * MAX_LINE_BYTES)
    );
    let pieces = split(original.as_bytes());
    check_pieces(&original, &pieces);
    assert_eq!(pieces[0].0.len(), MAX_LINE_BYTES - 4);
    assert!(pieces[1].0.starts_with(family));
}

/// 事件管道里的文字走 `split_whole`：同样标出接上一条，拆分处同样避开字素簇内部。
#[test]
fn split_whole_also_marks_continuing_pieces_and_keeps_graphemes_together() {
    const COMBINING_ACUTE: char = '\u{0301}';
    let original = format!(
        "{}{COMBINING_ACUTE}{}",
        "a".repeat(MAX_LINE_BYTES),
        "b".repeat(SPLIT_CONTEXT_BYTES + 10)
    );
    let mut pieces = Vec::new();
    LineSplitter::split_whole(original.clone(), |line| {
        pieces.push((line.text, line.before, line.after, line.continues))
    });
    check_pieces(&original, &pieces);
}

#[test]
fn carriage_return_at_the_end_of_a_long_line_is_dropped_and_not_part_of_the_context() {
    let original = "q".repeat(MAX_LINE_BYTES + 100);
    let pieces = split(format!("{original}\r\n").as_bytes());
    check_pieces(&original, &pieces);
    let last = pieces.last().unwrap();
    assert!(!last.0.ends_with('\r') && !last.1.contains('\r'));
}

#[test]
fn a_long_line_without_a_final_newline_is_still_split_at_the_end_of_the_stream() {
    let original = "w".repeat(MAX_LINE_BYTES * 2 + 3);
    check_pieces(&original, &split(original.as_bytes()));
}

#[test]
fn invalid_utf8_does_not_loop_and_every_piece_is_within_the_maximum() {
    // 连续的后续字节（不是合法的 UTF-8）：不能因为往回找字符边界而退到头
    let bytes = vec![0x80u8; 3 * MAX_LINE_BYTES];
    let pieces = split(&bytes);
    assert!(pieces.len() >= 3);
    assert!(
        pieces
            .iter()
            .all(|(t, _, _, _)| t.chars().count() <= MAX_LINE_BYTES)
    );
    // 有损转换：每个坏字节一个替换字符，总数不变
    let total: usize = pieces.iter().map(|(t, _, _, _)| t.chars().count()).sum();
    assert_eq!(total, bytes.len());
}

/// 旧版本的控制面不认识 before / after：它们是 protobuf 的新字段，旧的消息定义解码时忽略，其余的字段照旧。
#[test]
fn a_log_line_with_context_decodes_with_the_old_message_definition() {
    #[derive(Clone, PartialEq, prost::Message)]
    struct OldLogLine {
        #[prost(uint64, tag = "1")]
        seq: u64,
        #[prost(int64, tag = "2")]
        time_unix_ms: i64,
        #[prost(int32, tag = "3")]
        source: i32,
        #[prost(int32, tag = "4")]
        level: i32,
        #[prost(string, tag = "5")]
        text: String,
        #[prost(int64, tag = "6")]
        monotonic_ms: i64,
    }
    let line = LogLine {
        seq: 7,
        time_unix_ms: 1_000,
        monotonic_ms: 2_000,
        source: LogSource::Stdout.into(),
        level: LogLevel::Info.into(),
        text: "text".into(),
        before: "before".into(),
        after: "after".into(),
        continues_previous: true,
    };
    let old = OldLogLine::decode(line.encode_to_vec().as_slice()).unwrap();
    assert_eq!(
        (
            old.seq,
            old.time_unix_ms,
            old.monotonic_ms,
            old.text.as_str()
        ),
        (7, 1_000, 2_000, "text")
    );
    // 反过来：旧版本 Agent 发的行（没有这三个字段）解码成空串、false
    let from_old = LogLine::decode(old.encode_to_vec().as_slice()).unwrap();
    assert_eq!(
        (
            from_old.before.as_str(),
            from_old.after.as_str(),
            from_old.continues_previous
        ),
        ("", "", false)
    );
}

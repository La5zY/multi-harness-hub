//! [ZH] 高性能 Myers/LCS 行级与中英文混合字词级行内 Diff 引擎 + `libz` 原生流式 ZIP/OOXML 文本抽取
//! [EN] High-speed Myers/LCS line & CJK inline-token diff engine + native `libz` streaming ZIP/OOXML text extractor.

use std::collections::BTreeMap;
use std::os::raw::{c_int, c_ulong, c_void};

use crate::json::JsonValue;

const MAX_DIFF_LINES_PER_SECTION: usize = 1600;
const MAX_ARCHIVE_BYTES: usize = 24 * 1024 * 1024;
const MAX_XML_ENTRY_BYTES: usize = 4 * 1024 * 1024;

#[repr(C)]
struct ZStream {
    next_in: *const u8,
    avail_in: u32,
    total_in: c_ulong,
    next_out: *mut u8,
    avail_out: u32,
    total_out: c_ulong,
    msg: *const i8,
    state: *mut c_void,
    zalloc: Option<extern "C" fn(*mut c_void, u32, u32) -> *mut c_void>,
    zfree: Option<extern "C" fn(*mut c_void, *mut c_void)>,
    opaque: *mut c_void,
    data_type: c_int,
    adler: c_ulong,
    reserved: c_ulong,
}

const Z_OK: c_int = 0;
const Z_STREAM_END: c_int = 1;
const Z_NO_FLUSH: c_int = 0;

extern "C" {
    fn zlibVersion() -> *const i8;
    fn inflateInit2_(
        strm: *mut ZStream,
        windowBits: c_int,
        version: *const i8,
        stream_size: c_int,
    ) -> c_int;
    fn inflate(strm: *mut ZStream, flush: c_int) -> c_int;
    fn inflateEnd(strm: *mut ZStream) -> c_int;
}

/// [ZH] 使用系统 `libz` 解压 ZIP 原始 Deflate 数据块（带严格防 Zip Bomb 字节上限）
pub fn inflate_raw_deflate(compressed: &[u8], max_out: usize) -> Option<Vec<u8>> {
    if compressed.is_empty() {
        return Some(Vec::new());
    }
    unsafe {
        let mut strm: ZStream = std::mem::zeroed();
        strm.next_in = compressed.as_ptr();
        strm.avail_in = compressed.len().min(u32::MAX as usize) as u32;
        let ver = zlibVersion();
        if inflateInit2_(
            &mut strm,
            -15,
            ver,
            std::mem::size_of::<ZStream>() as c_int,
        ) != Z_OK
        {
            return None;
        }
        let mut out = Vec::with_capacity(compressed.len().saturating_mul(2).min(65536));
        let mut chunk = [0u8; 16384];
        let mut ok = false;
        loop {
            strm.next_out = chunk.as_mut_ptr();
            strm.avail_out = chunk.len() as u32;
            let rc = inflate(&mut strm, Z_NO_FLUSH);
            let produced = chunk.len() - (strm.avail_out as usize);
            if produced > 0 {
                if out.len() + produced > max_out {
                    break;
                }
                out.extend_from_slice(&chunk[..produced]);
            }
            if rc == Z_STREAM_END {
                ok = true;
                break;
            }
            if rc != Z_OK || (produced == 0 && strm.avail_in == 0) {
                break;
            }
        }
        let _ = inflateEnd(&mut strm);
        if ok {
            Some(out)
        } else {
            None
        }
    }
}

/// [ZH] 从 ZIP/OOXML/ODF（`.pptx` / `.docx` / `.xlsx` / `.odt`）字节流中按中央目录提取指定前缀/后缀的 XML 文本条目
pub fn extract_zip_xml_entries(archive: &[u8]) -> Vec<(String, String)> {
    let mut results = Vec::new();
    if archive.len() < 22 || archive.len() > MAX_ARCHIVE_BYTES {
        return results;
    }
    let min_eocd = archive.len().saturating_sub(65557);
    let mut eocd_pos = None;
    for i in (min_eocd..=archive.len() - 22).rev() {
        if &archive[i..i + 4] == b"PK\x05\x06" {
            eocd_pos = Some(i);
            break;
        }
    }
    let Some(eocd) = eocd_pos else {
        return results;
    };
    let entry_count = (u16::from_le_bytes([archive[eocd + 10], archive[eocd + 11]]) as usize).min(600);
    let mut total_extracted_bytes = 0usize;
    let mut cd_off = u32::from_le_bytes([
        archive[eocd + 16],
        archive[eocd + 17],
        archive[eocd + 18],
        archive[eocd + 19],
    ]) as usize;
    for _ in 0..entry_count {
        if cd_off + 46 > archive.len() || &archive[cd_off..cd_off + 4] != b"PK\x01\x02" {
            break;
        }
        let method = u16::from_le_bytes([archive[cd_off + 10], archive[cd_off + 11]]);
        let comp_sz = u32::from_le_bytes([
            archive[cd_off + 20],
            archive[cd_off + 21],
            archive[cd_off + 22],
            archive[cd_off + 23],
        ]) as usize;
        let uncomp_sz = u32::from_le_bytes([
            archive[cd_off + 24],
            archive[cd_off + 25],
            archive[cd_off + 26],
            archive[cd_off + 27],
        ]) as usize;
        let name_len = u16::from_le_bytes([archive[cd_off + 28], archive[cd_off + 29]]) as usize;
        let extra_len = u16::from_le_bytes([archive[cd_off + 30], archive[cd_off + 31]]) as usize;
        let comment_len = u16::from_le_bytes([archive[cd_off + 32], archive[cd_off + 33]]) as usize;
        let lfh_off = u32::from_le_bytes([
            archive[cd_off + 42],
            archive[cd_off + 43],
            archive[cd_off + 44],
            archive[cd_off + 45],
        ]) as usize;
        if cd_off + 46 + name_len > archive.len() {
            break;
        }
        let name = String::from_utf8_lossy(&archive[cd_off + 46..cd_off + 46 + name_len]).into_owned();
        cd_off += 46 + name_len + extra_len + comment_len;

        let lower_name = name.to_ascii_lowercase();
        let is_text_meta_entry = lower_name.ends_with(".xml")
            || lower_name.ends_with(".rels")
            || lower_name.ends_with(".xhtml")
            || lower_name.ends_with(".html")
            || lower_name.ends_with(".htm")
            || lower_name.ends_with(".opf")
            || lower_name.ends_with(".json")
            || lower_name.ends_with(".vsixmanifest")
            || lower_name.ends_with(".plist");
        if uncomp_sz > MAX_XML_ENTRY_BYTES || !is_text_meta_entry {
            continue;
        }
        if lfh_off + 30 > archive.len() || &archive[lfh_off..lfh_off + 4] != b"PK\x03\x04" {
            continue;
        }
        let l_name_len = u16::from_le_bytes([archive[lfh_off + 26], archive[lfh_off + 27]]) as usize;
        let l_extra_len = u16::from_le_bytes([archive[lfh_off + 28], archive[lfh_off + 29]]) as usize;
        let data_start = lfh_off + 30 + l_name_len + l_extra_len;
        let data_end = data_start.saturating_add(comp_sz);
        if data_end > archive.len() {
            continue;
        }
        let slice = &archive[data_start..data_end];
        let remaining_budget = MAX_ARCHIVE_BYTES
            .saturating_sub(total_extracted_bytes)
            .min(MAX_XML_ENTRY_BYTES);
        if remaining_budget == 0 {
            break;
        }
        let raw_bytes = match method {
            0 if slice.len() <= remaining_budget => Some(slice.to_vec()),
            8 => inflate_raw_deflate(slice, remaining_budget),
            _ => None,
        };
        if let Some(bytes) = raw_bytes {
            total_extracted_bytes = total_extracted_bytes.saturating_add(bytes.len());
            results.push((name, String::from_utf8_lossy(&bytes).into_owned()));
        }
    }
    results
}

fn is_cjk_char(ch: char) -> bool {
    let cp = ch as u32;
    (0x3400..=0x9FFF).contains(&cp)
        || (0xF900..=0xFAFF).contains(&cp)
        || (0x3040..=0x30FF).contains(&cp)
        || (0xAC00..=0xD7AF).contains(&cp)
}

fn is_ascii_word_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_'
}

/// [ZH] 中英文混合分词（英文整词、CJK 单字、空白与标点分组），与 `universalDocumentDiff.tokenizeForInlineDiff` 100% 对齐
pub fn tokenize_for_inline_diff(text: &str) -> Vec<String> {
    if text.is_empty() {
        return Vec::new();
    }
    let mut tokens = Vec::new();
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if is_cjk_char(ch) {
            tokens.push(ch.to_string());
        } else if is_ascii_word_char(ch) {
            let mut s = String::new();
            s.push(ch);
            while let Some(&nx) = chars.peek() {
                if is_ascii_word_char(nx) {
                    s.push(nx);
                    chars.next();
                } else {
                    break;
                }
            }
            tokens.push(s);
        } else if ch.is_whitespace() {
            let mut s = String::new();
            s.push(ch);
            while let Some(&nx) = chars.peek() {
                if nx.is_whitespace() {
                    s.push(nx);
                    chars.next();
                } else {
                    break;
                }
            }
            tokens.push(s);
        } else {
            let mut s = String::new();
            s.push(ch);
            while let Some(&nx) = chars.peek() {
                if !is_cjk_char(nx) && !is_ascii_word_char(nx) && !nx.is_whitespace() {
                    s.push(nx);
                    chars.next();
                } else {
                    break;
                }
            }
            tokens.push(s);
        }
    }
    tokens
}

#[derive(Debug, Clone, PartialEq)]
pub struct InlineToken {
    pub t: &'static str,
    pub v: String,
}

impl InlineToken {
    pub fn to_json(&self) -> JsonValue {
        let mut m = BTreeMap::new();
        m.insert("t".to_string(), JsonValue::Str(self.t.to_string()));
        m.insert("v".to_string(), JsonValue::Str(self.v.clone()));
        JsonValue::Object(m)
    }
}

fn merge_inline_tokens(raw: Vec<InlineToken>) -> Vec<InlineToken> {
    let mut out: Vec<InlineToken> = Vec::new();
    for tk in raw {
        if tk.v.is_empty() {
            continue;
        }
        if let Some(last) = out.last_mut() {
            if last.t == tk.t {
                last.v.push_str(&tk.v);
                continue;
            }
        }
        out.push(tk);
    }
    out
}

pub fn compute_inline_token_diff(old_str: &str, new_str: &str) -> (Vec<InlineToken>, Vec<InlineToken>) {
    let a = tokenize_for_inline_diff(old_str);
    let b = tokenize_for_inline_diff(new_str);
    if a.len().saturating_mul(b.len()) > 60_000 {
        let o = if old_str.is_empty() {
            Vec::new()
        } else {
            vec![InlineToken {
                t: "del",
                v: old_str.to_string(),
            }]
        };
        let n = if new_str.is_empty() {
            Vec::new()
        } else {
            vec![InlineToken {
                t: "ins",
                v: new_str.to_string(),
            }]
        };
        return (o, n);
    }

    let mut pre = 0usize;
    while pre < a.len() && pre < b.len() && a[pre] == b[pre] {
        pre += 1;
    }
    let mut suf = 0usize;
    while suf < a.len() - pre && suf < b.len() - pre && a[a.len() - 1 - suf] == b[b.len() - 1 - suf]
    {
        suf += 1;
    }

    let mid_a = &a[pre..a.len() - suf];
    let mid_b = &b[pre..b.len() - suf];
    let m = mid_a.len();
    let n = mid_b.len();
    if m == 0 && n == 0 {
        let eq = a.concat();
        if eq.is_empty() {
            return (Vec::new(), Vec::new());
        }
        return (
            vec![InlineToken {
                t: "eq",
                v: eq.clone(),
            }],
            vec![InlineToken { t: "eq", v: eq }],
        );
    }

    let stride = n + 1;
    let mut dp = vec![0u16; (m + 1) * stride];
    for i in (0..m).rev() {
        for j in (0..n).rev() {
            dp[i * stride + j] = if mid_a[i] == mid_b[j] {
                dp[(i + 1) * stride + (j + 1)] + 1
            } else {
                dp[(i + 1) * stride + j].max(dp[i * stride + (j + 1)])
            };
        }
    }

    let mut old_raw = Vec::new();
    let mut new_raw = Vec::new();
    if pre > 0 {
        let ptxt = a[..pre].concat();
        old_raw.push(InlineToken {
            t: "eq",
            v: ptxt.clone(),
        });
        new_raw.push(InlineToken { t: "eq", v: ptxt });
    }

    let mut i = 0usize;
    let mut j = 0usize;
    while i < m && j < n {
        if mid_a[i] == mid_b[j] {
            old_raw.push(InlineToken {
                t: "eq",
                v: mid_a[i].clone(),
            });
            new_raw.push(InlineToken {
                t: "eq",
                v: mid_b[j].clone(),
            });
            i += 1;
            j += 1;
        } else if dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)] {
            old_raw.push(InlineToken {
                t: "del",
                v: mid_a[i].clone(),
            });
            i += 1;
        } else {
            new_raw.push(InlineToken {
                t: "ins",
                v: mid_b[j].clone(),
            });
            j += 1;
        }
    }
    while i < m {
        old_raw.push(InlineToken {
            t: "del",
            v: mid_a[i].clone(),
        });
        i += 1;
    }
    while j < n {
        new_raw.push(InlineToken {
            t: "ins",
            v: mid_b[j].clone(),
        });
        j += 1;
    }
    if suf > 0 {
        let stxt = a[a.len() - suf..].concat();
        old_raw.push(InlineToken {
            t: "eq",
            v: stxt.clone(),
        });
        new_raw.push(InlineToken { t: "eq", v: stxt });
    }

    (merge_inline_tokens(old_raw), merge_inline_tokens(new_raw))
}

enum RawLineOp<'a> {
    Eq {
        old_line: usize,
        new_line: usize,
        text: &'a str,
    },
    Del {
        old_line: usize,
        text: &'a str,
    },
    Add {
        new_line: usize,
        text: &'a str,
    },
}

/// [ZH] 原生高速行数组差异与字词级修改配对引擎（输出与 `universalDocumentDiff.diffLineArrays` 100% 兼容）
pub fn diff_line_arrays_to_json(
    old_lines: &[String],
    new_lines: &[String],
    start_line_old: usize,
    start_line_new: usize,
) -> JsonValue {
    let a = &old_lines[..old_lines.len().min(MAX_DIFF_LINES_PER_SECTION)];
    let b = &new_lines[..new_lines.len().min(MAX_DIFF_LINES_PER_SECTION)];

    let mut pre = 0usize;
    while pre < a.len() && pre < b.len() && a[pre] == b[pre] {
        pre += 1;
    }
    let mut suf = 0usize;
    while suf < a.len() - pre && suf < b.len() - pre && a[a.len() - 1 - suf] == b[b.len() - 1 - suf]
    {
        suf += 1;
    }

    let mut raw_ops: Vec<RawLineOp> = Vec::with_capacity(a.len() + b.len());
    for k in 0..pre {
        raw_ops.push(RawLineOp::Eq {
            old_line: start_line_old + k,
            new_line: start_line_new + k,
            text: &a[k],
        });
    }

    let mid_a = &a[pre..a.len() - suf];
    let mid_b = &b[pre..b.len() - suf];
    let m = mid_a.len();
    let n = mid_b.len();

    if m > 0 && n > 0 && m.saturating_mul(n) <= 360_000 {
        let stride = n + 1;
        let mut dp = vec![0u32; (m + 1) * stride];
        for i in (0..m).rev() {
            for j in (0..n).rev() {
                dp[i * stride + j] = if mid_a[i] == mid_b[j] {
                    dp[(i + 1) * stride + (j + 1)] + 1
                } else {
                    dp[(i + 1) * stride + j].max(dp[i * stride + (j + 1)])
                };
            }
        }
        let mut i = 0usize;
        let mut j = 0usize;
        while i < m && j < n {
            if mid_a[i] == mid_b[j] {
                raw_ops.push(RawLineOp::Eq {
                    old_line: start_line_old + pre + i,
                    new_line: start_line_new + pre + j,
                    text: &mid_a[i],
                });
                i += 1;
                j += 1;
            } else if dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)] {
                raw_ops.push(RawLineOp::Del {
                    old_line: start_line_old + pre + i,
                    text: &mid_a[i],
                });
                i += 1;
            } else {
                raw_ops.push(RawLineOp::Add {
                    new_line: start_line_new + pre + j,
                    text: &mid_b[j],
                });
                j += 1;
            }
        }
        while i < m {
            raw_ops.push(RawLineOp::Del {
                old_line: start_line_old + pre + i,
                text: &mid_a[i],
            });
            i += 1;
        }
        while j < n {
            raw_ops.push(RawLineOp::Add {
                new_line: start_line_new + pre + j,
                text: &mid_b[j],
            });
            j += 1;
        }
    } else {
        for i in 0..m {
            raw_ops.push(RawLineOp::Del {
                old_line: start_line_old + pre + i,
                text: &mid_a[i],
            });
        }
        for j in 0..n {
            raw_ops.push(RawLineOp::Add {
                new_line: start_line_new + pre + j,
                text: &mid_b[j],
            });
        }
    }

    for k in 0..suf {
        raw_ops.push(RawLineOp::Eq {
            old_line: start_line_old + a.len() - suf + k,
            new_line: start_line_new + b.len() - suf + k,
            text: &a[a.len() - suf + k],
        });
    }

    let mut items = Vec::new();
    let mut added = 0usize;
    let mut deleted = 0usize;
    let mut idx = 0usize;

    while idx < raw_ops.len() {
        if let RawLineOp::Eq {
            old_line,
            new_line,
            text,
        } = raw_ops[idx]
        {
            let mut m_obj = BTreeMap::new();
            m_obj.insert("type".to_string(), JsonValue::Str("eq".to_string()));
            m_obj.insert("oldLine".to_string(), JsonValue::Number(old_line as f64));
            m_obj.insert("newLine".to_string(), JsonValue::Number(new_line as f64));
            m_obj.insert("text".to_string(), JsonValue::Str(text.to_string()));
            items.push(JsonValue::Object(m_obj));
            idx += 1;
            continue;
        }

        let mut dels: Vec<(usize, &str)> = Vec::new();
        let mut adds: Vec<(usize, &str)> = Vec::new();
        while idx < raw_ops.len() {
            if let RawLineOp::Del { old_line, text } = raw_ops[idx] {
                dels.push((old_line, text));
                idx += 1;
            } else {
                break;
            }
        }
        while idx < raw_ops.len() {
            if let RawLineOp::Add { new_line, text } = raw_ops[idx] {
                adds.push((new_line, text));
                idx += 1;
            } else {
                break;
            }
        }

        let pair_count = dels.len().min(adds.len());
        for p in 0..pair_count {
            let (inl_old, inl_new) = compute_inline_token_diff(dels[p].1, adds[p].1);
            let mut m_obj = BTreeMap::new();
            m_obj.insert("type".to_string(), JsonValue::Str("mod".to_string()));
            m_obj.insert("oldLine".to_string(), JsonValue::Number(dels[p].0 as f64));
            m_obj.insert("newLine".to_string(), JsonValue::Number(adds[p].0 as f64));
            m_obj.insert("oldText".to_string(), JsonValue::Str(dels[p].1.to_string()));
            m_obj.insert("newText".to_string(), JsonValue::Str(adds[p].1.to_string()));
            m_obj.insert(
                "inlineOld".to_string(),
                JsonValue::Array(inl_old.iter().map(|t| t.to_json()).collect()),
            );
            m_obj.insert(
                "inlineNew".to_string(),
                JsonValue::Array(inl_new.iter().map(|t| t.to_json()).collect()),
            );
            items.push(JsonValue::Object(m_obj));
            added += 1;
            deleted += 1;
        }
        for p in pair_count..dels.len() {
            let mut m_obj = BTreeMap::new();
            m_obj.insert("type".to_string(), JsonValue::Str("del".to_string()));
            m_obj.insert("oldLine".to_string(), JsonValue::Number(dels[p].0 as f64));
            m_obj.insert("oldText".to_string(), JsonValue::Str(dels[p].1.to_string()));
            items.push(JsonValue::Object(m_obj));
            deleted += 1;
        }
        for p in pair_count..adds.len() {
            let mut m_obj = BTreeMap::new();
            m_obj.insert("type".to_string(), JsonValue::Str("add".to_string()));
            m_obj.insert("newLine".to_string(), JsonValue::Number(adds[p].0 as f64));
            m_obj.insert("newText".to_string(), JsonValue::Str(adds[p].1.to_string()));
            items.push(JsonValue::Object(m_obj));
            added += 1;
        }
    }

    let mut root = BTreeMap::new();
    root.insert("items".to_string(), JsonValue::Array(items));
    root.insert("added".to_string(), JsonValue::Number(added as f64));
    root.insert("deleted".to_string(), JsonValue::Number(deleted as f64));
    JsonValue::Object(root)
}

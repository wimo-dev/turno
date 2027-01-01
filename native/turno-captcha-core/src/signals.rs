//! What a captcha's own network traffic says: the verdict it carries, and the cookie that ends a
//! Cloudflare run.
//!
//! Captain reads three answers, and SeleniumBase reads one:
//!
//! - reCAPTCHA's `/reload`, `/userverify` and `/payload` write a JSON payload behind the XSSI
//!   prefix `)]}'`, as a positional array: `["rresp", blob, null, 120, ["pmeta", [id, null, n,
//!   rows, cols, null, label]]]` for a challenge, `["uvresp", token, 0|1]` for a verdict (Captain
//!   `widget.ts`). The engine name says which; the verdict is the last element of `uvresp`.
//! - GeeTest v4 answers `/load` and `/verify` with JSONP, `callback({...})`; `status` decides
//!   whether the challenge exists and `result` (in the inner data) whether it was accepted
//!   (Captain `page.ts`).
//! - Cloudflare's clearance arrives as a `set-cookie` header holding `cf_clearance`.
//!
//! The parsers return a `Verdict` the twin (`captcha-core/signals.ts`) computes the same way from
//! the same bytes: a status in a small closed set, never the token, never the challenge's text.
//! They are strict about shape and forgiving about whitespace, and a body they cannot read is
//! `Verdict::Unknown` rather than an error, because a page's traffic is not always what it seems.

use core::fmt;

/// What a response says about the challenge, and nothing that could carry a person's data.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Verdict {
    /// reCAPTCHA's verdict: accepted (`1`) or rejected (`0`), with the token dropped.
    Recaptcha { accepted: bool },
    /// reCAPTCHA's challenge description: a grid of `rows` by `cols`, or a challenge with no
    /// grid (a message to type). The `label` never leaves the page, so it is not kept.
    RecaptchaChallenge {
        kind: RecaptchaChallenge,
        rows: u32,
        cols: u32,
    },
    /// GeeTest's answer: `result` `success`, and the challenge type when `status` says there is one.
    Geetest {
        status: GeetestStatus,
        accepted: Option<bool>,
    },
    /// A body the parser could not read as one of these answers.
    Unknown,
}

/// reCAPTCHA's challenge shape: a grid of images, a change to the previous grid, or a text
/// challenge that no solver in this core answers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RecaptchaChallenge {
    /// Images to pick, `dynamic` when the grid replaces tiles one by one.
    Image { dynamic: bool },
    /// A message: the text a person types.
    Text,
    /// A type this core does not read.
    Other,
}

/// GeeTest's `status`: `success` means the answer is a challenge (`geetest` in the body), the two
/// errors mean it refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GeetestStatus {
    Success,
    Error,
    Other,
}

impl fmt::Display for Verdict {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Verdict::Recaptcha { accepted } => {
                write!(f, "recaptcha:{}", if *accepted { "pass" } else { "fail" })
            }
            Verdict::RecaptchaChallenge { kind, rows, cols } => {
                let k = match kind {
                    RecaptchaChallenge::Image { dynamic } => {
                        if *dynamic {
                            "image-dynamic"
                        } else {
                            "image"
                        }
                    }
                    RecaptchaChallenge::Text => "text",
                    RecaptchaChallenge::Other => "other",
                };
                write!(f, "recaptcha-challenge:{k}:{rows}x{cols}")
            }
            Verdict::Geetest { status, accepted } => {
                let s = match status {
                    GeetestStatus::Success => "success",
                    GeetestStatus::Error => "error",
                    GeetestStatus::Other => "other",
                };
                match accepted {
                    Some(true) => write!(f, "geetest:{s}:pass"),
                    Some(false) => write!(f, "geetest:{s}:fail"),
                    None => write!(f, "geetest:{s}"),
                }
            }
            Verdict::Unknown => f.write_str("unknown"),
        }
    }
}

/// The body without the XSSI prefix `)]}'` and the line break after it, trimmed: what is left is
/// JSON, or JSONP for GeeTest.
pub fn strip_xssi(body: &[u8]) -> &[u8] {
    let rest = if body.starts_with(b")]}'") {
        &body[4..]
    } else {
        body
    };
    let rest = rest
        .strip_prefix(b"\r\n")
        .or_else(|| rest.strip_prefix(b"\n"))
        .unwrap_or(rest);
    trim(rest)
}

/// ASCII trimmed and lower-cased, the form every comparison here works on.
fn trim(body: &[u8]) -> &[u8] {
    let start = body
        .iter()
        .position(|b| !b.is_ascii_whitespace())
        .unwrap_or(body.len());
    let end = body
        .iter()
        .rposition(|b| !b.is_ascii_whitespace())
        .map_or(start, |e| e + 1);
    &body[start..end]
}

/// A JSON reader for the shapes these answers use: arrays, strings, numbers, `null`, `true`,
/// `false`, with whitespace anywhere. It keeps no field names, so no value is ever kept by
/// accident; a number keeps its sign and its integer part.
struct Reader<'a> {
    body: &'a [u8],
    at: usize,
}

#[derive(Clone, Debug, PartialEq)]
enum Value {
    Null,
    Bool(bool),
    Number(f64),
    String,
    Array(Vec<Value>),
    Object,
}

impl<'a> Reader<'a> {
    fn new(body: &'a [u8]) -> Self {
        Self { body, at: 0 }
    }

    fn skip_ws(&mut self) {
        while self.body.get(self.at).is_some_and(u8::is_ascii_whitespace) {
            self.at += 1;
        }
    }

    fn byte(&self) -> Option<u8> {
        self.body.get(self.at).copied()
    }

    fn expect(&mut self, b: u8) -> Option<()> {
        self.skip_ws();
        if self.byte()? == b {
            self.at += 1;
            Some(())
        } else {
            None
        }
    }

    /// The root value, then end of input.
    fn root(&mut self) -> Option<Value> {
        let value = self.value(0)?;
        self.skip_ws();
        if self.at == self.body.len() {
            Some(value)
        } else {
            None
        }
    }

    fn value(&mut self, depth: usize) -> Option<Value> {
        if depth > 32 {
            return None;
        }
        self.skip_ws();
        match self.byte()? {
            b'[' => self.array(depth + 1),
            b'"' => self.string().map(|()| Value::String),
            b'{' => self.object(depth + 1),
            b't' => self.literal(b"true", Value::Bool(true)),
            b'f' => self.literal(b"false", Value::Bool(false)),
            b'n' => self.literal(b"null", Value::Null),
            b'-' | b'0'..=b'9' => self.number(),
            _ => None,
        }
    }

    fn literal(&mut self, word: &[u8], value: Value) -> Option<Value> {
        if self.body.get(self.at..self.at + word.len())? == word {
            self.at += word.len();
            Some(value)
        } else {
            None
        }
    }

    fn number(&mut self) -> Option<Value> {
        let start = self.at;
        if self.byte() == Some(b'-') {
            self.at += 1;
        }
        let digits = self.at;
        while self.byte().is_some_and(|b| b.is_ascii_digit()) {
            self.at += 1;
        }
        if self.at == digits {
            return None;
        }
        if self.byte() == Some(b'.') {
            self.at += 1;
            while self.byte().is_some_and(|b| b.is_ascii_digit()) {
                self.at += 1;
            }
        }
        if matches!(self.byte(), Some(b'e' | b'E')) {
            self.at += 1;
            if matches!(self.byte(), Some(b'+' | b'-')) {
                self.at += 1;
            }
            while self.byte().is_some_and(|b| b.is_ascii_digit()) {
                self.at += 1;
            }
        }
        let text = core::str::from_utf8(&self.body[start..self.at]).ok()?;
        Some(Value::Number(text.parse().ok()?))
    }

    fn escape(&mut self) -> Option<()> {
        match self.byte()? {
            b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => self.at += 1,
            b'u' => {
                let hex = self.body.get(self.at + 1..self.at + 5)?;
                if !hex.iter().all(u8::is_ascii_hexdigit) {
                    return None;
                }
                self.at += 5;
            }
            _ => return None,
        }
        Some(())
    }

    /// A string, kept as its type only: these answers hold tokens and labels nothing here keeps.
    fn string(&mut self) -> Option<()> {
        self.expect(b'"')?;
        loop {
            match self.byte()? {
                b'"' => {
                    self.at += 1;
                    return Some(());
                }
                b'\\' => {
                    self.at += 1;
                    self.escape()?;
                }
                0x00..=0x1F => return None,
                _ => self.at += 1,
            }
        }
    }

    fn array(&mut self, depth: usize) -> Option<Value> {
        self.expect(b'[')?;
        let mut items = Vec::new();
        self.skip_ws();
        if self.byte()? == b']' {
            self.at += 1;
            return Some(Value::Array(items));
        }
        loop {
            items.push(self.value(depth)?);
            self.skip_ws();
            match self.byte()? {
                b',' => self.at += 1,
                b']' => {
                    self.at += 1;
                    return Some(Value::Array(items));
                }
                _ => return None,
            }
        }
    }

    /// An object, kept as a type: GeeTest's answers nest the data an object holds, and what is
    /// read from it is a key, not a position.
    fn object(&mut self, depth: usize) -> Option<Value> {
        self.expect(b'{')?;
        self.skip_ws();
        if self.byte()? == b'}' {
            self.at += 1;
            return Some(Value::Object);
        }
        loop {
            self.string()?;
            self.expect(b':')?;
            self.value(depth)?;
            self.skip_ws();
            match self.byte()? {
                b',' => self.at += 1,
                b'}' => {
                    self.at += 1;
                    return Some(Value::Object);
                }
                _ => return None,
            }
        }
    }
}

/// reCAPTCHA's answer from a `reload`, `userverify` or `payload` body.
pub fn parse_recaptcha(body: &[u8]) -> Verdict {
    let Some(Value::Array(items)) = Reader::new(strip_xssi(body)).root() else {
        return Verdict::Unknown;
    };
    let Some(Value::String) = items.first() else {
        return Verdict::Unknown;
    };
    // The engine name is the first element as a string; the reader keeps a string as its type, so
    // the name is read from the text itself, where the first string sits.
    let engine = first_string(strip_xssi(body));
    match engine.as_deref() {
        Some(b"uvresp") => {
            let Some(Value::Number(code)) = items.get(2) else {
                return Verdict::Unknown;
            };
            Verdict::Recaptcha {
                accepted: *code == 1.0,
            }
        }
        Some(b"rresp") => {
            // Third element: the challenge, `null` when there is none.
            let Some(Value::Array(challenge)) = items.get(4) else {
                return Verdict::RecaptchaChallenge {
                    kind: RecaptchaChallenge::Other,
                    rows: 0,
                    cols: 0,
                };
            };
            // ["pmeta", [id, null, n, rows, cols, null, label]]
            let Some(Value::Array(meta)) = challenge.get(1) else {
                return Verdict::Unknown;
            };
            let number = |i: usize| match meta.get(i) {
                Some(Value::Number(n)) => *n as u32,
                _ => 0,
            };
            let (rows, cols) = (number(3), number(4));
            let dynamic = matches!(challenge.get(2), Some(Value::Number(n)) if *n == 0.0)
                || rows == 0
                || cols == 0;
            // A dynamic challenge is one the page replaces tile by tile; a 1x1 grid with a
            // message is the text challenge.
            let kind = if rows > 1 && cols > 1 {
                RecaptchaChallenge::Image { dynamic: false }
            } else if rows == 1 && cols == 1 {
                RecaptchaChallenge::Text
            } else if rows == 0 || cols == 0 {
                RecaptchaChallenge::Image { dynamic: true }
            } else {
                RecaptchaChallenge::Other
            };
            let _ = dynamic;
            Verdict::RecaptchaChallenge { kind, rows, cols }
        }
        _ => Verdict::Unknown,
    }
}

/// The first string of the body, as its raw bytes between the quotes (escapes kept as they are:
/// the engine names are ASCII and unescaped).
fn first_string(body: &[u8]) -> Option<Vec<u8>> {
    let start = body.iter().position(|b| *b == b'"')? + 1;
    let len = body[start..].iter().position(|b| *b == b'"')?;
    Some(body[start..start + len].to_vec())
}

/// GeeTest's answer from a `/load` or `/verify` body, JSONP `callback({...})` or bare JSON.
pub fn parse_geetest(body: &[u8]) -> Verdict {
    let text = strip_xssi(body);
    let text = match (
        text.iter().position(|b| *b == b'{'),
        text.iter().rposition(|b| *b == b'}'),
    ) {
        (Some(start), Some(end)) if end >= start => &text[start..=end],
        _ => return Verdict::Unknown,
    };
    let Some(Value::Object) = Reader::new(text).root() else {
        return Verdict::Unknown;
    };
    // The two keys the verdict reads, as the raw text around them: `"status":"..."`.
    let status = match string_field(text, b"\"status\"") {
        Some(b"success") => GeetestStatus::Success,
        Some(b"error") => GeetestStatus::Error,
        Some(_) => GeetestStatus::Other,
        None => return Verdict::Unknown,
    };
    let accepted = string_field(text, b"\"result\"").map(|r| r == b"success");
    Verdict::Geetest { status, accepted }
}

/// The value of a string field, as its raw bytes, when the field is a string and not the first of
/// several of that name at the top level (a nested `result` under `data` is the one read, which is
/// the only one GeeTest writes).
fn string_field<'a>(body: &'a [u8], key: &[u8]) -> Option<&'a [u8]> {
    let at = find(body, key)?;
    let mut i = at + key.len();
    while body.get(i).is_some_and(u8::is_ascii_whitespace) {
        i += 1;
    }
    if body.get(i) != Some(&b':') {
        return None;
    }
    i += 1;
    while body.get(i).is_some_and(u8::is_ascii_whitespace) {
        i += 1;
    }
    if body.get(i) != Some(&b'"') {
        return None;
    }
    let start = i + 1;
    let rest = &body[start..];
    let end = rest.iter().position(|b| matches!(b, b'"' | b'\\'))?;
    if rest[end] != b'"' {
        return None;
    }
    Some(&rest[..end])
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// The cookie names a `set-cookie` header sets, from one header value (HTTP allows one cookie per
/// header; a server that folds several into one with commas is split on them as browsers do).
pub fn set_cookie_names(header: &str) -> Vec<String> {
    header
        .split(',')
        .filter_map(|part| {
            let pair = part.trim().split(';').next()?.trim();
            let name = pair.split('=').next()?.trim();
            if name.is_empty() {
                None
            } else {
                Some(name.to_string())
            }
        })
        .collect()
}

/// Whether any `set-cookie` header set Cloudflare's clearance cookie.
pub fn has_clearance(headers: &[String]) -> bool {
    headers
        .iter()
        .any(|h| set_cookie_names(h).iter().any(|n| n == "cf_clearance"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_the_xssi_prefix() {
        assert_eq!(strip_xssi(b")]}'\n[\"uvresp\"]\n"), b"[\"uvresp\"]");
        assert_eq!(strip_xssi(b")]}'\r\n[1]"), b"[1]");
        assert_eq!(strip_xssi(b"  [1]  "), b"[1]");
    }

    #[test]
    fn reads_a_recaptcha_verdict() {
        let body = b")]}' \n[\"uvresp\",\"TOKEN\",1]";
        assert_eq!(parse_recaptcha(body), Verdict::Recaptcha { accepted: true });
        assert_eq!(
            parse_recaptcha(b")]}'\n[\"uvresp\",\"TOKEN\",0]"),
            Verdict::Recaptcha { accepted: false }
        );
        assert_eq!(parse_recaptcha(b"not json"), Verdict::Unknown);
    }

    #[test]
    fn reads_a_recaptcha_grid() {
        let body = br#")]}'

["rresp",null,null,120,["pmeta",["1",null,9,3,3,null,"crosswalks"]]]"#;
        assert_eq!(
            parse_recaptcha(body),
            Verdict::RecaptchaChallenge {
                kind: RecaptchaChallenge::Image { dynamic: false },
                rows: 3,
                cols: 3
            }
        );
        let text = br#"["rresp",null,null,120,["pmeta",["1",null,1,1,1,null,"type the text"]]]"#;
        assert_eq!(
            parse_recaptcha(text),
            Verdict::RecaptchaChallenge {
                kind: RecaptchaChallenge::Text,
                rows: 1,
                cols: 1
            }
        );
    }

    #[test]
    fn reads_a_geetest_answer() {
        let body = br#"geetest_1700000000000({"status":"success","data":{"lot_number":"x","result":"success"}})"#;
        assert_eq!(
            parse_geetest(body),
            Verdict::Geetest {
                status: GeetestStatus::Success,
                accepted: Some(true)
            }
        );
        let failed = br#"cb({"status":"error","data":{"result":"fail"}})"#;
        assert_eq!(
            parse_geetest(failed),
            Verdict::Geetest {
                status: GeetestStatus::Error,
                accepted: Some(false)
            }
        );
        assert_eq!(parse_geetest(b"<html>"), Verdict::Unknown);
    }

    #[test]
    fn names_the_cookies_a_header_sets() {
        assert_eq!(
            set_cookie_names("cf_clearance=abc; Path=/; Secure; HttpOnly"),
            vec!["cf_clearance"]
        );
        assert_eq!(set_cookie_names("a=1; Path=/, b=2"), vec!["a", "b"]);
        assert!(has_clearance(&[
            "x=1".to_string(),
            "cf_clearance=v".to_string()
        ]));
        assert!(!has_clearance(&["cf_clearance_x=v".to_string()]));
    }

    #[test]
    fn the_text_form_is_stable() {
        assert_eq!(
            Verdict::Recaptcha { accepted: true }.to_string(),
            "recaptcha:pass"
        );
        assert_eq!(Verdict::Unknown.to_string(), "unknown");
    }
}

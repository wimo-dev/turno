//! Which captcha widget a page holds, found in one pass over its HTML.
//!
//! The markers are the ones SeleniumBase and Captain match, as data in [`MARKERS`]: turno's own
//! widget finder reads them today with a query per kind (`captcha.ts`), and this scan reads them
//! all at once, over the page's UTF-16 (what V8 holds a JavaScript string as), so a page of a
//! few megabytes costs one automaton walk rather than one search and one `includes` per marker.
//!
//! Same contracts as the twin (`packages/browser/src/captcha-core/detect.ts`): the same marker
//! table, the same normal form (lower case, trimmed), the same kind order, and the same 400 code
//! unit rule for a page still loading. A marker is a substring of the lowered document number
//! `i` when its one-based position `j` says `j - 1 <= i`.

use aho_corasick::{AhoCorasick, MatchKind};
use std::sync::OnceLock;

/// One thing a page says that names a widget. `kind` is the widget it names; `marker` is the
/// string in lower case, as `page.toLowerCase().includes(marker)` would test it.
pub struct Marker {
    pub kind: Kind,
    pub marker: &'static str,
}

/// The widgets this scan knows, in the order a page carrying several of them is reported.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Kind {
    Turnstile,
    Recaptcha,
    Hcaptcha,
    FriendlyCaptcha,
    Geetest,
    Datadome,
    PerimeterX,
}

impl Kind {
    /// The name in the reputation log and in the widget specs.
    pub fn name(self) -> &'static str {
        match self {
            Kind::Turnstile => "turnstile",
            Kind::Recaptcha => "recaptcha",
            Kind::Hcaptcha => "hcaptcha",
            Kind::FriendlyCaptcha => "friendlycaptcha",
            Kind::Geetest => "geetest",
            Kind::Datadome => "datadome",
            Kind::PerimeterX => "perimeterx",
        }
    }
}

/// The marker table. A marker is the shortest string that names the widget and nothing else on
/// an ordinary page: the vendor's hosted frame, the library's tag or the widget's declared class.
pub const MARKERS: &[Marker] = &[
    // Cloudflare Turnstile: the declared widget, its script host, the frame it renders into.
    Marker {
        kind: Kind::Turnstile,
        marker: "cf-turnstile",
    },
    Marker {
        kind: Kind::Turnstile,
        marker: "challenges.cloudflare.com",
    },
    Marker {
        kind: Kind::Turnstile,
        marker: "turnstile/v0/api.js",
    },
    // reCAPTCHA: the library, the inline element and the iframe it draws.
    Marker {
        kind: Kind::Recaptcha,
        marker: "g-recaptcha",
    },
    Marker {
        kind: Kind::Recaptcha,
        marker: "google.com/recaptcha",
    },
    Marker {
        kind: Kind::Recaptcha,
        marker: "recaptcha/api.js",
    },
    Marker {
        kind: Kind::Recaptcha,
        marker: "recaptcha.net/recaptcha",
    },
    // hCaptcha, on its own and inside Imperva's (Incapsula's) frame.
    Marker {
        kind: Kind::Hcaptcha,
        marker: "h-captcha",
    },
    Marker {
        kind: Kind::Hcaptcha,
        marker: "hcaptcha.com",
    },
    Marker {
        kind: Kind::Hcaptcha,
        marker: "_incapsula_resource",
    },
    // Friendly Captcha, v1's declared element and v2's frame.
    Marker {
        kind: Kind::FriendlyCaptcha,
        marker: "frc-captcha",
    },
    Marker {
        kind: Kind::FriendlyCaptcha,
        marker: "data--frc-frame-id",
    },
    Marker {
        kind: Kind::FriendlyCaptcha,
        marker: "friendlycaptcha.com",
    },
    // GeeTest v4: its script and its classes.
    Marker {
        kind: Kind::Geetest,
        marker: "gt4.js",
    },
    Marker {
        kind: Kind::Geetest,
        marker: "geetest_",
    },
    // DataDome's slider frame and device check.
    Marker {
        kind: Kind::Datadome,
        marker: "captcha-delivery.com",
    },
    // PerimeterX (HUMAN): the press-and-hold element.
    Marker {
        kind: Kind::PerimeterX,
        marker: "id=\"px-captcha\"",
    },
    Marker {
        kind: Kind::PerimeterX,
        marker: "id='px-captcha'",
    },
];

/// A page shorter than this is still loading, for a same-origin document a turno page can have
/// as it starts (a redirect shell, a half-written body): its text is not read for a marker.
pub const MIN_PAGE_UNITS: usize = 400;

fn automaton() -> &'static AhoCorasick {
    static AUTOMATON: OnceLock<AhoCorasick> = OnceLock::new();
    AUTOMATON.get_or_init(|| {
        AhoCorasick::builder()
            .match_kind(MatchKind::LeftmostFirst)
            .ascii_case_insensitive(true)
            .build(MARKERS.iter().map(|m| m.marker))
            .expect("the marker table builds")
    })
}

/// The page lowered one code unit at a time, as `page.toLowerCase()` gives it for these markers:
/// ASCII letters fold, every other unit stays, and a lone surrogate is kept (it is not a letter).
fn lowered(html: &[u16]) -> Vec<u8> {
    // UTF-8 of the lowered units: every marker is ASCII, so a match on the lowered text is the
    // same string the twin's `toLowerCase().includes(marker)` reads, and a unit above 0x7F that
    // turns into a non-ASCII character can never complete one.
    let mut out = Vec::with_capacity(html.len() + html.len() / 16);
    for &unit in html {
        if unit < 0x80 {
            out.push((unit as u8).to_ascii_lowercase());
        } else {
            let ch = char::from_u32(u32::from(unit)).unwrap_or('\u{FFFD}');
            let mut buf = [0u8; 4];
            out.extend_from_slice(ch.encode_utf8(&mut buf).as_bytes());
        }
    }
    out
}

/// The widget a page holds: the first in [`Kind`] order, whatever its position on the page. A
/// page with a reCAPTCHA and a Turnstile reports recaptcha; the twin sorts the same way. The scan
/// is ASCII case insensitive, which for these markers is what the twin's `toLowerCase()` does.
pub fn scan_html(html: &[u16]) -> Option<Kind> {
    if html.len() < MIN_PAGE_UNITS {
        return None;
    }
    let mut found = Kind::Turnstile;
    let mut none = true;
    let text = lowered(html);
    for m in automaton().find_iter(text.as_slice()) {
        let kind = MARKERS[m.pattern().as_usize()].kind;
        if none || kind < found {
            found = kind;
            none = false;
        }
    }
    if none { None } else { Some(found) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn units(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    fn page(body: &str) -> Vec<u16> {
        units(&format!(
            "<!doctype html><html><body>{}{}</body></html>",
            body,
            " ".repeat(500)
        ))
    }

    #[test]
    fn finds_each_widget_by_its_marker() {
        for (body, kind) in [
            (
                r#"<div class="cf-turnstile" data-sitekey="x"></div>"#,
                Kind::Turnstile,
            ),
            (
                r#"<div class="g-recaptcha" data-sitekey="x"></div>"#,
                Kind::Recaptcha,
            ),
            (
                r#"<div class="h-captcha" data-sitekey="x"></div>"#,
                Kind::Hcaptcha,
            ),
            (
                r#"<div class="frc-captcha" data-sitekey="x"></div>"#,
                Kind::FriendlyCaptcha,
            ),
            (
                r#"<script src="https://static.geetest.com/v4/gt4.js"></script>"#,
                Kind::Geetest,
            ),
            (
                r#"<iframe src="https://geo.captcha-delivery.com/captcha/"></iframe>"#,
                Kind::Datadome,
            ),
            (r#"<div id="px-captcha"></div>"#, Kind::PerimeterX),
        ] {
            assert_eq!(scan_html(&page(body)), Some(kind), "{body}");
        }
    }

    #[test]
    fn finds_a_marker_whatever_its_case() {
        assert_eq!(
            scan_html(&page(r#"<DIV CLASS="CF-TURNSTILE"></DIV>"#)),
            Some(Kind::Turnstile)
        );
    }

    #[test]
    fn a_short_page_is_still_loading() {
        assert_eq!(scan_html(&units("<div class=\"cf-turnstile\">x")), None);
    }

    #[test]
    fn an_ordinary_page_holds_no_widget() {
        assert_eq!(
            scan_html(&page("<h1>Hello</h1><a href=\"/contact\">Contact</a>")),
            None
        );
    }

    #[test]
    fn several_widgets_report_in_kind_order() {
        let both = page(r#"<div class="cf-turnstile"></div><div class="g-recaptcha"></div>"#);
        assert_eq!(scan_html(&both), Some(Kind::Turnstile));
    }
}

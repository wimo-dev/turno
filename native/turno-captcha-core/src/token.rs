//! What a solver hands back, put into the parts a page reads.
//!
//! A task protocol answers with either one token for the widget's response field, or the parts a
//! widget's own script would have written: reCAPTCHA v2's hidden `recaptcha-token` and its
//! `rresp` answer, or Turnstile's `cf-turnstile-response` plus the real Sitekey and the action it
//! was solved for. The parts go into the page only when the page holds their fields; a part the
//! page has no field for is left out, and the caller is told, rather than a value written into a
//! field that belongs to someone else.
//!
//! The twin is `packages/browser/src/captcha-core/token.ts`; both build the same list of
//! `(name, value)` pairs from the same solution, in the same order, and neither invents a value:
//! a part the solution does not carry is not in the list.

/// One field and the value a solver gave for it.
pub struct Field {
    pub name: &'static str,
    pub value: String,
}

impl Field {
    pub fn new(name: &'static str, value: &str) -> Self {
        Self {
            name,
            value: value.to_string(),
        }
    }
}

/// The widget's own script writes these two: the token it solved and the answer it got.
pub fn recaptcha_parts(token: &str, rresp: &str) -> Vec<Field> {
    vec![
        Field::new("recaptcha-token", token),
        Field::new("rresp", rresp),
    ]
}

/// Turnstile's response field, with the values its script would have set beside it.
pub fn turnstile_parts(token: &str, sitekey: Option<&str>, action: Option<&str>) -> Vec<Field> {
    let mut out = vec![Field::new("cf-turnstile-response", token)];
    if let Some(sitekey) = sitekey.filter(|s| !s.is_empty()) {
        out.push(Field::new("cf_chl_opt", sitekey));
    }
    if let Some(action) = action.filter(|a| !a.is_empty()) {
        out.push(Field::new("cf-action", action));
    }
    out
}

/// The parts the page keeps, in the solution's order: a part whose field the page does not hold
/// is dropped here and named in the second list, so the caller can say what it could not place.
pub fn placeable(parts: Vec<Field>, has_field: impl Fn(&str) -> bool) -> (Vec<Field>, Vec<String>) {
    let mut placed = Vec::with_capacity(parts.len());
    let mut missing = Vec::new();
    for field in parts {
        if has_field(field.name) {
            placed.push(field);
        } else {
            missing.push(field.name.to_string());
        }
    }
    (placed, missing)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recaptcha_writes_the_two_fields_its_script_writes() {
        let parts = recaptcha_parts("tok", "answer");
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0].name, "recaptcha-token");
        assert_eq!(parts[1].value, "answer");
    }

    #[test]
    fn turnstile_keeps_only_the_parts_it_has() {
        let bare = turnstile_parts("tok", None, None);
        assert_eq!(bare.len(), 1);
        let full = turnstile_parts("tok", Some("0xkey"), Some("login"));
        assert_eq!(full.len(), 3);
        let empty = turnstile_parts("tok", Some(""), Some(""));
        assert_eq!(empty.len(), 1);
    }

    #[test]
    fn a_part_the_page_cannot_take_is_named_not_written() {
        let parts = recaptcha_parts("tok", "answer");
        let (placed, missing) = placeable(parts, |name| name == "rresp");
        assert_eq!(placed.len(), 1);
        assert_eq!(placed[0].name, "rresp");
        assert_eq!(missing, vec!["recaptcha-token"]);
    }
}

//! Which key presses type a character on the active macOS keyboard layout.
//!
//! The table is built by asking the layout what each key gives (`UCKeyTranslate` on macOS, a
//! closure here), so it never assumes US positions: a character the layout cannot produce has
//! no entry, and typing it is refused.

use std::collections::HashMap;

/// The modifier layers a character is looked for on, in order of preference.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Layer {
    Plain,
    Shift,
    Option,
    ShiftOption,
}

impl Layer {
    pub const ALL: [Layer; 4] = [
        Layer::Plain,
        Layer::Shift,
        Layer::Option,
        Layer::ShiftOption,
    ];
}

/// One key press: a virtual keycode with the modifiers of its layer held.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Stroke {
    pub keycode: u16,
    pub layer: Layer,
}

/// What one key press gives on the layout: its text, or, for a dead key, the state the next
/// press is read in (not zero) and no text.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Output {
    pub text: String,
    pub dead_state: u32,
}

/// The keycodes probed for a change of layout. A layout switch changes at least one of them.
pub const FINGERPRINT: [u16; 10] = [0, 6, 10, 12, 24, 29, 30, 33, 43, 50];

/// Reads what a key press gives: keycode, layer, and the dead key state it is pressed in (zero
/// for none).
pub type Probe<'a> = dyn FnMut(u16, Layer, u32) -> Output + 'a;

/// The keycodes looked at: the character keys of Apple's layouts, 0 to 50, and the two extra
/// keys of the JIS and ISO keyboards, 93 and 94.
fn keycodes() -> impl Iterator<Item = u16> {
    (0..=50).chain([93, 94])
}

/// The character table of one layout, rebuilt when the layout changes.
#[derive(Default)]
pub struct Layout {
    /// What the fingerprint keycodes gave when the table was built; `None` before the first build.
    fingerprint: Option<Vec<Output>>,
    table: HashMap<char, Vec<Stroke>>,
}

impl Layout {
    /// Brings the table up to date with the layout `probe` reads. Returns whether it was rebuilt.
    pub fn refresh(&mut self, probe: &mut Probe) -> bool {
        let fingerprint = FINGERPRINT
            .iter()
            .flat_map(|&keycode| Layer::ALL.map(|layer| (keycode, layer)))
            .map(|(keycode, layer)| probe(keycode, layer, 0))
            .collect();
        if self.fingerprint.as_ref() == Some(&fingerprint) {
            return false;
        }
        self.table = build(probe);
        self.fingerprint = Some(fingerprint);
        true
    }

    /// The presses that type `ch`, or `None` when the layout cannot type it.
    pub fn strokes(&self, ch: char) -> Option<&[Stroke]> {
        self.table.get(&ch).map(Vec::as_slice)
    }
}

/// One press per character where the layout has one, on the first layer that gives it; else a
/// dead key and the key that completes it. A press that gives more than one character is left out.
fn build(probe: &mut Probe) -> HashMap<char, Vec<Stroke>> {
    let mut table = HashMap::new();
    let mut dead = Vec::new();
    for layer in Layer::ALL {
        for keycode in keycodes() {
            let stroke = Stroke { keycode, layer };
            let output = probe(keycode, layer, 0);
            if output.dead_state != 0 {
                dead.push((stroke, output.dead_state));
            } else if let Some(ch) = single(&output.text) {
                table.entry(ch).or_insert_with(|| vec![stroke]);
            }
        }
    }
    for (first, state) in dead {
        for layer in Layer::ALL {
            for keycode in keycodes() {
                let output = probe(keycode, layer, state);
                if output.dead_state != 0 {
                    continue;
                }
                if let Some(ch) = single(&output.text) {
                    table
                        .entry(ch)
                        .or_insert_with(|| vec![first, Stroke { keycode, layer }]);
                }
            }
        }
    }
    table
}

fn single(text: &str) -> Option<char> {
    let mut chars = text.chars();
    let ch = chars.next()?;
    chars.next().is_none().then_some(ch)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A layout given as (keycode, layer, text) for plain keys and (keycode, layer, state) for
    /// dead keys; a dead key's state followed by a key gives the text listed under that state.
    struct Fake {
        keys: Vec<(u16, Layer, &'static str)>,
        dead: Vec<(u16, Layer, u32)>,
        composed: Vec<(u32, u16, Layer, &'static str)>,
    }

    impl Fake {
        fn plain(keys: Vec<(u16, Layer, &'static str)>) -> Fake {
            Fake {
                keys,
                dead: Vec::new(),
                composed: Vec::new(),
            }
        }

        fn probe(&self, keycode: u16, layer: Layer, state: u32) -> Output {
            if state != 0 {
                let text = self
                    .composed
                    .iter()
                    .find(|&&(s, k, l, _)| s == state && k == keycode && l == layer)
                    .map_or("", |c| c.3);
                return Output {
                    text: text.into(),
                    dead_state: 0,
                };
            }
            if let Some(&(_, _, dead_state)) = self
                .dead
                .iter()
                .find(|&&(k, l, _)| k == keycode && l == layer)
            {
                return Output {
                    text: String::new(),
                    dead_state,
                };
            }
            let text = self
                .keys
                .iter()
                .find(|&&(k, l, _)| k == keycode && l == layer)
                .map_or("", |c| c.2);
            Output {
                text: text.into(),
                dead_state: 0,
            }
        }
    }

    fn table(fake: &Fake) -> Layout {
        let mut layout = Layout::default();
        layout.refresh(&mut |k, l, s| fake.probe(k, l, s));
        layout
    }

    fn one(keycode: u16, layer: Layer) -> Option<Vec<Stroke>> {
        Some(vec![Stroke { keycode, layer }])
    }

    fn strokes(layout: &Layout, ch: char) -> Option<Vec<Stroke>> {
        layout.strokes(ch).map(<[Stroke]>::to_vec)
    }

    #[test]
    fn layout_table_prefers_plain_then_shift_then_option() {
        let layout = table(&Fake::plain(vec![
            // 'x' on Option and on Shift: Shift wins, though its keycode is higher.
            (3, Layer::Option, "x"),
            (5, Layer::Shift, "x"),
            // 'y' on Shift+Option and plain.
            (2, Layer::ShiftOption, "y"),
            (9, Layer::Plain, "y"),
            // 'z' on Shift+Option and Option.
            (1, Layer::ShiftOption, "z"),
            (4, Layer::Option, "z"),
            // 'w' only on Shift+Option.
            (7, Layer::ShiftOption, "w"),
        ]));
        assert_eq!(strokes(&layout, 'x'), one(5, Layer::Shift));
        assert_eq!(strokes(&layout, 'y'), one(9, Layer::Plain));
        assert_eq!(strokes(&layout, 'z'), one(4, Layer::Option));
        assert_eq!(strokes(&layout, 'w'), one(7, Layer::ShiftOption));
    }

    #[test]
    fn untypable_char_is_none() {
        let layout = table(&Fake::plain(vec![(0, Layer::Plain, "a")]));
        assert_eq!(strokes(&layout, 'a'), one(0, Layer::Plain));
        assert_eq!(layout.strokes('€'), None);
    }

    #[test]
    fn dead_key_then_key_types_the_composed_char() {
        let layout = table(&Fake {
            keys: vec![(0, Layer::Plain, "a"), (14, Layer::Plain, "e")],
            dead: vec![(33, Layer::Plain, 7)],
            composed: vec![(7, 0, Layer::Plain, "á"), (7, 49, Layer::Plain, "´")],
        });
        let dead = Stroke {
            keycode: 33,
            layer: Layer::Plain,
        };
        let a = Stroke {
            keycode: 0,
            layer: Layer::Plain,
        };
        assert_eq!(layout.strokes('á'), Some(&[dead, a][..]));
        // A dead key gives no text of its own: 'é' needs a composition the layout lacks.
        assert_eq!(layout.strokes('é'), None);
    }

    #[test]
    fn layout_fingerprint_changes_rebuild() {
        for changed in FINGERPRINT {
            let mut layout = Layout::default();
            let probe = |text: &'static str| {
                move |k: u16, l: Layer, _s: u32| Output {
                    text: if k == changed && l == Layer::Plain {
                        text.into()
                    } else {
                        String::new()
                    },
                    dead_state: 0,
                }
            };
            assert!(layout.refresh(&mut probe("q")), "first build");
            assert!(
                !layout.refresh(&mut probe("q")),
                "same layout, keycode {changed}"
            );
            assert!(layout.refresh(&mut probe("a")), "keycode {changed} changed");
            assert_eq!(strokes(&layout, 'a'), one(changed, Layer::Plain));
        }
    }
}

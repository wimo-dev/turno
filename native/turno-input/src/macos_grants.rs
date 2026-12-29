//! The permissions the macOS backend needs before it posts or watches, apart from Quartz so the
//! first use (no grant yet, then a grant given while the helper runs) is tested on any machine.

/// What the macOS backend asks the system. Quartz implements it; the tests fake it.
pub trait Permissions {
    /// Accessibility: without it macOS drops the events the helper posts.
    fn accessibility(&self) -> bool;
    /// Input Monitoring: without it the listen-only tap cannot be created.
    fn input_monitoring(&self) -> bool;
    /// Starts the listen-only tap. False when macOS refuses it.
    fn start_tap(&mut self) -> bool;
    /// Asks for the permission, which lists the helper in its pane, and opens the pane.
    fn request(&mut self, pane: Pane) -> Result<(), String>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Pane {
    Accessibility,
    InputMonitoring,
}

/// Why the backend refuses to post or watch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// The permission is not granted (`INPUT_GRANT`).
    Missing(Pane),
    /// Input Monitoring is granted, but macOS refused the tap (`INPUT_HELPER`).
    TapFailed,
}

impl Refusal {
    pub fn message(self) -> &'static str {
        match self {
            Refusal::Missing(Pane::Accessibility) => {
                "turno-input has no Accessibility permission, so macOS drops the events it posts \
                 (System Settings, Privacy, Accessibility)"
            }
            Refusal::Missing(Pane::InputMonitoring) => {
                "turno-input has no Input Monitoring permission, so it cannot see the person's \
                 input (System Settings, Privacy, Input Monitoring)"
            }
            Refusal::TapFailed => "macOS refused the event tap that watches the person's input",
        }
    }
}

/// Whether the tap runs, and the checks before posting and watching.
#[derive(Default)]
pub struct Gate {
    tap: bool,
}

impl Gate {
    /// Starts the tap when Input Monitoring is already granted. Creating a tap without it would
    /// make macOS prompt, and only `open_settings` asks.
    pub fn open(permissions: &mut dyn Permissions) -> Gate {
        Gate {
            tap: permissions.input_monitoring() && permissions.start_tap(),
        }
    }

    /// Before watching: the tap runs, started now if the grant came while the helper ran.
    pub fn watch(&mut self, permissions: &mut dyn Permissions) -> Result<(), Refusal> {
        if self.tap {
            return Ok(());
        }
        if !permissions.input_monitoring() {
            return Err(Refusal::Missing(Pane::InputMonitoring));
        }
        if !permissions.start_tap() {
            return Err(Refusal::TapFailed);
        }
        self.tap = true;
        Ok(())
    }

    /// Runs `post` only with both permissions and the tap running: the helper never posts what
    /// macOS would drop, or what it could not stop when the person takes over.
    pub fn post<T>(
        &mut self,
        permissions: &mut dyn Permissions,
        post: impl FnOnce() -> T,
    ) -> Result<T, Refusal> {
        if !permissions.accessibility() {
            return Err(Refusal::Missing(Pane::Accessibility));
        }
        self.watch(permissions)?;
        Ok(post())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Fake {
        accessibility: bool,
        input_monitoring: bool,
        tap_refused: bool,
        taps_started: usize,
        requested: Vec<Pane>,
    }

    impl Permissions for Fake {
        fn accessibility(&self) -> bool {
            self.accessibility
        }
        fn input_monitoring(&self) -> bool {
            self.input_monitoring
        }
        fn start_tap(&mut self) -> bool {
            if self.tap_refused {
                return false;
            }
            self.taps_started += 1;
            true
        }
        fn request(&mut self, pane: Pane) -> Result<(), String> {
            self.requested.push(pane);
            Ok(())
        }
    }

    #[test]
    fn no_accessibility_posts_nothing() {
        let mut os = Fake {
            input_monitoring: true,
            ..Fake::default()
        };
        let mut gate = Gate::open(&mut os);
        let mut posted = 0;
        let result = gate.post(&mut os, || posted += 1);
        assert_eq!(result, Err(Refusal::Missing(Pane::Accessibility)));
        assert_eq!(posted, 0);
    }

    #[test]
    fn no_input_monitoring_posts_nothing_and_starts_no_tap() {
        let mut os = Fake {
            accessibility: true,
            ..Fake::default()
        };
        let mut gate = Gate::open(&mut os);
        let mut posted = 0;
        assert_eq!(
            gate.post(&mut os, || posted += 1),
            Err(Refusal::Missing(Pane::InputMonitoring))
        );
        assert_eq!(
            gate.watch(&mut os),
            Err(Refusal::Missing(Pane::InputMonitoring))
        );
        assert_eq!((posted, os.taps_started), (0, 0));
    }

    #[test]
    fn a_refused_tap_posts_nothing() {
        let mut os = Fake {
            accessibility: true,
            input_monitoring: true,
            tap_refused: true,
            ..Fake::default()
        };
        let mut gate = Gate::open(&mut os);
        let mut posted = 0;
        assert_eq!(gate.post(&mut os, || posted += 1), Err(Refusal::TapFailed));
        assert_eq!(posted, 0);
    }

    #[test]
    fn grants_given_while_running_are_picked_up() {
        let mut os = Fake::default();
        let mut gate = Gate::open(&mut os);
        assert!(os.requested.is_empty(), "opening asks for nothing");
        let mut posted = 0;
        assert!(gate.post(&mut os, || posted += 1).is_err());
        os.request(Pane::Accessibility).unwrap();
        os.request(Pane::InputMonitoring).unwrap();
        assert_eq!(os.requested, [Pane::Accessibility, Pane::InputMonitoring]);
        os.accessibility = true;
        os.input_monitoring = true;
        assert_eq!(gate.post(&mut os, || posted += 1), Ok(()));
        assert_eq!(gate.post(&mut os, || posted += 1), Ok(()));
        assert_eq!(
            (posted, os.taps_started),
            (2, 1),
            "one tap, started on first use"
        );
    }
}

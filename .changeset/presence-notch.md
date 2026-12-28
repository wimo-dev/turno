---
"turno-browser": minor
---

At `presence: visual` and `balanced` a notch replaces the badge: a dark element that hangs from the top edge and changes shape with the state. It names the identity next to an orb in its colors, shows two orbs and the agent with the count when other sessions are at work, and `Thinking` with three dots between calls. At `balanced` it is the bare orb while the agent works, and grows when a person is needed. With reduced motion nothing in it moves. In English and Spanish.

- It hangs where it covers the fewest links, buttons and fields, as near the middle as it gets, slides beside the element the agent acts on when that is under it, and hangs from the bottom edge where the whole top band is controls.
- At `visual` it says what each call does: `Opening` with the host, `Reading the page`, `Clicking` and `Typing` with the element the agent named, never a typed value.
- While a `browser_login` runs it shows a padlock and `Signing in · the agent never sees the password` on each of its steps.
- Under `Your turn` it says what the person's step asks; under `You have the controls`, the rule that hands the browser back, with a ring that empties over the seconds the agent waits after the person's last input; under `Looks stuck`, the target and how many times the step failed.
- While a session records a flow it adds a red dot and the steps kept so far, and once a run ends it says `Done` with the run's steps and seconds.

At `off` (the default), `auto` and `fast` nothing changes: the page gets no element, style or listener of the notch, and the cursor sends the same batches and protocol calls as before.

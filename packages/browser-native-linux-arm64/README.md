# turno-browser-native-linux-arm64

turno-input for [turno-browser](https://www.npmjs.com/package/turno-browser) on Linux ARM64. You do
not install it yourself: turno-browser lists it as an optional dependency, and npm installs it only
on a matching machine.

## What is in it

- `bin/turno-input`: a static binary (musl, no shared libraries) built from
  `native/turno-input` in the turno repository by the release workflow, with provenance. It posts
  input events through X11 for turno-browser.
- `turno-native.node` provides the optional one-pass redactor for `TURNO_BROWSER_NATIVE=on`.
- `THIRD_PARTY_LICENSES.txt`: the license texts of the Rust standard library and of every crate
  linked into the binaries.

turno-browser accepts the binary only when its SHA-256 equals the one recorded in turno-browser's own
package at release time, and only from a package whose version equals turno-browser's.
`turno-browser doctor` reports whether it is present and whether that check passes.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.

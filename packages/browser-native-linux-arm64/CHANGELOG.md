# turno-browser-native-linux-arm64

## 0.31.1

### Patch Changes

- 53233a7: The native packages' repository field points at wimo-dev/turno-browser, so npm can verify their provenance.

## 0.31.0

### Minor Changes

- f80a34e: On Linux x64 and arm64, npm installs turno-input with turno-browser, from the optional package `turno-browser-native-linux-x64` or `turno-browser-native-linux-arm64`: a static binary that posts input events through X11. turno-browser allows the binary only when its package has turno-browser's version and its SHA-256 is the one this release recorded, and `turno browser doctor` reports it. Nothing runs it yet. The standalone executable for Linux x64 carries it too.

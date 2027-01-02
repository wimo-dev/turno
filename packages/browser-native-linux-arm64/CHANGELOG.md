# turno-browser-native-linux-arm64

## 0.33.1

No changes in this release.

## 0.33.0

No changes in this release.

## 0.32.1

No changes in this release.

## 0.32.0

### Patch Changes

- a2b7d7f: The native packages now carry the captcha addon they always listed: `turno-native.node`, built on a runner of each architecture and loaded there before it is uploaded, is staged next to `turno-input`, the build job checks the digest its build recorded, that digest goes into `turno-browser`'s `dist/native.json`, and the release refuses to publish a native tarball or a `turno-browser` record that disagrees with it. The Linux smoke loads the installed addon through the tools' own loader before anything reaches npm. Until this release the packages listed the file and shipped nothing, so an npm install had no addon and a GeeTest slide refused for want of the outline scan.
  
  The addon loads on glibc 2.35 or newer (the version it needs is printed in the release job's summary). A Linux distribution whose glibc is older than 2.35, or a musl one such as Alpine, falls back to the TypeScript planners; nothing else changes.
- a785008: The native packages `turno-browser-native-linux-x64` and `turno-browser-native-linux-arm64` share turno-browser's version, and each release moves the three together. Their first real version on npm is 0.31.1: there is no 0.28.2, 0.29.0 or 0.30.0 of them, and no CHANGELOG entry for those versions, because turno-browser asked for no native package before 0.31.1. To pin a native package, pin turno-browser to the same version: turno-browser installs the native package of its own version and refuses one of another.

## 0.31.1

### Patch Changes

- 53233a7: The native packages' repository field points at wimo-dev/turno-browser, so npm can verify their provenance.

## 0.31.0

### Minor Changes

- f80a34e: On Linux x64 and arm64, npm installs turno-input with turno-browser, from the optional package `turno-browser-native-linux-x64` or `turno-browser-native-linux-arm64`: a static binary that posts input events through X11. turno-browser allows the binary only when its package has turno-browser's version and its SHA-256 is the one this release recorded, and `turno browser doctor` reports it. Nothing runs it yet. The standalone executable for Linux x64 carries it too.

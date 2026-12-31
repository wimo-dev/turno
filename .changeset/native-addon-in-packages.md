---
"turno-browser": patch
"turno-browser-native-linux-x64": patch
"turno-browser-native-linux-arm64": patch
---

The native packages now carry the captcha addon they always listed: `turno-native.node`, built on a runner of each architecture and loaded there before it is uploaded, is staged next to `turno-input`, the build job checks the digest its build recorded, that digest goes into `turno-browser`'s `dist/native.json`, and the release refuses to publish a native tarball or a `turno-browser` record that disagrees with it. The Linux smoke loads the installed addon through the tools' own loader before anything reaches npm. Until this release the packages listed the file and shipped nothing, so an npm install had no addon and a GeeTest slide refused for want of the outline scan.

The Linux x64 smoke loads the installed addon through the tools' own loader before anything reaches npm.

The addon is a shared library, and the release fails if it needs a glibc newer than 2.35 (the version is printed in the release job's summary). On a Linux distribution with an older glibc, or a musl one such as Alpine, it does not load and the TypeScript planners answer in its place; nothing else changes.

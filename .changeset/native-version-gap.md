---
"turno-browser": patch
"turno-browser-native-linux-x64": patch
"turno-browser-native-linux-arm64": patch
---

The native packages `turno-browser-native-linux-x64` and `turno-browser-native-linux-arm64` share turno-browser's version, and each release moves the three together. Their first real version on npm is 0.31.1: there is no 0.28.2, 0.29.0 or 0.30.0 of them, and no CHANGELOG entry for those versions, because turno-browser asked for no native package before 0.31.1. To pin a native package, pin turno-browser to the same version: turno-browser installs the native package of its own version and refuses one of another.

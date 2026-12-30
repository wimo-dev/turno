---
"turno-browser": patch
"turno-browser-native-linux-x64": patch
"turno-browser-native-linux-arm64": patch
---

The native packages now carry the captcha addon they always listed: `turno-native.node`, built for their own machine, is staged next to `turno-input`, its digest is recorded in `turno-browser`'s `dist/native.json`, and the release refuses to publish a package whose addon does not load. Until this release the packages listed the file and shipped nothing, so an npm install had no addon and a GeeTest slide refused for want of the outline scan.

---
"turno-browser": patch
---

Chrome does not call password services from an identity's profile: before each start of the identity's Chrome, turno turns off two of Chrome's preferences in the profile, keeping every other key. Chrome no longer sends anything about a username and password to Google after a sign-in form is sent, nor offers to save a password; it still fills the passwords the profile already keeps.

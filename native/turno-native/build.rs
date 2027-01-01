// napi symbols resolve against the Node binary that loads the addon, not against a library.
// `napi_build::setup()` emits the `-undefined dynamic_lookup` linker arg macOS needs; the base
// branch built without a build script, which works on every target except macOS.
fn main() {
    napi_build::setup();
}

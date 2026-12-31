# Tiles: measured notes

These historical measurements compare two builds on one machine. The dependency list comes from the lockfile.

## Size of the addon with the feature on and off

Machine: an Apple Silicon Mac, `arm64`. The addon built there as
`target/release/libturno_native.dylib`. A `.node` is the same crate built with the same flags
and the platform's extension, so this number stands in for a comparison made on one machine; a
Linux `.node` is a different link (a different libc, a different linker, a different set of
system libraries), and its size has to be measured on Linux.

| Build | File | Bytes |
|---|---|---|
| Default | `libturno_native.dylib` | 1,964,368 |
| With `vision` | `libturno_native.dylib` | 29,500,720 |

The difference is 27,536,352 bytes: tract-onnx and its graph runtime compiled in. The weights
are not part of it; a model file is installed by the person and loaded from disk.

## Cargo.lock

`Cargo.lock` did not change. The `vision` feature reaches `tract-onnx = 0.23.12`, which the
lockfile already pinned, so the feature adds no dependency. The tract crates the lockfile holds:
`tract-core`, `tract-data`, `tract-extra`, `tract-hir`, `tract-linalg`, `tract-nnef`,
`tract-onnx`, `tract-onnx-opl`, `tract-transformers`.

## glibc floor of the Linux addon

To inspect the Linux build (turno-native.node), run the following commands.

    readelf -sW --dyn-syms turno-native.node | grep -oE 'GLIBC_[0-9.]+' | sort -uV | tail -1
    readelf -V turno-native.node | grep 'Name: GLIBC_' | grep -oE 'GLIBC_[0-9.]+' | sort -uV | tail -1

The highest version shown is the highest GLIBC symbol version referenced by this file.
Dependencies may have additional requirements.

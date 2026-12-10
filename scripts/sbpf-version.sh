#!/usr/bin/env bash
# Print the SBPF bytecode version of a program ELF (0, 1, 2 or 3).
#
#   sbpf-version.sh <program.so>              print the version
#   sbpf-version.sh <program.so> --require-v3 also fail unless it is 3
#
# The version is the ELF header's e_flags field (what `readelf -h` shows as
# "Flags: 0x3"). SIMD-0500 makes the runtime refuse to deploy, upgrade or
# finalize v0, v1 and v2 programs, so anything that ships must be v3.
set -euo pipefail

SO="${1:?usage: sbpf-version.sh <program.so> [--require-v3]}"
REQUIRE="${2:-}"

[ -f "$SO" ] || { echo "::error::$SO not found" >&2; exit 1; }

# An ELF64 header is 64 bytes. od zero-pads a short read, so a truncated file
# could otherwise decode to a plausible e_flags value.
size="$(wc -c < "$SO" | tr -d ' ')"
if [ "$size" -lt 64 ]; then
  echo "::error::$SO is ${size} bytes, shorter than an ELF64 header" >&2
  exit 1
fi

# 64-bit little-endian ELF: magic 7f 45 4c 46, EI_CLASS 2, EI_DATA 1.
ident="$(od -An -tx1 -N6 "$SO" | tr -d ' \n')"
if [ "$ident" != "7f454c460201" ]; then
  echo "::error::$SO is not a 64-bit little-endian ELF" >&2
  exit 1
fi

# e_flags is the 4-byte field at offset 0x30 of the ELF64 header.
version="$(od -An -tu4 -j48 -N4 "$SO" | tr -d ' \n')"

if [ "$REQUIRE" = "--require-v3" ] && [ "$version" != "3" ]; then
  echo "::error title=Not SBPFv3::$(basename "$SO") is SBPFv${version}. Since SIMD-0500 the runtime rejects deploys and upgrades of v0, v1 and v2 programs. Build with cargo-build-sbf 4.3+ (or pass --arch v3), or pin SOLANA_VERIFY_BUILD_VERSION to 4.3.2 or later." >&2
  exit 1
fi

echo "$version"

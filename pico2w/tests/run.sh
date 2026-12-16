#!/bin/sh
# Host tests for the firmware. Builds with the computer's own C compiler
# (cc), not the Arm one, and needs Node.js 23.6 or later for the vectors.
#
#   tests/run.sh          from the pico2w folder
set -eu

here=$(cd "$(dirname "$0")" && pwd)
out="$here/../build-tests"
mkdir -p "$out"

node "$here/gen_vectors.ts" > "$out/vectors.txt"
cc -std=c11 -Wall -Wextra -Werror -O1 -g -fsanitize=address,undefined \
    -I"$here/../src" "$here/../src/printer.c" "$here/test_printer.c" -o "$out/test_printer"
"$out/test_printer" "$out/vectors.txt"

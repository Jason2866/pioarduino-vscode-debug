#!/bin/sh
# Compares <work>/up and <work>/ours: same output bytes and the same success or failure.
set -eu
work=$1
n=0; d=0
for f in "$work"/up/*.out; do
    b=$(basename "$f" .out); n=$((n + 1))
    if ! cmp -s "$f" "$work/ours/$b.out" || [ "$(head -1 "$work/up/$b.err")" != "$(head -1 "$work/ours/$b.err")" ]; then
        d=$((d + 1)); echo "DIFF $b"
    fi
done
echo "cases=$n differing=$d"
[ "$d" -eq 0 ]

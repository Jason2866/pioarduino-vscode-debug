#!/bin/sh
# Copies components/esp_riscv_trace from ESP-IDF master into the test project.
# OpenOCD v0.12.0-esp32-20261216 needs the trace descriptor ABI 2, which only
# ESP-IDF master has (ESP-IDF 6.2.0 has ABI 1). A project component overrides
# the framework's copy. Do a clean build afterwards (rm -rf .pio/build).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git clone -q --depth 1 --filter=blob:none --sparse https://github.com/espressif/esp-idf.git "$tmp/idf"
git -C "$tmp/idf" sparse-checkout set components/esp_riscv_trace
mkdir -p "$here/c6trace/components"
rm -rf "$here/c6trace/components/esp_riscv_trace"
cp -R "$tmp/idf/components/esp_riscv_trace" "$here/c6trace/components/"
rm -rf "$here/c6trace/components/esp_riscv_trace/test_apps"
echo "esp_riscv_trace from ESP-IDF master $(git -C "$tmp/idf" log -1 --format=%h): $(grep -o 'ABI_VERSION *[0-9]*' "$here/c6trace/components/esp_riscv_trace/private_include/esp_riscv_trace_ocd.h")"

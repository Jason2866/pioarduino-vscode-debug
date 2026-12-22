# CLAUDE.md

Notes for AI agents and maintainers working on this repository.

## What this is

`pioarduino-vscode-debug` is the VS Code debug extension for PlatformIO/pioarduino, published to npm as `pioarduino-vscode-debug`.

- **Debug adapter:** [src/backend/](src/backend/) is a DAP server. It spawns `platformio debug --interface gdb --interpreter=mi2` in the project folder, runs `source .pioinit`, and speaks GDB/MI ([src/backend/mi2/](src/backend/mi2/)). PlatformIO starts OpenOCD behind GDB through a pipe, so there is no telnet or Tcl port.
- **Extension frontend:** [src/frontend/](src/frontend/) holds views, the Trace sidebar and the Trace Inspector webview.
- **ESP32 RISC-V trace:** [src/trace/](src/trace/) is a TypeScript port of Espressif's `esp-riscv-trace` **v0.4.0** (Apache-2.0). It reads `.esptrace` captures and trace-enabled core dumps, then decodes, analyses and exports them. The user guide is [ESP32_RISCV_TRACE_GUIDE.md](ESP32_RISCV_TRACE_GUIDE.md).

## Commands

| Task | Command |
|---|---|
| Install | `npm install` |
| Build `dist/` (webpack) | `npm run build` |
| Unit tests | `npm test` |
| Coverage | `npm run test:coverage` |
| Type-check | `npx tsc --noEmit -p .` |
| One test file | `npx jest __tests__/backend/session-lifecycle.test.ts` |

## Do

- **Keep the trace decoder in byte parity with upstream `esp-riscv-trace` v0.4.0.** The golden files in [__tests__/fixtures/trace/golden/](__tests__/fixtures/trace/golden/) are upstream's CLI output.
- **When porting a newer upstream release:**
  1. Port the change.
  2. Regenerate the goldens with that release's CLI.
  3. Bump `EXPORTER_VERSION` in [src/trace/exporters/profile.ts](src/trace/exporters/profile.ts).
  4. Run the golden tests with a real `addr2line`.
  5. Update [UPSTREAM_DECODER_FINDINGS.md](UPSTREAM_DECODER_FINDINGS.md).
- **Add a regression test with every fix.** Check that it fails without the fix.
- **Send OpenOCD trace commands through `runTraceMonitorCommand`** in [src/backend/adapter.ts](src/backend/adapter.ts). GDB sends monitor commands only while the target is halted, so that function halts a running target and resumes it afterwards. It also retries a stream stop that OpenOCD refuses while a core waits in the bank switch interrupt. Its halts and resumes are not reported to the client.
- **Expect stale thread IDs.** While the target runs, `threads` returns an empty list, so a client keeps the IDs from the last stop. FreeRTOS tasks end, for example `main` after `app_main` returns, so a request can name a thread GDB no longer knows. Pause and continue already fall back to all threads.
- **Release only by pushing a tag** that matches `package.json`, such as `1.3.2` or `v1.3.2`. The publish workflow runs only for such tags and checks that the tag matches the version. Bump the version and turn the CHANGELOG `[Unreleased]` heading into the new version in the same change.
- **Keep `package.json` formatting.** `npm install` and `npm version` reflow short arrays; restore them so the diff only shows real changes.
- **Write user-facing docs in plain, complete sentences.** Update the guide and CHANGELOG when behaviour changes.

## Don't

- **Don't change decoder behaviour that matches upstream**, even if it looks wrong. Record it in [UPSTREAM_DECODER_FINDINGS.md](UPSTREAM_DECODER_FINDINGS.md) and wait for upstream; otherwise the goldens and the parity runs stop matching.
- **Don't publish, tag or push to `main` unless the user asks.** An npm version number can never be reused, even after an unpublish. npm can hold a new version as "staged" until a maintainer approves it on npmjs.com.
- **Don't raise `@types/vscode` above `engines.vscode`** (currently 1.82). Newer types allow APIs that older VS Code lacks.
- **Don't move to TypeScript 7 or ts-loader 10** until `ts-jest` supports TypeScript 7.
- **Don't send `exec-interrupt` to a halted target.** OpenOCD keeps the request and stops the target with a stray SIGINT the next time it runs.
- **Don't use Jest fake timers for adapter code.** It imports `setTimeout` from `timers`, which fake timers don't replace; wait in real time instead, as [__tests__/backend/session-lifecycle.test.ts](__tests__/backend/session-lifecycle.test.ts) does.
- **Don't commit machine-specific paths or serial ports.** The hardware test files take them from arguments or the environment.
- **Don't name a script `*.test.ts` unless `npm test` should run it.** Jest matches `**/*.test.ts` anywhere in the repo; the hardware parity runner is `*.parity.ts` for that reason.

## Layout

- [src/backend/adapter.ts](src/backend/adapter.ts): DAP requests, stop and run events, custom requests (`trace-probe`, `trace-status`, `trace-start`, `trace-stop`, `trace-dump`, memory, disassembly).
- [src/backend/mi2/mi2.ts](src/backend/mi2/mi2.ts): the GDB process, MI parsing, `stop()`/`detach()`, `killProcessTree`.
- [src/frontend/trace.ts](src/frontend/trace.ts): trace commands, capture state, settings (`platformio-debug.trace.*`).
- [src/trace/](src/trace/): `containers/` (file formats), `decoder/` (packet framing, PC reconstruction), `analysis/` (stats, history, profile, fault origin), `exporters/`, `elf/` (ELF, ROM ELF layering, `addr2line`), `commands.ts` (CLI-equivalent commands), `pioToolchain.ts` (finds the toolchain and ROM ELFs).
- [__mocks__/vscode.ts](__mocks__/vscode.ts): the VS Code API mock for tests.
- [hw-test/](hw-test/): hardware test firmware (`c6trace/` for ESP32-C6 with trace, `debug/` for the debugger without trace on ESP32-S3 and ESP32-S31), DAP driver and parity scripts. Not part of `npm test` and not in the npm package.

## Testing without hardware

1. **Unit and integration tests:** `npm test`. They need no board, OpenOCD or GDB, except as noted in step 2.
2. **Golden parity tests:** in [__tests__/trace/commands.test.ts](__tests__/trace/commands.test.ts), these compare our CLI-equivalent output with upstream's goldens byte for byte. The output includes `file:line`, so they need PlatformIO's `riscv32-esp-elf-addr2line`. They find it under `~/.platformio/packages` or `$PLATFORMIO_CORE_DIR/packages`, and are skipped when it is missing. Install the toolchain once, for example by building any ESP32-C6 project, to run them.
3. **Fixtures:** [__tests__/fixtures/trace/](__tests__/fixtures/trace/) holds upstream's captures and ELFs for C5, C6 and S31: loop and stream captures, a panic, a reset and core dumps.
4. **Wider parity against upstream:** to compare all commands and options, install upstream in a virtual environment outside the repo:

   ```sh
   python3 -m venv /tmp/ert && /tmp/ert/bin/pip install "git+https://github.com/espressif/esp-riscv-trace@v0.4.0"
   ```

   Then follow the parity steps under *Testing with real hardware*, with the fixture captures and ELFs as input.

## Testing with real hardware

This was done on 2026-12-19 with an ESP32-C6 (rev v0.1) on its built-in USB-Serial-JTAG. It covered launch, breakpoints, stepping, pause, restart, stop and relaunch, then loop, dump, timed, stream and panic captures. The 13 captures from the board matched upstream byte for byte in all 156 command runs.

The same day, the debugger checks ran on an ESP32-S3 (rev v0.1, dual-core Xtensa) with the same OpenOCD and ESP-IDF 6.2: 28 checks in the default run and 32 in the debug scenario, all passing. Trace capture exists only on RISC-V, so the S3 run has no trace part.

On 2026-12-22, the same checks ran on an ESP32-S31 Korvo-1 (rev v0.0, dual-core RISC-V) with [hw-test/debug/](hw-test/debug/), OpenOCD 20261216 and ESP-IDF 6.2: 28 checks in the default run and 32 in the debug scenario, all passing. That firmware has no trace component, so the run has no trace part.

### Requirements

- **Board:** a RISC-V ESP32 with trace support. The steps below use an ESP32-C6 on USB. For the debugger alone, any ESP32 works; [hw-test/debug/](hw-test/debug/) is the project for an ESP32-S3 (environment `s3`) and an ESP32-S31 Korvo-1 (environment `esp32s31korvo1`).
- **OpenOCD:** `openocd-esp32` **v0.12.0-esp32-20261216** or newer, the first release with `esp riscv_trace`.
- **Firmware:** ESP-IDF with the `esp_riscv_trace` component and trace descriptor **ABI 2**. Only ESP-IDF `master` (2026-12-14 or later) has ABI 2. ESP-IDF 6.2.0 has ABI 1, which this OpenOCD refuses with *"has ABI 1, OpenOCD supports ABI 2. The application needs a newer ESP-IDF."*
- **Platform:** [hw-test/c6trace/platformio.ini](hw-test/c6trace/platformio.ini) uses `https://github.com/Jason2866/platform-espressif32.git#IDF62`, which brings ESP-IDF 6.2.0, the GCC 16.1 RISC-V toolchain, OpenOCD 20261216 and the ROM ELFs.
- **sdkconfig:** `CONFIG_ESP_RISCV_TRACE_ENABLE=y`, `CONFIG_ESP_RISCV_TRACE_OPENOCD=y` and autostart off (already in [hw-test/c6trace/sdkconfig.defaults](hw-test/c6trace/sdkconfig.defaults)).

### Steps

1. **Back up the board's flash first;** the test firmware replaces it.

   ```sh
   ~/.platformio/penv/bin/python -m esptool --port <port> read-flash 0 ALL backup.bin
   ```

   To restore it later: `esptool --port <port> write-flash 0 backup.bin`.
2. **Use a separate PlatformIO folder** if you don't want to change `~/.platformio`. Export it for every later step:

   ```sh
   export PLATFORMIO_CORE_DIR=/tmp/pio-hw PATH=$HOME/.platformio/penv/bin:$PATH
   ```

3. **Fetch the ABI 2 trace component, then do a clean build.** The script copies `components/esp_riscv_trace` from ESP-IDF master into the project, where it overrides the framework's copy.

   ```sh
   hw-test/fetch_trace_component.sh
   rm -rf hw-test/c6trace/.pio/build
   (cd hw-test/c6trace && pio run -e c6)
   ```

   PlatformIO doesn't notice a newly added `components/` folder in an incremental build; that is why the clean build is needed.
4. **Build the adapter:** `npm run build`.
5. **Run the DAP driver.** It launches the adapter twice and drives it like VS Code. Launch flashes the firmware through OpenOCD.

   ```sh
   node hw-test/dap_driver.js dist/adapter.js hw-test/c6trace /tmp/hw-run
   SCENARIO=stream node hw-test/dap_driver.js dist/adapter.js hw-test/c6trace /tmp/hw-run-stream
   SCENARIO=debug node hw-test/dap_driver.js dist/adapter.js hw-test/c6trace /tmp/hw-run-debug
   ```

   - The first command runs 44 checks: debugging, then loop, dump, timed, stream and panic captures.
   - The second runs the stream stop scenarios and a panic during a loop capture.
   - The third runs 32 debugger checks: source-line, conditional and hit-count breakpoints, a watchpoint, step into and out, scopes, setting a variable, memory read and write, registers, and disassembly by name and by address.
   - Each session's DAP and OpenOCD log is in `<out dir>/dap-<tag>.log`.
   - **For the debugger without trace**, build [hw-test/debug/](hw-test/debug/) instead (no trace component needed) and pass its environment: `s3` for an ESP32-S3, `esp32s31korvo1` for an ESP32-S31 Korvo-1.

     ```sh
     (cd hw-test/debug && pio run -e s3)
     HW_ENV=s3 node hw-test/dap_driver.js dist/adapter.js hw-test/debug /tmp/hw-run-s3
     HW_ENV=s3 SCENARIO=debug node hw-test/dap_driver.js dist/adapter.js hw-test/debug /tmp/hw-run-s3-debug
     ```

     The driver reads the architecture from the ELF and picks the toolchain, register names (`pc`, `a1`, `a0` on Xtensa) and return instructions to match; `HW_TOOLCHAIN` overrides the toolchain folder. It runs the trace checks only when the build's `config/sdkconfig.h` enables `CONFIG_ESP_RISCV_TRACE_ENABLE`; otherwise session B only checks the immediate relaunch. `SCENARIO=stream` needs such a build.
   - **Flash size per chip:** ESP-IDF adds `sdkconfig.defaults.<target>` to `sdkconfig.defaults`, so [hw-test/debug/](hw-test/debug/) sets 4 MB for the S3 and 16 MB for the S31 there. The S31 Korvo-1 board definition is in `hw-test/debug/boards/`, because the platform doesn't have it.
6. **Compare the captures with upstream.** This uses the upstream virtual environment from *Testing without hardware*.

   ```sh
   W=/tmp/hw-parity; mkdir -p $W/elf; cp hw-test/c6trace/.pio/build/c6/firmware.elf $W/elf/c6trace.elf
   /tmp/ert/bin/python -I hw-test/parity/dump_dwarf.py $W/elf $W
   python3 -I hw-test/parity/make_cases.py $W $W/elf/c6trace.elf $PLATFORMIO_CORE_DIR/packages/tool-esp-rom-elfs/esp32c6_rev0_rom.elf /tmp/hw-run/*.esptrace /tmp/hw-run-stream/*.esptrace
   python3 -I hw-test/parity/run_upstream.py $W /tmp/ert/bin/esp-riscv-trace
   PARITY_DIR=$W npx jest --testMatch '**' --runTestsByPath hw-test/parity/run-ours.parity.ts
   hw-test/parity/compare.sh $W
   ```

   - **Source lines:** our side takes them from upstream's own DWARF index (`dump_dwarf.py`) instead of `addr2line`, so the comparison checks decoding and analysis only. The golden tests cover the real `addr2line` path.
   - **Run time:** upstream is Python and takes several minutes for large stream captures.
   - **ROM ELF:** pick the one matching the chip revision printed by `esp riscv_trace info`.

### What to expect on hardware

- **Debug stubs:** the firmware publishes its trace descriptor after it boots. A trace command at the reset vector fails with *"Debug stubs table not found"*, so run to `app_main` first.
- **Stream stops:** the firmware busy-waits in its bank switch interrupt (`esp_riscv_trace_ocd_switch_bank`) until OpenOCD drains a bank. At a high trace rate a halt almost always lands there, and OpenOCD refuses the stop until the target runs again. The adapter retries; in testing one retry was always enough.
- **Throughput:** with the test workload, stream captures grew by about 37 banks of 4 KiB per second, about 150 KB/s over USB-Serial-JTAG. OpenOCD's manual gives about 110 KiB/s as the USB-JTAG limit and recommends a 100 Hz FreeRTOS tick; the test firmware uses 100 Hz.
- **OpenOCD ending a capture:** OpenOCD ends a capture by itself on `-duration`, a panic or a reset. A later `stop` then reports *"Nothing to stop"*, which the frontend treats as already ended.
- **Panic:** with `CONFIG_ESP_DEBUG_OCDAWARE` the panic handler halts in `panic_abort`; `stop` then writes the capture up to the fault. The test firmware panics when `g_trigger_panic` is set to 1 from the debugger.
- **Disassembly shows `.word`:** the platform loads the chip's ROM ELF into GDB. The C6, H2 and P4 ROM ELFs place `.eh_frame` and `.eh_frame_hdr` as loaded sections at the start of the app's flash code (`0x42000000` on C6 and H2, `0x40000000` on P4). GDB then disassembles app code there as `.word`. The platform loads a copy without those sections, kept in `<core dir>/.cache/esp-rom-elfs/` ([platform-espressif32#261](https://github.com/Jason2866/platform-espressif32/pull/261), in `IDF62`). With an older platform, the debug scenario's `disassemble leaf_mix` check fails.
- **First session after flashing a different app:** GDB reads the flash layout when it connects. The platform reconnects GDB after flashing ([platform-espressif32#262](https://github.com/Jason2866/platform-espressif32/pull/262), in `IDF62`). With an older platform, breakpoints in flash code may not trigger in that session when the board held no app or a different one; the debug scenario then fails about 10 checks.
- **Hit counts:** a positive hit count `X` becomes GDB's `-t -i X`: the breakpoint ignores X hits, stops once on hit X+1 and is then deleted. A count of `0` adds neither flag, so it is a normal breakpoint. `>X` becomes `-i X`: it ignores X hits and then stops on every hit.
- **Static functions:** disassembly by function name needs the file for `static` functions, as the extension sends it from `load-function-symbols`.
- **Noise in the log:** OpenOCD logs *"Not running when halt was requested, stopping GDB"* while GDB switches FreeRTOS threads.
- **`esp_symbols table size (54) is bigger than expected (16)`:** seen once on the S3, in the first session after flashing. OpenOCD read FreeRTOS's debug table from RAM that still held the previous firmware's data, before startup had set it up. The real table has 16 entries; OpenOCD recovers by itself and the thread list is correct.
- **Console:** the C6 test firmware prints on UART0 and, as a second console, on USB-Serial-JTAG. Its output doesn't reach the debug adapter, because OpenOCD owns the JTAG side of that USB port.

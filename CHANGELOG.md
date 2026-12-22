# Changelog

All notable changes to this project will be documented in this file.

---

## [1.3.5] - 2026-12-22

### Changed

- **The adapter recognises the end of GDB's init script from pioarduino core as well.** pioarduino core now ends `.pioinit` with *"pioarduino: Initialization completed"* instead of *"PlatformIO: Initialization completed"*. The adapter accepts both, so it works with older and newer cores. Install this version before a core with the new message; older versions of the extension don't recognise it.
- **The output channels are now called "pioarduino Debug Diagnostics" and "pioarduino Debug Trace".** They were called "PlatformIO Debug Diagnostics" and "PlatformIO Debug Trace". Select them by the new name in the Output panel.

### Fixed

- **No more deprecation warning for `set target-async` at startup.** The adapter now enables async mode with `mi-async`, the name GDB has used since 7.8, and sends the old `target-async` only when GDB rejects `mi-async`. Older GDB versions keep working.

### Testing

- **The hardware test project for the debugger is now `hw-test/debug`** instead of `hw-test/s3debug`. It builds for the ESP32-S3 (environment `s3`) and the ESP32-S31 Korvo-1 (environment `esp32s31korvo1`). Each chip gets its own flash size from `sdkconfig.defaults.esp32s3` and `sdkconfig.defaults.esp32s31`.
- **The DAP driver runs the trace checks only on builds with trace enabled.** It reads `CONFIG_ESP_RISCV_TRACE_ENABLE` from the build's `sdkconfig.h`, so a RISC-V chip without trace, such as the S31 build of `hw-test/debug`, passes the debugger checks.

### Platform

- **The known issues listed for 1.3.3 are fixed in the platform.** Both fixes are in the `IDF62` branch of `platform-espressif32` (`platform = https://github.com/Jason2866/platform-espressif32.git#IDF62`); no extension update is needed.
  - **Breakpoints in the first session after flashing a different app** now work: GDB reconnects after PlatformIO flashes the app, so it sees the new app's flash layout ([platform-espressif32#262](https://github.com/Jason2866/platform-espressif32/pull/262)).
  - **Disassembly on ESP32-C6, ESP32-H2 and ESP32-P4** shows instructions instead of `.word`: GDB loads a copy of the ROM ELF without the sections that overlapped the app's flash code. The same change loads ROM symbols for the ESP32-S31 and ESP32-C61 ([platform-espressif32#261](https://github.com/Jason2866/platform-espressif32/pull/261)).

---

## [1.3.4] - 2026-12-19

### Fixed

- **A failed debugger start no longer leaves the session hanging.** When GDB stopped at an error in PlatformIO's init script and exited, the launch request was never answered and VS Code kept waiting. The launch now fails with GDB's message, such as *"GDB exited during startup (exit code 1): .pioinit:29: Error in sourced command file: …"*.

### Testing

- **Continuous integration:** the type-check, unit tests and build now run on Ubuntu, Windows and macOS for every pull request and every push to `main`.

---

## [1.3.3] - 2026-12-19

### Testing

- **More chips tested with OpenOCD v0.12.0-esp32-20261216 and ESP-IDF 6.2:** debugging passed all hardware checks on an ESP32-S3 (dual-core Xtensa) and an ESP32-S31 (dual-core RISC-V). On the S31, trace capture on both cores also passed, and its 13 captures decoded exactly like upstream `esp-riscv-trace` v0.4.0.
- **Hardware test tools:** the DAP test driver gained a debugger scenario (source, conditional and hit-count breakpoints, a watchpoint, step into, variables, memory, registers and disassembly), runs on Xtensa chips, and exits with status 1 when a check fails. A test project for the ESP32-S3 was added. None of this is in the extension package.

### Known issues

- **Breakpoints in the first session after flashing a different app:** if the board held no app, or a different one, when the session started, breakpoints in flash code may not trigger in that session. GDB reads the flash layout when it connects, before PlatformIO flashes the new app. Start the session again, or upload the app before debugging.
- **Disassembly shows `.word` on ESP32-C6, ESP32-H2 and ESP32-P4:** the chip's ROM ELF overlaps the start of the app's flash code. A platform update fixes this ([platform-espressif32#261](https://github.com/Jason2866/platform-espressif32/pull/261)); the same update loads ROM symbols for the ESP32-S31 and ESP32-C61.

---

## [1.3.2] - 2026-12-19

### Fixed

- **Trace capture with a running target:** start, stop and dump work while the target runs. GDB only sends OpenOCD commands while the target is halted, so the adapter halts it for the command and resumes it afterwards, without showing a stop.
- **Stopping a stream capture:** a stream stop no longer fails when the target halted inside the firmware's bank switch interrupt. The adapter runs the target briefly and tries again.
- **Trace command errors** show GDB's own message when OpenOCD printed none, such as "Cannot execute this command while the target is running."
- **Function breakpoints** can be removed again. Removing the last one left the request unanswered and the breakpoint active.
- **Pause and continue** no longer fail with "Invalid thread id" after the FreeRTOS task they name has ended, such as `main` after `app_main` returns.
- **Session start:** the halt while PlatformIO initializes is no longer reported as an exception, and the start stop names a thread that exists, so the call stack shows at once.

### Documentation

- Live capture needs firmware with the `esp_riscv_trace` component from ESP-IDF `master`; ESP-IDF 6.2.0 is refused by OpenOCD 20261216.

---

## [1.3.1] - 2026-12-19

### Fixed

- **Trace: Probe OpenOCD Trace Support** no longer reports failure on a working setup. It now asks OpenOCD for help on `esp riscv_trace` and checks the listed subcommands.
- **Trace: Stop Capture** no longer gets stuck when OpenOCD has already ended the capture (after `captureTimeoutMs`, a panic or a target reset). The recording state is cleared and the written file is offered for opening.
- Failed trace commands now show OpenOCD's own error message instead of only "Trace command failed".
- Large stream captures no longer freeze the editor. Analysis runs in chunks behind a progress notification with **Cancel**.
- History JSON (`Trace: Show History` with `historyJson`) writes `null` for an unknown file and line, matching `esp-riscv-trace`.
- The ROM ELF lookup no longer picks another chip's ROM file whose name starts with the same chip name (for example `esp32c61` for `esp32c6`).

### Added

- Setting `platformio-debug.trace.maxStreamBytes` (default 256 KB per core): stream captures above it decode only their newest banks, so the trace still ends at the stop or fault. The inspector shows how many earlier banks were skipped. `0` decodes the whole capture.

## [1.3.0] - 2026-12-19

### Added

- **ESP32 RISC-V hardware trace** for ESP32-C5, C6, C61, H2, H21, H4, P4 and S31. It records the instructions the CPU ran, so you can see how the firmware reached a crash or panic.
  - Decodes `.esptrace` captures and core dumps in the extension itself, with no Python tools needed. Output matches Espressif's `esp-riscv-trace` 0.4.0.
  - Live capture through OpenOCD (`esp riscv_trace`) in loop mode, which keeps the latest trace in the buffer, or stream mode, which writes the trace to a file while the target runs. Needs `openocd-esp32` v0.12.0-esp32-20261216 or newer (`tool-openocd-esp32` 2.1200.20261216).
  - New **Trace** sidebar: capture controls, the loaded capture, per-core diagnostics, the fault, and a call history tree.
  - New **Trace Inspector** panel with Overview, Instructions, Fault Origin, History, Stats and Profile tabs. Includes source links, readable RISC-V disassembly, trap cause names, a "last N instructions before the fault" view, sortable function and basic-block stats, and a zoomable flame graph.
  - Commands to decode a capture and to show stats, call history, profiles (folded stacks or speedscope) and the fault origin.
  - Finds the ELF, ROM ELF, toolchain and chip from the PlatformIO project, with a fallback to ESP-IDF builds.
  - New `platformio-debug.trace.*` settings, including capture mode, duration, core mask and poll interval.
  - See [ESP32_RISCV_TRACE_GUIDE.md](ESP32_RISCV_TRACE_GUIDE.md) for setup and usage.

### Changed

- Updated dependencies: `pioarduino-node-helpers` 12.8.0, TypeScript 6, webpack 5.114 and webpack-cli 7, Jest 30.5, `js-yaml` 5.

---

## [1.2.1] - 2026-11-28

### Added

- Register views now show bit-field details for additional RISC-V status, trap, interrupt, vector, and floating-point registers, making their individual values easier to inspect. Existing register fields continue to display as before.

---

## [1.2.0] - 2026-05-01

### Added and refactored

- Enhanced peripheral viewer with SVD file support
- Improved memory editor with data visualization
- Big integer support
- RTOS thread awareness
- Better error messages and diagnostics

---

## [1.1.4] - 2026-04-12

### Changed
- Replaced `xml2js` with `fast-xml-parser` — smaller, zero dependencies, faster SVD parsing

### Fixed
- Guard against missing `addressBlock` and `registers` in SVD peripheral definitions
- Removed redundant `toLowerCase()` call on enum values (already handled by `parseBigInt`)

---

## [1.1.3] - 2026-04-06

### Added
- Detect and handle watchpoint/data-breakpoint stop events, emitting dedicated stop notifications

### Fixed
- More reliable stack-frame identification and reset of frame mappings when execution resumes
- Safer variable and scope resolution for local and static variables, with graceful handling when context is missing
- Register reads scoped to the active thread in multi-threaded sessions
- Signals better mapped to pause reasons; numeric parsing hardened for base-10

---

## [1.1.2] - 2026-03-22

### Changed
- **Deprecated API**: Replaced `substr()` with `substring()` for forward compatibility
- **Type Consistency**: All `resetValue` fields now use `bigint` (PeripheralNode, ClusterNode, RegisterNode)

### Fixed

- **BigInt precision loss**: Fixed precision loss for peripheral fields >53 bits
  - `extractBitsBigInt()` now returns `bigint` instead of `number`
  - `updateBits()` now accepts `bigint` for full precision
  - Enumeration values stored as `bigint`
  - All `resetValue` fields now use `bigint` for consistency
- **Input cancellation**: Handle undefined input from `showInputBox()` gracefully
- **Null safety**: Added null-safe fallback for `match()` in `binaryFormat()`

#### Modified Files
- `src/frontend/peripheral.ts`:
  - Added undefined input handling in `performUpdate()`
  - Changed `updateBits()` to accept `bigint` for precision
  - Changed `extractBits()` to return `bigint`
  - Updated enumeration map to store `bigint` values
  - Replaced deprecated `substr()` with `substring()`
  - Changed all `resetValue` fields to `bigint` for type consistency
- `src/utils.ts`:
  - Changed `extractBitsBigInt()` to return `bigint` (no Number conversion)
  - Added null-safe fallback for `match()` in `binaryFormat()`

#### New Files

- `__tests__/frontend/device-defaults.test.ts` - Device defaults inheritance tests
- `CODE_REVIEW_FIX.md` - Simplified logic documentation
- `NULL_HANDLING_FIX.md` - Null handling fix documentation
- `ORDERING_FIX.md` - Breakpoint ordering fix documentation
- `BIGINT_PRECISION_FIX.md` - BigInt precision fix documentation
- `ALL_FIXES_COMPLETE.md` - Complete summary of all fixes

---

## [1.1.1] - 2026-03-13

### Fixed
- Avoid crash when optional `<peripheral>` is missing in svd. [issue](https://github.com/platformio/platform-raspberrypi/issues/21)

---

## [1.1.0] - 2026-03-11

### Added
- **MI3/MI4 Protocol Support**: Full compatibility with GDB 9.0+ (MI3) and GDB 12.0+ (MI4)
- **Enhanced Breakpoint Parsing**: Robust handling of multi-location breakpoints (template functions, inline code)
- **MI Async Mode**: Added `gdb-set mi-async on` for better async behavior with modern GDB
- **Comprehensive Test Suite**: 20 new tests for breakpoint parsing across all MI versions
- **Documentation**: 
  - `MI_UPGRADE.md` - Detailed upgrade documentation
  - `README.md` - Complete project documentation
  - `CHANGELOG.md` - Version history

- **Breakpoint Number Extraction**: Now handles both single and multi-location breakpoint formats
- **Error Handling**: Added NaN check for breakpoint number parsing
- **Package Version**: Bumped to 1.1.0
- **Package Description**: Updated to reflect MI3/MI4 support

### Fixed
- Multi-location breakpoint parsing for template functions
- Compatibility with GDB 12.0+ default MI4 mode
- Breakpoint script field handling (MI4 list format)
- **Function breakpoint handling**: Fixed incorrect array access in `setFunctionBreakPointsRequest`
- **Null handling**: Proper filtering of failed breakpoint results
- **Breakpoint ordering**: Preserve 1:1 correspondence with DAP specification (unverified placeholders for failed breakpoints)

### Technical Details

#### Modified Files
- `src/backend/mi2/mi2.ts`:
  - Enhanced `addBreakPoint()` method with MI3/MI4 support
  - Added `mi-async` initialization command
  - Improved error handling for invalid breakpoint numbers
- `src/backend/adapter.ts`:
  - Fixed `setFunctionBreakPointsRequest` to properly handle breakpoint objects
  - Corrected null handling and object property access
  - Preserve 1:1 breakpoint ordering with DAP specification

#### New Files
- `__tests__/mi2/breakpoint-parsing.test.ts` - Comprehensive breakpoint parsing tests
- `__tests__/backend/breakpoint-error-handling.test.ts` - Null handling and error tests
- `MI_UPGRADE.md` - MI3/MI4 upgrade documentation
- `README.md` - Project documentation
- `CHANGELOG.md` - This file

### Compatibility

#### Supported GDB Versions
- GDB 7.x - 8.x (MI2) ✅
- GDB 9.x - 11.x (MI3) ✅
- GDB 12.x+ (MI4) ✅

#### Supported OpenOCD Versions
- OpenOCD 0.10.0+ ✅
- OpenOCD 0.12.0+ ✅ (Recommended)

### Migration Guide

No breaking changes. The extension automatically detects and adapts to the MI version used by your GDB instance.

#### For Users
- Update GDB to version 12.0+ for best results (optional)
- No configuration changes required
- Existing launch configurations continue to work

#### For Developers
- Review `MI_UPGRADE.md` for implementation details
- Run `npm test` to verify compatibility
- Check `__tests__/mi2/breakpoint-parsing.test.ts` for examples

### Testing

All tests passing:
- 20 breakpoint parsing tests (MI2/MI3/MI4)
- 18 error handling, null safety, and ordering tests
- 9 BigInt precision tests (updated for bigint return values)
- 86 existing tests (workflow, parseBigInt, etc.)
- Total: 133 tests, 100% pass rate

```bash
npm test
# Test Suites: 5 passed, 5 total
# Tests:       133 passed, 133 total
```

### Known Issues

None at this time.

### Deprecations

None. MI2 support is maintained for backward compatibility.

---

## [1.0.0] - Previous Release

### Added
- Initial release
- GDB MI2 protocol support
- Basic debugging features:
  - Breakpoint management
  - Variable inspection
  - Memory viewer
  - Register viewer
  - Disassembly view
  - Peripheral viewer
  - Call stack navigation
  - Step debugging
- VSCode integration
- PlatformIO/Arduino support
- OpenOCD integration

### Supported Platforms
- Arduino (AVR, ARM)
- ESP32 / ESP8266
- STM32 (all series)
- ARM Cortex-M microcontrollers

---

## Future Roadmap

### Planned for 1.2.0
- [ ] Enhanced peripheral viewer with SVD file support
- [ ] Improved memory editor with data visualization
- [ ] RTOS thread awareness
- [ ] Better error messages and diagnostics

### Planned for 2.0.0
- [ ] DAP (Debug Adapter Protocol) native support
- [ ] Python GDB scripting integration
- [ ] Advanced breakpoint types (watchpoints, tracepoints)
- [ ] Performance profiling integration

---

## Contributing

See [README.md](README.md) for contribution guidelines.

## License

See [LICENSE](LICENSE) file for details.

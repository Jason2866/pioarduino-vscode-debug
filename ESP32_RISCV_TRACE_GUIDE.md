# ESP32 RISC-V Hardware Trace User Guide

`pioarduino-vscode-debug` includes built-in, native TypeScript support for inspecting, decoding, and analyzing **ESP32 RISC-V hardware execution traces**—without requiring Python at runtime.

---

## 1. What It Does

You can load either:
- **`.esptrace` capture files** (produced by OpenOCD or exported from a device)
- **ESP core-dump ELF files** containing an `ESP_RISCV_TRACE` note

From a capture, the extension reconstructs the executed RISC-V instruction stream (PT1.0 and ET2.0 formats) and provides:
- **Interactive Trace Inspector (Webview)** with disassembled RISC-V instructions, filtering, *Jump to Fault*, call history, function hotspots, flame/profile data, and fault-origin analysis
- **ESP32 Trace Sidebar View** in the Run & Debug panel for quick navigation
- **Clickable `file:line` Source Links** across the TreeView, Webview, and decoded text documents
- **Exports** to plain text, JSON, Folded stacks, and **Speedscope JSON** (`.speedscope.json`)
- **Live Capture Controls** over an active `platformio-debug` session (when supported by your OpenOCD build)

---

## 2. Supported Chips & Prerequisites

### Supported Chips
- `esp32c5`
- `esp32c6`
- `esp32c61`
- `esp32h2`
- `esp32h21`
- `esp32h4`
- `esp32p4`
- `esp32s31`

*(Xtensa targets do not have this trace decoder.)*

### Requirements
- **Firmware ELF** built with debug symbols (`-g`) and `CONFIG_ESP_RISCV_TRACE_ENABLE` enabled in `sdkconfig` for trace-enabled firmware / core dumps.
- **RISC-V Toolchain** (`riscv32-esp-elf-addr2line` and/or `riscv32-esp-elf-gdb`) for resolving program counters to `file:line` source locations. These are auto-detected from your PlatformIO/pioarduino packages directory.
- **Live Capture (optional):** Requires firmware built with `CONFIG_ESP_RISCV_TRACE_OPENOCD` enabled and `CONFIG_ESP_RISCV_TRACE_AUTOSTART` disabled, plus `openocd-esp32` **v0.12.0-esp32-20261216 or newer** (the first release with `esp riscv_trace`). pioarduino ships it as `tool-openocd-esp32` 2.1200.20261216, currently on the `develop` branch of the platform:

  ```ini
  [env:esp32c6]
  platform = https://github.com/pioarduino/platform-espressif32.git#develop
  ```

  With an older OpenOCD you can still decode existing `.esptrace` files and trace-enabled core-dump ELFs.

- **Firmware for live capture must come from ESP-IDF `master`** (2026-12-14 or later). OpenOCD 20261216 expects version 2 of the firmware's trace control block (descriptor ABI 2), which arrived with stream capture. ESP-IDF `release/v6.2` and the 6.2.0 release still publish ABI 1, and OpenOCD refuses them with *"RISC-V trace descriptor ... has ABI 1, OpenOCD supports ABI 2. The application needs a newer ESP-IDF."* Until an ESP-IDF release has ABI 2, copy `components/esp_riscv_trace` from ESP-IDF `master` into your project's `components/` folder, where it overrides the framework's copy, and do a clean build. A core dump or `.esptrace` file from ABI 1 firmware still decodes.

---

## 3. Quick Start

### Option A: Using the ESP32 Trace Sidebar & Inspector
1. Open the **Run and Debug** view in VS Code (`Cmd+Shift+D` / `Ctrl+Shift+D`).
2. Locate the **ESP32 Trace** panel.
3. Click **Open Capture in Inspector…** (or run **PlatformIO Debug: Trace: Open Capture in Inspector** from the Command Palette).
4. Select your `.esptrace` or coredump `.elf` file.
5. Explore the capture:
   - **Sidebar TreeView**: Expand **Diagnostics**, **Fault & Origin**, **Top Hotspots**, and **Call History** (nested by call depth). Click any item with a `file:line` label to jump straight to that source line in the editor. Stream captures show how the stream ended, with a warning icon when it did not stop cleanly.
   - **Webview Inspector**:
     - **Overview**: Diagnostic counts (instructions, syncs, traps, gaps, warnings), the likely cause and gap reasons, and capture details (chip revision, packet format, buffer and wrap state, ELF SHA-256 check, ROM ELF). For stream captures, a banner shows how the stream ended, and bank switches are counted separately from gaps.
     - **Instructions**: Paged (500 rows/page) disassembled RISC-V instruction stream in objdump syntax. Use the filter box (search by PC, symbol, mnemonic, trap name or gap reason), **Range** to show only the last 50 / 200 / 1000 instructions before the fault, or **Jump to Fault**.
     - **History**: Indented call, trap, and return timeline. Export as Text or JSON.
     - **Stats**: Hotspots by function or by basic block, with execution counts and percentages. Click a column header to sort.
     - **Profile**: Flame graph of the call stacks; click a frame to zoom in and the breadcrumb to zoom out. **Top stacks** lists the heaviest stacks. Click **Save Speedscope…** or **Save Folded…** to save a file for [speedscope.app](https://www.speedscope.app/).
     - **Fault Origin**: Fault cause/EPC/TVAL, unreturned call stack, recent conditional branch outcomes (`taken` / `not taken`), and backward register provenance (when a halted debug session provides CPU registers).

### Option B: Using Command Palette Commands
Open the Command Palette (`Cmd+Shift+P` / `Ctrl+Shift+P`) and search for `PlatformIO Debug: Trace`:

| Command | Description |
|---|---|
| `Trace: Open Trace Inspector` | Opens the interactive Webview Inspector for the loaded (or newly selected) capture. |
| `Trace: Open Capture in Inspector` | Prompts for a new capture file and loads it into the TreeView and Webview Inspector. |
| `Trace: Clear Loaded Capture` | Clears the currently loaded capture from the TreeView and closes the inspector. |
| `Trace: Show Capture Header` | Prints capture header, chip, ABI, and core buffer metadata to the `pioarduino Debug Trace` output channel. |
| `Trace: Decode Capture` | Decodes instructions (Full, or Last 50 / 200 / 1000 before fault) into an editor tab with clickable `file:line` links. |
| `Trace: Show Stats` | Prints hotspot statistics to the output channel. |
| `Trace: Show History` | Prints call/trap/return history (text or JSON) to the output channel. |
| `Trace: Show Profile` | Opens a folded or Speedscope profile in an editor tab. |
| `Trace: Show Fault Origin` | Opens fault summary, unreturned calls, recent branches, and register provenance in an editor tab. |
| `Trace: Resolve Context` | Displays auto-detected ELF, chip, toolchain (`gdb`, `addr2line`, `openocd`), and ROM ELF paths. |
| `Trace: Open Capture Folder` | Opens the configured capture directory in your OS file manager. |

---

## 4. Live Trace Capture (During a Debug Session)

When an active `platformio-debug` session is running:

1. Run **Trace: Probe OpenOCD Trace Support** to verify whether your `openocd` binary supports `esp riscv_trace`.
2. Run **Trace: Start Capture** and choose a destination `.esptrace` file (defaults to `.pio/debug-trace/`). The extension sends `esp riscv_trace start <mode> <file> [-duration <ms>] [-cores <mask>] [-poll <ms>]` built from the settings below.
3. Run or reproduce the issue on your target, then run **Trace: Stop Capture**. The target may be running or halted: the extension halts it for the OpenOCD command and resumes it afterwards. Stopping a stream from a halted target can need a short run first, because the firmware waits in its bank switch interrupt for OpenOCD; the extension resumes and halts again by itself, then shows where the target halted. Stopping writes the `.esptrace` file, and the notification offers **Open in Inspector**. While a capture runs, the sidebar shows it as recording and offers only **Stop Capture**. OpenOCD also ends a capture by itself and writes the file when `captureTimeoutMs` elapses, the target panics or the target resets. **Stop Capture** then reports that the capture had already ended, clears the recording state and still offers the file.
4. **Trace: Dump Capture** is for traces OpenOCD did not start: a capture the application stopped itself, or the buffer after a panic. OpenOCD refuses a dump while its own capture runs.
5. If `platformio-debug.trace.autoDecodeOnStop` is enabled, the extension automatically decodes the last saved capture file on dump, halt, or session termination. Terminating a debug session does **not** write the file, so stop the capture before ending the session.

### Capture modes

| Mode | What you get |
|---|---|
| `loop` (default) | The trace buffer is a ring that keeps the latest trace and is read when the capture stops. You get the last few milliseconds before the stop. |
| `stream` | Each core writes into two banks. OpenOCD reads every full bank while the target runs and appends it to the file, so the capture is not limited by the buffer size. Each bank switch leaves a short gap in the trace, shown as an `epoch_boundary` gap. |

Stream-mode notes from the OpenOCD manual:

- Each core needs its trace interrupt and a buffer of at least 16 bytes in internal RAM.
- When both banks of a core are full, the core waits for OpenOCD with interrupts masked. Over USB-JTAG this starts at about 110 KiB/s of trace for all cores together. With a 1 kHz FreeRTOS tick even an idle application traces close to that rate, so use a 100 Hz tick. Timing-dependent code such as Wi-Fi can fail when the application is throttled.
- OpenOCD disables the watchdogs at start; the application must not enable them again. Light sleep is not supported.
- A stream file ends with a `TERMINAL` record that holds the end status: `stop`, `panic`, `target_error`, `reset`, `tag_mismatch` or `protocol`. The decoder shows it in the header (`# stream end=…`) and warns when the end is not `stop`, when a core ended with an error, or when the file has no `TERMINAL` record (for example because OpenOCD exited). Banks written before the failure can still be decoded.

---

## 5. Configuration Settings

All settings live under `platformio-debug.trace.*` in VS Code Settings:

| Setting | Default | Description |
|---|---|---|
| `platformio-debug.trace.enabled` | `true` | Enable or disable ESP32 RISC-V trace commands, sidebar view, and auto-decode. |
| `platformio-debug.trace.captureDir` | `".pio/debug-trace"` | Directory for saving trace captures (relative to workspace root or absolute). |
| `platformio-debug.trace.core` | `null` | Core ID filter (`0`, `1`, …). `null` decodes all cores in the capture. |
| `platformio-debug.trace.mode` | `"loop"` | Capture mode sent to OpenOCD `trace start`: `"loop"` or `"stream"`. |
| `platformio-debug.trace.captureTimeoutMs` | `0` | Capture duration in milliseconds, sent as `-duration` (`0` captures until **Stop Capture**). |
| `platformio-debug.trace.captureCoreMask` | `null` | Mask of the cores to capture, sent as `-cores` (e.g. `2` for core 1 only). `null` captures every traced core. |
| `platformio-debug.trace.capturePollMs` | `0` | Stream mode only: bank poll period in milliseconds, sent as `-poll` (`0` uses the OpenOCD default of 10 ms). |
| `platformio-debug.trace.maxStreamBytes` | `262144` | Stream captures: decode at most this many bytes of each core, keeping the newest banks so the trace still ends at the stop or fault. Analysis needs about 500 bytes of memory per captured byte. `0` decodes the whole capture. |
| `platformio-debug.trace.autoDecodeOnStop` | `false` | Automatically decode the last capture when a dump finishes, target halts, or debug session terminates. |
| `platformio-debug.trace.elfPath` | `""` | Firmware ELF override. Empty auto-detects from the active debug session or `.pio/build/<env>/`. |
| `platformio-debug.trace.chip` | `""` | Chip override (e.g. `esp32c5`, `esp32c6`). Empty auto-detects from the ELF/board. |
| `platformio-debug.trace.targetArch` | `""` | Architecture override (`""`, `"riscv"`, `"xtensa"`). Empty auto-detects from ELF `e_machine`. |
| `platformio-debug.trace.coreDir` | `""` | PlatformIO core directory override (empty uses `PLATFORMIO_CORE_DIR` or `~/.platformio`). |
| `platformio-debug.trace.packagesDir` | `""` | PlatformIO packages directory override (empty uses `<coreDir>/packages`). |
| `platformio-debug.trace.buildDir` | `""` | Build directory override for ELF discovery. |
| `platformio-debug.trace.usePlatformIOConfig` | `true` | Use `platformio.ini` to resolve build directory and board metadata. |
| `platformio-debug.trace.gdbPath` | `""` | Path to `riscv32-esp-elf-gdb` (auto-detected if empty; also used as `info line` fallback). |
| `platformio-debug.trace.addr2linePath` | `""` | Path to `riscv32-esp-elf-addr2line` (auto-detected if empty). |
| `platformio-debug.trace.openocdPath` | `""` | Path to OpenOCD (auto-detected if empty). |
| `platformio-debug.trace.romElfPath` | `""` | Path to chip ROM ELF for layered ROM symbol resolution (auto-detected if empty). |
| `platformio-debug.trace.historyJson` | `false` | Emit `Trace: Show History` output as JSON instead of text. |
| `platformio-debug.trace.profileFormat` | `"folded"` | Output format for `Trace: Show Profile` (`"folded"` or `"speedscope"`). |

---

## 6. Troubleshooting

- **Missing source file/line columns:** Run **Trace: Resolve Context** and check the `pioarduino Debug Trace` output channel to confirm `addr2linePath` (or `gdbPath` fallback) and `elfPath` were found.
- **"ELF SHA mismatch" warning:** The capture was recorded from a different firmware build than the ELF currently selected. Point `platformio-debug.trace.elfPath` to the exact ELF flashed to the device.
- **Clicking a source link says "Source file not found":** Source paths are resolved against your workspace root, ELF directory, PlatformIO framework packages (`framework-espidf`, `framework-arduinoespressif32`), and `IDF_PATH`. Ensure the matching project/framework sources exist locally.
- **OpenOCD does not recognize `esp riscv_trace`:** Your installed `tool-openocd-esp32` is older than 2.1200.20261216 (OpenOCD v0.12.0-esp32-20261216). Use a platform that ships it (see Requirements) (and ensure your firmware has `CONFIG_ESP_RISCV_TRACE_OPENOCD` enabled and `CONFIG_ESP_RISCV_TRACE_AUTOSTART` disabled), or use coredump ELFs / `.esptrace` files for offline decoding.
- **"Firmware has no RISC-V trace descriptor":** The firmware was built without `CONFIG_ESP_RISCV_TRACE_OPENOCD`.
- **Stream capture slows the application or Wi-Fi fails:** The trace rate exceeds what OpenOCD can drain. Lower the FreeRTOS tick to 100 Hz, capture fewer cores with `captureCoreMask`, or use `loop` mode.

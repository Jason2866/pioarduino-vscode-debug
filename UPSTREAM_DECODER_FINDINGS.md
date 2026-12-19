# Open Decoder Findings to Check Upstream

The trace decoder in `src/trace/` is a port of Espressif's [esp-riscv-trace](https://github.com/espressif/esp-riscv-trace), currently matching **v0.4.0**. The golden tests in `__tests__/trace/commands.test.ts` check that our output matches the upstream CLI byte for byte.

The four review findings below, from [PR #12](https://github.com/Jason2866/pioarduino-vscode-debug/pull/12), describe real decoding problems. The flagged code behaves exactly like upstream v0.4.0. Fixing it only here would break the match with upstream, so the plan is:

1. Check each new upstream release for a fix.
2. When upstream fixes one, port the fix and update the goldens (see [When upstream fixes a finding](#when-upstream-fixes-a-finding)).
3. If upstream hasn't addressed one, consider reporting it on [espressif/esp-riscv-trace issues](https://github.com/espressif/esp-riscv-trace/issues). As of 2026-12-19 the repository has no issues filed.

| # | Finding | Our code | Upstream v0.4.0 | Status |
|---|---|---|---|---|
| 1 | Held instructions counted as executed on an index-jump gap | [reconstruct.ts](src/trace/decoder/reconstruct.ts) `feedFraming` | `decoder/reconstruct.py` `_feed_framing` (line 221) | Open |
| 2 | Lost-packet status in a support packet produces no gap | [reconstruct.ts](src/trace/decoder/reconstruct.ts) `onSupport` | `decoder/reconstruct.py` `_on_support` (line 371) | Open |
| 3 | ET2.0 notification checked only after the guessed gap is emitted | [reconstruct.ts](src/trace/decoder/reconstruct.ts) `acceptReportedAddress` | `decoder/reconstruct.py` `_accept_reported_address` (line 807) | Open |
| 4 | Profile keeps the previous context's callers after a context change | [profile.ts](src/trace/analysis/profile.ts) `follow`, `onReturn`, `reenter` | `analysis/profile.py` `_follow`, `_on_return`, `_reenter` (lines 153–199) | Open |

---

## 1. Held instructions counted as executed on an index-jump gap

[Review thread](https://github.com/Jason2866/pioarduino-vscode-debug/pull/12#discussion_r4684232328)

**Problem.** When framing reports an `INDEX_JUMP` (packets were skipped), `feedFraming` calls `settle()`, which emits every held straight-line instruction as executed. If an interrupt happened within that run and its trap packet was among the lost packets, the instructions after the interrupt may never have run. They are still emitted with `inferred: false`, and the following gap doesn't flag them.

**Expected behaviour.** Instructions the walker hasn't confirmed must not be reported as executed before the gap. They could be dropped, or emitted with `inferred: true`; that choice is open.

**How to check upstream.** In `_feed_framing`, see whether `INDEX_JUMP` still calls `_settle()` unconditionally, or whether held instructions are dropped or marked inferred first.

## 2. Lost-packet status in a support packet produces no gap

[Review thread](https://github.com/Jason2866/pioarduino-vscode-debug/pull/12#discussion_r4684232336)

**Problem.** On ESP32-C5 and C6, a support packet with `qual_status = 2` reports that packets were lost. With `enable = 1`, `onSupport` emits no gap and keeps the current PC. If the walker was waiting at an indirect jump, the next sync can make that jump appear to land on the sync address, although packets in between are missing.

**Expected behaviour.** Handle `qual_status = 2` before the normal walk: emit a `TRACE_LOST` gap, drop the current anchor, and let the next sync set a new one. The ESP32-C5 Technical Reference Manual documents the status values.

**How to check upstream.** In `_on_support`, look for handling of a lost-packet qual status (a new constant next to `QUAL_STATUS_ENDED_REP` and `QUAL_STATUS_ENDED_NTR`, or an explicit `qual_status == 2`) that yields `GapReason.TRACE_LOST`.

## 3. ET2.0 notification checked only after the guessed gap is emitted

[Review thread](https://github.com/Jason2866/pioarduino-vscode-debug/pull/12#discussion_r4684232346)

**Problem.** Example: a sync at `0x1000`; the walker holds two NOPs and defers a fetch failure at `0x1008`. A valid ET2.0 delta notification then reports the second NOP at `0x1004`. The address resolves, but because it is a notification `plain` is false, so `settle()` runs first. That emits the guessed gap and clears `lastReportedPc`, so the second resolution rejects the valid notification as arriving "before first sync".

**Expected behaviour.** A notification that matches a held instruction should be matched against the held instructions before they are settled. Notification handling should stay separate from the replay of an indirect jump's target used for plain reports.

**How to check upstream.** In `_accept_reported_address`, see whether a non-plain (notification) address is checked against held instructions before `_settle()` is called.

## 4. Profile keeps the previous context's callers after a context change

[Review thread](https://github.com/Jason2866/pioarduino-vscode-debug/pull/12#discussion_r4684232292)

This thread covers two related cases.

**Case A: trap return through the scheduler.** If `vTaskSwitchContext` switches to another task that resumes at the same instruction in a shared yield function, `accepts()` matches the return address. The trap frame is removed, but the old task's callers stay on the stack, so the new task's samples are counted under them in both the folded and speedscope output.

*Expected:* when the trap handler ran the scheduler, clear the frames from before the trap, or mark them unknown, on return. A return from an ordinary interrupt keeps the current behaviour.

**Case B: re-entry after an untraced gap.** After an `mret` whose target is unknown, `follow` removes only the trap frame; `accepts(undefined)` returns `true`, so the frames below stay. If an `UNTRACED` gap follows and the next sync address matches none of the kept return addresses, `reenter` pushes `[untraced]` on top of the old frames. The new context's samples then appear under the old callers. The decoder can produce this sequence (`endQualifiedRun` emits an instruction with no `next_pc`, followed by an `UNTRACED` gap).

*Expected:* in that sequence, samples from the new context must not be counted under the previous context's callers. Code entered from outside the traced range must still be counted under `[untraced]`. `onReturn` already clears the frames when a known return address matches no call; untraced re-entry should follow the same rule.

**How to check upstream.** In `analysis/profile.py`, see whether `_Frame` or `_follow` tracks that the scheduler ran (Case A), and whether `_reenter` clears the stack when the address matches no kept frame (Case B).

---

## When upstream fixes a finding

1. **Compare versions.** Diff the upstream release against v0.4.0 for the files above, plus any new tests, and port the change to the TypeScript files listed in the table.
2. **Update the goldens.** Install the new upstream release in a scratch virtual environment. Rerun its CLI with the arguments each test in `__tests__/trace/commands.test.ts` uses, and replace the files in `__tests__/fixtures/trace/golden/`. Port any new upstream tests or fixtures as well.
3. **Bump the exporter version.** Set `EXPORTER_VERSION` in [src/trace/exporters/profile.ts](src/trace/exporters/profile.ts) to the new upstream version, and regenerate `profile_c6_panic_speedscope.json`, which includes it.
4. **Run the source-line tests.** Run `npm test` with a RISC-V `addr2line` available. The source-line tests are skipped without one, and must run here because they check `file:line` output.
5. **Record the result.** Change the finding's status above to *Fixed in vX.Y.Z*, and resolve its review thread on PR #12.

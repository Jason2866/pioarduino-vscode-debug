/**
 * Limits and responsiveness for large stream captures: decoding only the
 * newest banks, cancelling a long analysis, and keeping the chunked analysis
 * equal to the one-pass builders.
 */
import * as path from 'path';
import { buildHistory } from '../../src/trace/analysis/history';
import { buildProfile } from '../../src/trace/analysis/profile';
import { analyzeCapture } from '../../src/trace/commands';
import { TraceCancelled } from '../../src/trace/errors';
import { newestEpochs } from '../../src/trace/session';

jest.setTimeout(120_000);

const FIXTURES = path.join(__dirname, '..', 'fixtures', 'trace');
const CAPTURE = path.join(FIXTURES, 'esp32c6_stream_panic.esptrace');
const ELF = path.join(FIXTURES, 'esp32c6_stream.elf');

const epoch = (n: number) => ({ raw: new Uint8Array(n) });

describe('newestEpochs', () => {
    test('keeps every epoch without a limit', () => {
        const all = [epoch(10), epoch(10)];
        expect(newestEpochs(all, undefined)).toBe(all);
        expect(newestEpochs(all, 0)).toBe(all);
    });

    test('keeps the newest epochs that fit', () => {
        const all = [epoch(10), epoch(20), epoch(30)];
        expect(newestEpochs(all, 50)).toEqual([all[1], all[2]]);
        expect(newestEpochs(all, 60)).toBe(all);
    });

    test('always keeps the last epoch, even when it is larger than the limit', () => {
        const all = [epoch(10), epoch(100)];
        expect(newestEpochs(all, 5)).toEqual([all[1]]);
    });

    test('handles no epochs', () => {
        expect(newestEpochs([], 10)).toEqual([]);
    });
});

describe('analyzeCapture on a large stream', () => {
    test('decodes only the newest banks under maxStreamBytes and still reaches the panic', async () => {
        const full = await analyzeCapture(CAPTURE, { elfPath: ELF, quiet: true, warn: () => undefined });
        const warnings: string[] = [];
        const limited = await analyzeCapture(CAPTURE, {
            elfPath: ELF,
            quiet: true,
            warn: (m) => warnings.push(m),
            maxStreamBytes: 8 * 1024,
        });
        const f = full.cores[0];
        const l = limited.cores[0];
        expect(f.note.stream_skipped_epochs).toBeUndefined();
        expect(l.note.stream_skipped_epochs).toBeGreaterThan(0);
        expect(l.note.stream_skipped_bytes).toBeGreaterThan(0);
        expect(l.note.capacity).toBeLessThan(f.note.capacity);
        expect(l.events.length).toBeLessThan(f.events.length);
        expect(warnings.some((w) => /earlier banks skipped/.test(w))).toBe(true);
        // The newest banks hold the end of the trace, so the fault is still found
        const trap = (evs: typeof f.events) => evs.filter((e) => e.event === 'trap').pop();
        expect(trap(l.events)).toEqual(trap(f.events));
        expect(l.events[l.events.length - 1]).toEqual(f.events[f.events.length - 1]);
    });

    test('stops with TraceCancelled when the caller cancels', async () => {
        const progress: string[] = [];
        await expect(
            analyzeCapture(CAPTURE, {
                elfPath: ELF,
                quiet: true,
                warn: () => undefined,
                onProgress: (m) => progress.push(m),
                isCancelled: () => true,
            })
        ).rejects.toBeInstanceOf(TraceCancelled);
        expect(progress[0]).toMatch(/Decoding core/);
    });

    test('chunked analysis matches the one-pass history and profile builders', async () => {
        const analysis = await analyzeCapture(CAPTURE, { elfPath: ELF, quiet: true, warn: () => undefined });
        for (const core of analysis.cores) {
            expect(core.history).toEqual(buildHistory(core.events, core.image, { last: 40 }));
            expect(core.profile).toEqual(buildProfile(core.events, core.image));
        }
    });
});

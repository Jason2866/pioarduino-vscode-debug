// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0
// Ported from esp-riscv-trace tests/test_stream_captures.py (Apache-2.0): load and
// decode the real version 2 stream captures written by OpenOCD `esp riscv_trace start stream`.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { espt } from '../../src/trace/containers';
import { GapReason } from '../../src/trace/decoder/reconstruct';
import { ElfShaStatus } from '../../src/trace/ir/capture_note';
import { TraceGap, TraceTrap } from '../../src/trace/ir/events';
import { iterCores, openSession } from '../../src/trace/session';
import { formatNote } from '../../src/trace/exporters/text';

const FIXTURES = path.join(__dirname, '..', 'fixtures', 'trace');

jest.setTimeout(120000);

const STOPPED = espt.RvocState.STOPPED;
const NO_ERROR = espt.RvocError.NONE;
const UNKNOWN = 0xff;
const ILLEGAL_INSTRUCTION = 2;

const EB = GapReason.EPOCH_BOUNDARY;
const TD = GapReason.TRACE_DISABLED;
const PF = GapReason.PARTIAL_FRAME;
const UT = GapReason.UNTRACED;
const OOI = GapReason.PC_OUT_OF_IMAGE;

// Debug-mode pcs of the start halt that PT 1.0 traces into the first epoch
const PT10_START_GAP_PCS = [0x20000838, 0x2000083c];
const GAP_PC = /pc=(0x[0-9a-f]+)/;

interface CoreExpect {
    epochs: number;
    state: number;
    error: number;
    instructions: number;
    gaps: Partial<Record<GapReason, number>>;
}

interface Fixture {
    target: string;
    name: string;
    status: espt.TerminalStatus;
    cores: Record<number, CoreExpect>;
    /** epc of the one exception trap of core 0, the abort inside panic_abort */
    panicEpc?: number;
}

const core = (
    epochs: number,
    state: number,
    error: number,
    instructions: number,
    gaps: Partial<Record<GapReason, number>>
): CoreExpect => ({ epochs, state, error, instructions, gaps });

const FIXTURE_LIST: Fixture[] = [
    {
        target: 'esp32c5',
        name: 'stop',
        status: espt.TerminalStatus.STOP,
        cores: { 0: core(29, STOPPED, NO_ERROR, 150_525, { [EB]: 28, [TD]: 29, [PF]: 26, [UT]: 582 }) },
    },
    {
        target: 'esp32c5',
        name: 'panic',
        status: espt.TerminalStatus.PANIC,
        cores: { 0: core(37, STOPPED, NO_ERROR, 195_414, { [EB]: 36, [TD]: 37, [PF]: 35, [UT]: 760 }) },
        panicEpc: 0x4080709a,
    },
    {
        target: 'esp32c5',
        name: 'reset',
        status: espt.TerminalStatus.RESET,
        cores: { 0: core(28, UNKNOWN, UNKNOWN, 150_097, { [EB]: 27, [TD]: 28, [PF]: 26, [UT]: 582 }) },
    },
    {
        target: 'esp32c5',
        name: 'tag_mismatch',
        status: espt.TerminalStatus.TAG_MISMATCH,
        cores: { 0: core(29, UNKNOWN, UNKNOWN, 155_499, { [EB]: 28, [TD]: 29, [PF]: 29, [UT]: 602 }) },
    },
    {
        target: 'esp32c6',
        name: 'stop',
        status: espt.TerminalStatus.STOP,
        cores: { 0: core(24, STOPPED, NO_ERROR, 30_938, { [EB]: 23, [PF]: 19, [OOI]: 196 }) },
    },
    {
        target: 'esp32c6',
        name: 'panic',
        status: espt.TerminalStatus.PANIC,
        cores: { 0: core(38, STOPPED, NO_ERROR, 47_458, { [EB]: 37, [PF]: 23, [OOI]: 299, [UT]: 1 }) },
        panicEpc: 0x40805890,
    },
    {
        target: 'esp32s31',
        name: 'stop',
        status: espt.TerminalStatus.STOP,
        cores: {
            0: core(35, STOPPED, NO_ERROR, 194_721, { [EB]: 34, [TD]: 35, [PF]: 32, [UT]: 393 }),
            1: core(28, STOPPED, NO_ERROR, 174_208, { [EB]: 27, [TD]: 28, [PF]: 27, [UT]: 391 }),
        },
    },
    {
        target: 'esp32s31',
        name: 'panic',
        status: espt.TerminalStatus.PANIC,
        cores: {
            0: core(52, STOPPED, NO_ERROR, 286_148, { [EB]: 51, [TD]: 52, [PF]: 49, [UT]: 586 }),
            1: core(41, STOPPED, NO_ERROR, 255_694, { [EB]: 40, [TD]: 41, [PF]: 40, [UT]: 573 }),
        },
        panicEpc: 0x2f00794a,
    },
];

const capturePath = (f: Fixture) => path.join(FIXTURES, `${f.target}_stream_${f.name}.esptrace`);
const elfPath = (f: Fixture) => path.join(FIXTURES, `${f.target}_stream.elf`);
const id = (f: Fixture) => `${f.target}-${f.name}`;

interface CoreDecode {
    elfShaStatus: ElfShaStatus;
    instructions: number;
    gaps: Record<string, number>;
    exceptions: Array<[number, number | undefined, string | undefined]>;
    epoch1OutOfImagePcs: number[];
}

const decodeCache = new Map<string, Map<number, CoreDecode>>();

function decode(f: Fixture): Map<number, CoreDecode> {
    const key = id(f);
    const cached = decodeCache.get(key);
    if (cached !== undefined) {
        return cached;
    }
    const session = openSession(capturePath(f), { elfPath: elfPath(f), warn: () => undefined });
    const result = new Map<number, CoreDecode>();
    for (const view of iterCores(session)) {
        let instructions = 0;
        const gaps: Record<string, number> = {};
        const exceptions: CoreDecode['exceptions'] = [];
        const epoch1: number[] = [];
        for (const event of view.events()) {
            if (event.event === 'instruction') {
                instructions++;
            } else if (event.event === 'gap') {
                const gap = event as TraceGap;
                gaps[gap.reason] = (gaps[gap.reason] ?? 0) + 1;
                const match = GAP_PC.exec(gap.detail);
                if (gap.reason === OOI && !gaps[EB] && match) {
                    epoch1.push(parseInt(match[1], 16));
                }
            } else if (event.event === 'trap' && !(event as TraceTrap).interrupt) {
                const trap = event as TraceTrap;
                const fn = trap.epc !== undefined ? session.image.symbolAt(trap.epc) : undefined;
                exceptions.push([trap.cause, trap.epc, fn]);
            }
        }
        result.set(view.coreId, {
            elfShaStatus: view.note.elf_sha_status,
            instructions,
            gaps,
            exceptions,
            epoch1OutOfImagePcs: epoch1,
        });
    }
    decodeCache.set(key, result);
    return result;
}

describe('version 2 stream captures', () => {
    describe.each(FIXTURE_LIST.map((f) => [id(f), f] as const))('%s', (_name, f) => {
        test('records', () => {
            const capture = espt.load(capturePath(f));
            const stream = capture.stream;
            expect(stream).toBeDefined();
            expect(stream.status).toBe(f.status);
            expect(stream.truncated_tail).toBeUndefined();
            expect(capture.cores).toHaveLength(0);
            const epochs: Record<number, number> = {};
            for (const e of capture.epochs) {
                epochs[e.core_id] = (epochs[e.core_id] ?? 0) + 1;
            }
            const expected = Object.fromEntries(Object.entries(f.cores).map(([c, x]) => [Number(c), x.epochs]));
            expect(epochs).toEqual(expected);
            expect(capture.epochs.every((e) => e.raw.length > 0)).toBe(true);
            expect(stream.terminal_cores.map((t) => [t.core_id, t.state, t.error, t.last_seq])).toEqual(
                Object.entries(f.cores).map(([c, x]) => [Number(c), x.state, x.error, x.epochs])
            );
        });

        test('decode', () => {
            const decoded = decode(f);
            expect([...decoded.keys()].sort()).toEqual(Object.keys(f.cores).map(Number).sort());
            for (const [c, expect_] of Object.entries(f.cores)) {
                const got = decoded.get(Number(c));
                expect(got.elfShaStatus).toBe(ElfShaStatus.MATCH);
                expect(got.gaps[EB]).toBe(expect_.epochs - 1);
                expect({ instructions: got.instructions, gaps: got.gaps }).toEqual({
                    instructions: expect_.instructions,
                    gaps: expect_.gaps,
                });
            }
        });
    });

    test.each(FIXTURE_LIST.filter((f) => f.panicEpc !== undefined).map((f) => [f.target, f] as const))(
        '%s panic holds the abort trap',
        (_name, f) => {
            // The trace goes on into the panic handler after the trap
            expect(decode(f).get(0).exceptions).toEqual([[ILLEGAL_INSTRUCTION, f.panicEpc, 'panic_abort']]);
        }
    );

    test.each(FIXTURE_LIST.filter((f) => f.target === 'esp32c6').map((f) => [f.name, f] as const))(
        'PT1.0 %s stream reports the start halt as gaps',
        (_name, f) => {
            expect(decode(f).get(0).epoch1OutOfImagePcs).toEqual(PT10_START_GAP_PCS);
        }
    );

    test('header shows stream start status and end', () => {
        const f = FIXTURE_LIST.find((x) => x.target === 'esp32c5' && x.name === 'reset');
        const session = openSession(capturePath(f), { warn: () => undefined });
        const [view] = [...iterCores(session)];
        const lines = formatNote(view.note);
        expect(lines.some((l) => l.startsWith('# stream_start      fifo=0x'))).toBe(true);
        expect(lines).toContain('# stream            end=reset  state=unknown  error=unknown');
        expect(lines.some((l) => l.startsWith('# memory_mode       linear  wrap_state=not_wrapped'))).toBe(true);
    });

    test('warns about a non-STOP end and unknown core state', () => {
        const f = FIXTURE_LIST.find((x) => x.target === 'esp32c5' && x.name === 'reset');
        const warnings: string[] = [];
        openSession(capturePath(f), { warn: (m) => warnings.push(m) });
        expect(warnings).toContain('the capture ended with reset');
        expect(warnings).toContain(
            'OpenOCD did not read the final state of core 0, the end of its trace may be missing'
        );
    });
});

describe('version 2 stream container edge cases', () => {
    const source = path.join(FIXTURES, 'esp32c6_stream_stop.esptrace');
    let tmpDir: string;
    beforeAll(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'espt-stream-'));
    });
    afterAll(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    const write = (name: string, data: Buffer) => {
        const p = path.join(tmpDir, name);
        fs.writeFileSync(p, data);
        return p;
    };

    /** Offsets of every record header after the ESPT header. */
    function recordOffsets(data: Buffer): number[] {
        const offs: number[] = [];
        let off = data.readUInt16LE(6);
        while (off < data.length) {
            offs.push(off);
            off += 8 + data.readUInt32LE(off + 4);
        }
        return offs;
    }

    test('drops a partial final record and reports the stream unterminated', () => {
        const data = fs.readFileSync(source);
        const offs = recordOffsets(data);
        const terminal = offs[offs.length - 1];
        const lastEpoch = offs[offs.length - 2];
        // Cut inside the last EPOCH payload, which removes the TERMINAL too
        const cut = data.subarray(0, lastEpoch + 8 + 10);
        const capture = espt.load(write('cut.esptrace', cut));
        expect(capture.stream.status).toBeUndefined();
        expect(capture.stream.truncated_tail).toEqual([lastEpoch, 18]);
        expect(capture.epochs).toHaveLength(23);
        expect(terminal).toBeGreaterThan(lastEpoch);

        const warnings: string[] = [];
        openSession(write('cut2.esptrace', cut), { warn: (m) => warnings.push(m) });
        expect(warnings).toContain('the stream has no TERMINAL record, the capture did not end cleanly');
        expect(warnings).toContain(`dropped a truncated record of 18 bytes at offset ${lastEpoch}`);
    });

    test('rejects a cut record whose declared length is too large for its type', () => {
        const data = Buffer.from(fs.readFileSync(source));
        const offs = recordOffsets(data);
        const lastEpoch = offs[offs.length - 2];
        const cut = Buffer.from(data.subarray(0, lastEpoch + 8 + 10));
        cut.writeUInt32LE(0x7fffffff, lastEpoch + 4);
        expect(() => espt.load(write('big.esptrace', cut))).toThrow(/declares 2147483647 bytes, a valid one holds at most/);
    });

    test('rejects nonzero record flags', () => {
        const data = Buffer.from(fs.readFileSync(source));
        const [first] = recordOffsets(data);
        data.writeUInt16LE(1, first + 2);
        expect(() => espt.load(write('flags.esptrace', data))).toThrow(/has flags 0x1, expected 0/);
    });

    test('rejects an out-of-sequence EPOCH', () => {
        const data = Buffer.from(fs.readFileSync(source));
        const offs = recordOffsets(data);
        // offs[0] is CORE_DESC, offs[1] the first EPOCH
        data.writeUInt32LE(5, offs[1] + 8);
        expect(() => espt.load(write('seq.esptrace', data))).toThrow(/EPOCH 5 at offset \d+ does not follow 0/);
    });

    test('rejects data after TERMINAL', () => {
        const data = Buffer.concat([fs.readFileSync(source), Buffer.alloc(8)]);
        expect(() => espt.load(write('after.esptrace', data))).toThrow(/has data after the TERMINAL record/);
    });
});

import { epochBoundaryCount, insnDisplayText, streamStatus, trapCauseLabel } from '../../src/frontend/trace_format';
import { decodeInsnSemantics } from '../../src/trace/decoder/semantics';

describe('trace_format', () => {
    test('trapCauseLabel names exceptions and marks interrupts', () => {
        expect(trapCauseLabel(2, false)).toBe('cause=2 (illegal instruction)');
        expect(trapCauseLabel(5, false)).toBe('cause=5 (load access fault)');
        expect(trapCauseLabel(10, false)).toBe('cause=10 (exception 10)');
        expect(trapCauseLabel(7, true)).toBe('cause=7 (interrupt)');
        expect(trapCauseLabel(undefined, false)).toBe('cause=none');
    });

    test('epochBoundaryCount reads the epoch_boundary gap reason', () => {
        expect(epochBoundaryCount({ gap_reasons: new Map([['epoch_boundary', 51], ['untraced', 3]]) } as any)).toBe(51);
        expect(epochBoundaryCount({ gap_reasons: new Map() } as any)).toBe(0);
        expect(epochBoundaryCount({} as any)).toBe(0);
    });

    test('streamStatus is undefined for snapshot captures', () => {
        expect(streamStatus({} as any)).toBeUndefined();
    });

    test('streamStatus flags anything but a clean stop', () => {
        expect(streamStatus({ stream_end: 'stop', end_state: 'stopped', end_error: 'none' } as any)).toEqual({
            end: 'stop',
            state: 'stopped',
            error: 'none',
            problem: false,
            text: 'stream end=stop · state=stopped · error=none',
        });
        expect(streamStatus({ stream_end: 'panic', end_state: 'stopped', end_error: 'none' } as any)?.problem).toBe(true);
        expect(streamStatus({ stream_end: 'stop', end_state: 'error', end_error: 'fifo_ovf' } as any)?.problem).toBe(true);
        const unterminated = streamStatus({ stream_end: 'unterminated' } as any);
        expect(unterminated?.problem).toBe(true);
        expect(unterminated?.text).toBe('stream end=unterminated');
    });

    // Encodings and expected text taken from riscv32-esp-elf-objdump (esp-16.2.0_20261109) on the stream fixture ELFs
    test.each([
        [0x2f00030c, 0xb852, 'cm.push {ra,s0},-16'],
        [0x2f000326, 0xbe52, 'cm.popret {ra,s0},16'],
        [0x2f007fdc, 0xac2e, 'cm.mvsa01 s0,s3'],
        [0x2f000186, 0xe19d, 'bnez a1,0x2f0001ac'],
        [0x2f0001b0, 0x00058463, 'beqz a1,0x2f0001b8'],
        [0x2f0026d4, 0x04f05e63, 'blez a5,0x2f002730'],
        [0x2f00272c, 0x08f04063, 'bgtz a5,0x2f0027ac'],
        [0x2f0006dc, 0x20e7c7b3, 'sh2add a5,a5,a4'],
        [0x2f000578, 0x29581813, 'bseti a6,a6,0x15'],
        [0x2f00017e, 0x7f001573, 'csrrw a0,0x7f0,zero'],
        [0x2f000c1a, 0x30779073, 'csrw 0x307,a5'],
        [0x4000f41a, 0x3b005073, 'csrwi pmpaddr0,0'],
        [0x2f00805e, 0xc00027f3, 'rdcycle a5'],
        [0x2f0017c8, 0x00302373, 'frcsr t1'],
        [0x2f0025b8, 0x0310000f, 'fence rw,w'],
        [0x2f0017e8, 0x09c2a007, 'flw ft0,156(t0)'],
        [0x2f008440, 0xf100, 'fsw fs0,32(a0)'],
        [0x4080434c, 0x160627af, 'lr.w.aqrl a5,(a2)'],
        [0x40804360, 0x1b16282f, 'sc.w.rl a6,a7,(a2)'],
    ])('insnDisplayText at 0x%s matches objdump', (pc, word, expected) => {
        expect(insnDisplayText(decodeInsnSemantics(word), pc)).toBe(expected);
    });

    test('insnDisplayText keeps the upstream insnText forms', () => {
        // addi a0,zero,5 -> li
        expect(insnDisplayText(decodeInsnSemantics(0x00500513), 0)).toBe('li a0,5');
    });
});

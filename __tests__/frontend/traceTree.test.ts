import * as vscode from 'vscode';
import { nestHistory, TraceTreeProvider } from '../../src/frontend/trace_tree_provider';
import { TraceCaptureAnalysis } from '../../src/trace/commands';

function makeAnalysis(): TraceCaptureAnalysis {
    return {
        capturePath: '/ws/.pio/debug-trace/cap.esptrace',
        chip: 'esp32c5',
        elfPath: '/ws/.pio/build/env/fw.elf',
        cores: [
            {
                coreId: 0,
                note: {
                    chip: 'esp32c5',
                    elf_sha_status: 'match',
                    source: 'espt',
                } as any,
                diag: {
                    instructions: 100,
                    syncs: 2,
                    traps: 1,
                    gaps: 0,
                    warnings: 0,
                } as any,
                events: [],
                resolver: {
                    resolve: (pc: number) =>
                        pc === 0x42000100 ? { file: '/ws/src/main.c', line: 42 } : undefined,
                },
                image: {
                    symbolAt: (pc: number) => (pc === 0x42000100 ? 'app_main' : undefined),
                } as any,
                stats: {
                    sample_hits: new Map([
                        [JSON.stringify(['app_main', '/ws/src/main.c', 42]), 80],
                    ]),
                    block_hits: new Map(),
                    unresolved_pcs: new Map(),
                    total_instructions: 100,
                },
                history: { items: [], omitted: 0, truncated: false } as any,
                profile: { runs: [], instructions: 100 },
                origin: {
                    fault: { event: 'trap', cause: 5, epc: 0x42000100, interrupt: false },
                    complete: true,
                    stackCalls: () => [{ pc: 0x42000100, sp: 0x3fc00000 }],
                    branches: () => [{ pc: 0x42000100, taken: true }],
                } as any,
            },
        ],
    };
}

describe('TraceTreeProvider', () => {
    beforeEach(() => {
        (vscode.debug as any).activeDebugSession = undefined;
    });

    test('renders actions node without capture and includes session actions when active', () => {
        const provider = new TraceTreeProvider();
        const roots = provider.getChildren();
        expect(roots).toHaveLength(1);
        expect(roots[0].label).toBe('Trace Actions');
        expect(provider.getChildren(roots[0]).map((n) => n.label)).toEqual([
            'Open Capture in Inspector…',
            'Show Capture Header…',
            'Open Capture Folder',
        ]);

        (vscode.debug as any).activeDebugSession = { type: 'platformio-debug' };
        const activeRoots = provider.getChildren();
        expect(provider.getChildren(activeRoots[0]).map((n) => n.label)).toEqual([
            'Open Capture in Inspector…',
            'Show Capture Header…',
            'Open Capture Folder',
            'Probe OpenOCD Trace',
            'Start Capture',
            'Dump Capture',
        ]);
    });

    test('renders capture, core, fault, and hotspot nodes with clickable openLocation commands', () => {
        const provider = new TraceTreeProvider();
        provider.setCapture(makeAnalysis());
        const roots = provider.getChildren();
        expect(roots).toHaveLength(2);
        const captureNode = roots[1];
        expect(captureNode.label).toBe('cap.esptrace');

        const captureChildren = provider.getChildren(captureNode);
        const coreNode = captureChildren[1];
        const coreSections = provider.getChildren(coreNode);

        const faultGroup = coreSections.find((n) => n.kind === 'faultGroup')!;
        const faultChildren = provider.getChildren(faultGroup);
        expect(faultChildren[0].command?.command).toBe('platformio-debug.trace.openLocation');
        expect(faultChildren[0].command?.arguments?.[0]).toEqual({
            file: '/ws/src/main.c',
            line: 42,
            elfPath: '/ws/.pio/build/env/fw.elf',
        });

        const hotspotsGroup = coreSections.find((n) => n.kind === 'hotspots')!;
        const hotspots = provider.getChildren(hotspotsGroup);
        expect(hotspots[0].label).toBe('app_main');
        expect(hotspots[0].command?.command).toBe('platformio-debug.trace.openLocation');
    });

    test('shows the readable fault cause name', () => {
        const provider = new TraceTreeProvider();
        provider.setCapture(makeAnalysis());
        const capture = provider.getChildren()[1];
        const core = provider.getChildren(capture).find((n) => n.kind === 'core')!;
        const fault = provider.getChildren(core).find((n) => n.kind === 'faultGroup')!;
        expect(provider.getChildren(fault)[0].label).toBe('Fault cause=5 (load access fault) epc=0x42000100');
    });

    test('shows stream end and separates bank switches from gaps', () => {
        const analysis = makeAnalysis();
        const c = analysis.cores[0] as any;
        c.note = { ...c.note, stream_end: 'reset', end_state: 'unknown', end_error: 'unknown' };
        c.diag = { ...c.diag, gaps: 30, gap_reasons: new Map([['epoch_boundary', 27]]) };
        const provider = new TraceTreeProvider();
        provider.setCapture(analysis);

        const capture = provider.getChildren()[1];
        expect(capture.description).toBe('esp32c5 · 1 core(s) · stream end=reset');
        expect((capture.iconPath as any).id).toBe('warning');

        const core = provider.getChildren(capture).find((n) => n.kind === 'core')!;
        expect(core.description).toBe('100 insns · 1 traps · 3 gaps · 27 bank switches');

        const diag = provider.getChildren(core).find((n) => n.kind === 'diagnostics')!;
        const labels = provider.getChildren(diag).map((n) => n.label);
        expect(labels[0]).toBe('Stream end: reset');
        expect(labels).toContain('Gaps: 3 (excl. bank switches)');
        expect(labels).toContain('Bank switches: 27');
    });

    test('snapshot captures keep the plain gap count', () => {
        const provider = new TraceTreeProvider();
        provider.setCapture(makeAnalysis());
        const capture = provider.getChildren()[1];
        expect(capture.description).toBe('esp32c5 · 1 core(s)');
        const core = provider.getChildren(capture).find((n) => n.kind === 'core')!;
        expect(core.description).toBe('100 insns · 1 traps · 0 gaps');
    });

    test('a running capture offers only Stop, with what is being recorded', () => {
        (vscode.debug as any).activeDebugSession = { type: 'platformio-debug' };
        const provider = new TraceTreeProvider();
        provider.setCaptureState({ file: '/ws/.pio/debug-trace/t.esptrace', mode: 'stream', startedAt: Date.now() });
        const actions = provider.getChildren(provider.getChildren()[0]);
        const labels = actions.map((n) => n.label);
        expect(labels).toContain('Stop Capture');
        expect(labels).not.toContain('Start Capture');
        expect(labels).not.toContain('Dump Capture');
        const stop = actions.find((n) => n.label === 'Stop Capture')!;
        expect(stop.description).toBe('recording · stream · t.esptrace');
        expect(stop.command?.command).toBe('platformio-debug.trace.stopCapture');

        provider.setCaptureState(undefined);
        expect(provider.getChildren(provider.getChildren()[0]).map((n) => n.label)).toContain('Start Capture');
    });

    test('a loaded capture adds Show Loaded Capture and Clear', () => {
        const provider = new TraceTreeProvider();
        provider.setCapture(makeAnalysis());
        const labels = provider.getChildren(provider.getChildren()[0]).map((n) => n.label);
        expect(labels).toEqual([
            'Open Capture in Inspector…',
            'Show Loaded Capture',
            'Show Capture Header…',
            'Open Capture Folder',
            'Clear Loaded Capture',
        ]);
    });

    test('nestHistory nests entries under their caller by depth and segment', () => {
        const e = (kind: string, depth: number, segment = 0) => ({ kind, depth, segment, pc: undefined }) as any;
        const roots = nestHistory([
            e('start', 0),
            e('call', 0),
            e('call', 1),
            e('return', 1),
            e('return', 0),
            e('call', 0),
            e('start', 0, 1),
            e('call', 1, 1),
        ]);
        const shape = (nodes: any[]): any[] => nodes.map((n) => [n.entry.kind, shape(n.children)]);
        expect(shape(roots)).toEqual([
            ['start', []],
            ['call', [['call', []], ['return', []]]],
            ['return', []],
            ['call', []],
            ['start', [['call', []]]],
        ]);
    });

    test('call history renders as a nested tree with kind icons, without padded labels', () => {
        const analysis = makeAnalysis();
        (analysis.cores[0] as any).history = {
            items: [
                { kind: 'call', depth: 0, segment: 0, pc: 0x42000100, target: 0, instructions: 1 },
                { kind: 'fault', depth: 1, segment: 0, pc: 0x42000100, target: 0, instructions: 0 },
            ],
            omitted: 0,
            truncated: false,
        };
        const provider = new TraceTreeProvider();
        provider.setCapture(analysis);
        const core = provider.getChildren(provider.getChildren()[1]).find((n) => n.kind === 'core')!;
        const history = provider.getChildren(core).find((n) => n.kind === 'history')!;
        const [call] = provider.getChildren(history);
        expect(call.label).toBe('app_main');
        expect(call.description).toBe('call · main.c:42');
        expect((call.iconPath as any).id).toBe('arrow-right');
        const [fault] = provider.getChildren(call);
        expect(fault.label).toBe('app_main');
        expect((fault.iconPath as any).id).toBe('error');
    });
});

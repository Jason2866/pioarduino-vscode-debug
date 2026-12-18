import * as vscode from 'vscode';
import {
    buildFlameTree,
    escapeHtml,
    filterAndPaginateEvents,
    TraceWebviewPanel,
} from '../../src/frontend/trace_webview';
import { TraceCaptureAnalysis, TraceCoreAnalysis } from '../../src/trace/commands';
import { InsnClass, LinkKind } from '../../src/trace/ir/events';

function makeCore(eventCount: number): TraceCoreAnalysis {
    const events: any[] = [];
    for (let i = 0; i < eventCount; i++) {
        if (i === eventCount - 1) {
            events.push({ event: 'trap', cause: 5, epc: 0x42000100, interrupt: false });
        } else {
            events.push({
                event: 'instruction',
                pc: 0x42000000 + i * 2,
                length: 2,
                cls: InsnClass.NONE,
                link: LinkKind.NONE,
            });
        }
    }
    return {
        coreId: 0,
        note: { chip: 'esp32c5', elf_sha_status: 'match', source: 'espt' } as any,
        diag: { instructions: eventCount - 1, syncs: 1, traps: 1, gaps: 0, warnings: 0 } as any,
        events,
        resolver: { resolve: () => ({ file: '/ws/src/main.c', line: 10 }) },
        image: {
            symbolAt: () => 'app_main',
            read: () => Buffer.from([0x01, 0x00]),
        } as any,
        stats: {
            sample_hits: new Map(),
            block_hits: new Map(),
            unresolved_pcs: new Map(),
            total_instructions: eventCount - 1,
        },
        history: { items: [], omitted: 0, truncated: false } as any,
        profile: { runs: [], instructions: 0 },
        origin: {
            fault: undefined,
            complete: true,
            stackCalls: () => [],
            branches: () => [],
        } as any,
    };
}

describe('trace_webview', () => {
    test('escapeHtml escapes special HTML characters', () => {
        expect(escapeHtml('<script>"a"&\'b\'</script>')).toBe('&lt;script&gt;&quot;a&quot;&amp;&#39;b&#39;&lt;/script&gt;');
    });

    test('filterAndPaginateEvents slices pages and jumps to fault', () => {
        const core = makeCore(12);
        const page0 = filterAndPaginateEvents(core, { page: 0, pageSize: 5 });
        expect(page0.totalPages).toBe(3);
        expect(page0.rows).toHaveLength(5);

        const jumped = filterAndPaginateEvents(core, { page: 0, pageSize: 5, jumpToFault: true });
        expect(jumped.page).toBe(2);
        expect(jumped.rows.some((r) => r.kind === 'trap')).toBe(true);

        const filtered = filterAndPaginateEvents(core, { page: 0, pageSize: 5, filter: 'cause=5' });
        expect(filtered.totalMatched).toBe(1);
        expect(filtered.rows[0].kind).toBe('trap');
    });

    test('TraceWebviewPanel renders CSP-protected HTML and dispatches messages', () => {
        let messageHandler: ((msg: any) => void) | undefined;
        const postMessage = jest.fn().mockResolvedValue(true);
        const mockWebview = {
            html: '',
            postMessage,
            onDidReceiveMessage: jest.fn((cb: any) => {
                messageHandler = cb;
                return { dispose: jest.fn() };
            }),
        };
        (vscode.window.createWebviewPanel as jest.Mock).mockReturnValue({
            title: '',
            reveal: jest.fn(),
            dispose: jest.fn(),
            onDidDispose: jest.fn().mockReturnValue({ dispose: jest.fn() }),
            webview: mockWebview,
        });

        const analysis: TraceCaptureAnalysis = {
            capturePath: '/ws/cap.esptrace',
            chip: 'esp32c5',
            elfPath: '/ws/fw.elf',
            cores: [makeCore(4)],
        };
        const onOpenLocation = jest.fn();
        const onExport = jest.fn();
        const panel = new TraceWebviewPanel();
        panel.show(analysis, { onOpenLocation, onExport });

        expect(vscode.window.createWebviewPanel).toHaveBeenCalledWith(
            'pioarduinoTraceInspector',
            'ESP32 Trace: cap.esptrace',
            vscode.ViewColumn.One,
            expect.objectContaining({ enableScripts: true })
        );

        const cspMatch = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(mockWebview.html);
        expect(cspMatch).not.toBeNull();
        const csp = cspMatch![1];
        expect(csp).toContain("default-src 'none'");
        const scriptSrcMatch = /script-src\s+'nonce-([a-f0-9]+)'/.exec(csp);
        expect(scriptSrcMatch).not.toBeNull();
        expect(mockWebview.html).toContain(`<script nonce="${scriptSrcMatch![1]}">`);

        messageHandler?.({ type: 'openLocation', file: '/ws/src/main.c', line: 10 });
        expect(onOpenLocation).toHaveBeenCalledWith('/ws/src/main.c', 10, '/ws/fw.elf');

        messageHandler?.({ type: 'export', kind: 'speedscope', coreId: 0 });
        expect(onExport).toHaveBeenCalledWith('speedscope', 0, false);

        messageHandler?.({ type: 'export', kind: 'speedscope', coreId: 0, saveToFile: true });
        expect(onExport).toHaveBeenCalledWith('speedscope', 0, true);

        messageHandler?.({ type: 'requestInstructions', coreId: 0, page: 0, pageSize: 2 });
        expect(postMessage).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'instructionsPage', coreId: 0, totalMatched: 4 })
        );
    });

    test('filterAndPaginateEvents jumps to core.origin.fault rather than an earlier non-fault trap', () => {
        const core = makeCore(6);
        const faultTrap = { event: 'trap', cause: 5, epc: 0x42000100, interrupt: false };
        core.events = [
            { event: 'trap', cause: 11, epc: 0x42000010, interrupt: false } as any,
            ...core.events.slice(0, 4),
            faultTrap as any,
        ];
        (core.origin as any).fault = faultTrap;

        const jumped = filterAndPaginateEvents(core, { page: 0, pageSize: 3, jumpToFault: true });
        expect(jumped.page).toBe(1);
    });

    test('trap rows carry the readable cause name', () => {
        const core = makeCore(3);
        const page = filterAndPaginateEvents(core, { page: 0, pageSize: 10 });
        expect(page.rows[2].detail).toBe('trap cause=5 (load access fault)');
        expect(filterAndPaginateEvents(core, { page: 0, pageSize: 10, filter: 'access fault' }).totalMatched).toBe(1);
    });

    test('rows are built once per core, not on every page or filter request', () => {
        const core = makeCore(50);
        const symbolAt = jest.fn(() => 'app_main');
        (core.image as any).symbolAt = symbolAt;
        filterAndPaginateEvents(core, { page: 0, pageSize: 10 });
        const calls = symbolAt.mock.calls.length;
        expect(calls).toBeGreaterThanOrEqual(50);
        filterAndPaginateEvents(core, { page: 3, pageSize: 10 });
        filterAndPaginateEvents(core, { page: 0, pageSize: 10, filter: '0x42' });
        filterAndPaginateEvents(core, { page: 0, pageSize: 10, jumpToFault: true });
        expect(symbolAt.mock.calls.length).toBe(calls);
    });

    test('Jump to Fault finds the fault inside filtered results', () => {
        const core = makeCore(30);
        const result = filterAndPaginateEvents(core, { page: 0, pageSize: 5, filter: 'cause', jumpToFault: true });
        expect(result.totalMatched).toBe(1);
        expect(result.page).toBe(0);
        expect(result.rows[0].kind).toBe('trap');
    });

    test('stream status, bank switches and fault name reach the webview payload', () => {
        const mockWebview = {
            html: '',
            postMessage: jest.fn().mockResolvedValue(true),
            onDidReceiveMessage: jest.fn().mockReturnValue({ dispose: jest.fn() }),
        };
        (vscode.window.createWebviewPanel as jest.Mock).mockReturnValue({
            title: '',
            reveal: jest.fn(),
            dispose: jest.fn(),
            onDidDispose: jest.fn().mockReturnValue({ dispose: jest.fn() }),
            webview: mockWebview,
        });
        const core = makeCore(4);
        (core as any).note = { ...core.note, stream_end: 'panic', end_state: 'stopped', end_error: 'none' };
        (core as any).diag = { ...core.diag, gaps: 12, gap_reasons: new Map([['epoch_boundary', 10]]) };
        (core.origin as any).fault = core.events[3];
        new TraceWebviewPanel().show(
            { capturePath: '/ws/s.esptrace', chip: 'esp32c5', cores: [core] },
            { onOpenLocation: jest.fn(), onExport: jest.fn() }
        );
        const json = /const data = (\{.*\});/.exec(mockWebview.html);
        expect(json).not.toBeNull();
        const data = JSON.parse(json![1]);
        expect(data.cores[0].epochBoundaries).toBe(10);
        expect(data.cores[0].stream).toMatchObject({ end: 'panic', problem: true });
        expect(data.cores[0].origin.causeText).toBe('cause=5 (load access fault)');
    });

    test('instruction pages echo the request sequence number', () => {
        let handler: ((msg: any) => void) | undefined;
        const postMessage = jest.fn().mockResolvedValue(true);
        (vscode.window.createWebviewPanel as jest.Mock).mockReturnValue({
            title: '',
            reveal: jest.fn(),
            dispose: jest.fn(),
            onDidDispose: jest.fn().mockReturnValue({ dispose: jest.fn() }),
            webview: {
                html: '',
                postMessage,
                onDidReceiveMessage: jest.fn((cb: any) => {
                    handler = cb;
                    return { dispose: jest.fn() };
                }),
            },
        });
        new TraceWebviewPanel().show(
            { capturePath: '/ws/c.esptrace', chip: 'esp32c5', cores: [makeCore(4)] },
            { onOpenLocation: jest.fn(), onExport: jest.fn() }
        );
        handler?.({ type: 'requestInstructions', seq: 7, coreId: 0, page: 0, pageSize: 2 });
        expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'instructionsPage', seq: 7 }));
    });

    test('lastBeforeFault keeps the last N instructions up to the first fault', () => {
        const core = makeCore(20); // 19 instructions, then the fault trap
        const result = filterAndPaginateEvents(core, { page: 0, pageSize: 50, lastBeforeFault: 5 });
        expect(result.window).toEqual({ start: 14, end: 20, instructions: 5, endsAtFault: true });
        expect(result.rows.map((r) => r.index)).toEqual([14, 15, 16, 17, 18, 19]);
        expect(result.rows[5].kind).toBe('trap');
    });

    test('lastBeforeFault without a fault ends at the end of the trace, and ignores events after the fault', () => {
        const noFault = makeCore(10);
        (noFault as any).events = noFault.events.slice(0, 9);
        const w = filterAndPaginateEvents(noFault, { page: 0, pageSize: 50, lastBeforeFault: 3 });
        expect(w.window).toMatchObject({ start: 6, end: 9, endsAtFault: false });

        const after = makeCore(6);
        (after as any).events = [...after.events, { event: 'instruction', pc: 0x42001000, length: 2, cls: 0, link: 0 }];
        const r = filterAndPaginateEvents(after, { page: 0, pageSize: 50, lastBeforeFault: 100 });
        expect(r.window).toMatchObject({ start: 0, end: 6, instructions: 5 });
        expect(r.rows).toHaveLength(6);
    });

    test('buildFlameTree folds stacks and merges tiny frames', () => {
        const stacks = new Map<string, number>([
            [JSON.stringify(['main', 'work']), 600],
            [JSON.stringify(['main', 'idle']), 399],
            [JSON.stringify(['main', 'tiny']), 1],
        ]);
        const root = buildFlameTree(stacks);
        expect(root.total).toBe(1000);
        expect(root.children.map((c) => c.name)).toEqual(['main']);
        const main = root.children[0];
        expect(main.children.map((c) => [c.name, c.total])).toEqual([
            ['work', 600],
            ['idle', 399],
            ['(1 other)', 1],
        ]);
    });

    test('payload carries blocks, flame tree and overview details', () => {
        const mockWebview = {
            html: '',
            postMessage: jest.fn().mockResolvedValue(true),
            onDidReceiveMessage: jest.fn().mockReturnValue({ dispose: jest.fn() }),
        };
        (vscode.window.createWebviewPanel as jest.Mock).mockReturnValue({
            title: '',
            reveal: jest.fn(),
            dispose: jest.fn(),
            onDidDispose: jest.fn().mockReturnValue({ dispose: jest.fn() }),
            webview: mockWebview,
        });
        const core = makeCore(4);
        (core.stats as any).block_hits = new Map([[JSON.stringify(['app_main', 0x42000000]), 3]]);
        (core as any).profile = { runs: [[['app_main'], 3]], instructions: 3 };
        (core as any).note = { ...core.note, packet_format: 'efficient_trace_2_0', wrap_state: 'wrapped', chip_revision: 1 };
        (core as any).diag = { ...core.diag, root_cause: 'fifo overflow', top_gap_reasons: [['untraced', 2]], warning_reasons: [] };
        new TraceWebviewPanel().show(
            { capturePath: '/ws/c.esptrace', chip: 'esp32c5', cores: [core] },
            { onOpenLocation: jest.fn(), onExport: jest.fn() }
        );
        const data = JSON.parse(/const data = (\{.*\});/.exec(mockWebview.html)![1]);
        const c = data.cores[0];
        expect(c.blocks).toEqual([
            { func: 'app_main', pcText: '0x42000000', count: 3, pct: '100.00', file: '/ws/src/main.c', line: 10 },
        ]);
        expect(c.flame).toMatchObject({ total: 3, children: [{ name: 'app_main', total: 3 }] });
        expect(c.note).toMatchObject({ packetFormat: 'efficient_trace_2_0', wrapState: 'wrapped', chipRevision: '0x0001' });
        expect(c.diagnostics).toMatchObject({ rootCause: 'fifo overflow', gapReasons: [['untraced', 2]] });
        expect(mockWebview.html).toContain('role="tablist"');
        expect(mockWebview.html).toContain('id="rangeSelect"');
    });
});

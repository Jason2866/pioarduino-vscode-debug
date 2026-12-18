import * as path from 'path';
import * as vscode from 'vscode';
import { HistoryEntry, HistoryKind, iterEntries } from '../trace/analysis/history';
import { UNRESOLVED_FILE } from '../trace/analysis/stats';
import { TraceCaptureAnalysis, TraceCoreAnalysis } from '../trace/commands';
import { isSyntheticSourcePath } from '../trace/elf/locationPath';
import { epochBoundaryCount, streamStatus, trapCauseLabel } from './trace_format';

export type TraceTreeNodeKind =
    | 'actions'
    | 'action'
    | 'capture'
    | 'core'
    | 'diagnostics'
    | 'faultGroup'
    | 'hotspots'
    | 'history'
    | 'leaf';

export class TraceTreeItem extends vscode.TreeItem {
    constructor(
        label: string,
        collapsibleState: vscode.TreeItemCollapsibleState,
        public readonly kind: TraceTreeNodeKind,
        public readonly core?: TraceCoreAnalysis,
        public readonly children?: TraceTreeItem[]
    ) {
        super(label, collapsibleState);
        this.contextValue = kind;
    }
}

/** A capture OpenOCD is recording, started from this window. */
export interface CaptureState {
    file: string;
    mode: string;
    startedAt: number;
}

const HISTORY_ICONS: Partial<Record<string, string>> = {
    [HistoryKind.START]: 'debug-start',
    [HistoryKind.CALL]: 'arrow-right',
    [HistoryKind.TAIL_CALL]: 'arrow-small-right',
    [HistoryKind.RETURN]: 'arrow-left',
    [HistoryKind.INTERRUPT]: 'zap',
    [HistoryKind.ECALL]: 'symbol-event',
    [HistoryKind.TRAP_RETURN]: 'reply',
    [HistoryKind.CONTEXT_SWITCH]: 'arrow-swap',
    [HistoryKind.FAULT]: 'error',
    [HistoryKind.GAP]: 'debug-disconnect',
};

function fmtAddr(pc: number): string {
    return `0x${(pc >>> 0).toString(16).padStart(8, '0')}`;
}

function makeLocationCommand(
    file: string,
    line: number,
    elfPath?: string
): vscode.Command | undefined {
    if (!file || line <= 0 || isSyntheticSourcePath(file)) {
        return undefined;
    }
    return {
        command: 'platformio-debug.trace.openLocation',
        title: 'Open Source Location',
        arguments: [{ file, line, elfPath }],
    };
}

/** Sidebar TreeDataProvider for ESP32 RISC-V trace captures and analysis. */
export class TraceTreeProvider implements vscode.TreeDataProvider<TraceTreeItem> {
    private readonly _onDidChangeTreeData = new vscode.EventEmitter<TraceTreeItem | undefined | void>();
    readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

    private analysis: TraceCaptureAnalysis | undefined;
    private captureState: CaptureState | undefined;

    /** Record whether OpenOCD is capturing, so the actions offer Stop or Start and Dump. */
    setCaptureState(state: CaptureState | undefined): void {
        this.captureState = state;
        this.refresh();
    }

    getCaptureState(): CaptureState | undefined {
        return this.captureState;
    }

    setCapture(analysis: TraceCaptureAnalysis | undefined): void {
        this.analysis = analysis;
        this.refresh();
    }

    getCapture(): TraceCaptureAnalysis | undefined {
        return this.analysis;
    }

    clear(): void {
        this.analysis = undefined;
        this.refresh();
    }

    refresh(): void {
        this._onDidChangeTreeData.fire();
    }

    getTreeItem(element: TraceTreeItem): vscode.TreeItem {
        return element;
    }

    getChildren(element?: TraceTreeItem): TraceTreeItem[] {
        if (!element) {
            const roots: TraceTreeItem[] = [this.buildActionsNode()];
            if (this.analysis) {
                roots.push(this.buildCaptureNode(this.analysis));
            }
            return roots;
        }
        if (element.children) {
            return element.children;
        }
        return [];
    }

    private buildActionsNode(): TraceTreeItem {
        const items: TraceTreeItem[] = [
            this.actionItem('Open Capture in Inspector…', 'platformio-debug.trace.loadCapture', 'folder-opened'),
            this.actionItem('Show Capture Header…', 'platformio-debug.trace.inspectCapture', 'info'),
            this.actionItem('Open Capture Folder', 'platformio-debug.trace.openCaptureFolder', 'folder'),
        ];

        if (this.analysis) {
            items.splice(1, 0, this.actionItem('Show Loaded Capture', 'platformio-debug.trace.openInspector', 'preview'));
            items.push(this.actionItem('Clear Loaded Capture', 'platformio-debug.trace.clearCapture', 'clear-all'));
        }

        const session = vscode.debug.activeDebugSession;
        if (session && session.type === 'platformio-debug') {
            items.push(this.actionItem('Probe OpenOCD Trace', 'platformio-debug.trace.probeCapture', 'plug'));
            const state = this.captureState;
            if (state) {
                // OpenOCD refuses a dump while its own capture runs, so only Stop is offered
                const stop = this.actionItem('Stop Capture', 'platformio-debug.trace.stopCapture', 'debug-stop');
                stop.description = `recording · ${state.mode} · ${path.basename(state.file)}`;
                stop.tooltip = `Recording since ${new Date(state.startedAt).toLocaleTimeString()} to ${state.file}`;
                stop.iconPath = new vscode.ThemeIcon('record', new vscode.ThemeColor('debugIcon.stopForeground'));
                items.push(stop);
            } else {
                const mode = vscode.workspace.getConfiguration('platformio-debug').get<Record<string, any>>('trace', {})?.mode;
                const start = this.actionItem('Start Capture', 'platformio-debug.trace.startCapture', 'record');
                start.description = mode === 'stream' ? 'stream' : 'loop';
                items.push(start, this.actionItem('Dump Capture', 'platformio-debug.trace.dumpCapture', 'save'));
            }
        }

        const group = new TraceTreeItem(
            'Trace Actions',
            vscode.TreeItemCollapsibleState.Expanded,
            'actions',
            undefined,
            items
        );
        return group;
    }

    private actionItem(label: string, command: string, icon?: string): TraceTreeItem {
        const item = new TraceTreeItem(label, vscode.TreeItemCollapsibleState.None, 'action');
        item.command = { command, title: label };
        if (icon) {
            item.iconPath = new vscode.ThemeIcon(icon);
        }
        return item;
    }

    private buildCaptureNode(analysis: TraceCaptureAnalysis): TraceTreeItem {
        const children: TraceTreeItem[] = [
            this.actionItem('Open Full Trace Inspector', 'platformio-debug.trace.openInspector', 'preview'),
            ...analysis.cores.map((core) => this.buildCoreNode(core, analysis.elfPath)),
        ];
        const node = new TraceTreeItem(
            path.basename(analysis.capturePath),
            vscode.TreeItemCollapsibleState.Expanded,
            'capture',
            undefined,
            children
        );
        const stream = analysis.cores.length > 0 ? streamStatus(analysis.cores[0].note) : undefined;
        node.description =
            `${analysis.chip} · ${analysis.cores.length} core(s)` + (stream ? ` · stream end=${stream.end}` : '');
        node.tooltip = stream ? `${analysis.capturePath}\n${stream.text}` : analysis.capturePath;
        if (stream?.problem) {
            node.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'));
        }
        return node;
    }

    private buildCoreNode(core: TraceCoreAnalysis, elfPath?: string): TraceTreeItem {
        const children: TraceTreeItem[] = [
            this.buildDiagnosticsNode(core),
            this.buildFaultNode(core, elfPath),
            this.buildHotspotsNode(core, elfPath),
            this.buildHistoryNode(core, elfPath),
        ];
        const node = new TraceTreeItem(
            `Core ${core.coreId}`,
            vscode.TreeItemCollapsibleState.Expanded,
            'core',
            core,
            children
        );
        const bankSwitches = epochBoundaryCount(core.diag);
        node.description =
            `${core.diag.instructions} insns · ${core.diag.traps} traps · ${core.diag.gaps - bankSwitches} gaps` +
            (bankSwitches > 0 ? ` · ${bankSwitches} bank switches` : '');
        return node;
    }

    private buildDiagnosticsNode(core: TraceCoreAnalysis): TraceTreeItem {
        const d = core.diag;
        const stream = streamStatus(core.note);
        const bankSwitches = epochBoundaryCount(d);
        const lines = [
            `Instructions: ${d.instructions}`,
            `Syncs: ${d.syncs}`,
            `Traps: ${d.traps}`,
            stream ? `Gaps: ${d.gaps - bankSwitches} (excl. bank switches)` : `Gaps: ${d.gaps}`,
            ...(stream ? [`Bank switches: ${bankSwitches}`] : []),
            `Warnings: ${d.warnings}`,
            `ELF SHA: ${core.note.elf_sha_status}`,
        ];
        const rows = lines.map((text) => new TraceTreeItem(text, vscode.TreeItemCollapsibleState.None, 'leaf'));
        if (stream) {
            const item = new TraceTreeItem(
                `Stream end: ${stream.end}`,
                vscode.TreeItemCollapsibleState.None,
                'leaf'
            );
            if (stream.state !== undefined) {
                item.description = `state=${stream.state} · error=${stream.error}`;
            }
            if (stream.problem) {
                item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'));
                item.tooltip = 'The stream did not end cleanly; the end of the trace may be missing.';
            }
            rows.unshift(item);
        }

        return new TraceTreeItem(
            'Diagnostics',
            vscode.TreeItemCollapsibleState.Collapsed,
            'diagnostics',
            core,
            rows
        );
    }

    private buildFaultNode(core: TraceCoreAnalysis, elfPath?: string): TraceTreeItem {
        const win = core.origin;
        if (!win.fault) {
            return new TraceTreeItem(
                'Fault & Origin (none)',
                vscode.TreeItemCollapsibleState.None,
                'faultGroup',
                core
            );
        }

        const fault = win.fault;
        const children: TraceTreeItem[] = [];
        const epc = fault.epc;
        const epcSym = epc !== undefined ? core.image?.symbolAt(epc) : undefined;
        const epcLoc = epc !== undefined ? core.resolver.resolve(epc) : undefined;
        const faultItem = new TraceTreeItem(
            `Fault ${trapCauseLabel(fault.cause, fault.interrupt)} epc=${epc !== undefined ? fmtAddr(epc) : 'none'}`,
            vscode.TreeItemCollapsibleState.None,
            'leaf'
        );
        if (epcSym || epcLoc) {
            faultItem.description = [epcSym, epcLoc ? `${path.basename(epcLoc.file)}:${epcLoc.line}` : undefined]
                .filter(Boolean)
                .join(' · ');
        }
        if (epcLoc) {
            faultItem.command = makeLocationCommand(epcLoc.file, epcLoc.line, elfPath);
        }
        children.push(faultItem);

        const calls = win.stackCalls(new Map());
        if (calls.length > 0) {
            const callItems = calls.map((call) => {
                const sym = core.image?.symbolAt(call.pc) ?? fmtAddr(call.pc);
                const loc = core.resolver.resolve(call.pc);
                const item = new TraceTreeItem(sym, vscode.TreeItemCollapsibleState.None, 'leaf');
                item.description = loc ? `${path.basename(loc.file)}:${loc.line}` : fmtAddr(call.pc);
                if (loc) {
                    item.command = makeLocationCommand(loc.file, loc.line, elfPath);
                }
                return item;
            });
            children.push(
                new TraceTreeItem(
                    `Unreturned Calls (${calls.length})`,
                    vscode.TreeItemCollapsibleState.Collapsed,
                    'leaf',
                    core,
                    callItems
                )
            );
        }

        const faultSym = epc !== undefined ? core.image?.symbolAt(epc) : undefined;
        const branches = win.branches(
            faultSym !== undefined ? (pc) => core.image?.symbolAt(pc) === faultSym : () => true
        );
        if (branches.length > 0) {
            const branchItems = branches.map((br) => {
                const loc = core.resolver.resolve(br.pc);
                const item = new TraceTreeItem(
                    `${fmtAddr(br.pc)} (${br.taken ? 'taken' : 'not taken'})`,
                    vscode.TreeItemCollapsibleState.None,
                    'leaf'
                );
                if (loc) {
                    item.description = `${path.basename(loc.file)}:${loc.line}`;
                    item.command = makeLocationCommand(loc.file, loc.line, elfPath);
                }
                return item;
            });
            children.push(
                new TraceTreeItem(
                    `Recent Branches (${branches.length})`,
                    vscode.TreeItemCollapsibleState.Collapsed,
                    'leaf',
                    core,
                    branchItems
                )
            );
        }

        return new TraceTreeItem(
            'Fault & Origin',
            vscode.TreeItemCollapsibleState.Expanded,
            'faultGroup',
            core,
            children
        );
    }

    private buildHotspotsNode(core: TraceCoreAnalysis, elfPath?: string): TraceTreeItem {
        const total = core.stats.total_instructions || 1;
        const ranked = [...core.stats.sample_hits.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 10);

        const items = ranked.map(([key, count]) => {
            const [func, file, line] = JSON.parse(key) as [string, string, number];
            const pct = ((100 * count) / total).toFixed(1);
            const item = new TraceTreeItem(func, vscode.TreeItemCollapsibleState.None, 'leaf');
            const locSuffix = file !== UNRESOLVED_FILE && line > 0 ? ` · ${path.basename(file)}:${line}` : '';
            item.description = `${pct}% (${count})${locSuffix}`;
            item.command = makeLocationCommand(file, line, elfPath);
            return item;
        });

        return new TraceTreeItem(
            `Top Hotspots (${items.length})`,
            vscode.TreeItemCollapsibleState.Collapsed,
            'hotspots',
            core,
            items
        );
    }

    private buildHistoryNode(core: TraceCoreAnalysis, elfPath?: string): TraceTreeItem {
        const entries = [...iterEntries(core.history.items)].slice(-20);
        const roots = nestHistory(entries).map((node) => this.historyItem(node, core, elfPath));
        return new TraceTreeItem(
            `Call History (${entries.length})`,
            vscode.TreeItemCollapsibleState.Collapsed,
            'history',
            core,
            roots
        );
    }

    private historyItem(node: HistoryNode, core: TraceCoreAnalysis, elfPath?: string): TraceTreeItem {
        const entry = node.entry;
        const sym = entry.pc !== undefined ? core.image?.symbolAt(entry.pc) ?? fmtAddr(entry.pc) : entry.kind;
        const loc = entry.pc !== undefined ? core.resolver.resolve(entry.pc) : undefined;
        const children = node.children.map((child) => this.historyItem(child, core, elfPath));
        const item = new TraceTreeItem(
            sym,
            children.length > 0 ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None,
            'leaf',
            undefined,
            children.length > 0 ? children : undefined
        );
        const kind = entry.kind.replace(/_/g, ' ');
        item.description = loc ? `${kind} · ${path.basename(loc.file)}:${loc.line}` : kind;
        const icon = HISTORY_ICONS[entry.kind];
        if (icon) {
            item.iconPath = new vscode.ThemeIcon(icon);
        }
        if (loc) {
            item.command = makeLocationCommand(loc.file, loc.line, elfPath);
        }
        return item;
    }
}

interface HistoryNode {
    entry: HistoryEntry;
    children: HistoryNode[];
}

/**
 * Nest a flat run of history entries by depth: an entry is a child of the
 * closest earlier entry of the same segment at a smaller depth. Entries with
 * no such parent, as at the start of a window or after a segment change,
 * stay at the top level.
 */
export function nestHistory(entries: readonly HistoryEntry[]): HistoryNode[] {
    const roots: HistoryNode[] = [];
    const stack: HistoryNode[] = [];
    for (const entry of entries) {
        while (
            stack.length > 0 &&
            (stack[stack.length - 1].entry.segment !== entry.segment ||
                stack[stack.length - 1].entry.depth >= entry.depth)
        ) {
            stack.pop();
        }
        const node: HistoryNode = { entry, children: [] };
        if (stack.length > 0) {
            stack[stack.length - 1].children.push(node);
        } else {
            roots.push(node);
        }
        stack.push(node);
    }
    return roots;
}

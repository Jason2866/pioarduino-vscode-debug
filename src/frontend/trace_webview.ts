import * as crypto from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import { isFault, iterEntries } from '../trace/analysis/history';
import { RegisterStep } from '../trace/analysis/origin';
import { profileStacks } from '../trace/analysis/profile';
import { UNRESOLVED_FILE } from '../trace/analysis/stats';
import { TraceCaptureAnalysis, TraceCoreAnalysis } from '../trace/commands';
import { decodeAt } from '../trace/decoder/semantics';
import { InsnClass, TraceEvent } from '../trace/ir/events';
import { epochBoundaryCount, formatBytes, insnDisplayText, streamStatus, trapCauseLabel } from './trace_format';
import { TraceCaptureNote } from '../trace/ir/capture_note';

export type TraceExportKind = 'decode' | 'stats' | 'historyJson' | 'historyText' | 'folded' | 'speedscope' | 'origin';

export interface TraceWebviewCallbacks {
    onOpenLocation: (file: string, line: number, elfPath?: string) => void;
    onExport: (kind: TraceExportKind, coreId: number, saveToFile?: boolean) => void;
}

export interface InstructionRow {
    index: number;
    kind: TraceEvent['event'];
    pcText: string;
    detail: string;
    symbol?: string;
    file?: string;
    line?: number;
}

export interface InstructionPageResult {
    /** Events the window keeps when `lastBeforeFault` is set, undefined otherwise. */
    window?: { start: number; end: number; instructions: number; endsAtFault: boolean };
    page: number;
    pageSize: number;
    totalPages: number;
    totalMatched: number;
    rows: InstructionRow[];
}

export function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

const INSN_CLASS_NAMES: Record<number, string> = {
    [InsnClass.NONE]: 'instruction',
    [InsnClass.BRANCH]: 'branch',
    [InsnClass.JUMP]: 'jump',
    [InsnClass.UNINFERABLE]: 'indirect jump',
    [InsnClass.TRAP]: 'trap instruction',
};

function fmtAddr(pc: number): string {
    return `0x${(pc >>> 0).toString(16).padStart(8, '0')}`;
}

function eventToRow(ev: TraceEvent, index: number, core: TraceCoreAnalysis): InstructionRow {
    if (ev.event === 'instruction') {
        const sym = core.image?.symbolAt(ev.pc);
        const loc = core.resolver.resolve(ev.pc);
        const decoded = core.image && typeof core.image.read === 'function' ? decodeAt(core.image, ev.pc) : undefined;
        const detail = decoded
            ? insnDisplayText(decoded, ev.pc)
            : `${ev.length}-byte ${INSN_CLASS_NAMES[ev.cls] ?? 'instruction'} (code not in the ELF)`;
        return {
            index,
            kind: 'instruction',
            pcText: fmtAddr(ev.pc),
            detail,
            symbol: sym,
            file: loc?.file,
            line: loc?.line,
        };
    }
    if (ev.event === 'sync') {
        const sym = core.image?.symbolAt(ev.pc);
        const loc = core.resolver.resolve(ev.pc);
        return {
            index,
            kind: 'sync',
            pcText: fmtAddr(ev.pc),
            detail: `sync priv=${ev.privilege}`,
            symbol: sym,
            file: loc?.file,
            line: loc?.line,
        };
    }
    if (ev.event === 'trap') {
        const pc = ev.epc ?? ev.handler_pc;
        const sym = pc !== undefined ? core.image?.symbolAt(pc) : undefined;
        const loc = pc !== undefined ? core.resolver.resolve(pc) : undefined;
        return {
            index,
            kind: 'trap',
            pcText: pc !== undefined ? fmtAddr(pc) : '--------',
            detail: `trap ${trapCauseLabel(ev.cause, ev.interrupt)}`,
            symbol: sym,
            file: loc?.file,
            line: loc?.line,
        };
    }
    if (ev.event === 'gap') {
        return {
            index,
            kind: 'gap',
            pcText: '--------',
            detail: `gap: ${ev.reason} (${ev.detail})`,
        };
    }
    if (ev.event === 'warning') {
        return {
            index,
            kind: 'warning',
            pcText: '--------',
            detail: `warning: ${ev.kind} (${ev.detail})`,
        };
    }
    return {
        index,
        kind: 'boundary',
        pcText: '--------',
        detail: `boundary: ${ev.kind}`,
    };
}

interface CoreRows {
    rows: InstructionRow[];
    /** Lower-cased search text of each row. */
    haystacks: string[];
    /** Row index of the fault the Jump to Fault button targets, -1 when there is none. */
    faultIndex: number;
    /** Index of the first fault trap, where a last-N window ends (as `decode --last`), -1 when there is none. */
    firstFaultIndex: number;
}

// Rows are built once per analysed core: disassembly and source lookup for every
// event is too slow to repeat on each page change or filter keystroke.
const rowCache = new WeakMap<TraceCoreAnalysis, CoreRows>();

function coreRows(core: TraceCoreAnalysis): CoreRows {
    let cached = rowCache.get(core);
    if (cached === undefined) {
        const rows: InstructionRow[] = new Array(core.events.length);
        const haystacks: string[] = new Array(core.events.length);
        let faultIndex = -1;
        let firstFaultIndex = -1;
        for (let i = 0; i < core.events.length; i++) {
            const ev = core.events[i];
            if (firstFaultIndex === -1 && ev.event === 'trap' && isFault(ev)) {
                firstFaultIndex = i;
            }
            const row = eventToRow(ev, i, core);
            rows[i] = row;
            haystacks[i] = `${row.pcText} ${row.kind} ${row.detail} ${row.symbol ?? ''} ${row.file ?? ''}`.toLowerCase();
            const isJumpTarget =
                core.origin.fault !== undefined ? core.events[i] === core.origin.fault : row.kind === 'trap';
            if (faultIndex === -1 && isJumpTarget) {
                faultIndex = i;
            }
        }
        cached = { rows, haystacks, faultIndex, firstFaultIndex };
        rowCache.set(core, cached);
    }
    return cached;
}

/**
 * Return the event range `decode --last N` shows: the last `last` instructions up to and including the first
 * fault trap, or up to the end of the trace when there is none.
 */
function lastBeforeFaultWindow(
    rows: readonly InstructionRow[],
    firstFaultIndex: number,
    last: number
): { start: number; end: number; instructions: number; endsAtFault: boolean } {
    const end = firstFaultIndex !== -1 ? firstFaultIndex + 1 : rows.length;
    let instructions = 0;
    let start = 0;
    for (let i = end - 1; i >= 0; i--) {
        if (rows[i].kind !== 'instruction') {
            continue;
        }
        if (instructions === last) {
            start = i + 1;
            break;
        }
        instructions++;
    }
    return { start, end, instructions, endsAtFault: firstFaultIndex !== -1 };
}

/** Filter and paginate a core's trace events for the webview Instructions tab. */
export function filterAndPaginateEvents(
    core: TraceCoreAnalysis,
    options: { page: number; pageSize: number; filter?: string; jumpToFault?: boolean; lastBeforeFault?: number }
): InstructionPageResult {
    const pageSize = Math.max(1, Math.min(2000, Math.floor(options.pageSize || 500)));
    const query = (options.filter ?? '').trim().toLowerCase();
    const { rows, haystacks, faultIndex, firstFaultIndex } = coreRows(core);

    const last = options.lastBeforeFault;
    const window =
        typeof last === 'number' && Number.isInteger(last) && last > 0
            ? lastBeforeFaultWindow(rows, firstFaultIndex, last)
            : undefined;
    const from = window?.start ?? 0;
    const to = window?.end ?? rows.length;

    let matched: InstructionRow[] = window ? rows.slice(from, to) : rows;
    let firstFaultMatchIdx = faultIndex >= from && faultIndex < to ? faultIndex - from : -1;
    if (query) {
        matched = [];
        firstFaultMatchIdx = -1;
        for (let i = from; i < to; i++) {
            if (!haystacks[i].includes(query)) {
                continue;
            }
            if (i === faultIndex) {
                firstFaultMatchIdx = matched.length;
            }
            matched.push(rows[i]);
        }
    }

    const totalMatched = matched.length;
    const totalPages = Math.max(1, Math.ceil(totalMatched / pageSize));
    let page = Math.max(0, Math.min(totalPages - 1, Math.floor(options.page || 0)));
    if (options.jumpToFault && firstFaultMatchIdx !== -1) {
        page = Math.floor(firstFaultMatchIdx / pageSize);
    }

    const start = page * pageSize;
    return {
        window,
        page,
        pageSize,
        totalPages,
        totalMatched,
        rows: matched.slice(start, start + pageSize),
    };
}

export interface FlameNode {
    name: string;
    /** Instructions in this frame and every frame it called. */
    total: number;
    children: FlameNode[];
}

// Frames below this share of their root are merged into "(other)", keeping the payload and DOM small
const FLAME_MIN_SHARE = 0.002;

/** Fold profile stacks (JSON-encoded, outermost frame first) into a call tree for the flame view. */
export function buildFlameTree(stacks: ReadonlyMap<string, number>): FlameNode {
    const root: FlameNode = { name: 'all', total: 0, children: [] };
    for (const [key, count] of stacks) {
        root.total += count;
        let node = root;
        for (const name of JSON.parse(key) as string[]) {
            let child = node.children.find((c) => c.name === name);
            if (child === undefined) {
                child = { name, total: 0, children: [] };
                node.children.push(child);
            }
            child.total += count;
            node = child;
        }
    }
    const minTotal = root.total * FLAME_MIN_SHARE;
    const prune = (node: FlameNode): void => {
        node.children.sort((a, b) => b.total - a.total);
        const kept = node.children.filter((c) => c.total >= minTotal);
        const other = node.children.length - kept.length;
        if (other > 0) {
            const total = node.children.filter((c) => c.total < minTotal).reduce((acc, c) => acc + c.total, 0);
            kept.push({ name: `(${other} other)`, total, children: [] });
        }
        node.children = kept;
        kept.forEach(prune);
    };
    prune(root);
    return root;
}

/** WebviewPanel inspector for ESP32 RISC-V trace captures with clickable source links. */
/** Stream status for the webview, with the skipped byte count already formatted. */
function streamPayload(note: TraceCaptureNote) {
    const s = streamStatus(note);
    if (s === undefined) {
        return undefined;
    }
    return { ...s, skipped: s.skipped ? { ...s.skipped, bytesText: formatBytes(s.skipped.bytes) } : undefined };
}

export class TraceWebviewPanel {
    private panel: vscode.WebviewPanel | undefined;
    private analysis: TraceCaptureAnalysis | undefined;
    private callbacks: TraceWebviewCallbacks | undefined;

    show(
        analysis: TraceCaptureAnalysis,
        callbacks: TraceWebviewCallbacks,
        registersByCore?: ReadonlyMap<number, ReadonlyMap<number, number>>,
        registerNote?: string
    ): void {
        this.analysis = analysis;
        this.callbacks = callbacks;

        const title = `ESP32 Trace: ${path.basename(analysis.capturePath)}`;
        if (this.panel) {
            this.panel.title = title;
            this.panel.reveal(vscode.ViewColumn.One);
        } else {
            this.panel = vscode.window.createWebviewPanel(
                'pioarduinoTraceInspector',
                title,
                vscode.ViewColumn.One,
                { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] }
            );
            this.panel.onDidDispose(() => {
                this.panel = undefined;
            });
            this.panel.webview.onDidReceiveMessage((msg) => this.handleMessage(msg));
        }

        this.panel.webview.html = this.buildHtml(analysis, registersByCore, registerNote);
    }

    dispose(): void {
        this.panel?.dispose();
        this.panel = undefined;
    }

    private handleMessage(msg: any): void {
        if (!msg || typeof msg !== 'object' || !this.analysis || !this.callbacks) {
            return;
        }
        if (msg.type === 'openLocation' && typeof msg.file === 'string' && typeof msg.line === 'number') {
            this.callbacks.onOpenLocation(msg.file, msg.line, this.analysis.elfPath);
            return;
        }
        if (msg.type === 'export' && typeof msg.kind === 'string' && typeof msg.coreId === 'number') {
            this.callbacks.onExport(msg.kind as TraceExportKind, msg.coreId, msg.saveToFile === true);
            return;
        }
        if (msg.type === 'requestInstructions' && typeof msg.coreId === 'number') {
            const core = this.analysis.cores.find((c) => c.coreId === msg.coreId) ?? this.analysis.cores[0];
            if (!core) {
                return;
            }
            const result = filterAndPaginateEvents(core, {
                page: typeof msg.page === 'number' ? msg.page : 0,
                pageSize: typeof msg.pageSize === 'number' ? msg.pageSize : 500,
                filter: typeof msg.filter === 'string' ? msg.filter : '',
                jumpToFault: msg.jumpToFault === true,
                lastBeforeFault: typeof msg.lastBeforeFault === 'number' ? msg.lastBeforeFault : undefined,
            });
            const seq = typeof msg.seq === 'number' ? msg.seq : undefined;
            void this.panel?.webview.postMessage({ type: 'instructionsPage', coreId: core.coreId, seq, ...result });
        }
    }

    private serializeStep(step: RegisterStep, core: TraceCoreAnalysis): any {
        const loc = step.pc !== undefined ? core.resolver.resolve(step.pc) : undefined;
        return {
            reg: step.reg,
            kind: step.kind,
            valueText: step.value !== undefined ? fmtAddr(step.value) : undefined,
            instruction: step.instruction,
            pcText: step.pc !== undefined ? fmtAddr(step.pc) : undefined,
            file: loc?.file,
            line: loc?.line,
            crossed: step.crossed,
            stop: step.stop,
            detail: step.detail,
            sources: step.sources.map((s) => this.serializeStep(s, core)),
        };
    }

    private buildCorePayload(
        core: TraceCoreAnalysis,
        registers?: ReadonlyMap<number, number>,
        registerNote?: string
    ) {
        const total = core.stats.total_instructions || 1;
        const stats = [...core.stats.sample_hits.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 100)
            .map(([key, count]) => {
                const [func, file, line] = JSON.parse(key) as [string, string, number];
                return {
                    func,
                    count,
                    pct: ((100 * count) / total).toFixed(2),
                    file: file !== UNRESOLVED_FILE ? file : undefined,
                    line: line > 0 ? line : undefined,
                };
            });

        const blocks = [...core.stats.block_hits.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 100)
            .map(([key, count]) => {
                const [func, pc] = JSON.parse(key) as [string, number];
                const loc = core.resolver.resolve(pc);
                return {
                    func,
                    pcText: fmtAddr(pc),
                    count,
                    pct: ((100 * count) / total).toFixed(2),
                    file: loc?.file,
                    line: loc?.line,
                };
            });

        const history = [...iterEntries(core.history.items)].map((entry) => {
            const sym = entry.pc !== undefined ? core.image?.symbolAt(entry.pc) ?? fmtAddr(entry.pc) : entry.kind;
            const loc = entry.pc !== undefined ? core.resolver.resolve(entry.pc) : undefined;
            return {
                depth: entry.depth,
                kind: entry.kind,
                sym,
                pcText: entry.pc !== undefined ? fmtAddr(entry.pc) : '',
                file: loc?.file,
                line: loc?.line,
            };
        });

        const profileTotal = core.profile.instructions || 1;
        const flame = buildFlameTree(profileStacks(core.profile));
        const profile = [...profileStacks(core.profile).entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 80)
            .map(([key, count]) => ({
                stack: (JSON.parse(key) as string[]).join(' ; '),
                count,
                pct: ((100 * count) / profileTotal).toFixed(2),
            }));

        const win = core.origin;
        const fault = win.fault;
        const faultLoc = fault?.epc !== undefined ? core.resolver.resolve(fault.epc) : undefined;
        const faultSym = fault?.epc !== undefined ? core.image?.symbolAt(fault.epc) : undefined;
        const originRoot = fault && registers && registers.size > 0 ? win.origin(registers) : undefined;
        const origin = {
            hasFault: fault !== undefined,
            causeText: fault ? trapCauseLabel(fault.cause, fault.interrupt) : undefined,
            epcText: fault?.epc !== undefined ? fmtAddr(fault.epc) : 'none',
            tvalText: fault?.tval !== undefined ? fmtAddr(fault.tval) : 'none',
            windowComplete: win.complete,
            faultSym,
            faultFile: faultLoc?.file,
            faultLine: faultLoc?.line,
            calls: win.stackCalls(registers ?? new Map()).map((c) => {
                const loc = core.resolver.resolve(c.pc);
                return {
                    pcText: fmtAddr(c.pc),
                    sym: core.image?.symbolAt(c.pc) ?? fmtAddr(c.pc),
                    spText: fmtAddr(c.sp),
                    file: loc?.file,
                    line: loc?.line,
                };
            }),
            branches: win
                .branches(faultSym !== undefined ? (pc) => core.image?.symbolAt(pc) === faultSym : () => true)
                .map((b) => {
                    const loc = core.resolver.resolve(b.pc);
                    return {
                        pcText: fmtAddr(b.pc),
                        taken: b.taken,
                        file: loc?.file,
                        line: loc?.line,
                    };
                }),
            registerRoot: originRoot ? this.serializeStep(originRoot, core) : undefined,
            registerNote,
        };

        return {
            coreId: core.coreId,
            diag: core.diag,
            epochBoundaries: epochBoundaryCount(core.diag),
            stream: streamPayload(core.note),
            note: {
                chip: core.note.chip,
                elfShaStatus: core.note.elf_sha_status,
                source: core.note.source,
                packetFormat: core.note.packet_format,
                addressMode: core.note.address_mode,
                memoryMode: core.note.memory_mode,
                wrapState: core.note.wrap_state,
                wrapReason: core.note.wrap_reason,
                captureReason: core.note.capture_reason,
                chipRevision:
                    core.note.chip_revision !== undefined
                        ? `0x${core.note.chip_revision.toString(16).padStart(4, '0')}`
                        : undefined,
                capacity: core.note.capacity,
            },
            diagnostics: {
                rootCause: core.diag.root_cause,
                hint: core.diag.hint,
                gapReasons: core.diag.top_gap_reasons ?? [],
                warningReasons: core.diag.warning_reasons ?? [],
            },
            firstPage: filterAndPaginateEvents(core, { page: 0, pageSize: 500 }),
            stats,
            blocks,
            history,
            profile,
            flame,
            origin,
        };
    }

    private buildHtml(
        analysis: TraceCaptureAnalysis,
        registersByCore?: ReadonlyMap<number, ReadonlyMap<number, number>>,
        registerNote?: string
    ): string {
        const nonce = crypto.randomBytes(16).toString('hex');
        const payload = {
            capturePath: analysis.capturePath,
            captureName: path.basename(analysis.capturePath),
            chip: analysis.chip,
            elfPath: analysis.elfPath ?? '(none)',
            romElfPath: analysis.romElfPath ?? '(none)',
            cores: analysis.cores.map((c) => this.buildCorePayload(c, registersByCore?.get(c.coreId), registerNote)),
        };
        const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');

        return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
<title>${escapeHtml(path.basename(analysis.capturePath))}</title>
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); margin: 0; padding: 12px 16px; }
  h2 { margin: 0 0 8px 0; font-size: 15px; }
  .bar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 12px; }
  .tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--vscode-panel-border); margin-bottom: 12px; }
  .tab { background: transparent; color: var(--vscode-foreground); border: none; padding: 6px 12px; cursor: pointer; border-bottom: 2px solid transparent; }
  .tab.active { border-bottom-color: var(--vscode-focusBorder); font-weight: 600; }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 4px 10px; cursor: pointer; border-radius: 2px; }
  button:hover { background: var(--vscode-button-hoverBackground); }
  input, select { background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); padding: 4px 8px; }
  table { width: 100%; border-collapse: collapse; font-family: var(--vscode-editor-font-family); font-size: 12px; }
  th, td { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border); }
  th { position: sticky; top: 0; background: var(--vscode-editor-background); }
  a.src { color: var(--vscode-textLink-foreground); cursor: pointer; text-decoration: underline; }
  a.src:focus, .tab:focus, th button:focus, .fbar:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
  th button { background: none; color: inherit; font: inherit; font-weight: 600; padding: 0; border: none; cursor: pointer; }
  th button:hover { background: none; text-decoration: underline; }
  .sorted-asc::after { content: ' \\25B2'; } .sorted-desc::after { content: ' \\25BC'; }
  .seg { display: inline-flex; } .seg button { border-radius: 0; background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  .seg button[aria-pressed="true"] { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .pctbar { display: inline-block; height: 8px; background: var(--vscode-charts-blue, var(--vscode-focusBorder)); vertical-align: middle; margin-left: 6px; opacity: 0.7; }
  dl.meta { display: grid; grid-template-columns: max-content 1fr; gap: 2px 12px; margin: 0 0 12px 0; }
  dl.meta dt { opacity: 0.8; } dl.meta dd { margin: 0; font-family: var(--vscode-editor-font-family); }
  .flame { font-family: var(--vscode-editor-font-family); font-size: 11px; margin-bottom: 12px; }
  .fnode { display: flex; flex-direction: column; min-width: 0; }
  .fkids { display: flex; }
  .fbar { height: 18px; line-height: 18px; margin: 1px; padding: 0 4px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; cursor: pointer; color: #000; border-radius: 2px; }
  .fbar:hover { filter: brightness(1.15); }
  .fspacer { flex-shrink: 0; }
  #flameCrumbs { margin-bottom: 6px; }
  a.crumb { color: var(--vscode-textLink-foreground); }
  .sub { font-size: 11px; opacity: 0.8; }
  .row-trap { background: var(--vscode-inputValidation-errorBackground); }
  .row-gap, .row-warning { background: var(--vscode-inputValidation-warningBackground); }
  .cards { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 12px; }
  .card { border: 1px solid var(--vscode-panel-border); padding: 8px 12px; border-radius: 4px; min-width: 110px; }
  .card .num { font-size: 18px; font-weight: 600; }
  .card .sub { font-size: 11px; opacity: 0.8; }
  .status { padding: 6px 10px; border-radius: 4px; margin-bottom: 12px; border: 1px solid var(--vscode-panel-border); }
  .status.problem { background: var(--vscode-inputValidation-warningBackground); border-color: var(--vscode-inputValidation-warningBorder); }
  .hidden { display: none; }
</style>
</head>
<body>
  <div class="bar">
    <h2 id="title"></h2>
    <label>Core: <select id="coreSelect"></select></label>
  </div>
  <div class="tabs" role="tablist" aria-label="Trace views">
    <button class="tab active" role="tab" id="tabbtn-overview" aria-controls="tab-overview" aria-selected="true" data-tab="overview">Overview</button>
    <button class="tab" role="tab" id="tabbtn-instructions" aria-controls="tab-instructions" aria-selected="false" tabindex="-1" data-tab="instructions">Instructions</button>
    <button class="tab" role="tab" id="tabbtn-history" aria-controls="tab-history" aria-selected="false" tabindex="-1" data-tab="history">History</button>
    <button class="tab" role="tab" id="tabbtn-stats" aria-controls="tab-stats" aria-selected="false" tabindex="-1" data-tab="stats">Stats</button>
    <button class="tab" role="tab" id="tabbtn-profile" aria-controls="tab-profile" aria-selected="false" tabindex="-1" data-tab="profile">Profile</button>
    <button class="tab" role="tab" id="tabbtn-origin" aria-controls="tab-origin" aria-selected="false" tabindex="-1" data-tab="origin">Fault Origin</button>
  </div>
  <div id="tab-overview" role="tabpanel" aria-labelledby="tabbtn-overview"></div>
  <div id="tab-instructions" role="tabpanel" aria-labelledby="tabbtn-instructions" class="hidden">
    <div class="bar">
      <input id="insnFilter" aria-label="Filter instructions" placeholder="Filter PC, symbol, mnemonic, gap…" />
      <label>Range: <select id="rangeSelect">
        <option value="0">Whole trace</option>
        <option value="50">Last 50 before fault</option>
        <option value="200">Last 200 before fault</option>
        <option value="1000">Last 1000 before fault</option>
      </select></label>
      <button id="jumpFaultBtn">Jump to Fault</button>
      <button id="prevPageBtn">Prev</button>
      <span id="pageInfo" aria-live="polite"></span>
      <button id="nextPageBtn">Next</button>
      <button id="exportDecodeBtn">Open Text</button>
    </div>
    <table><thead><tr><th>#</th><th>PC</th><th>Event</th><th>Symbol</th><th>Source</th></tr></thead><tbody id="insnBody"></tbody></table>
  </div>
  <div id="tab-history" role="tabpanel" aria-labelledby="tabbtn-history" class="hidden">
    <div class="bar"><button id="exportHistTextBtn">Open Text</button><button id="exportHistJsonBtn">Open JSON</button><button id="saveHistJsonBtn">Save JSON…</button></div>
    <table><thead><tr><th>Kind</th><th>Symbol</th><th>PC</th><th>Source</th></tr></thead><tbody id="histBody"></tbody></table>
  </div>
  <div id="tab-stats" role="tabpanel" aria-labelledby="tabbtn-stats" class="hidden">
    <div class="bar">
      <span class="seg" role="group" aria-label="Stats granularity"><button id="statsFuncBtn" aria-pressed="true">Functions</button><button id="statsBlockBtn" aria-pressed="false">Basic blocks</button></span>
      <button id="exportStatsBtn">Open Text</button>
    </div>
    <table><thead id="statsHead"></thead><tbody id="statsBody"></tbody></table>
  </div>
  <div id="tab-profile" role="tabpanel" aria-labelledby="tabbtn-profile" class="hidden">
    <div class="bar"><button id="exportFoldedBtn">Open Folded</button><button id="saveFoldedBtn">Save Folded…</button><button id="exportSpeedscopeBtn">Open Speedscope JSON</button><button id="saveSpeedscopeBtn">Save Speedscope…</button></div>
    <div id="flameCrumbs"></div>
    <div id="flame" class="flame" aria-label="Flame graph, click a frame to zoom"></div>
    <details><summary>Top stacks</summary>
      <table><thead><tr><th>%</th><th>Count</th><th>Stack</th></tr></thead><tbody id="profileBody"></tbody></table>
    </details>
  </div>
  <div id="tab-origin" role="tabpanel" aria-labelledby="tabbtn-origin" class="hidden">
    <div class="bar"><button id="exportOriginBtn">Open Text</button></div>
    <div id="originBody"></div>
  </div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const data = ${safeJson};
let activeCoreId = data.cores[0]?.coreId ?? 0;
let currentPage = 0;

function esc(s) {
  return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}
function linkHtml(file, line) {
  if (!file || !line) return '';
  const base = file.split(/[\\\\/]/).pop();
  return '<a class="src" href="#" title="' + esc(file + ':' + line) + '" data-file="' + esc(file) + '" data-line="' + line + '">' + esc(base + ':' + line) + '</a>';
}
function activeCore() {
  return data.cores.find(c => c.coreId === activeCoreId) || data.cores[0];
}
document.body.addEventListener('click', (e) => {
  const a = e.target.closest('a.src');
  if (a) {
    e.preventDefault();
    vscode.postMessage({ type: 'openLocation', file: a.dataset.file, line: Number(a.dataset.line) });
  }
});
const tabs = Array.from(document.querySelectorAll('.tab'));
function selectTab(btn, focus) {
  tabs.forEach(b => {
    const on = b === btn;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
    b.tabIndex = on ? 0 : -1;
    document.getElementById('tab-' + b.dataset.tab).classList.toggle('hidden', !on);
  });
  if (focus) btn.focus();
}
tabs.forEach((btn, i) => {
  btn.addEventListener('click', () => selectTab(btn, false));
  btn.addEventListener('keydown', (e) => {
    let next = -1;
    if (e.key === 'ArrowRight') next = (i + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') next = (i - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    if (next !== -1) { e.preventDefault(); selectTab(tabs[next], true); }
  });
});

document.getElementById('title').textContent = data.captureName + ' (' + data.chip + ')';
const sel = document.getElementById('coreSelect');
data.cores.forEach(c => {
  const opt = document.createElement('option');
  opt.value = String(c.coreId);
  opt.textContent = 'Core ' + c.coreId;
  sel.appendChild(opt);
});
sel.addEventListener('change', () => { activeCoreId = Number(sel.value); currentPage = 0; flamePath = []; renderAll(); reqPage(0, false); });

function card(num, label, sub) {
  return '<div class="card"><div class="num">' + num + '</div><div>' + esc(label) + '</div>' + (sub ? '<div class="sub">' + esc(sub) + '</div>' : '') + '</div>';
}
function renderOverview(c) {
  const d = c.diag;
  const s = c.stream;
  const streamHtml = s
    ? '<div class="status' + (s.problem ? ' problem' : '') + '"><b>Stream capture:</b> ended with <b>' + esc(s.end) + '</b>' +
      (s.state !== undefined ? ' · core state ' + esc(s.state) + ' · error ' + esc(s.error) : '') +
      (s.problem ? ' · the end of the trace may be missing' : '') + '</div>' +
      (s.skipped ? '<div class="status"><b>Only the end of the stream is decoded:</b> ' + s.skipped.banks + ' earlier banks (' + esc(s.skipped.bytesText) + ') were skipped. Set <code>platformio-debug.trace.maxStreamBytes</code> higher, or to 0, to decode more.</div>' : '')
    : '';
  const lostGaps = d.gaps - c.epochBoundaries;
  const n = c.note;
  const dg = c.diagnostics;
  const row = (k, v) => v === undefined || v === null || v === '' ? '' : '<dt>' + esc(k) + '</dt><dd>' + esc(v) + '</dd>';
  const reasons = (list) => list.map(([k, v]) => esc(k) + ' ×' + v).join(', ');
  const diagHtml =
    (dg.rootCause ? '<p><b>Likely cause:</b> ' + esc(dg.rootCause) + '</p>' : '') +
    (dg.hint ? '<p><b>Hint:</b> ' + esc(dg.hint) + '</p>' : '') +
    (dg.gapReasons.length ? '<p><b>Gap reasons:</b> ' + reasons(dg.gapReasons) + '</p>' : '') +
    (dg.warningReasons.length ? '<p><b>Warnings:</b> ' + reasons(dg.warningReasons) + '</p>' : '');
  document.getElementById('tab-overview').innerHTML =
    streamHtml +
    '<div class="cards">' +
    card(d.instructions, 'Instructions') +
    card(d.syncs, 'Syncs') +
    card(d.traps, 'Traps') +
    card(lostGaps, 'Gaps', s ? 'excl. bank switches' : '') +
    (s ? card(c.epochBoundaries, 'Bank switches', 'one per streamed bank') : '') +
    card(d.warnings, 'Warnings') +
    '</div>' +
    diagHtml +
    '<dl class="meta">' +
    row('Capture', data.capturePath) +
    row('Chip', (n.chip || data.chip) + (n.chipRevision ? '  revision ' + n.chipRevision : '')) +
    row('Packet format', n.packetFormat + (n.addressMode ? '  address mode ' + n.addressMode : '')) +
    row('Buffer', n.memoryMode + '  ' + n.capacity + ' bytes  wrap ' + n.wrapState + (n.wrapReason ? ' (' + n.wrapReason + ')' : '')) +
    row('Capture reason', n.captureReason) +
    row('ELF', data.elfPath + '  (SHA ' + n.elfShaStatus + ')') +
    row('ROM ELF', data.romElfPath) +
    '</dl>';
}
function renderInstructions(pageData) {
  currentPage = pageData.page;
  const w = pageData.window;
  const windowText = w ? ' · ' + w.instructions + ' instructions up to ' + (w.endsAtFault ? 'the fault' : 'the end of the trace') : '';
  document.getElementById('pageInfo').textContent = 'Page ' + (pageData.page + 1) + ' / ' + pageData.totalPages + ' (' + pageData.totalMatched + ' rows' + windowText + ')';
  document.getElementById('insnBody').innerHTML = pageData.rows.map(r =>
    '<tr class="row-' + esc(r.kind) + '"><td>' + r.index + '</td><td>' + esc(r.pcText) + '</td><td>' + esc(r.detail) + '</td><td>' + esc(r.symbol || '') + '</td><td>' + linkHtml(r.file, r.line) + '</td></tr>'
  ).join('');
}
function renderHistory(c) {
  document.getElementById('histBody').innerHTML = c.history.map(h =>
    '<tr><td>' + esc(String(h.kind).replace(/_/g, ' ')) + '</td><td style="padding-left:' + (8 + Math.min(h.depth, 12) * 14) + 'px">' + esc(h.sym) + '</td><td>' + esc(h.pcText) + '</td><td>' + linkHtml(h.file, h.line) + '</td></tr>'
  ).join('');
}
let statsMode = 'func';
let statsSort = { key: 'count', dir: -1 };
const STATS_COLUMNS = {
  func: [['count', '%'], ['count', 'Count'], ['func', 'Function'], ['file', 'Source']],
  block: [['count', '%'], ['count', 'Count'], ['func', 'Function'], ['pcText', 'Block PC'], ['file', 'Source']],
};
function sourceKey(r) { return r.file ? (r.file.split(/[\\/]/).pop() + ':' + String(r.line).padStart(8, '0')) : '~'; }
function renderStats(c) {
  const rows = (statsMode === 'func' ? c.stats : c.blocks).slice();
  const k = statsSort.key;
  rows.sort((a, b) => {
    const va = k === 'file' ? sourceKey(a) : a[k];
    const vb = k === 'file' ? sourceKey(b) : b[k];
    return (va < vb ? -1 : va > vb ? 1 : 0) * statsSort.dir;
  });
  const cols = STATS_COLUMNS[statsMode];
  document.getElementById('statsHead').innerHTML = '<tr>' + cols.map(([key, label]) => {
    const active = key === k && (label !== '%');
    const cls = active ? (statsSort.dir < 0 ? 'sorted-desc' : 'sorted-asc') : '';
    const aria = active ? (statsSort.dir < 0 ? 'descending' : 'ascending') : 'none';
    return '<th aria-sort="' + aria + '"><button class="' + cls + '" data-sort="' + key + '">' + esc(label) + '</button></th>';
  }).join('') + '</tr>';
  const maxPct = rows.reduce((m, r) => Math.max(m, Number(r.pct)), 0) || 1;
  document.getElementById('statsBody').innerHTML = rows.map(s =>
    '<tr><td>' + s.pct + '%<span class="pctbar" style="width:' + Math.round(60 * Number(s.pct) / maxPct) + 'px"></span></td><td>' + s.count + '</td><td>' + esc(s.func) + '</td>' +
    (statsMode === 'block' ? '<td>' + esc(s.pcText) + '</td>' : '') +
    '<td>' + linkHtml(s.file, s.line) + '</td></tr>'
  ).join('');
}
document.getElementById('statsHead').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-sort]');
  if (!b) return;
  const key = b.dataset.sort;
  statsSort = statsSort.key === key ? { key, dir: -statsSort.dir } : { key, dir: key === 'count' ? -1 : 1 };
  renderStats(activeCore());
});
function setStatsMode(mode) {
  statsMode = mode;
  document.getElementById('statsFuncBtn').setAttribute('aria-pressed', mode === 'func' ? 'true' : 'false');
  document.getElementById('statsBlockBtn').setAttribute('aria-pressed', mode === 'block' ? 'true' : 'false');
  renderStats(activeCore());
}
document.getElementById('statsFuncBtn').addEventListener('click', () => setStatsMode('func'));
document.getElementById('statsBlockBtn').addEventListener('click', () => setStatsMode('block'));

// Flame graph: each frame's width is its share of the zoomed frame, children start under their caller
let flamePath = [];
function flameColor(name) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return 'hsl(' + (10 + (h % 45)) + ', 75%, ' + (60 + (h % 15)) + '%)';
}
// Frames below FLAME_MIN_VIEW of the zoomed view are left out, their names only shown above FLAME_LABEL_VIEW
const FLAME_MIN_VIEW = 0.004;
const FLAME_LABEL_VIEW = 0.025;
function flameNodeHtml(node, parentTotal, viewTotal, pathIdx) {
  const pct = 100 * node.total / parentTotal;
  const kids = node.children
    .map((ch, i) => [ch, i])
    .filter(([ch]) => ch.total / viewTotal >= FLAME_MIN_VIEW)
    .map(([ch, i]) => flameNodeHtml(ch, node.total, viewTotal, pathIdx.concat(i)))
    .join('');
  const share = (100 * node.total / flameRootTotal).toFixed(2);
  const label = node.total / viewTotal >= FLAME_LABEL_VIEW ? esc(node.name) : '';
  return '<div class="fnode" style="width:' + pct + '%">' +
    '<div class="fbar" tabindex="0" role="button" data-path="' + pathIdx.join('.') + '" style="background:' + flameColor(node.name) + '" title="' + esc(node.name + ' — ' + node.total + ' instructions, ' + share + '% of all') + '" aria-label="' + esc(node.name + ', ' + share + ' percent') + '">' + label + '</div>' +
    (kids ? '<div class="fkids">' + kids + '</div>' : '') + '</div>';
}
let flameRootTotal = 1;
function flameAt(root, pathIdx) {
  let node = root;
  for (const i of pathIdx) node = node.children[i];
  return node;
}
function renderFlame(c) {
  const root = c.flame;
  const el = document.getElementById('flame');
  if (!root || root.total === 0) { el.innerHTML = '<p>No profile samples.</p>'; document.getElementById('flameCrumbs').innerHTML = ''; return; }
  flameRootTotal = root.total;
  const node = flameAt(root, flamePath);
  el.innerHTML = flameNodeHtml(node, node.total, node.total, flamePath);
  const crumbs = [];
  let walk = root;
  crumbs.push('<a class="crumb" href="#" data-depth="0">all</a>');
  flamePath.forEach((i, d) => { walk = walk.children[i]; crumbs.push('<a class="crumb" href="#" data-depth="' + (d + 1) + '">' + esc(walk.name) + '</a>'); });
  document.getElementById('flameCrumbs').innerHTML = 'Zoom: ' + crumbs.join(' › ') + (flamePath.length ? '' : ' <span class="sub">(click a frame to zoom in)</span>');
}
function zoomFlame(target) {
  const p = target.dataset.path;
  flamePath = p === '' ? [] : p.split('.').map(Number);
  renderFlame(activeCore());
}
document.getElementById('flame').addEventListener('click', (e) => {
  const bar = e.target.closest('.fbar');
  if (bar) zoomFlame(bar);
});
document.getElementById('flame').addEventListener('keydown', (e) => {
  const bar = e.target.closest('.fbar');
  if (bar && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); zoomFlame(bar); }
});
document.getElementById('flameCrumbs').addEventListener('click', (e) => {
  const a = e.target.closest('a.crumb');
  if (!a) return;
  e.preventDefault();
  flamePath = flamePath.slice(0, Number(a.dataset.depth));
  renderFlame(activeCore());
});
function renderProfile(c) {
  renderFlame(c);
  document.getElementById('profileBody').innerHTML = c.profile.map(p =>
    '<tr><td>' + p.pct + '%</td><td>' + p.count + '</td><td>' + esc(p.stack) + '</td></tr>'
  ).join('');
}
function renderStepHtml(s) {
  let meta = 'r' + s.reg + ' ' + esc(s.kind);
  if (s.valueText) meta += ' val=' + esc(s.valueText);
  if (s.instruction) meta += ' "' + esc(s.instruction) + '"';
  if (s.pcText) meta += ' at ' + esc(s.pcText);
  if (s.stop) meta += ' stop=' + esc(s.stop);
  const loc = linkHtml(s.file, s.line);
  const kids = (s.sources || []).map(renderStepHtml).join('');
  return '<li>' + meta + (loc ? ' ' + loc : '') + (kids ? '<ul>' + kids + '</ul>' : '') + '</li>';
}
function renderOrigin(c) {
  const o = c.origin;
  if (!o.hasFault) {
    document.getElementById('originBody').innerHTML = '<p>No fault trap found in capture.</p>';
    return;
  }
  const calls = o.calls.map(x => '<li>' + esc(x.sym) + ' (' + esc(x.pcText) + ') ' + linkHtml(x.file, x.line) + '</li>').join('');
  const branches = o.branches.map(b => '<li>' + esc(b.pcText) + ' ' + (b.taken ? 'taken' : 'not taken') + ' ' + linkHtml(b.file, b.line) + '</li>').join('');
  const regTitle = o.registerNote ? 'Register Provenance (' + esc(o.registerNote) + ')' : 'Register Provenance';
  const regHtml = o.registerRoot ? '<h3>' + regTitle + '</h3><ul>' + renderStepHtml(o.registerRoot) + '</ul>' : '';
  document.getElementById('originBody').innerHTML =
    '<p><b>Fault:</b> ' + esc(o.causeText) + ' epc=' + esc(o.epcText) + ' ' + esc(o.faultSym || '') + ' ' + linkHtml(o.faultFile, o.faultLine) + ' tval=' + esc(o.tvalText) + ' complete=' + o.windowComplete + '</p>' +
    '<h3>Unreturned Calls (' + o.calls.length + ')</h3><ul>' + (calls || '<li>(none)</li>') + '</ul>' +
    '<h3>Recent Branches (' + o.branches.length + ')</h3><ul>' + (branches || '<li>(none)</li>') + '</ul>' +
    regHtml;
}
function renderAll() {
  const c = activeCore();
  if (!c) return;
  renderOverview(c);
  renderInstructions(c.firstPage);
  renderHistory(c);
  renderStats(c);
  renderProfile(c);
  renderOrigin(c);
}
let requestSeq = 0;
let filterTimer;
function reqPage(page, jumpToFault) {
  clearTimeout(filterTimer);
  requestSeq++;
  const last = Number(document.getElementById('rangeSelect').value) || undefined;
  vscode.postMessage({ type: 'requestInstructions', seq: requestSeq, coreId: activeCoreId, page, pageSize: 500, filter: document.getElementById('insnFilter').value, jumpToFault, lastBeforeFault: last });
}
document.getElementById('prevPageBtn').addEventListener('click', () => reqPage(Math.max(0, currentPage - 1), false));
document.getElementById('nextPageBtn').addEventListener('click', () => reqPage(currentPage + 1, false));
document.getElementById('jumpFaultBtn').addEventListener('click', () => reqPage(0, true));
document.getElementById('rangeSelect').addEventListener('change', () => reqPage(0, false));
document.getElementById('insnFilter').addEventListener('input', () => {
  clearTimeout(filterTimer);
  filterTimer = setTimeout(() => reqPage(0, false), 200);
});
document.getElementById('exportDecodeBtn').addEventListener('click', () => vscode.postMessage({ type: 'export', kind: 'decode', coreId: activeCoreId }));
document.getElementById('exportHistTextBtn').addEventListener('click', () => vscode.postMessage({ type: 'export', kind: 'historyText', coreId: activeCoreId }));
document.getElementById('exportHistJsonBtn').addEventListener('click', () => vscode.postMessage({ type: 'export', kind: 'historyJson', coreId: activeCoreId }));
document.getElementById('saveHistJsonBtn').addEventListener('click', () => vscode.postMessage({ type: 'export', kind: 'historyJson', coreId: activeCoreId, saveToFile: true }));
document.getElementById('exportStatsBtn').addEventListener('click', () => vscode.postMessage({ type: 'export', kind: 'stats', coreId: activeCoreId }));
document.getElementById('exportFoldedBtn').addEventListener('click', () => vscode.postMessage({ type: 'export', kind: 'folded', coreId: activeCoreId }));
document.getElementById('saveFoldedBtn').addEventListener('click', () => vscode.postMessage({ type: 'export', kind: 'folded', coreId: activeCoreId, saveToFile: true }));
document.getElementById('exportSpeedscopeBtn').addEventListener('click', () => vscode.postMessage({ type: 'export', kind: 'speedscope', coreId: activeCoreId }));
document.getElementById('saveSpeedscopeBtn').addEventListener('click', () => vscode.postMessage({ type: 'export', kind: 'speedscope', coreId: activeCoreId, saveToFile: true }));
document.getElementById('exportOriginBtn').addEventListener('click', () => vscode.postMessage({ type: 'export', kind: 'origin', coreId: activeCoreId }));

window.addEventListener('message', (event) => {
  const msg = event.data;
  // Drop answers to older requests, so a slow page cannot overwrite a newer one
  if (msg && msg.type === 'instructionsPage' && msg.coreId === activeCoreId && (msg.seq === undefined || msg.seq === requestSeq)) {
    renderInstructions(msg);
  }
});
renderAll();
</script>
</body>
</html>`;
    }
}

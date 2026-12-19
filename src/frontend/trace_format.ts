// Shared labels for the trace TreeView and Webview inspector.

import { causeName } from '../trace/analysis/history';
import { TraceDiagnostic } from '../trace/analysis/diagnostics';
import { GapReason } from '../trace/decoder/reconstruct';
import { TraceCaptureNote } from '../trace/ir/capture_note';
import { regName } from '../trace/decoder/encoding';
import { InsnInfo, insnText } from '../trace/decoder/semantics';

/** Trap description with the readable mcause name, e.g. `cause=2 (illegal instruction)`. */
export function trapCauseLabel(cause: number | undefined, interrupt: boolean): string {
    if (cause === undefined) {
        return 'cause=none';
    }
    return `cause=${cause} (${interrupt ? 'interrupt' : causeName(cause, false)})`;
}

/** Gaps that are bank switches of a stream capture rather than lost trace. */
export function epochBoundaryCount(diag: TraceDiagnostic): number {
    return diag.gap_reasons?.get(GapReason.EPOCH_BOUNDARY) ?? 0;
}

export interface StreamStatusView {
    /** TERMINAL status, or `unterminated`. */
    end: string;
    state?: string;
    error?: string;
    /** The stream did not end cleanly: not `stop`, or the core ended in another state or with an error. */
    problem: boolean;
    /** Earlier banks left out by `platformio-debug.trace.maxStreamBytes`, undefined when none were. */
    skipped?: { banks: number; bytes: number };
    /** One-line summary, e.g. `stream end=panic · state=stopped · error=none`. */
    text: string;
}

/** Byte count as B, KB or MB with one decimal. */
export function formatBytes(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Stream end of a version 2 capture, undefined for a snapshot capture. */
export function streamStatus(note: TraceCaptureNote): StreamStatusView | undefined {
    if (note.stream_end === undefined) {
        return undefined;
    }
    const parts = [`stream end=${note.stream_end}`];
    if (note.end_state !== undefined) {
        parts.push(`state=${note.end_state}`, `error=${note.end_error}`);
    }
    const skipped =
        note.stream_skipped_epochs !== undefined && note.stream_skipped_epochs > 0
            ? { banks: note.stream_skipped_epochs, bytes: note.stream_skipped_bytes ?? 0 }
            : undefined;
    if (skipped) {
        parts.push(`${skipped.banks} earlier banks skipped`);
    }
    const problem =
        note.stream_end !== 'stop' ||
        (note.end_state !== undefined && note.end_state !== 'stopped') ||
        (note.end_error !== undefined && note.end_error !== 'none');
    return {
        end: note.stream_end,
        state: note.end_state,
        error: note.end_error,
        problem,
        skipped,
        text: parts.join(' · '),
    };
}

// ---------------------------------------------------------------------------
// Instruction text for the inspector
// ---------------------------------------------------------------------------

// Branch aliases objdump prints when rs2 (first table) or rs1 (second table) is zero
const BRANCH_ZERO_ALIAS: Record<string, string> = { beq: 'beqz', bne: 'bnez', blt: 'bltz', bge: 'bgez' };
const BRANCH_ZERO_RS1_ALIAS: Record<string, string> = { blt: 'bgtz', bge: 'blez' };
// Zbs/Zbb immediate forms, whose immediate objdump prints in hex
const HEX_IMM_NAMES = new Set(['bclri', 'bseti', 'binvi', 'bexti', 'rori']);
const FP_REG_NAMES = [
    'ft0', 'ft1', 'ft2', 'ft3', 'ft4', 'ft5', 'ft6', 'ft7', 'fs0', 'fs1', 'fa0', 'fa1', 'fa2', 'fa3', 'fa4', 'fa5',
    'fa6', 'fa7', 'fs2', 'fs3', 'fs4', 'fs5', 'fs6', 'fs7', 'fs8', 'fs9', 'fs10', 'fs11', 'ft8', 'ft9', 'ft10', 'ft11',
];
// Standard CSRs objdump prints by name; vendor CSRs stay hex as objdump prints them
const CSR_NAMES: Record<number, string> = {
    0x001: 'fflags', 0x002: 'frm', 0x003: 'fcsr',
    0x300: 'mstatus', 0x301: 'misa', 0x302: 'medeleg', 0x303: 'mideleg', 0x304: 'mie', 0x305: 'mtvec', 0x306: 'mcounteren', 0x320: 'mcountinhibit',
    0x340: 'mscratch', 0x341: 'mepc', 0x342: 'mcause', 0x343: 'mtval', 0x344: 'mip',
    0x7a0: 'tselect', 0x7a1: 'tdata1', 0x7a2: 'tdata2', 0x7a3: 'tdata3', 0x7a5: 'tcontrol',
    0x7b0: 'dcsr', 0x7b1: 'dpc', 0x7b2: 'dscratch0', 0x7b3: 'dscratch1',
    0xb00: 'mcycle', 0xb02: 'minstret', 0xb80: 'mcycleh', 0xb82: 'minstreth',
    0xc00: 'cycle', 0xc01: 'time', 0xc02: 'instret', 0xc80: 'cycleh', 0xc81: 'timeh', 0xc82: 'instreth',
    0xf11: 'mvendorid', 0xf12: 'marchid', 0xf13: 'mimpid', 0xf14: 'mhartid',
};
for (let i = 0; i < 4; i++) {
    CSR_NAMES[0x3a0 + i] = `pmpcfg${i}`;
}
for (let i = 0; i < 16; i++) {
    CSR_NAMES[0x3b0 + i] = `pmpaddr${i}`;
}
// Float CSR reads and writes have their own aliases
const FCSR_READ: Record<number, string> = { 0x001: 'frflags', 0x002: 'frrm', 0x003: 'frcsr' };
const FCSR_WRITE: Record<number, string> = { 0x001: 'fsflags', 0x002: 'fsrm', 0x003: 'fscsr' };
// Counter reads have the rdcycle/rdtime/rdinstret aliases
const COUNTER_READ: Record<number, string> = {
    0xc00: 'rdcycle', 0xc01: 'rdtime', 0xc02: 'rdinstret', 0xc80: 'rdcycleh', 0xc81: 'rdtimeh', 0xc82: 'rdinstreth',
};

function csrName(csr: number): string {
    return CSR_NAMES[csr] ?? hex(csr);
}

/** csrrw/csrrs/csrrc and their immediate forms, with the aliases objdump uses. */
function csrDisplayText(name: string, insn: number, rd: number, rs1: number): string {
    const csr = (insn >>> 20) & 0xfff;
    const imm = name.endsWith('i');
    const src = imm ? String(rs1) : regName(rs1);
    const op = name.slice(4, 5); // w, s or c
    if (!imm && op === 's' && rs1 === 0) {
        const alias = FCSR_READ[csr] ?? COUNTER_READ[csr];
        return alias ? `${alias} ${regName(rd)}` : `csrr ${regName(rd)},${csrName(csr)}`;
    }
    if (rd === 0) {
        if (!imm && op === 'w' && FCSR_WRITE[csr]) {
            return `${FCSR_WRITE[csr]} ${src}`;
        }
        return `csr${op}${imm ? 'i' : ''} ${csrName(csr)},${src}`;
    }
    return `${name} ${regName(rd)},${csrName(csr)},${src}`;
}

function fenceSet(bits: number): string {
    return ['i', 'o', 'r', 'w'].filter((_, i) => bits & (8 >> i)).join('');
}
// cm.mvsa01 / cm.mvas01 encode s0-s7 in three bits
const ZCMP_SREG = [8, 9, 18, 19, 20, 21, 22, 23];

function hex(value: number): string {
    return `0x${(value >>> 0).toString(16)}`;
}

/** Register list of a Zcmp push/pop, as objdump prints it, from its rlist field. */
function zcmpRegList(insn: number): string {
    const rlist = (insn >> 4) & 0xf;
    if (rlist < 4) {
        return '{}';
    }
    if (rlist === 4) {
        return '{ra}';
    }
    if (rlist === 5) {
        return '{ra,s0}';
    }
    const last = rlist === 15 ? 11 : rlist - 5;
    return `{ra,s0-s${last}}`;
}

/**
 * Return the instruction as the inspector shows it: objdump-style text from
 * `insnText` (kept identical to upstream), plus the forms it does not cover,
 * such as branches, Zba/Zbb/Zbs, Zcmp push/pop, CSR, atomics and system
 * instructions.
 */
export function insnDisplayText(info: InsnInfo, pc: number): string {
    const text = insnText(info, pc);
    if (text !== undefined) {
        return text;
    }
    const name = info.mnemonic;
    const r = (reg: number | undefined) => regName(reg ?? 0);
    const insn = info.insn;

    if (name === 'c.beqz' || name === 'c.bnez') {
        return `${name.slice(2)} ${r(info.rs1)},${hex(pc + (info.imm ?? 0))}`;
    }
    if (['beq', 'bne', 'blt', 'bge', 'bltu', 'bgeu'].includes(name)) {
        const target = hex(pc + (info.imm ?? 0));
        if (!info.rs2 && BRANCH_ZERO_ALIAS[name]) {
            return `${BRANCH_ZERO_ALIAS[name]} ${r(info.rs1)},${target}`;
        }
        if (!info.rs1 && BRANCH_ZERO_RS1_ALIAS[name]) {
            return `${BRANCH_ZERO_RS1_ALIAS[name]} ${r(info.rs2)},${target}`;
        }
        return `${name} ${r(info.rs1)},${r(info.rs2)},${target}`;
    }
    if (name === 'cm.push') {
        return `cm.push ${zcmpRegList(insn)},${info.imm ?? 0}`;
    }
    if (name === 'cm.pop' || name === 'cm.popret' || name === 'cm.popretz') {
        return `${name} ${zcmpRegList(insn)},${info.imm ?? 0}`;
    }
    if (name === 'cm.mvsa01' || name === 'cm.mvas01') {
        return `${name} ${regName(ZCMP_SREG[(insn >> 7) & 7])},${regName(ZCMP_SREG[(insn >> 2) & 7])}`;
    }
    if (/^csrr[wsc]i?$/.test(name)) {
        return csrDisplayText(name, insn, (insn >> 7) & 0x1f, (insn >> 15) & 0x1f);
    }
    if (name === 'flw' || name === 'fsw') {
        const fp = name === 'flw' ? (insn >> 7) & 0x1f : (insn >> 20) & 0x1f;
        return `${name} ${FP_REG_NAMES[fp]},${info.imm ?? 0}(${r(info.rs1)})`;
    }
    if (name === 'c.flw' || name === 'c.fsw') {
        return `${name.slice(2)} ${FP_REG_NAMES[8 + ((insn >> 2) & 7)]},${info.imm ?? 0}(${r(info.rs1)})`;
    }
    if (name === 'fence') {
        const pred = (insn >> 24) & 0xf;
        const succ = (insn >> 20) & 0xf;
        return pred === 0xf && succ === 0xf ? 'fence' : `fence ${fenceSet(pred)},${fenceSet(succ)}`;
    }
    if (name === 'c.unimp' || name === 'c.ebreak') {
        return name.slice(2);
    }
    if (name === 'unknown') {
        return `.insn 0x${(insn >>> 0).toString(16).padStart(info.size * 2, '0')}`;
    }
    if (HEX_IMM_NAMES.has(name) && info.imm !== undefined) {
        return `${name} ${r(info.rd)},${r(info.rs1)},${hex(info.imm)}`;
    }
    if (name.startsWith('lr.')) {
        return `${name} ${r(info.rd)},(${r(info.rs1)})`;
    }
    if (name.startsWith('sc.') || name.startsWith('amo')) {
        return `${name} ${r(info.rd)},${r(info.rs2)},(${r(info.rs1)})`;
    }
    if (['mret', 'sret', 'wfi', 'ecall', 'ebreak', 'fence.i', 'c.nop'].includes(name)) {
        return name;
    }
    // Generic register form, e.g. Zba sh2add, Zbs bset/bexti, Zbb orc.b
    const ops: string[] = [];
    if (info.rd !== undefined) {
        ops.push(r(info.rd));
    }
    if (info.rs1 !== undefined) {
        ops.push(r(info.rs1));
    }
    if (info.rs2 !== undefined) {
        ops.push(r(info.rs2));
    } else if (info.imm !== undefined) {
        ops.push(String(info.imm));
    }
    return ops.length ? `${name} ${ops.join(',')}` : name;
}

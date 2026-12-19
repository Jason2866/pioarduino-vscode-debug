// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0
// Ported from esp-riscv-trace esp_riscv_trace/session.py (Apache-2.0), reduced to the
// parts that do not need DWARF/source resolution or the capture-note header.

import * as fs from 'fs';
import * as path from 'path';
import * as abi from './snapshot/abi';
import { chipNameFromId, isRiscvTraceChip } from './snapshot/chip';
import { Capture, ContainerError, StreamCore, StreamStatus, TraceBuffer, epochBuffer, loadCapture } from './containers';
import { RvocError, RvocState, TERMINAL_UNKNOWN, TerminalStatus } from './containers/espt';
import { TraceError } from './errors';
import { CodeImage, ElfImage, ElfImageError } from './elf/image';
import { LinearizedBuffer, linearize } from './decoder/ring';
import { DecoderProfile, resolveProfile } from './decoder/params';
import { TraceEvent } from './ir/events';
import { decodeEpochs, decodeEvents } from './decoder/pipeline';
import { ElfShaStatus, TraceCaptureNote, compareElfSha } from './ir/capture_note';
import { SourceResolver } from './elf/resolver';
import { shortSha } from './exporters/_format';

export class UsageError extends TraceError {}

export class ShaMismatch extends TraceError {
    constructor(
        readonly coreId: number,
        readonly snapshotSha: Buffer | undefined,
        readonly elfSha: Buffer | undefined,
        readonly source?: string
    ) {
        const where = source !== undefined ? ` of ${source}` : '';
        super(
            `ELF SHA-256 mismatch for core ${coreId}${where}. ` +
                `snapshot=${shortSha(snapshotSha)} elf=${shortSha(elfSha)}`
        );
    }
}

export type WarnSink = (message: string) => void;

const defaultWarn: WarnSink = (message) => {
    // eslint-disable-next-line no-console
    console.warn(`[esp-riscv-trace] ${message}`);
};

class StallImage implements CodeImage {
    /** Code image used without an ELF: every read returns `C.JR ra`, an uninferable instruction. */
    private static readonly INSN = Buffer.from([0x82, 0x80]);

    read(_vaddr: number, size: number): Buffer {
        const count = Math.ceil(size / 2);
        return Buffer.concat(Array.from({ length: count }, () => StallImage.INSN)).subarray(0, size);
    }

    symbolAt(_vaddr: number): string | undefined {
        return undefined;
    }
}

export interface Session {
    cap: Capture;
    chip: string;
    elf: ElfImage | undefined;
    image: CodeImage;
    resolver: SourceResolver | undefined;
    forceElf: boolean;
    romElfPath?: string;
    romElfStatus?: string;
    /** Decode at most this many bytes of each stream core, keeping its newest banks. */
    maxStreamBytes?: number;
    warn?: WarnSink;
}

export interface SessionOptions {
    elfPath?: string;
    chip?: string;
    forceElf?: boolean;
    requireElf?: boolean;
    warn?: WarnSink;
    /** Decode at most this many bytes of each stream core, keeping its newest banks. 0 or unset decodes all. */
    maxStreamBytes?: number;
}

export interface CoreViewInit {
    session: Session;
    coreId: number;
    addressMode: abi.AddressMode;
    profile: DecoderProfile;
    note: TraceCaptureNote;
    /** Buffer of a snapshot core, undefined for a stream core. */
    core?: TraceBuffer;
    /** Chronological bytes of a snapshot core, undefined for a stream core. */
    linear?: LinearizedBuffer;
    /** Every epoch of a stream core in sequence order, undefined for one without bytes. */
    epochs?: ReadonlyArray<readonly [number, LinearizedBuffer | undefined]>;
}

/** One core of a session, prepared for decoding. */
export class CoreView {
    readonly session: Session;
    readonly coreId: number;
    readonly addressMode: abi.AddressMode;
    readonly profile: DecoderProfile;
    readonly note: TraceCaptureNote;
    readonly core: TraceBuffer | undefined;
    readonly linear: LinearizedBuffer | undefined;
    readonly epochs: ReadonlyArray<readonly [number, LinearizedBuffer | undefined]>;

    constructor(init: CoreViewInit) {
        this.session = init.session;
        this.coreId = init.coreId;
        this.addressMode = init.addressMode;
        this.profile = init.profile;
        this.note = init.note;
        this.core = init.core;
        this.linear = init.linear;
        this.epochs = init.epochs ?? [];
    }

    /** Yield the reconstructed events of this core. */
    events(): Generator<TraceEvent, void, undefined> {
        if (this.linear !== undefined) {
            return decodeEvents(this.linear, this.profile, this.session.image, this.addressMode);
        }
        return decodeEpochs(
            this.epochs,
            this.profile,
            this.session.image,
            this.addressMode,
            this.note.stream_skipped_bytes ?? 0
        );
    }
}

function loadCaptureChecked(filePath: string, warn: WarnSink): Capture {
    const cap = loadCapture(filePath);
    if (cap.fifo_emptied === false) {
        warn('the encoder FIFO did not empty at stop, the end of the trace may be missing');
    }
    if (cap.stream !== undefined) {
        warnStream(cap.stream, warn);
    }
    if (cap.abi_minor > abi.ABI_MINOR) {
        warn(
            `capture uses snapshot ABI ${cap.abi_major}.${cap.abi_minor}, this decoder supports ` +
                `${abi.ABI_MAJOR}.${abi.ABI_MINOR}. Newer fields are ignored, update esp-riscv-trace`
        );
    }
    return cap;
}

function warnStream(stream: StreamStatus, warn: WarnSink): void {
    if (stream.truncated_tail !== undefined) {
        const [off, size] = stream.truncated_tail;
        warn(`dropped a truncated record of ${size} bytes at offset ${off}`);
    }
    if (stream.status === undefined) {
        warn('the stream has no TERMINAL record, the capture did not end cleanly');
    } else if (stream.status !== TerminalStatus.STOP) {
        warn(`the capture ended with ${abi.enumName(TerminalStatus, stream.status)}`);
    }
    for (const entry of stream.terminal_cores) {
        if (entry.state === TERMINAL_UNKNOWN || entry.error === TERMINAL_UNKNOWN) {
            warn(
                `OpenOCD did not read the final state of core ${entry.core_id}, the end of its trace may be missing`
            );
        } else if (entry.state !== RvocState.STOPPED || entry.error !== RvocError.NONE) {
            const state = abi.enumName(RvocState, entry.state);
            const error = abi.enumName(RvocError, entry.error);
            warn(
                `core ${entry.core_id} ended in state ${state} with error ${error}, part of its trace may be missing`
            );
        }
    }
}

function resolveChip(chip: string | undefined, cap: Capture, warn: WarnSink): string {
    const recorded = cap.target_id !== undefined ? chipNameFromId(cap.target_id) : undefined;
    if (chip === undefined) {
        if (recorded === undefined) {
            throw new UsageError(
                'chip is not known. Pass chip or use a container that records target_id.'
            );
        }
        return recorded;
    }
    const name = chip.trim().toLowerCase();
    if (!isRiscvTraceChip(name)) {
        throw new UsageError(`chip ${JSON.stringify(chip)} has no supported trace encoder`);
    }
    if (recorded !== undefined && name !== recorded) {
        warn(`chip ${name} overrides the chip recorded in the capture (${recorded})`);
    }
    return name;
}

/** Check the options, load `capturePath` and its ELF, and return the session. */
export function openSession(capturePath: string, options: SessionOptions = {}): Session {
    const warn = options.warn ?? defaultWarn;
    const resolved = path.resolve(capturePath);
    if (!fs.existsSync(resolved)) {
        throw new UsageError(`capture not found: ${resolved}`);
    }
    if (options.requireElf && options.elfPath === undefined) {
        throw new UsageError('an ELF path is required for this operation');
    }
    if (options.elfPath !== undefined && !fs.existsSync(options.elfPath)) {
        throw new UsageError(`ELF not found: ${options.elfPath}`);
    }

    // Keep the caller's spelling so the capture note's `source` matches upstream
    const cap = loadCaptureChecked(capturePath, warn);
    const chip = resolveChip(options.chip, cap, warn);

    let elf: ElfImage | undefined;
    let image: CodeImage = new StallImage();
    if (options.elfPath !== undefined) {
        try {
            elf = new ElfImage(options.elfPath);
        } catch (error) {
            if (error instanceof ElfImageError) {
                throw new UsageError(error.message);
            }
            throw error;
        }
        image = elf;
    }
    return {
        cap,
        chip,
        elf,
        image,
        resolver: undefined,
        forceElf: options.forceElf ?? false,
        maxStreamBytes: options.maxStreamBytes,
        warn,
    };
}

/** Describe the capture, the core and the ELF check for the output header. */
export function buildCaptureNote(
    session: Session,
    core: TraceBuffer,
    profile: DecoderProfile,
    linear?: LinearizedBuffer
): TraceCaptureNote {
    const [wrapState, wrapReason] = wrapStateView(core.wrap_state, linear);
    return captureNote(session, core, profile, {
        memoryMode: core.memory_mode,
        wrapState,
        wrapReason,
        size: core.capacity,
        headOffset: core.head_offset,
    });
}

/** Describe a stream core as one linear buffer of the ``size`` bytes of its epochs. */
function streamNote(session: Session, desc: abi.CoreDesc, profile: DecoderProfile, size: number): TraceCaptureNote {
    return captureNote(session, desc, profile, {
        memoryMode: abi.MemoryMode.LINEAR,
        wrapState: abi.enumName(abi.WrapState, abi.WrapState.NOT_WRAPPED),
        wrapReason: undefined,
        size,
        headOffset: size,
    });
}

type NoteCore = Pick<
    TraceBuffer,
    | 'core_id'
    | 'address_mode'
    | 'resync_mode'
    | 'resync_threshold'
    | 'fifo_status_raw'
    | 'intr_status_raw'
    | 'owner'
> & { fifo_empty: boolean | number; memory_full: boolean | number; fifo_overflow: boolean | number };

/** Describe the capture and the ELF check with the descriptor fields of ``core`` and the given buffer layout. */
function captureNote(
    session: Session,
    core: NoteCore,
    profile: DecoderProfile,
    layout: { memoryMode: number; wrapState: string; wrapReason: string | undefined; size: number; headOffset: number }
): TraceCaptureNote {
    const capture = session.cap;
    const snapshotSha = capture.app_elf_sha256;
    let elfSha: Buffer | undefined;
    let elfPath: string | undefined;
    if (session.elf !== undefined) {
        elfSha = session.elf.sha256();
        elfPath = session.elf.path;
    }
    // The containers keep only a full digest, so this compares all of it
    const recorded = snapshotSha ?? Buffer.alloc(0);
    const status = compareElfSha(recorded, recorded.length, elfSha);
    const [streamEnd, endState, endError] = streamEndView(capture.stream, core.core_id);
    return {
        source: capture.source_path,
        chip: session.chip,
        core_id: core.core_id,
        packet_format: abi.enumName(abi.PacketFormat, profile.packet_format),
        address_mode: abi.enumName(abi.AddressMode, core.address_mode),
        memory_mode: abi.enumName(abi.MemoryMode, layout.memoryMode),
        resync_mode: abi.enumName(abi.ResyncMode, core.resync_mode),
        resync_threshold: core.resync_threshold,
        wrap_state: layout.wrapState,
        capacity: layout.size,
        head_offset: layout.headOffset,
        fifo_status_raw: core.fifo_status_raw,
        intr_status_raw: core.intr_status_raw,
        fifo_empty: Boolean(core.fifo_empty),
        memory_full: Boolean(core.memory_full),
        fifo_overflow: Boolean(core.fifo_overflow),
        capture_reason: abi.enumName(abi.CaptureReason, capture.capture_reason),
        owner: abi.enumName(abi.Owner, core.owner),
        target_id: capture.target_id,
        chip_revision: capture.chip_revision,
        snapshot_app_elf_sha256: snapshotSha,
        elf_path: elfPath,
        elf_sha256: elfSha,
        elf_sha_status: status,
        wrap_reason: layout.wrapReason,
        rom_elf_path: session.romElfPath,
        rom_elf_status: session.romElfStatus,
        fifo_emptied: capture.fifo_emptied,
        abi_major: capture.abi_major,
        abi_minor: capture.abi_minor,
        stream_end: streamEnd,
        end_state: endState,
        end_error: endError,
    };
}

/** Return the stream status and the core's final RVOC state and error. */
function streamEndView(
    stream: StreamStatus | undefined,
    coreId: number
): [string | undefined, string | undefined, string | undefined] {
    if (stream === undefined) {
        return [undefined, undefined, undefined];
    }
    if (stream.status === undefined) {
        return ['unterminated', undefined, undefined];
    }
    const end = abi.enumName(TerminalStatus, stream.status);
    const entry = stream.terminal_cores.find((c) => c.core_id === coreId);
    if (entry === undefined) {
        return [end, undefined, undefined];
    }
    return [end, terminalName(RvocState, entry.state), terminalName(RvocError, entry.error)];
}

/** Return the name of a TERMINAL state or error, ``unknown`` when OpenOCD did not read it. */
function terminalName(cls: Record<string, unknown>, value: number): string {
    return value === TERMINAL_UNKNOWN ? 'unknown' : abi.enumName(cls, value);
}

/** Return the wrap state shown in the header and the reason when it was inferred. */
function wrapStateView(rawWrapState: number, linear: LinearizedBuffer | undefined): [string, string | undefined] {
    const rawName = abi.enumName(abi.WrapState, rawWrapState);
    if (rawWrapState !== abi.WrapState.UNKNOWN || linear === undefined) {
        return [rawName, undefined];
    }
    if (!linear.wrap_state_inferred) {
        return [abi.enumName(abi.WrapState, linear.wrap_state), undefined];
    }
    if (linear.wrap_state === abi.WrapState.WRAPPED) {
        return ['inferred_wrapped', linear.inference_reason];
    }
    if (linear.wrap_state === abi.WrapState.NOT_WRAPPED) {
        return ['inferred_not_wrapped', linear.inference_reason];
    }
    return [rawName, undefined];
}

/** Yield one view per selected core in container order, raising `ShaMismatch` unless forced. */
export function* iterCores(session: Session, coreFilter?: number): Generator<CoreView, void, undefined> {
    for (const core of session.cap.cores) {
        if (coreFilter === undefined || core.core_id === coreFilter) {
            yield snapshotView(session, core);
        }
    }
    for (const streamCore of session.cap.stream_cores ?? []) {
        if (coreFilter === undefined || streamCore.core_id === coreFilter) {
            yield streamView(session, streamCore);
        }
    }
}

/** Ids of every core in the capture, snapshot cores first, then stream cores. */
export function captureCoreIds(cap: Capture): number[] {
    return [...cap.cores.map((c) => c.core_id), ...(cap.stream_cores ?? []).map((c) => c.core_id)];
}

function snapshotView(session: Session, core: TraceBuffer): CoreView {
    const profile = resolveProfile(session.chip, core.encoder_params);
    checkPacketFormat(session, core.core_id, core.packet_format, profile);
    const linear = linearize(core);
    const note = buildCaptureNote(session, core, profile, linear);
    checkSha(session, note);
    const addressMode = checkAddressMode(core.core_id, core.address_mode);
    return new CoreView({ session, coreId: core.core_id, addressMode, profile, note, core, linear });
}

/** Prepare a stream core, with no epochs when it wrote none. */
function streamView(session: Session, core: StreamCore): CoreView {
    const all = (session.cap.epochs ?? []).filter((e) => e.core_id === core.core_id);
    const epochs = newestEpochs(all, session.maxStreamBytes);
    const profile = resolveProfile(session.chip, core.encoder_params);
    checkPacketFormat(session, core.core_id, core.desc.packet_format, profile);
    const size = epochs.reduce((acc, e) => acc + e.raw.length, 0);
    const note = streamNote(session, core.desc, profile, size);
    if (epochs.length < all.length) {
        const total = all.reduce((acc, e) => acc + e.raw.length, 0);
        note.stream_skipped_epochs = all.length - epochs.length;
        note.stream_skipped_bytes = total - size;
        session.warn?.(
            `core ${core.core_id}: decoding the last ${epochs.length} of ${all.length} banks ` +
                `(${size} of ${total} bytes); ${all.length - epochs.length} earlier banks skipped`
        );
    }
    checkSha(session, note);
    const addressMode = checkAddressMode(core.core_id, core.desc.address_mode);
    const linears = epochs.map((e) => {
        const buf = epochBuffer(e);
        return [e.seq, buf === undefined ? undefined : linearize(buf)] as const;
    });
    return new CoreView({ session, coreId: core.core_id, addressMode, profile, note, epochs: linears });
}

/**
 * Keep the newest epochs whose sizes add up to at most `maxBytes`, and always
 * the last one. Each epoch decodes on its own, so dropping older ones is the
 * same as a capture that started later.
 */
export function newestEpochs<T extends { raw: Uint8Array }>(epochs: readonly T[], maxBytes: number | undefined): readonly T[] {
    if (maxBytes === undefined || !(maxBytes > 0)) {
        return epochs;
    }
    let used = 0;
    let start = epochs.length;
    while (start > 0) {
        const next = used + epochs[start - 1].raw.length;
        if (next > maxBytes && start < epochs.length) {
            break;
        }
        used = next;
        start--;
    }
    return start === 0 ? epochs : epochs.slice(start);
}

function checkPacketFormat(session: Session, coreId: number, packetFormat: number, profile: DecoderProfile): void {
    if (packetFormat !== profile.packet_format) {
        throw new UsageError(
            `core ${coreId} declares packet format ` +
                `${abi.enumName(abi.PacketFormat, packetFormat)} ` +
                `but chip ${session.chip} decodes as ` +
                `${abi.enumName(abi.PacketFormat, profile.packet_format)}`
        );
    }
}

function checkAddressMode(coreId: number, value: number): abi.AddressMode {
    if (abi.AddressMode[value] === undefined) {
        throw new ContainerError(`core ${coreId} has unsupported address_mode ${value}`);
    }
    return value as abi.AddressMode;
}

function checkSha(session: Session, note: TraceCaptureNote): void {
    if (!session.forceElf && note.elf_sha_status === ElfShaStatus.MISMATCH) {
        throw new ShaMismatch(note.core_id, note.snapshot_app_elf_sha256, note.elf_sha256, session.cap.source_path);
    }
}

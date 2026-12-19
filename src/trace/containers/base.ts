// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0
// Ported from esp-riscv-trace esp_riscv_trace/containers/base.py (Apache-2.0).

import { ContainerError } from '../errors';
import * as abi from '../snapshot/abi';

export { ContainerError };

export interface TraceBuffer {
    core_id: number;
    raw: Buffer;
    capacity: number;
    head_offset: number;
    memory_mode: number;
    wrap_state: number;
    packet_format: number;
    address_mode: number;
    fifo_status_raw: number;
    intr_status_raw: number;
    owner: number;
    state: number;
    head_valid: boolean;
    encoder_params: abi.EncoderParams | undefined;
    segment_index: number | undefined;
    resync_mode: number;
    resync_threshold: number;
    fifo_empty: boolean;
    memory_full: boolean;
    fifo_overflow: boolean;
}

export interface Capture {
    source: 'espt' | 'coredump' | string;
    source_path: string;
    abi_major: number;
    abi_minor: number;
    capture_reason: number;
    write_seq: number;
    target_id: number | undefined;
    chip_revision: number | undefined;
    app_elf_sha256: Buffer | undefined;
    cores: TraceBuffer[];
    fifo_emptied: boolean | undefined; // undefined when the container has no END status
    /** Every CORE_DESC of a version 2 stream, in file order. */
    stream_cores?: StreamCore[];
    /** Every streamed bank in file order. */
    epochs?: Epoch[];
    /** End of a version 2 stream, undefined unless the container is one. */
    stream?: StreamStatus;
}

/** One core a version 2 stream describes, whether or not it wrote any bank. */
export interface StreamCore {
    core_id: number;
    desc: abi.CoreDesc;
    encoder_params: abi.EncoderParams | undefined;
}

/** One streamed bank of one core, in file order. */
export interface Epoch {
    core: StreamCore;
    core_id: number;
    seq: number;
    raw: Buffer;
}

/** One core's entry of the TERMINAL record, RVOC values or 0xFF when unknown. */
export interface TerminalCore {
    core_id: number;
    state: number;
    error: number;
    last_seq: number;
}

/** End of a version 2 stream. */
export interface StreamStatus {
    /** TERMINAL status, undefined when the file has no TERMINAL record. */
    status: number | undefined;
    terminal_cores: TerminalCore[];
    /** Offset and byte count of a partial final record that was dropped. */
    truncated_tail: [number, number] | undefined;
}

type CoreLike = Pick<
    abi.CoreDesc | abi.NoteRecord,
    | 'core_id'
    | 'capacity'
    | 'head_offset'
    | 'memory_mode'
    | 'packet_format'
    | 'address_mode'
    | 'fifo_status_raw'
    | 'intr_status_raw'
    | 'owner'
    | 'state'
    | 'head_valid'
    | 'fifo_empty'
    | 'memory_full'
    | 'fifo_overflow'
    | 'resync_mode'
    | 'resync_threshold'
>;

/** Build a buffer from an ESPT core descriptor or a coredump note record. */
export function traceBufferFromRecord(
    rec: CoreLike,
    raw: Buffer,
    params: abi.EncoderParams | undefined,
    segmentIndex: number | undefined
): TraceBuffer {
    const buf: TraceBuffer = {
        core_id: rec.core_id,
        raw,
        capacity: rec.capacity,
        head_offset: rec.head_offset,
        memory_mode: rec.memory_mode,
        wrap_state: abi.WrapState.UNKNOWN,
        packet_format: rec.packet_format,
        address_mode: rec.address_mode,
        fifo_status_raw: rec.fifo_status_raw,
        intr_status_raw: rec.intr_status_raw,
        owner: rec.owner,
        state: rec.state,
        head_valid: Boolean(rec.head_valid),
        fifo_empty: Boolean(rec.fifo_empty),
        memory_full: Boolean(rec.memory_full),
        fifo_overflow: Boolean(rec.fifo_overflow),
        encoder_params: params,
        segment_index: segmentIndex,
        resync_mode: rec.resync_mode,
        resync_threshold: rec.resync_threshold,
    };
    validateTraceBuffer(buf);
    return buf;
}

/**
 * Build a linear buffer of streamed bytes whose capacity and head are their length.
 *
 * The descriptor flags are the hardware state at stream start, not after this bank, so the buffer leaves its
 * flags clear.
 */
export function traceBufferFromStream(
    desc: abi.CoreDesc,
    raw: Buffer,
    params: abi.EncoderParams | undefined
): TraceBuffer {
    const buf: TraceBuffer = {
        core_id: desc.core_id,
        raw,
        capacity: raw.length,
        head_offset: raw.length,
        memory_mode: abi.MemoryMode.LINEAR,
        wrap_state: abi.WrapState.NOT_WRAPPED,
        packet_format: desc.packet_format,
        address_mode: desc.address_mode,
        fifo_status_raw: desc.fifo_status_raw,
        intr_status_raw: desc.intr_status_raw,
        owner: desc.owner,
        state: desc.state,
        head_valid: true,
        fifo_empty: false,
        memory_full: false,
        fifo_overflow: false,
        encoder_params: params,
        segment_index: undefined,
        resync_mode: desc.resync_mode,
        resync_threshold: desc.resync_threshold,
    };
    validateTraceBuffer(buf);
    return buf;
}

/** Return the bank as a linear buffer, undefined when it has no bytes. */
export function epochBuffer(epoch: Epoch): TraceBuffer | undefined {
    if (epoch.raw.length === 0) {
        return undefined;
    }
    return traceBufferFromStream(epoch.core.desc, epoch.raw, epoch.core.encoder_params);
}

export function validateTraceBuffer(buf: TraceBuffer): void {
    if (buf.capacity <= 0) {
        throw new ContainerError(`core ${buf.core_id} capacity ${buf.capacity} must be positive`);
    }
    if (buf.raw.length !== buf.capacity) {
        throw new ContainerError(
            `core ${buf.core_id} buffer length ${buf.raw.length} does not match capacity ${buf.capacity}`
        );
    }
    if (buf.head_offset < 0 || buf.head_offset > buf.capacity) {
        throw new ContainerError(`core ${buf.core_id} head_offset ${buf.head_offset} outside [0, ${buf.capacity}]`);
    }
    if (buf.memory_mode === abi.MemoryMode.LINEAR && buf.wrap_state === abi.WrapState.WRAPPED) {
        throw new ContainerError(
            `core ${buf.core_id} has memory_mode=LINEAR but wrap_state=WRAPPED, which is impossible`
        );
    }
}

export function validateCapture(capture: Capture): void {
    const seen = new Set<number>();
    for (const core of capture.cores) {
        validateTraceBuffer(core);
        if (seen.has(core.core_id)) {
            throw new ContainerError(`duplicate core_id ${core.core_id} in capture`);
        }
        seen.add(core.core_id);
    }
}

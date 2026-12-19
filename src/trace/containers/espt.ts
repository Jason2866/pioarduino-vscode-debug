// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
// SPDX-License-Identifier: Apache-2.0
// Ported from esp-riscv-trace esp_riscv_trace/containers/espt.py (Apache-2.0).
//
// Version 1 files hold one snapshot:
//     CORE_DESC  raw RVTS core descriptor (36 bytes)
//     DATA       raw trace buffer of the core named by the last CORE_DESC
//     END        u32 status: 0 OK, 1 FIFO not empty at stop
//
// Version 2 streams keep the header and record header, every record has flags 0:
//     CORE_DESC  once per core, before any EPOCH
//     EPOCH      u32 seq, then the bank bytes, at most the descriptor capacity
//     TERMINAL   core 0xFF, u32 status, u32 count, then one entry per CORE_DESC of
//                u8 core_id, u8 state, u8 error, u8 reserved, u32 last_seq
//
// Per core the EPOCH sequence starts at 1 and increases by one modulo 2^32.
// TERMINAL is the last record. A file without it is unterminated, and a partial
// final record is dropped when its declared length fits its type.

import * as fs from 'fs';
import * as path from 'path';
import { AbiError, ContainerError } from '../errors';
import * as abi from '../snapshot/abi';
import {
    Capture,
    Epoch,
    StreamCore,
    StreamStatus,
    TerminalCore,
    TraceBuffer,
    traceBufferFromRecord,
    validateCapture,
} from './base';

export const MAGIC = Buffer.from('ESPT', 'latin1');
export const VERSION = 1;
export const VERSION_STREAM = 2;

const PREAMBLE_SIZE = 8; // u32 magic, u16 version, u16 hdr_size
const OFF_SNAPSHOT = PREAMBLE_SIZE;
const OFF_PARAMS = OFF_SNAPSHOT + abi.SNAPSHOT_DESC_SIZE;
const OFF_SHA256 = OFF_PARAMS + abi.ENCODER_PARAMS_SIZE;
const SHA256_SIZE = 32;
const HDR_SIZE = OFF_SHA256 + SHA256_SIZE;

const RECORD_HEADER_SIZE = 8; // u8 type, u8 core, u16 flags, u32 len

const REC_CORE_DESC = 1;
const REC_DATA = 2;
const REC_END = 3;
const REC_EPOCH = 4;
const REC_TERMINAL = 5;
const REC_NO_CORE = 0xff;

const EPOCH_SEQ_SIZE = 4;
export const SEQ_MODULUS = 2 ** 32;
const TERMINAL_SIZE = 8; // u32 status, u32 count
const TERMINAL_CORE_SIZE = 8; // u8 core_id, u8 state, u8 error, u8 reserved, u32 last_seq
/** TERMINAL state and error of a core whose final state OpenOCD did not read. */
export const TERMINAL_UNKNOWN = 0xff;

const END_OK = 0;
const END_FIFO_NOT_EMPTY = 1;

export enum TerminalStatus {
    STOP = 0,
    PANIC = 1,
    TARGET_ERROR = 2,
    RESET = 3,
    TAG_MISMATCH = 4,
    PROTOCOL = 5,
}

export enum RvocState {
    IDLE = 0,
    STREAMING = 1,
    LOOPING = 2,
    STOPPED = 3,
    ERROR = 4,
}

export enum RvocError {
    NONE = 0,
    FIFO_OVF = 1,
    HEAD_INVALID = 2,
    FIFO_TIMEOUT = 3,
    BANK_LOST = 4,
}

/** Return true when ``headBytes`` starts with the ESPT magic. */
export function sniff(headBytes: Buffer | Uint8Array): boolean {
    const b = Buffer.isBuffer(headBytes) ? headBytes : Buffer.from(headBytes);
    return b.length >= 4 && b.subarray(0, 4).equals(MAGIC);
}

/** The file ends inside the record header or payload. */
class TruncatedRecord extends ContainerError {
    /** Type, core, flags and length of a record cut in its payload. */
    constructor(message: string, readonly header?: [number, number, number, number]) {
        super(message);
    }
}

interface RawRecord {
    rtype: number;
    core: number;
    flags: number;
    payload: Buffer;
    next: number;
}

function readRecord(p: string, data: Buffer, off: number): RawRecord {
    if (data.length - off < RECORD_HEADER_SIZE) {
        throw new TruncatedRecord(`${p} truncated in a record header at offset ${off}`);
    }
    const rtype = data.readUInt8(off);
    const core = data.readUInt8(off + 1);
    const flags = data.readUInt16LE(off + 2);
    const length = data.readUInt32LE(off + 4);
    const payloadOff = off + RECORD_HEADER_SIZE;
    const payloadEnd = payloadOff + length;
    if (payloadEnd > data.length) {
        throw new TruncatedRecord(`${p} record type ${rtype} at offset ${off} is truncated`, [
            rtype,
            core,
            flags,
            length,
        ]);
    }
    return { rtype, core, flags, payload: data.subarray(payloadOff, payloadEnd), next: payloadEnd };
}

/** Parse a CORE_DESC payload and check it names the record's core. */
function parseCoreDescRecord(p: string, core: number, payload: Buffer): abi.CoreDesc {
    let desc: abi.CoreDesc;
    try {
        desc = abi.parseCoreDesc(payload);
    } catch (error) {
        if (error instanceof AbiError) {
            throw new ContainerError(`${p} core ${core} descriptor invalid. ${error.message}`);
        }
        throw error;
    }
    if (desc.core_id !== core) {
        throw new ContainerError(`${p} CORE_DESC record core ${core} holds core_id ${desc.core_id}`);
    }
    return desc;
}

/** Read version 1 records into one buffer per core and the END status. */
function loadBuffers(
    p: string,
    data: Buffer,
    start: number,
    params: abi.EncoderParams | undefined
): { buffers: TraceBuffer[]; endStatus: number } {
    const buffers: TraceBuffer[] = [];
    let coreDesc: abi.CoreDesc | undefined;
    let endStatus: number | undefined;
    let off = start;
    while (off < data.length) {
        if (endStatus !== undefined) {
            throw new ContainerError(`${p} has data after the END record at offset ${off}`);
        }
        const recordOffset = off;
        // flags are ignored in version 1, matching upstream.
        const { rtype, core, payload, next } = readRecord(p, data, off);
        const length = payload.length;
        off = next;

        if (rtype === REC_CORE_DESC) {
            coreDesc = parseCoreDescRecord(p, core, payload);
        } else if (rtype === REC_DATA) {
            if (coreDesc === undefined || coreDesc.core_id !== core) {
                throw new ContainerError(`${p} DATA record for core ${core} has no matching CORE_DESC`);
            }
            if (length !== coreDesc.capacity) {
                throw new ContainerError(
                    `${p} core ${core} DATA is ${length} bytes, descriptor capacity is ${coreDesc.capacity}`
                );
            }
            buffers.push(traceBufferFromRecord(coreDesc, Buffer.from(payload), params, undefined));
            coreDesc = undefined;
        } else if (rtype === REC_END) {
            if (length !== 4) {
                throw new ContainerError(`${p} END record has ${length} bytes, expected 4`);
            }
            endStatus = payload.readUInt32LE(0);
        } else {
            throw new ContainerError(`${p} has unknown record type ${rtype} at offset ${recordOffset}`);
        }
    }

    if (endStatus === undefined) {
        throw new ContainerError(`${p} has no END record, the file is truncated`);
    }
    if (endStatus !== END_OK && endStatus !== END_FIFO_NOT_EMPTY) {
        throw new ContainerError(`${p} capture ended with status ${endStatus}`);
    }
    return { buffers, endStatus };
}

/** Return the status and core entries of a TERMINAL payload, one per core of ``lastEpoch`` and matching it. */
function parseTerminal(
    p: string,
    off: number,
    payload: Buffer,
    lastEpoch: Map<number, number>
): { status: number; cores: TerminalCore[] } {
    if (payload.length < TERMINAL_SIZE) {
        throw new ContainerError(
            `${p} TERMINAL at offset ${off} has ${payload.length} bytes, need at least ${TERMINAL_SIZE}`
        );
    }
    const status = payload.readUInt32LE(0);
    const count = payload.readUInt32LE(4);
    if (payload.length !== TERMINAL_SIZE + count * TERMINAL_CORE_SIZE) {
        throw new ContainerError(`${p} TERMINAL at offset ${off} has ${payload.length} bytes for ${count} entries`);
    }
    const cores = new Map<number, TerminalCore>();
    for (let i = 0; i < count; i++) {
        const at = TERMINAL_SIZE + i * TERMINAL_CORE_SIZE;
        const coreId = payload.readUInt8(at);
        const state = payload.readUInt8(at + 1);
        const error = payload.readUInt8(at + 2);
        const lastSeq = payload.readUInt32LE(at + 4);
        if (!lastEpoch.has(coreId) || cores.has(coreId)) {
            throw new ContainerError(`${p} TERMINAL at offset ${off} has an unknown or repeated entry for core ${coreId}`);
        }
        if (lastSeq !== lastEpoch.get(coreId)) {
            throw new ContainerError(
                `${p} TERMINAL gives core ${coreId} last EPOCH ${lastSeq}, the file has ${lastEpoch.get(coreId)}`
            );
        }
        cores.set(coreId, { core_id: coreId, state, error, last_seq: lastSeq });
    }
    for (const coreId of lastEpoch.keys()) {
        if (!cores.has(coreId)) {
            throw new ContainerError(`${p} TERMINAL at offset ${off} has no entry for core ${coreId}`);
        }
    }
    return { status, cores: [...cores.values()] };
}

/** Return the most payload bytes a valid version 2 record of ``rtype`` for ``core`` holds, 0 when none is valid. */
function recordLimit(rtype: number, core: number, cores: Map<number, StreamCore>): number {
    if (rtype === REC_CORE_DESC) {
        return abi.CORE_DESC_SIZE;
    }
    const streamCore = cores.get(core);
    if (rtype === REC_EPOCH && streamCore !== undefined) {
        return EPOCH_SEQ_SIZE + streamCore.desc.capacity;
    }
    if (rtype === REC_TERMINAL) {
        return TERMINAL_SIZE + cores.size * TERMINAL_CORE_SIZE;
    }
    return 0;
}

/** Read version 2 records into the described cores, the epochs of every core in file order and the stream status. */
function loadStream(
    p: string,
    data: Buffer,
    start: number,
    params: abi.EncoderParams | undefined
): { cores: StreamCore[]; epochs: Epoch[]; stream: StreamStatus } {
    const cores = new Map<number, StreamCore>();
    // Last EPOCH of each core, 0 when none
    const lastEpoch = new Map<number, number>();
    const epochs: Epoch[] = [];
    let status: number | undefined;
    let terminalCores: TerminalCore[] = [];
    let truncatedTail: [number, number] | undefined;
    let off = start;
    while (off < data.length) {
        if (status !== undefined) {
            throw new ContainerError(`${p} has data after the TERMINAL record at offset ${off}`);
        }
        const recOff = off;
        let rec: RawRecord;
        try {
            rec = readRecord(p, data, off);
        } catch (error) {
            if (!(error instanceof TruncatedRecord)) {
                throw error;
            }
            if (error.header !== undefined) {
                const [rtype, core, , length] = error.header;
                const limit = recordLimit(rtype, core, cores);
                if (length > limit) {
                    throw new ContainerError(
                        `${p} record type ${rtype} at offset ${recOff} declares ${length} bytes, ` +
                            `a valid one holds at most ${limit}`
                    );
                }
            }
            truncatedTail = [recOff, data.length - recOff];
            break;
        }
        const { rtype, core, flags, payload } = rec;
        off = rec.next;
        if (flags) {
            throw new ContainerError(
                `${p} record type ${rtype} at offset ${recOff} has flags 0x${flags.toString(16)}, expected 0`
            );
        }

        if (rtype === REC_CORE_DESC) {
            if (epochs.length > 0) {
                throw new ContainerError(`${p} CORE_DESC for core ${core} at offset ${recOff} follows an EPOCH`);
            }
            if (cores.has(core)) {
                throw new ContainerError(`${p} has a second CORE_DESC for core ${core} at offset ${recOff}`);
            }
            const desc = parseCoreDescRecord(p, core, payload);
            cores.set(core, { core_id: desc.core_id, desc, encoder_params: params });
            lastEpoch.set(core, 0);
        } else if (rtype === REC_EPOCH) {
            const streamCore = cores.get(core);
            if (streamCore === undefined) {
                throw new ContainerError(`${p} EPOCH for core ${core} at offset ${recOff} has no CORE_DESC`);
            }
            if (payload.length < EPOCH_SEQ_SIZE) {
                throw new ContainerError(
                    `${p} EPOCH at offset ${recOff} has ${payload.length} bytes, need at least ${EPOCH_SEQ_SIZE}`
                );
            }
            const seq = payload.readUInt32LE(0);
            const prev = lastEpoch.get(core) as number;
            if (seq !== (prev + 1) % SEQ_MODULUS) {
                throw new ContainerError(`${p} core ${core} EPOCH ${seq} at offset ${recOff} does not follow ${prev}`);
            }
            const size = payload.length - EPOCH_SEQ_SIZE;
            const capacity = streamCore.desc.capacity;
            if (size > capacity) {
                throw new ContainerError(
                    `${p} core ${core} EPOCH ${seq} at offset ${recOff} has ${size} bytes, capacity is ${capacity}`
                );
            }
            lastEpoch.set(core, seq);
            epochs.push({
                core: streamCore,
                core_id: streamCore.core_id,
                seq,
                raw: Buffer.from(payload.subarray(EPOCH_SEQ_SIZE)),
            });
        } else if (rtype === REC_TERMINAL) {
            if (core !== REC_NO_CORE) {
                throw new ContainerError(
                    `${p} TERMINAL at offset ${recOff} names core ${core}, expected 0x${REC_NO_CORE.toString(16)}`
                );
            }
            const terminal = parseTerminal(p, recOff, payload, lastEpoch);
            status = terminal.status;
            terminalCores = terminal.cores;
        } else {
            throw new ContainerError(`${p} has unknown record type ${rtype} at offset ${recOff}`);
        }
    }
    return {
        cores: [...cores.values()],
        epochs,
        stream: { status, terminal_cores: terminalCores, truncated_tail: truncatedTail },
    };
}

export function load(filePath: string): Capture {
    const p = path.resolve(filePath);
    const data = fs.readFileSync(p);
    if (data.length < HDR_SIZE) {
        throw new ContainerError(`${p} is only ${data.length} bytes, need at least ${HDR_SIZE} for the ESPT header`);
    }

    if (!data.subarray(0, 4).equals(MAGIC)) {
        throw new ContainerError(`${p} does not start with the ESPT magic`);
    }
    const version = data.readUInt16LE(4);
    const hdrSize = data.readUInt16LE(6);
    if (version !== VERSION && version !== VERSION_STREAM) {
        throw new ContainerError(
            `${p} has ESPT version ${version}, this decoder supports ${VERSION} and ${VERSION_STREAM}`
        );
    }
    if (hdrSize < HDR_SIZE || hdrSize > data.length) {
        throw new ContainerError(`${p} has invalid ESPT header size ${hdrSize}`);
    }

    let snap: abi.SnapshotDesc;
    let params: abi.EncoderParams | undefined;
    try {
        snap = abi.parseSnapshotDesc(data.subarray(OFF_SNAPSHOT, OFF_PARAMS));
        // The snapshot descriptor marks the encoder-params slot absent when
        // both address and size are zero; the fixed slot in the file header is
        // then unused and may be zero-filled. When the descriptor declares
        // parameters, the slot must parse — an all-zero slot is malformed.
        const paramsAbsent = snap.encoder_params_addr === 0 && snap.encoder_params_size === 0;
        params = paramsAbsent ? undefined : abi.parseEncoderParams(data.subarray(OFF_PARAMS, OFF_SHA256));
    } catch (error) {
        if (error instanceof AbiError) {
            throw new ContainerError(`${p} has an invalid ESPT header. ${error.message}`);
        }
        throw error;
    }

    let shaBytes: Buffer | undefined;
    if (snap.app_elf_sha256_size === SHA256_SIZE) {
        shaBytes = Buffer.from(data.subarray(OFF_SHA256, HDR_SIZE));
    }

    let buffers: TraceBuffer[] = [];
    let streamCores: StreamCore[] = [];
    let epochs: Epoch[] = [];
    let fifoEmptied: boolean | undefined;
    let stream: StreamStatus | undefined;
    if (version === VERSION) {
        const loaded = loadBuffers(p, data, hdrSize, params);
        buffers = loaded.buffers;
        fifoEmptied = loaded.endStatus === END_OK;
    } else {
        const loaded = loadStream(p, data, hdrSize, params);
        streamCores = loaded.cores;
        epochs = loaded.epochs;
        stream = loaded.stream;
    }

    const capture: Capture = {
        source: 'espt',
        source_path: p,
        abi_major: snap.abi_major,
        abi_minor: snap.abi_minor,
        capture_reason: snap.capture_reason,
        write_seq: snap.write_seq,
        target_id: snap.target_id,
        chip_revision: snap.chip_revision,
        app_elf_sha256: shaBytes,
        cores: buffers,
        fifo_emptied: fifoEmptied,
        stream_cores: streamCores,
        epochs,
        stream,
    };
    validateCapture(capture);
    return capture;
}

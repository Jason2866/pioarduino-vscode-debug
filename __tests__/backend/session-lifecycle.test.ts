/**
 * Session lifecycle in adapter.ts and mi2.ts: stopping GDB without crashing
 * the adapter, the target state after a restart, and answering launch when
 * the symbol table cannot be loaded.
 */
import * as childProcess from 'child_process';
import { EventEmitter } from 'events';

jest.mock('@vscode/debugadapter', () => {
    class FakeEvent {
        constructor(public event: string, public body?: any) {}
    }
    class FakeDebugSession {
        sendResponse(_response: any) {}
        sendErrorResponse(_response: any, _code: number, _message: string) {}
        sendEvent(_event: any) {}
    }
    class FakeHandles {
        reset(): void {}
    }
    return {
        DebugSession: FakeDebugSession,
        Event: FakeEvent,
        Handles: FakeHandles,
        InitializedEvent: class extends FakeEvent { constructor() { super('initialized'); } },
        OutputEvent: class extends FakeEvent {},
        TerminatedEvent: class extends FakeEvent { constructor() { super('terminated'); } },
        ThreadEvent: class extends FakeEvent {},
        Thread: class {},
        StackFrame: class {},
        Scope: class {},
        Source: class {},
        ContinuedEvent: class extends FakeEvent { constructor() { super('continued'); } },
    };
});

const symbolLoad = jest.fn();
jest.mock('../../src/backend/symbols', () => ({
    SymbolTable: class {
        loadSymbols() {
            symbolLoad();
        }
    },
}));

jest.mock('../../src/backend/rtos', () => ({
    RTOSManager: class {},
    RTOSType: { None: 'none' },
}));

jest.mock('../../src/backend/expand_value', () => ({
    expandValue: jest.fn().mockReturnValue({}),
}));

import { GDBDebugSession } from '../../src/backend/adapter';
import { MI2, killProcessTree } from '../../src/backend/mi2/mi2';

/** MI2 stand-in: an event emitter with the calls the lifecycle code makes. */
class FakeMI2 extends EventEmitter {
    restart = jest.fn();
    stop = jest.fn().mockResolvedValue(undefined);
    detach = jest.fn().mockResolvedValue(undefined);
    sendCommand = jest.fn().mockResolvedValue({});
}

function createSession(mi: FakeMI2): any {
    const session = new GDBDebugSession() as any;
    session.miDebugger = mi;
    session.sendResponse = jest.fn();
    session.sendErrorResponse = jest.fn();
    session.sendEvent = jest.fn();
    return session;
}

const eventNames = (session: any): string[] => session.sendEvent.mock.calls.map((c: any[]) => c[0].event);
const stoppedReasons = (session: any): string[] =>
    session.sendEvent.mock.calls.map((c: any[]) => c[0]).filter((e: any) => e.event === 'stopped').map((e: any) => e.body.reason);

// adapter.ts takes setTimeout from 'timers', which fake timers do not replace
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

describe('restart', () => {
    test('does not report a stop when pio_restart_target runs the target to the init break', async () => {
        const mi = new FakeMI2();
        mi.restart.mockImplementation(async () => {
            mi.emit('running', {});
            return true;
        });
        const session = createSession(mi);
        session.stopped = true;

        session.restartRequest({ command: 'restart' }, {});
        await settle();

        expect(session.sendResponse).toHaveBeenCalled();
        expect(stoppedReasons(session)).not.toContain('restart');
        expect(mi.listenerCount('running')).toBe(0);
    });

    test('reports a restart stop when the target stays halted', async () => {
        const mi = new FakeMI2();
        mi.restart.mockResolvedValue(true);
        const session = createSession(mi);
        session.stopped = true;

        session.restartRequest({ command: 'restart' }, {});
        await settle();

        expect(stoppedReasons(session)).toEqual(['restart']);
        expect(session.stopped).toBe(true);
    });

    test('reports a failed restart', async () => {
        const mi = new FakeMI2();
        mi.restart.mockRejectedValue(new Error('reset failed'));
        const session = createSession(mi);
        session.stopped = true;

        session.restartRequest({ command: 'restart' }, {});
        await Promise.resolve();
        await Promise.resolve();

        expect(session.sendErrorResponse).toHaveBeenCalledWith(expect.anything(), 6, expect.stringContaining('reset failed'));
        expect(mi.listenerCount('running')).toBe(0);
    });
});

describe('disconnect', () => {
    test('answers only after GDB has stopped', async () => {
        const mi = new FakeMI2();
        let finish: () => void = () => undefined;
        mi.stop.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
        const session = createSession(mi);

        const done = session.disconnectRequest({ command: 'disconnect' }, {});
        await Promise.resolve();
        expect(mi.stop).toHaveBeenCalledWith(true);
        expect(session.sendResponse).not.toHaveBeenCalled();

        finish();
        await done;
        expect(session.sendResponse).toHaveBeenCalled();
    });

    test('detaches an attached session', async () => {
        const mi = new FakeMI2();
        const session = createSession(mi);
        session.attached = true;
        await session.disconnectRequest({ command: 'disconnect' }, {});
        expect(mi.detach).toHaveBeenCalled();
        expect(mi.stop).not.toHaveBeenCalled();
        expect(session.sendResponse).toHaveBeenCalled();
    });
});

describe('launch', () => {
    test('answers launch without a toolchain even when symbols cannot load', async () => {
        symbolLoad.mockImplementation(() => {
            throw new Error('no objdump');
        });
        const connect = jest.spyOn(MI2.prototype, 'connect').mockResolvedValue(true);
        try {
            const session = new GDBDebugSession() as any;
            session.sendResponse = jest.fn();
            session.sendErrorResponse = jest.fn();
            session.sendEvent = jest.fn();
            session.launchRequest({ command: 'launch' }, { cwd: '/tmp', executable: 'app.elf' });
            await Promise.resolve();
            await Promise.resolve();
            expect(session.sendResponse).toHaveBeenCalled();
            expect(session.sendErrorResponse).not.toHaveBeenCalled();
            expect(eventNames(session).join('\n')).toContain('continuing without the symbol table');
        } finally {
            connect.mockRestore();
            symbolLoad.mockReset();
        }
    });
});

describe('MI2 process shutdown', () => {
    const exitOf = (proc: childProcess.ChildProcess) =>
        new Promise<void>((resolve) => {
            if (proc.exitCode !== null || proc.signalCode !== null) {
                resolve();
            } else {
                proc.once('exit', () => resolve());
            }
        });

    test('killProcessTree never throws, also for a child without its own process group', async () => {
        const proc = childProcess.spawn('sleep', ['30']);
        expect(() => killProcessTree(proc)).not.toThrow();
        await exitOf(proc);
        expect(proc.signalCode).toBe('SIGKILL');
    });

    test('stop(true) kills the process group when GDB does not exit, without throwing', async () => {
        const mi = new MI2('sleep', ['30']) as any;
        mi.process = childProcess.spawn('sleep', ['30'], { detached: true });
        const timeout = MI2.EXIT_TIMEOUT_MS;
        (MI2 as any).EXIT_TIMEOUT_MS = 50;
        try {
            await mi.stop(true);
            await exitOf(mi.process);
            expect(mi.process.signalCode).toBe('SIGKILL');
        } finally {
            (MI2 as any).EXIT_TIMEOUT_MS = timeout;
        }
    });

    test('stop(true) resolves without killing when GDB exits in time', async () => {
        const mi = new MI2('sh', []) as any;
        mi.process = childProcess.spawn('sh', ['-c', 'read line; exit 0'], { detached: true });
        await mi.stop(true);
        await exitOf(mi.process);
        expect(mi.process.exitCode).toBe(0);
    });
});

describe('trace commands and the target run state', () => {
    const MONITOR_STOP = 'interpreter-exec console "monitor esp riscv_trace stop"';
    const record = (fields: Record<string, string>) => ({ record: (k: string) => fields[k] });

    /** GDB stand-in: interrupt halts with SIGINT, continue runs; monitor answers come from `monitor`. */
    function gdb(monitor: jest.Mock, onContinue?: (mi: FakeMI2) => void) {
        const mi = new FakeMI2() as FakeMI2 & { isReady: jest.Mock };
        mi.isReady = jest.fn().mockReturnValue(true);
        mi.sendCommand.mockImplementation((cmd: string) => {
            if (cmd === 'exec-interrupt') {
                setImmediate(() => {
                    mi.emit('signal-stop', record({ 'signal-name': 'SIGINT', 'thread-id': '3' }));
                    mi.emit('generic-stopped', {});
                });
                return Promise.resolve({ resultRecords: { resultClass: 'done' } });
            }
            if (cmd === 'exec-continue') {
                mi.emit('running', {});
                if (onContinue) {
                    setImmediate(() => onContinue(mi));
                }
                return Promise.resolve({ resultRecords: { resultClass: 'running' } });
            }
            if (cmd.startsWith('interpreter-exec console "monitor')) {
                return monitor(cmd);
            }
            return Promise.resolve({ resultRecords: { resultClass: 'done' }, result: () => undefined });
        });
        return mi;
    }

    function traceSession(mi: FakeMI2, stopped: boolean): any {
        const session = createSession(mi);
        session.initDebugger();
        session.sendEvent.mockClear();
        session.stopped = stopped;
        session.currentThreadId = 3;
        return session;
    }

    const commands = (mi: FakeMI2) =>
        mi.sendCommand.mock.calls.map((c: any[]) => c[0]).filter((c: string) => c !== 'thread-list-ids');
    const bankSwitchRefusal = () =>
        Promise.reject(
            Object.assign(new Error('Protocol error with Rcmd: 01.'), {
                consoleOutput:
                    'RISC-V trace cores 0x1 are still streaming: a core is halted inside the trace bank switch interrupt. Resume the target, then run \'esp riscv_trace stop\' again.\n',
            })
        );
    const done = () => Promise.resolve({ resultRecords: { resultClass: 'done' }, consoleOutput: 'stopped\n' });

    test('halts a running target for the command and resumes it, without client events', async () => {
        const monitor = jest.fn().mockImplementation(done);
        const mi = gdb(monitor);
        const session = traceSession(mi, false);

        session.customRequest('trace-stop', { command: 'trace-stop' }, {});
        await settle();

        expect(commands(mi)).toEqual(['exec-interrupt', MONITOR_STOP, 'exec-continue']);
        expect(session.sendResponse).toHaveBeenCalled();
        expect(eventNames(session)).toEqual([]);
        expect(session.stopped).toBe(false);
    });

    test('retries a stream stop refused inside the bank switch, then reports where the target halted', async () => {
        const monitor = jest.fn().mockImplementationOnce(bankSwitchRefusal).mockImplementation(done);
        const mi = gdb(monitor);
        const session = traceSession(mi, true);

        session.customRequest('trace-stop', { command: 'trace-stop' }, {});
        await settle();

        expect(commands(mi)).toEqual([MONITOR_STOP, 'exec-continue', 'exec-interrupt', MONITOR_STOP]);
        expect(session.sendResponse.mock.calls[0][0].body.retries).toBe(1);
        expect(stoppedReasons(session)).toEqual(['pause']);
        expect(eventNames(session)).not.toContain('continued');
    });

    test('a breakpoint hit while the target runs for a retry ends the retries and is reported', async () => {
        const monitor = jest.fn().mockImplementation(bankSwitchRefusal);
        const mi = gdb(monitor, (m) => {
            m.emit('breakpoint', record({ 'thread-id': '5' }));
            m.emit('generic-stopped', {});
        });
        const session = traceSession(mi, true);

        session.customRequest('trace-stop', { command: 'trace-stop' }, {});
        await settle();

        expect(monitor).toHaveBeenCalledTimes(1);
        expect(stoppedReasons(session)).toEqual(['breakpoint']);
        expect(commands(mi).filter((c: string) => c === 'exec-continue')).toHaveLength(1);
        expect(session.sendErrorResponse.mock.calls[0][2]).toMatch(/bank switch interrupt/);
    });

    test('reports GDB\'s own message when OpenOCD printed nothing', async () => {
        const monitor = jest
            .fn()
            .mockRejectedValue(new Error('Cannot execute this command while the target is running.'));
        const mi = gdb(monitor);
        const session = traceSession(mi, true);

        session.customRequest('trace-stop', { command: 'trace-stop' }, {});
        await settle();

        expect(session.sendErrorResponse.mock.calls[0][2]).toBe(
            'Trace command failed: esp riscv_trace stop: Cannot execute this command while the target is running.'
        );
    });
});

describe('function breakpoints and the first stop', () => {
    test('an empty function breakpoint list is answered and removes the earlier ones', async () => {
        const mi = new FakeMI2() as any;
        mi.addBreakPoint = jest.fn().mockResolvedValue({ number: 7, line: 13 });
        mi.removeBreakpoints = jest.fn().mockResolvedValue(true);
        const session = createSession(mi);
        session.stopped = true;
        session.debugReady = true;

        session.setFunctionBreakPointsRequest({ command: 'setFunctionBreakpoints' }, { breakpoints: [{ name: 'leaf_mix' }] });
        await settle();
        session.setFunctionBreakPointsRequest({ command: 'setFunctionBreakpoints' }, { breakpoints: [] });
        await settle();

        expect(mi.removeBreakpoints).toHaveBeenLastCalledWith([7]);
        expect(session.sendResponse).toHaveBeenCalledTimes(2);
        expect(session.sendResponse.mock.calls[1][0].body).toEqual({ breakpoints: [] });
    });

    test('the halt during PlatformIO init is no exception, and the start stop names a real thread', async () => {
        const mi = new FakeMI2();
        mi.sendCommand.mockImplementation(async (cmd: string) => {
            if (cmd === 'thread-list-ids') {
                return { result: (k: string) => (k === 'current-thread-id' ? '1' : [['thread-id', '1']]) };
            }
            return {};
        });
        const session = createSession(mi);
        session.initDebugger();
        session.sendEvent.mockClear();
        session.started = true;

        mi.emit('stopped', { record: () => undefined });
        await settle();
        expect(stoppedReasons(session)).toEqual([]);

        // processLaunchAttachRequest registers the debug-ready handler; call its body directly
        (session as any).initCompleted = true;
        const threadId = await (session as any).resolveStopThreadId();
        expect(threadId).toBe(1);
    });
});

describe('pause and continue for a thread that ended', () => {
    test('run for all threads when GDB no longer knows the thread', async () => {
        const mi = new MI2('platformio', []);
        const send = jest.spyOn(mi, 'sendCommand').mockImplementation(async (cmd: string) => {
            if (cmd.includes('--thread 2')) {
                throw new Error('Invalid thread id: 2');
            }
            return { resultRecords: { resultClass: cmd === 'exec-continue' ? 'running' : 'done' } } as any;
        });

        await expect(mi.interrupt(2)).resolves.toBe(true);
        await expect(mi.continue(2)).resolves.toBe(true);
        expect(send.mock.calls.map((c) => c[0])).toEqual([
            'exec-interrupt --thread 2',
            'exec-interrupt',
            'exec-continue --thread 2',
            'exec-continue',
        ]);
    });

    test('other errors are not retried', async () => {
        const mi = new MI2('platformio', []);
        jest.spyOn(mi, 'sendCommand').mockRejectedValue(new Error('Cannot execute this command while the target is running.'));
        await expect(mi.continue(3)).rejects.toThrow(/target is running/);
    });
});

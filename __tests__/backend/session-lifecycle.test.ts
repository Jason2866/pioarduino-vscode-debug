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

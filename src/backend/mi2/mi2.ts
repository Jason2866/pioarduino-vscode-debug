import * as childProcess from 'child_process';
import { EventEmitter } from 'events';
import { VariableObject, MIError } from './types';
import { parseMI, MINode } from '../mi_parse';

export function escape(str: string): string {
    return str.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Kill a child and everything it started. Never throws: a forced stop must not
 * take the debug adapter down with it.
 */
export function killProcessTree(proc: childProcess.ChildProcess): void {
    const pid = proc.pid;
    if (pid === undefined) {
        return;
    }
    try {
        if (process.platform === 'win32') {
            // shell: true wraps platformio in cmd.exe; /T ends the whole tree
            childProcess.spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }).on('error', () => undefined);
            return;
        }
        // The child leads its own process group (spawned detached)
        process.kill(-pid, 'SIGKILL');
    } catch {
        try {
            proc.kill('SIGKILL');
        } catch {
            // Already gone
        }
    }
}

const MI_OUTPUT_REGEX = /^(?:\d*|undefined)[\*\+\=]|[\~\@\&\^]/;
const GDB_PROMPT_REGEX = /(?:\d*|undefined)\(gdb\)/;
const BREAK_COUNT_REGEX = /\d+/;

function isPlainOutput(line: string): boolean {
    return !MI_OUTPUT_REGEX.exec(line);
}

export class MI2 extends EventEmitter {
    private process: childProcess.ChildProcess;
    private currentToken: number = 1;
    private handlers: { [token: number]: (result: MINode) => void } = {};
    public printCalls: boolean;
    public debugOutput: boolean;
    private debugReadyFired: boolean = false;
    private debugReadyTimeout: any;
    private buffer = '';
    private errbuf = '';
    private consoleHistory: string[] = [];
    // Records evicted from the front of consoleHistory, so a capture cursor
    // taken before eviction still resolves to the right slice.
    private consoleDropped = 0;
    private static readonly CONSOLE_HISTORY_LIMIT = 512;

    constructor(
        public application: string,
        public args: string[]
    ) {
        super();
    }

    /**
     * Spawns GDB and sends startup MI commands. Rejects if a command fails, if the
     * process can't be started, or if it exits before all commands have answered
     * (PlatformIO's GDB exits when `.pioinit` fails, without answering `source`).
     */
    connect(cwd: string, commands: string[]): Promise<boolean> {
        return new Promise((resolve, reject) => {
            let settled = false;
            const recentLines: string[] = [];
            // Output can arrive in chunks that end mid-line; keep the unfinished
            // line per stream until its newline arrives.
            const partial = new Map<string, string>();
            const keepLine = (line: string) => {
                if (line.trim()) {
                    recentLines.push(line.trim());
                }
            };
            const onMsg = (type: string, message: string) => {
                const parts = ((partial.get(type) ?? '') + String(message)).split('\n');
                partial.set(type, parts.pop() ?? '');
                parts.forEach(keepLine);
                recentLines.splice(0, Math.max(0, recentLines.length - MI2.STARTUP_LINES_KEPT));
            };
            const flushPartial = () => {
                partial.forEach(keepLine);
                partial.clear();
            };
            const settle = (fn: (value: any) => void) => (value: any) => {
                if (!settled) {
                    settled = true;
                    this.removeListener('msg', onMsg);
                    fn(value);
                }
            };
            this.on('msg', onMsg);

            const args = [...this.args];
            const env = Object.create(process.env);
            if (process.env.PLATFORMIO_PATH) {
                env.PATH = process.env.PLATFORMIO_PATH;
                env.Path = process.env.PLATFORMIO_PATH;
            }

            this.process = childProcess.spawn(this.application, args, {
                cwd,
                env,
                shell: process.platform === 'win32',
                // Own process group on POSIX, so a forced stop can end
                // platformio together with its GDB and OpenOCD children.
                detached: process.platform !== 'win32',
            });

            this.process.stdout.on('data', this.stdout.bind(this));
            this.process.stderr.on('data', this.stderr.bind(this));
            // Writing to a process that has exited fails with EPIPE; the exit is reported below.
            this.process.stdin.on('error', (err: Error) => {
                this.log('stderr', `GDB input closed: ${err.message}`);
            });
            // 'exit' can come before stdout and stderr have delivered their last
            // output (OpenOCD, under PlatformIO, shares the pipes), so build the
            // message on 'close', or after a short wait if a pipe stays open.
            let closeFallback: NodeJS.Timeout | undefined;
            let exitStatus: { code: number | null; signal: string | null } | undefined;
            const rejectExited = () => {
                if (closeFallback) {
                    clearTimeout(closeFallback);
                    closeFallback = undefined;
                }
                if (!exitStatus || settled) {
                    return;
                }
                this.flushStreams();
                flushPartial();
                settle(reject)(new Error(MI2.startupExitMessage(exitStatus.code, exitStatus.signal, recentLines)));
            };
            this.process.on('exit', ((code: number | null, signal: string | null) => {
                this.emit('quit');
                if (!settled) {
                    exitStatus = { code, signal };
                    closeFallback = setTimeout(rejectExited, MI2.STARTUP_CLOSE_WAIT_MS);
                }
            }).bind(this));
            this.process.on('close', rejectExited);
            this.process.on('error', ((err: Error) => {
                this.emit('launcherror', err);
                settle(reject)(err);
            }).bind(this));

            // Async execution must be on before .pioinit connects to the target.
            // GDB 7.8 renamed 'target-async' to 'mi-async' and now warns that the
            // old name is deprecated, so send it only to a GDB that lacks 'mi-async'.
            const asyncMode = this.sendCommand('gdb-set mi-async on', true).then((result) =>
                result?.resultRecords?.resultClass === 'error' ? this.sendCommand('gdb-set target-async on', true) : result
            );
            asyncMode
                .then(() => Promise.all(commands.map((cmd) => this.sendCommand(cmd))))
                .then(() => settle(resolve)(true), settle(reject));
        });
    }

    /**
     * Last line of PlatformIO's GDB init script. pioarduino core prints
     * "pioarduino: Initialization completed"; older cores print "PlatformIO: …".
     */
    static readonly INIT_COMPLETED_BANNER = /(?:pioarduino|PlatformIO): Initialization completed/;

    /** Output lines kept during startup for the error message when GDB exits. */
    static readonly STARTUP_LINES_KEPT = 40;

    /** How long to wait after GDB exits for its output pipes to close. */
    static readonly STARTUP_CLOSE_WAIT_MS = 1000;

    /** Logs output still buffered without a trailing newline. */
    private flushStreams(): void {
        if (this.buffer.length) {
            this.logNoNewLine('stdout', this.buffer);
            this.buffer = '';
        }
        if (this.errbuf.length) {
            this.logNoNewLine('stderr', this.errbuf);
            this.errbuf = '';
        }
    }

    /**
     * Message for a GDB process that exited before startup finished: the exit code
     * and GDB's "Error in sourced command file" with the lines after it, otherwise the
     * error lines printed last, or the last lines if none look like errors.
     */
    static startupExitMessage(code: number | null, signal: string | null, lines: string[]): string {
        const how = signal ? `signal ${signal}` : `exit code ${code}`;
        // GDB's own script error and the lines after it say most; OpenOCD often
        // prints many unrelated errors just before it.
        let scriptError = -1;
        lines.forEach((l, i) => {
            if (/Error in sourced command file/i.test(l)) {
                scriptError = i;
            }
        });
        const errors = lines.filter((l) => /error|fail|not found|no such|unable|cannot|could not/i.test(l));
        const shown = scriptError >= 0 ? lines.slice(scriptError, scriptError + 3) : (errors.length ? errors : lines).slice(-3);
        return `GDB exited during startup (${how})` + (shown.length ? `: ${shown.join(' | ')}` : '');
    }

    /** Buffers and dispatches stdout lines. */
    stdout(data: any): void {
        this.buffer += typeof data === 'string' ? data : data.toString('utf8');
        const newlineIndex = this.buffer.lastIndexOf('\n');
        if (newlineIndex !== -1) {
            this.onOutput(this.buffer.substr(0, newlineIndex));
            this.buffer = this.buffer.substr(newlineIndex + 1);
        }
        if (this.buffer.length) {
            if (this.onOutputPartial(this.buffer)) {
                this.buffer = '';
            }
        }
    }

    /** Buffers and logs stderr lines. */
    stderr(data: any): void {
        this.errbuf += typeof data === 'string' ? data : data.toString('utf8');
        const newlineIndex = this.errbuf.lastIndexOf('\n');
        if (newlineIndex !== -1) {
            this.onOutputStderr(this.errbuf.substr(0, newlineIndex));
            this.errbuf = this.errbuf.substr(newlineIndex + 1);
        }
        if (this.errbuf.length) {
            this.logNoNewLine('stderr', this.errbuf);
            this.errbuf = '';
        }
    }

    /** Splits and logs multi-line stderr. */
    onOutputStderr(output: string): void {
        const lines = output.split('\n');
        lines.forEach((line) => {
            this.log('stderr', line);
        });
    }

    /** Handles partial line; logs non-MI output. */
    onOutputPartial(line: string): boolean {
        if (isPlainOutput(line)) {
            this.logNoNewLine('stdout', line);
            return true;
        }
        return false;
    }

    /** Parses and routes MI output lines. */
    onOutput(output: string): void {
        const lines = output.split('\n');
        lines.forEach((line) => {
            if (isPlainOutput(line)) {
                if (!GDB_PROMPT_REGEX.exec(line)) {
                    this.log('stdout', line);
                }
            } else {
                const parsed = parseMI(line);
                if (this.debugOutput) {
                    this.log('log', 'GDB -> App: ' + JSON.stringify(parsed));
                }

                let handled = false;

                if (parsed.token !== undefined && this.handlers[parsed.token]) {
                    this.handlers[parsed.token](parsed);
                    delete this.handlers[parsed.token];
                    handled = true;
                }

                if (!handled && parsed.resultRecords && parsed.resultRecords.resultClass === 'error') {
                    this.log('stderr', parsed.result('msg') || line);
                }

                if (parsed.outOfBandRecord) {
                    parsed.outOfBandRecord.forEach((record: any) => {
                        if (record.isStream) {
                            if (MI2.INIT_COMPLETED_BANNER.test(record.content)) {
                                this.debugReadyTimeout = setTimeout(() => {
                                    this.debugReadyFired = true;
                                    this.emit('debug-ready');
                                }, 200);
                                this.debugReadyTimeout.unref();
                                this.once('generic-stopped', () => {
                                    if (!this.debugReadyFired) {
                                        clearTimeout(this.debugReadyTimeout);
                                        this.emit('debug-ready');
                                    }
                                });
                            }
                            if (record.type === 'console' || record.type === 'target') {
                                this.consoleHistory.push(record.content);
                                if (this.consoleHistory.length > MI2.CONSOLE_HISTORY_LIMIT) {
                                    const removed = this.consoleHistory.length - MI2.CONSOLE_HISTORY_LIMIT;
                                    this.consoleHistory.splice(0, removed);
                                    this.consoleDropped += removed;
                                }
                            }
                            this.log(record.type, record.content);
                        } else if (record.type === 'exec') {
                            this.emit('exec-async-output', parsed);
                            if (record.asyncClass === 'running') {
                                this.emit('running', parsed);
                            } else if (record.asyncClass === 'stopped') {
                                const reason = parsed.record('reason');
                                if (reason === 'breakpoint-hit') {
                                    this.emit('breakpoint', parsed);
                                } else if (reason === 'end-stepping-range') {
                                    this.emit('step-end', parsed);
                                } else if (reason === 'function-finished') {
                                    this.emit('step-out-end', parsed);
                                } else if (reason === 'signal-received') {
                                    this.emit('signal-stop', parsed);
                                } else if (
                                    reason === 'watchpoint-trigger' ||
                                    reason === 'read-watchpoint-trigger' ||
                                    reason === 'access-watchpoint-trigger'
                                ) {
                                    this.emit('watchpoint', parsed);
                                } else if (reason === 'exited-normally') {
                                    this.emit('exited-normally', parsed);
                                } else if (reason === 'exited') {
                                    this.log('stderr', 'Program exited with code ' + parsed.record('exit-code'));
                                    this.emit('exited-normally', parsed);
                                } else {
                                    if (this.debugReadyFired) {
                                        this.log('console', 'Not implemented stop reason (assuming exception): ' + reason);
                                    }
                                    this.emit('stopped', parsed);
                                }
                                this.emit('generic-stopped', parsed);
                            } else {
                                this.log('log', JSON.stringify(parsed));
                            }
                        } else if (record.type === 'notify') {
                            if (record.asyncClass === 'thread-created') {
                                const threadId = parsed.result('id');
                                const threadGroupId = parsed.result('group-id');
                                this.emit('thread-created', { threadId, threadGroupId });
                            } else if (record.asyncClass === 'thread-exited') {
                                const threadId = parsed.result('id');
                                const threadGroupId = parsed.result('group-id');
                                this.emit('thread-exited', { threadId, threadGroupId });
                            } else if (record.asyncClass === 'thread-selected') {
                                const threadId = parsed.result('id');
                                this.emit('thread-selected', { threadId });
                            }
                        }
                    });
                    handled = true;
                }

                if (parsed.token === undefined && parsed.resultRecords === undefined && parsed.outOfBandRecord.length === 0) {
                    handled = true;
                }

                if (!handled) {
                    this.log('log', 'Unhandled: ' + JSON.stringify(parsed));
                }
            }
        });
    }

    /**
     * Sends -gdb-exit. With `forceKill`, kills the process tree when it has
     * not exited after `MI2.EXIT_TIMEOUT_MS`. Resolves once the process is gone
     * or the kill was sent.
     */
    stop(forceKill: boolean = false): Promise<void> {
        const exited = forceKill ? this.exitOrKill(MI2.EXIT_TIMEOUT_MS) : Promise.resolve();
        this.sendRaw('-gdb-exit');
        return exited;
    }

    /** Sends -target-detach, killing the process tree if it does not exit in time. */
    detach(): Promise<void> {
        const exited = this.exitOrKill(MI2.EXIT_TIMEOUT_MS);
        this.sendRaw('-target-detach');
        return exited;
    }

    // platformio resets the target through OpenOCD before GDB exits, which can
    // take well over a second.
    static readonly EXIT_TIMEOUT_MS = 3000;

    /** Resolve when the process exits, or kill its tree after `timeoutMs` and resolve. */
    private exitOrKill(timeoutMs: number): Promise<void> {
        const proc = this.process;
        if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
            return Promise.resolve();
        }
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                killProcessTree(proc);
                resolve();
            }, timeoutMs);
            proc.once('exit', () => {
                clearTimeout(timer);
                resolve();
            });
        });
    }

    /** Interrupts a thread. */
    interrupt(threadId: number): Promise<boolean> {
        return this.withThreadOrAll('exec-interrupt', threadId).then(
            (result) => result.resultRecords.resultClass === 'done'
        );
    }

    /**
     * Runs a command for one thread. Pause and continue act on every thread in
     * all-stop mode, so when GDB no longer knows the thread (a FreeRTOS task
     * that ended, such as `main` after app_main returns) it runs for all.
     */
    private withThreadOrAll(command: string, threadId: number): Promise<any> {
        return this.sendCommand(`${command} --thread ${threadId}`).catch((err) => {
            if (/invalid thread id/i.test(String(err?.message ?? err))) {
                return this.sendCommand(command);
            }
            throw err;
        });
    }

    /** Continues a thread. */
    continue(threadId: number): Promise<boolean> {
        return this.withThreadOrAll('exec-continue', threadId).then(
            (result) => result.resultRecords.resultClass === 'running'
        );
    }

    /** Steps to next line/instruction. */
    next(threadId: number, instruction: boolean): Promise<boolean> {
        return new Promise((resolve, reject) => {
            const command = instruction ? 'exec-next-instruction' : 'exec-next';
            this.sendCommand(`${command} --thread ${threadId}`).then(
                (result) => {
                    resolve(result.resultRecords.resultClass === 'running');
                },
                reject
            );
        });
    }

    /** Steps into next line/instruction. */
    step(threadId: number, instruction: boolean): Promise<boolean> {
        return new Promise((resolve, reject) => {
            const command = instruction ? 'exec-step-instruction' : 'exec-step';
            this.sendCommand(`${command} --thread ${threadId}`).then(
                (result) => {
                    resolve(result.resultRecords.resultClass === 'running');
                },
                reject
            );
        });
    }

    /** Steps out of current function. */
    stepOut(threadId: number): Promise<boolean> {
        return new Promise((resolve, reject) => {
            this.sendCommand(`exec-finish --thread ${threadId}`).then(
                (result) => {
                    resolve(result.resultRecords.resultClass === 'running');
                },
                reject
            );
        });
    }

    /** Restarts by sending MI commands. */
    restart(commands: string[]): Promise<boolean> {
        return this._sendCommandSequence(commands);
    }

    /** Sends MI commands in order. */
    _sendCommandSequence(commands: string[]): Promise<boolean> {
        return new Promise((resolve, reject) => {
            const executeNext = ((remaining: string[]) => {
                if (remaining.length === 0) {
                    resolve(true);
                    return;
                }
                const cmd = remaining[0];
                this.sendCommand(cmd).then(
                    (result) => {
                        executeNext(remaining.slice(1));
                    },
                    reject
                );
            }).bind(this);
            executeNext(commands);
        });
    }

    /** Changes value via gdb-set var. */
    changeVariable(name: string, rawValue: string): Promise<MINode> {
        return this.sendCommand('gdb-set var ' + name + '=' + rawValue);
    }

    /** Sets a condition on a breakpoint. */
    setBreakPointCondition(breakpointNumber: number, condition: string): Promise<MINode> {
        return this.sendCommand('break-condition ' + breakpointNumber + ' ' + condition);
    }

    /** Inserts a breakpoint via break-insert. */
    addBreakPoint(breakpoint: any): Promise<any> {
        return new Promise((resolve, reject) => {
            let args = '';

            if (breakpoint.countCondition) {
                if (breakpoint.countCondition[0] === '>') {
                    args += '-i ' + BREAK_COUNT_REGEX.exec(breakpoint.countCondition.substr(1))[0] + ' ';
                } else {
                    const count = BREAK_COUNT_REGEX.exec(breakpoint.countCondition)[0];
                    if (count.length !== breakpoint.countCondition.length) {
                        this.log(
                            'stderr',
                            "Unsupported break count expression: '" +
                            breakpoint.countCondition +
                            "'. Only supports 'X' for breaking once after X times or '>X' for ignoring the first X breaks"
                        );
                        args += '-t ';
                    } else if (parseInt(count, 10) !== 0) {
                        args += '-t -i ' + parseInt(count, 10) + ' ';
                    }
                }
            }

            if (breakpoint.raw) {
                args += '*' + escape(breakpoint.raw);
            } else {
                args += '"' + escape(breakpoint.file) + ':' + breakpoint.line + '"';
            }

            this.sendCommand(`break-insert ${args}`).then(
                (result) => {
                    if (result.resultRecords.resultClass === 'done') {
                        // MI3/MI4: Handle both single breakpoint and multi-location breakpoints
                        // In MI3+, multi-location breakpoints still have a parent bkpt object with number
                        let bkptNumber = parseInt(result.result('bkpt.number'), 10);
                        
                        // Fallback: if parent number is invalid, try first location (MI3+ multi-location)
                        if (isNaN(bkptNumber)) {
                            const locations = result.result('bkpt.locations');
                            if (locations && locations.length > 0) {
                                bkptNumber = parseInt(MINode.valueOf(locations[0], 'number'), 10);
                            }
                        }
                        
                        if (isNaN(bkptNumber)) {
                            this.log('stderr', 'Failed to parse breakpoint number from GDB response');
                            resolve(null);
                            return;
                        }
                        
                        breakpoint.number = bkptNumber;
                        if (breakpoint.condition) {
                            this.setBreakPointCondition(bkptNumber, breakpoint.condition).then(
                                (condResult) => {
                                    if (condResult.resultRecords.resultClass === 'done') {
                                        resolve(breakpoint);
                                    } else {
                                        resolve(null);
                                    }
                                },
                                reject
                            );
                        } else {
                            resolve(breakpoint);
                        }
                    } else {
                        resolve(null);
                    }
                },
                reject
            );
        });
    }

    /** Removes breakpoints by number. */
    removeBreakpoints(breakpointNumbers: number[]): Promise<boolean> {
        return new Promise((resolve, reject) => {
            if (breakpointNumbers.length === 0) {
                resolve(true);
            } else {
                const cmd = 'break-delete ' + breakpointNumbers.join(' ');
                this.sendCommand(cmd).then(
                    (result) => {
                        resolve(result.resultRecords.resultClass === 'done');
                    },
                    reject
                );
            }
        });
    }

    /** Retrieves info for a single frame. */
    getFrame(threadId: number, frameLevel: number): Promise<any> {
        return new Promise((resolve, reject) => {
            const cmd = `stack-info-frame --thread ${threadId} --frame ${frameLevel}`;
            this.sendCommand(cmd).then(
                (result) => {
                    const frame = result.result('frame');
                    const level = MINode.valueOf(frame, 'level');
                    const address = MINode.valueOf(frame, 'addr');
                    const func = MINode.valueOf(frame, 'func');
                    const file = MINode.valueOf(frame, 'file');
                    const fullname = MINode.valueOf(frame, 'fullname');
                    let line = 0;
                    const lineStr = MINode.valueOf(frame, 'line');
                    if (lineStr) {
                        line = parseInt(lineStr, 10);
                    }
                    resolve({
                        address,
                        fileName: file,
                        file: fullname,
                        function: func,
                        level,
                        line,
                    });
                },
                reject
            );
        });
    }

    /** Retrieves a slice of the call stack. */
    getStack(threadId: number, startFrame: number, levels: number): Promise<any[]> {
        return new Promise((resolve, reject) => {
            this.sendCommand(`stack-list-frames --thread ${threadId} ${startFrame} ${levels}`).then(
                (result) => {
                    const stack = result.result('stack');
                    const frames: any[] = [];
                    stack.forEach((entry: any) => {
                        const level = MINode.valueOf(entry, '@frame.level');
                        const address = MINode.valueOf(entry, '@frame.addr');
                        const func = MINode.valueOf(entry, '@frame.func');
                        const file = MINode.valueOf(entry, '@frame.file');
                        const fullname = MINode.valueOf(entry, '@frame.fullname');
                        let line = 0;
                        const lineStr = MINode.valueOf(entry, '@frame.line');
                        if (lineStr) {
                            line = parseInt(lineStr, 10);
                        }
                        const fromStr = MINode.valueOf(entry, '@frame.from');
                        frames.push({
                            address,
                            fileName: file,
                            file: fullname,
                            function: func || fromStr,
                            level,
                            line,
                        });
                    });
                    resolve(frames);
                },
                reject
            );
        });
    }

    /** Retrieves local variables via stack-list-variables. */
    async getStackVariables(threadId: number, frameLevel: number): Promise<any[]> {
        const result = await this.sendCommand(
            `stack-list-variables --thread ${threadId} --frame ${frameLevel} --simple-values`
        );
        const variables = result.result('variables');
        const vars: any[] = [];
        for (const variable of variables) {
            const name = MINode.valueOf(variable, 'name');
            const valueStr = MINode.valueOf(variable, 'value');
            const type = MINode.valueOf(variable, 'type');
            vars.push({ name, valueStr, type, raw: variable });
        }
        return vars;
    }

    /** Reads memory and returns hex string. */
    async examineMemory(address: number, length: number): Promise<string> {
        let result = '';
        let currentAddress = address;
        while (length > 0) {
            const chunkSize = length > 1024 ? 1024 : length;
            const response = await this.sendCommand(
                `data-read-memory-bytes 0x${currentAddress.toString(16)} ${chunkSize}`
            );
            result += response.result('memory[0].contents');
            length -= chunkSize;
            currentAddress += chunkSize;
        }
        return result;
    }

    /** Evaluates an expression via data-evaluate-expression. */
    evalExpression(expression: string): Promise<MINode> {
        return new Promise((resolve, reject) => {
            this.sendCommand('data-evaluate-expression ' + expression).then(
                (result) => {
                    resolve(result);
                },
                reject
            );
        });
    }

    /** Creates a var object via var-create. */
    async varCreate(expression: string, name: string = '-'): Promise<VariableObject> {
        const result = await this.sendCommand(`var-create ${name} @ "${expression}"`);
        return new VariableObject(result.result(''));
    }

    /** Evaluates a var object via var-evaluate-expression. */
    async varEvalExpression(name: string): Promise<MINode> {
        return this.sendCommand(`var-evaluate-expression ${name}`);
    }

    /** Lists children via var-list-children. */
    async varListChildren(name: string): Promise<VariableObject[]> {
        const result = await this.sendCommand(`var-list-children --all-values ${name}`);
        return (result.result('children') || []).map((child: any) => new VariableObject(child[1]));
    }

    /** Updates var objects via var-update. */
    async varUpdate(name: string = '*'): Promise<MINode> {
        return this.sendCommand(`var-update --all-values ${name}`);
    }

    /** Assigns a value via var-assign. */
    async varAssign(name: string, value: string): Promise<MINode> {
        return this.sendCommand(`var-assign ${name} ${value}`);
    }

    /** Emits msg without trailing newline. */
    logNoNewLine(type: string, message: string): void {
        this.emit('msg', type, message);
    }

    /** Emits msg with newline as needed. */
    log(type: string, message: string): void {
        this.emit('msg', type, message[message.length - 1] === '\n' ? message : message + '\n');
    }

    /** Sends a user-typed command (MI or console). */
    sendUserInput(command: string): Promise<MINode> {
        if (command.startsWith('-')) {
            return this.sendCommand(command.substr(1));
        }
        return this.sendCommand(`interpreter-exec console "${command}"`);
    }

    /** Writes raw MI command to stdin. */
    sendRaw(raw: string): void {
        if (this.printCalls) {
            this.log('log', raw);
        }
        this.process.stdin.write(raw + '\n');
    }

    /** Sends numbered MI command; resolves on reply. Optionally captures console/target stream output. */
    sendCommand(command: string, suppressErrors: boolean = false, captureConsole: boolean = false): Promise<MINode> {
        const token = this.currentToken++;
        // Cursor in the logical stream (history + dropped), not the live array.
        const consoleStart = this.consoleHistory.length + this.consoleDropped;
        return new Promise((resolve, reject) => {
            this.handlers[token] = (result: MINode) => {
                if (captureConsole) {
                    // A negative cursor means the oldest retained records were
                    // evicted; the retained tail is still the newest captured
                    // output, so clamp the offset to zero.
                    const from = Math.max(0, consoleStart - this.consoleDropped);
                    result.consoleOutput = this.consoleHistory.slice(from).join('');
                }
                if (result && result.resultRecords && result.resultRecords.resultClass === 'error') {
                    if (suppressErrors) {
                        this.log('stderr', `WARNING: Error executing command '${command}'`);
                        resolve(result);
                    } else {
                        const error = new MIError(result.result('msg') || 'Internal error', command);
                        if (captureConsole) {
                            error.consoleOutput = result.consoleOutput;
                        }
                        reject(error);
                    }
                } else {
                    resolve(result);
                }
            };
            this.sendRaw(token + '-' + command);
        });
    }

    /** True if GDB child is running. */
    isReady(): boolean {
        return !!this.process;
    }
}

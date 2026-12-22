// Drives the built debug adapter (dist/adapter.js) over DAP against a real
// board, the way VS Code does, and prints PASS/FAIL per check.
//
// Usage:
//   node hw-test/dap_driver.js dist/adapter.js hw-test/c6trace <out dir>
// Environment:
//   PATH                 must find `platformio` (the adapter spawns `platformio debug`)
//   PLATFORMIO_CORE_DIR  optional, a separate PlatformIO folder
//   HW_ENV               PlatformIO environment, default c6
//   HW_TOOLCHAIN         optional toolchain bin folder; by default the PlatformIO
//                        toolchain for the ELF's architecture (RISC-V or Xtensa)
//   SCENARIO=stream      run only the stream stop and panic scenario
//   SCENARIO=debug       source, conditional and hit-count breakpoints, watchpoint,
//                        step into, variables, memory, registers, disassembly
// Without trace in the firmware, session B only checks the immediate relaunch:
// on Xtensa chips (ESP32, S2, S3), because `esp riscv_trace` exists only on
// RISC-V, and on RISC-V builds without CONFIG_ESP_RISCV_TRACE_ENABLE, such as
// hw-test/debug. SCENARIO=stream needs trace.
// Each DAP session is logged to <out dir>/dap-<tag>.log; captures land in <out dir>.
'use strict';
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const [adapterJs, projectDir, outDir] = process.argv.slice(2).map((p) => path.resolve(p));
const envName = process.env.HW_ENV || 'c6';
const core = process.env.PLATFORMIO_CORE_DIR || path.join(require('os').homedir(), '.platformio');
const executable = path.join(projectDir, `.pio/build/${envName}/firmware.elf`);
if (!fs.existsSync(executable)) {
    console.error(`No ${executable}: build the project first (pio run -e ${envName}).`);
    process.exit(2);
}
// ELF e_machine: 94 is Xtensa, 243 is RISC-V
const isXtensa = fs.readFileSync(executable).readUInt16LE(18) === 94;
const toolchainBinDir =
    process.env.HW_TOOLCHAIN || path.join(core, `packages/${isXtensa ? 'toolchain-xtensa-esp-elf' : 'toolchain-riscv32-esp'}/bin`);
// Trace checks need RISC-V and a build with the trace component enabled
const sdkconfigH = path.join(projectDir, `.pio/build/${envName}/config/sdkconfig.h`);
const hasTrace =
    !isXtensa && fs.existsSync(sdkconfigH) && /^#define CONFIG_ESP_RISCV_TRACE_ENABLE 1$/m.test(fs.readFileSync(sdkconfigH, 'utf8'));
// GDB register names for the program counter, stack pointer and return address
const REGS = isXtensa ? ['pc', 'a1', 'a0'] : ['pc', 'sp', 'ra'];
fs.mkdirSync(outDir, { recursive: true });

const results = [];
// Prints the pass count; a failed check makes the process exit with status 1
function summarize() {
    const failed = results.filter((x) => !x.ok).length;
    console.log(`\n${results.length - failed}/${results.length} passed`);
    if (failed > 0) process.exitCode = 1;
}
function check(name, ok, detail = '') {
    results.push({ name, ok: !!ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const ts = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(6);

class Session {
    constructor(tag) {
        this.tag = tag;
        this.seq = 1;
        this.pending = new Map();
        this.events = [];
        this.waiters = [];
        this.buf = Buffer.alloc(0);
        this.log = fs.createWriteStream(path.join(outDir, `dap-${tag}.log`));
        this.proc = spawn(process.execPath, [adapterJs], { stdio: ['pipe', 'pipe', 'pipe'] });
        this.exited = new Promise((r) => this.proc.on('exit', (code, sig) => r({ code, sig })));
        this.proc.stdout.on('data', (d) => this.onData(d));
        this.proc.stderr.on('data', (d) => this.log.write(`[stderr] ${d}`));
    }
    onData(d) {
        this.buf = Buffer.concat([this.buf, d]);
        for (;;) {
            const h = this.buf.indexOf('\r\n\r\n');
            if (h < 0) return;
            const len = Number(/Content-Length: (\d+)/.exec(this.buf.slice(0, h).toString())[1]);
            if (this.buf.length < h + 4 + len) return;
            const msg = JSON.parse(this.buf.slice(h + 4, h + 4 + len).toString());
            this.buf = this.buf.slice(h + 4 + len);
            this.onMsg(msg);
        }
    }
    onMsg(m) {
        if (m.type === 'event' && m.event === 'output') {
            this.log.write(`${ts()} [${m.body.category}] ${m.body.output}`);
        } else {
            this.log.write(`${ts()} ${JSON.stringify(m).slice(0, 2000)}\n`);
        }
        if (m.type === 'response') {
            const p = this.pending.get(m.request_seq);
            if (p) {
                this.pending.delete(m.request_seq);
                p(m);
            }
        } else if (m.type === 'event') {
            this.events.push(m);
            this.waiters = this.waiters.filter((w) => !(w.pred(m) && (w.resolve(m), true)));
        }
    }
    request(command, args = {}, timeout = 60000) {
        const seq = this.seq++;
        const msg = JSON.stringify({ seq, type: 'request', command, arguments: args });
        this.log.write(`${ts()} >> ${msg}\n`);
        this.proc.stdin.write(`Content-Length: ${Buffer.byteLength(msg)}\r\n\r\n${msg}`);
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                this.pending.delete(seq);
                resolve({ success: false, message: `timeout after ${timeout} ms`, timedOut: true });
            }, timeout);
            this.pending.set(seq, (m) => {
                clearTimeout(timer);
                resolve(m);
            });
        });
    }
    // Waits for an event matching pred that arrives after `since` events.
    waitEvent(pred, timeout = 30000, since = this.events.length) {
        const old = this.events.slice(since).find(pred);
        if (old) return Promise.resolve(old);
        return new Promise((resolve) => {
            const w = { pred, resolve };
            this.waiters.push(w);
            setTimeout(() => {
                this.waiters = this.waiters.filter((x) => x !== w);
                resolve(null);
            }, timeout);
        });
    }
    outputText(since = 0) {
        return this.events
            .slice(since)
            .filter((e) => e.event === 'output')
            .map((e) => e.body.output)
            .join('');
    }
}

const isStopped = (reason) => (e) => e.event === 'stopped' && (!reason || e.body.reason === reason);

async function launch(tag) {
    const s = new Session(tag);
    const init = await s.request('initialize', { adapterID: 'platformio-debug', pathFormat: 'path', linesStartAt1: true, columnsStartAt1: true });
    check(`${tag}: initialize`, init.success);
    const mark = s.events.length;
    const started = Date.now();
    const launchResp = await s.request(
        'launch',
        { cwd: projectDir, projectEnvName: envName, executable, toolchainBinDir },
        240000
    );
    check(`${tag}: launch answered`, launchResp.success, launchResp.message || `${((Date.now() - started) / 1000).toFixed(1)} s`);
    const stop = await s.waitEvent(isStopped('start'), 120000, mark);
    check(`${tag}: start stop`, stop, stop ? `reason=${stop.body.reason}` : 'no start stop');
    await s.request('configurationDone');
    const { stop: m } = await contAndWait(s, null, 30000);
    const f = await topFrame(s);
    check(`${tag}: runs to app_main`, m && f.frames[0]?.name?.includes('app_main'), f.frames.slice(0, 3).map((x) => `${x.name}:${x.line}`).join(' < '));
    return s;
}

async function topFrame(s) {
    const th = await s.request('threads');
    const threadId = s.events.filter((e) => e.event === 'stopped').slice(-1)[0]?.body.threadId ?? th.body?.threads?.[0]?.id ?? 1;
    const st = await s.request('stackTrace', { threadId, startFrame: 0, levels: 20 });
    return { threadId, frames: st.body?.stackFrames ?? [], threads: th.body?.threads ?? [] };
}

async function contAndWait(s, reason, timeout = 30000) {
    const { threadId } = await topFrame(s);
    const mark = s.events.length;
    const r = await s.request('continue', { threadId });
    if (!r.success) return { resp: r, stop: null };
    const stop = await s.waitEvent(isStopped(reason), timeout, mark);
    return { resp: r, stop };
}

async function resume(s) {
    return s.request('continue', { threadId: (await topFrame(s)).threadId });
}

async function pause(s) {
    const { threadId } = await topFrame(s);
    const mark = s.events.length;
    const r = await s.request('pause', { threadId });
    const stop = await s.waitEvent(isStopped(), 15000, mark);
    return { resp: r, stop };
}

async function disconnect(s, tag) {
    const started = Date.now();
    const r = await s.request('disconnect', { terminateDebuggee: true }, 30000);
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    check(`${tag}: disconnect answered`, r.success, `${secs} s`);
    s.proc.stdin.end();
    const ex = await Promise.race([s.exited, sleep(10000).then(() => null)]);
    if (!ex) s.proc.kill();
    await sleep(500);
    const leftovers = execSync("ps -axo pid,command | grep -E 'openocd|esp-elf-gdb|esp32[a-z0-9]*-elf-gdb|platformio debug' | grep -v grep || true")
        .toString()
        .trim();
    check(`${tag}: no openocd/gdb/pio left`, leftovers === '', leftovers.replace(/\s+/g, ' ').slice(0, 300));
}

async function traceCmd(s, command, args = {}) {
    const r = await s.request(command, args, 60000);
    return r;
}

const fileInfo = (f) => (fs.existsSync(f) ? `${fs.statSync(f).size} B` : 'missing');

async function streamScenario() {
    const s = await launch('S');
    const out = (r) => (r.success ? 'ok' : r.message || 'failed').replace(/Trace command failed: esp riscv_trace /, '');
    // 1) stop while the target runs
    let file = path.join(outDir, 'stream-running-stop.esptrace');
    let r = await traceCmd(s, 'trace-start', { file, mode: 'stream' });
    check('S: stream start', r.success, out(r));
    await resume(s);
    await sleep(2000);
    r = await traceCmd(s, 'trace-stop');
    check('S: stop while running', r.success, out(r));
    const runningStopWorked = r.success;
    let p = await pause(s);
    if (!runningStopWorked) {
        r = await traceCmd(s, 'trace-stop');
        check('S: stop after pause', r.success, out(r));
    }
    // 2) paused stops: how often does the bank switch refusal happen, and does resume+pause+retry clear it
    for (let i = 0; i < 6; i++) {
        file = path.join(outDir, `stream-${i}.esptrace`);
        r = await traceCmd(s, 'trace-start', { file, mode: 'stream' });
        if (!r.success) { check(`S${i}: start`, false, out(r)); break; }
        await resume(s);
        await sleep(1000 + i * 137);
        await pause(s);
        let tries = 0;
        r = await traceCmd(s, 'trace-stop');
        while (!r.success && /bank switch/i.test(r.message || '') && tries < 5) {
            tries++;
            await resume(s);
            await sleep(20);
            await pause(s);
            r = await traceCmd(s, 'trace-stop');
        }
        check(`S${i}: stream stop`, r.success, `${tries} retries; ${out(r)}; ${fileInfo(file)}`);
    }
    // 3) panic during a loop capture
    const panicFile = path.join(outDir, 'panic.esptrace');
    r = await traceCmd(s, 'trace-start', { file: panicFile, mode: 'loop' });
    check('S: panic capture start', r.success, out(r));
    await s.request('execute-command', { command: 'set var g_trigger_panic = 1' });
    const mark = s.events.length;
    await resume(s);
    const pstop = await s.waitEvent(isStopped(), 20000, mark);
    const pf = await topFrame(s);
    check('S: halted at panic', !!pstop, `${pstop?.body.reason} top=${pf.frames.slice(0, 4).map((x) => x.name).join(' < ')}`);
    r = await traceCmd(s, 'trace-stop');
    await sleep(300);
    check('S: panic capture written', r.success && fs.existsSync(panicFile), out(r) + ' ' + fileInfo(panicFile));
    await disconnect(s, 'S');
    summarize();
}

async function debugScenario() {
    const s = await launch('D');
    const mainC = path.join(projectDir, 'src/main.c');
    const evalNum = async (expr) => {
        const f = await topFrame(s);
        const r = await s.request('evaluate', { expression: expr, frameId: f.frames[0]?.id, context: 'watch' });
        return { r, n: r.success ? Number(String(r.body.result).trim().split(/\s/).pop()) : NaN };
    };
    const at = async () => {
        const f = await topFrame(s);
        return { f, top: f.frames[0], where: `${f.frames[0]?.name}:${f.frames[0]?.line}` };
    };

    // Source line breakpoint
    let r = await s.request('setBreakpoints', { source: { path: mainC }, breakpoints: [{ line: 25 }] }, 10000);
    check('D: source breakpoint verified', r.success && r.body?.breakpoints?.[0]?.verified, JSON.stringify(r.body?.breakpoints?.[0] ?? r.message));
    let { stop } = await contAndWait(s, null, 30000);
    let h = await at();
    check('D: source breakpoint hit at main.c:25', stop?.body.reason === 'breakpoint' && h.top?.line === 25 && h.top?.source?.path === mainC, `${stop?.body.reason} ${h.where}`);

    // Conditional breakpoint
    r = await s.request('setBreakpoints', { source: { path: mainC }, breakpoints: [{ line: 25, condition: 'i == 10' }] }, 10000);
    check('D: conditional breakpoint set', r.success && r.body?.breakpoints?.[0]?.verified, r.message || '');
    ({ stop } = await contAndWait(s, null, 30000));
    let v = await evalNum('i');
    h = await at();
    check('D: conditional breakpoint stops only when i == 10', stop && h.top?.line === 25 && v.n === 10, `${h.where} i=${v.r.body?.result}`);

    // Hit count: '3' ignores 3 hits and stops once on the 4th (odd i: 11, 13, 15, 17)
    r = await s.request('setBreakpoints', { source: { path: mainC }, breakpoints: [{ line: 21, hitCondition: '3' }] }, 10000);
    check('D: hit-count breakpoint set (line 25 removed)', r.success && r.body?.breakpoints?.length === 1, r.message || '');
    ({ stop } = await contAndWait(s, null, 30000));
    v = await evalNum('i');
    h = await at();
    check('D: hit count stops on the 4th hit', stop && h.top?.line === 21 && v.n === 17, `${h.where} i=${v.r.body?.result}`);

    // Step into, step out
    let mark = s.events.length;
    r = await s.request('stepIn', { threadId: h.f.threadId });
    let st = await s.waitEvent(isStopped(), 15000, mark);
    h = await at();
    check('D: step into leaf_mix', r.success && st && h.top?.name?.includes('leaf_mix') && h.top?.line === 13, h.where);
    v = await evalNum('x');
    check('D: argument in callee', v.n === 17, `x=${v.r.body?.result}`);
    mark = s.events.length;
    r = await s.request('stepOut', { threadId: h.f.threadId });
    st = await s.waitEvent(isStopped(), 15000, mark);
    h = await at();
    check('D: step out back to branchy', r.success && st && h.top?.name?.includes('branchy'), h.where);

    // Variables: scopes, locals, set a local through DAP
    const sc = await s.request('scopes', { frameId: h.top?.id });
    const names = (sc.body?.scopes ?? []).map((x) => x.name);
    check('D: scopes Local/Global/Static', ['Local', 'Global', 'Static'].every((n) => names.includes(n)), names.join(', '));
    const localRef = sc.body?.scopes?.find((x) => x.name === 'Local')?.variablesReference;
    let vars = await s.request('variables', { variablesReference: localRef });
    const vlist = (vars.body?.variables ?? []).map((x) => `${x.name}=${x.value}`).join(', ');
    check('D: locals acc, i, n', ['acc', 'i', 'n'].every((n) => (vars.body?.variables ?? []).some((x) => x.name === n)), vlist);
    r = await s.request('setVariable', { variablesReference: localRef, name: 'acc', value: '12345' });
    v = await evalNum('acc');
    check('D: setVariable on local acc', r.success && v.n === 12345, `${r.message || r.body?.value} acc=${v.r.body?.result}`);
    const globalRef = sc.body?.scopes?.find((x) => x.name === 'Global')?.variablesReference;
    vars = await s.request('variables', { variablesReference: globalRef }, 30000);
    check('D: globals list g_sink', (vars.body?.variables ?? []).some((x) => x.name === 'g_sink'), `${(vars.body?.variables ?? []).length} globals` + (vars.message ? ` ${vars.message}` : ''));
    const nVal = await evalNum('n');
    v = await evalNum('n * 2');
    check(
        'D: evaluate expression',
        v.r.success && Number.isFinite(nVal.n) && Number.isFinite(v.n) && v.n === 2 * nVal.n,
        `n=${nVal.r.body?.result} n*2=${v.r.body?.result}`
    );

    // Clear the source breakpoints, run, pause
    r = await s.request('setBreakpoints', { source: { path: mainC }, breakpoints: [] }, 10000);
    check('D: clear source breakpoints', r.success, r.message || '');
    mark = s.events.length;
    await resume(s);
    await sleep(1000);
    check('D: no stop after clearing', s.events.slice(mark).filter((e) => e.event === 'stopped').length === 0);
    const p = await pause(s);
    check('D: pause', !!p.stop, p.stop?.body.reason);

    // Watchpoint through a GDB command
    r = await s.request('execute-command', { command: 'watch g_sink' });
    check('D: watchpoint set', r.success, r.message || '');
    ({ stop } = await contAndWait(s, null, 30000));
    h = await at();
    check('D: watchpoint triggers on g_sink write', stop?.body.reason === 'data breakpoint' && h.top?.name?.includes('worker'), `${stop?.body.reason} ${h.where}`);
    await s.request('execute-command', { command: 'delete' });

    // Memory read and write
    const addrEval = await s.request('evaluate', { expression: '(unsigned)&g_sink', frameId: h.top?.id, context: 'watch' });
    const addr = Number(String(addrEval.body?.result ?? '').trim());
    const before = await evalNum('g_sink');
    r = await s.request('read-memory', { address: addr, length: 4 });
    const word = r.body?.bytes ? r.body.bytes.reduce((acc, b, i) => acc + b * 2 ** (8 * i), 0) : NaN;
    check('D: read-memory matches g_sink', r.success && word === before.n, `0x${addr.toString(16)} -> ${word} vs ${before.n}`);
    r = await s.request('write-memory', { address: addr, data: '78563412' });
    v = await evalNum('g_sink');
    check('D: write-memory changes g_sink', r.success && v.n === 0x12345678, `${r.message || ''} g_sink=${v.r.body?.result}`);

    // Registers
    const regNames = await s.request('read-register-list', {});
    const regs = await s.request('read-registers', {});
    const pcIndex = Array.isArray(regNames.body) ? regNames.body.indexOf('pc') : -1;
    const pcReg = (regs.body ?? []).find?.((x) => Number(x.number) === pcIndex);
    check(`D: register names include ${REGS.join(', ')}`, REGS.every((n) => (regNames.body ?? []).includes?.(n)), `${(regNames.body ?? []).length} names`);
    check('D: register pc equals frame address', pcReg && Number(pcReg.value) === Number(/0x[0-9a-f]+/i.exec(h.top?.name ?? '')?.[0]), `pc=${pcReg?.value} frame=${h.top?.name}`);

    // Disassembly
    // Like the extension: static functions are found by name and file from the symbol list
    const syms = await s.request('load-function-symbols', {});
    const leaf = (syms.body?.functionSymbols ?? []).find((x) => x.name === 'leaf_mix');
    check('D: function symbols list leaf_mix', !!leaf, leaf ? `file=${leaf.file}` : `${(syms.body?.functionSymbols ?? []).length} symbols`);
    r = await s.request('disassemble', { function: 'leaf_mix', file: leaf?.file });
    const ins = r.body?.instructions ?? [];
    check('D: disassemble leaf_mix', r.success && ins.length > 2 && ins.some((x) => /\bretw?(\.n)?\b/.test(x.instruction ?? x.mnemonic ?? JSON.stringify(x))), `${ins.length} instructions` + (r.message ? ` ${r.message}` : ''));
    const branchyAddr = Number(String((await s.request('evaluate', { expression: '(unsigned)&branchy', frameId: h.top?.id, context: 'watch' })).body?.result ?? '').trim());
    r = await s.request('disassemble', { startAddress: branchyAddr });
    check('D: disassemble by address', r.success && r.body?.name?.includes('branchy') && (r.body?.instructions ?? []).length > 0, `${r.body?.name} ${(r.body?.instructions ?? []).length} instructions` + (r.message ? ` ${r.message}` : ''));

    await disconnect(s, 'D');
    summarize();
}

async function main() {
    if (process.env.SCENARIO === 'stream') {
        if (!hasTrace) {
            console.error(`SCENARIO=stream needs a RISC-V build with trace enabled; ${envName} has none.`);
            process.exit(2);
        }
        return streamScenario();
    }
    if (process.env.SCENARIO === 'debug') return debugScenario();
    // ---------- Session A: plain debugging ----------
    let s = await launch('A');
    let f = await topFrame(s);
    check('A: threads listed', f.threads.length > 0, f.threads.map((t) => t.name).join(', ').slice(0, 200));

    const fb = await s.request('setFunctionBreakpoints', { breakpoints: [{ name: 'leaf_mix' }] }, 10000);
    check('A: function breakpoint set', fb.success && fb.body?.breakpoints?.[0]?.verified, JSON.stringify(fb.body?.breakpoints?.[0] ?? fb.message));

    let { stop } = await contAndWait(s, null, 30000);
    f = await topFrame(s);
    check('A: hit leaf_mix', stop && f.frames[0]?.name?.includes('leaf_mix'), f.frames.slice(0, 4).map((x) => `${x.name}:${x.line}`).join(' < '));
    check('A: caller chain branchy < worker', f.frames.some((x) => x.name.includes('branchy')) && f.frames.some((x) => x.name.includes('worker')));

    const sc = await s.request('scopes', { frameId: f.frames[0]?.id });
    const local = sc.body?.scopes?.[0];
    const vars = local ? await s.request('variables', { variablesReference: local.variablesReference }) : null;
    check('A: locals of leaf_mix', vars?.body?.variables?.some((v) => v.name === 'x'), (vars?.body?.variables ?? []).map((v) => `${v.name}=${v.value}`).join(', '));

    const ev = await s.request('evaluate', { expression: 'g_trigger_panic', frameId: f.frames[0]?.id, context: 'watch' });
    check('A: evaluate global', ev.success && ev.body?.result !== undefined, ev.body?.result ?? ev.message);

    let mark = s.events.length;
    const so = await s.request('stepOut', { threadId: f.threadId });
    const ostop = await s.waitEvent(isStopped(), 15000, mark);
    f = await topFrame(s);
    check('A: step out of leaf_mix to branchy', so.success && ostop && f.frames[0]?.name?.includes('branchy'), `${f.frames[0]?.name}:${f.frames[0]?.line}`);

    mark = s.events.length;
    const line0 = f.frames[0]?.line;
    const nx = await s.request('next', { threadId: f.threadId });
    const nstop = await s.waitEvent(isStopped(), 15000, mark);
    f = await topFrame(s);
    check('A: step over in branchy', nx.success && nstop, nstop ? `reason=${nstop.body.reason} line ${line0} -> ${f.frames[0]?.line} in ${f.frames[0]?.name}` : 'no stop');

    let started = Date.now();
    const clr = await s.request('setFunctionBreakpoints', { breakpoints: [] }, 10000);
    check('A: clear function breakpoints answered', clr.success, clr.message || `${Date.now() - started} ms`);

    // Free run: no more leaf_mix stops, then pause
    mark = s.events.length;
    await s.request('continue', { threadId: f.threadId });
    await sleep(1500);
    const strayStops = s.events.slice(mark).filter((e) => e.event === 'stopped').length;
    check('A: cleared breakpoint no longer hits', strayStops === 0, `${strayStops} stops`);
    let p = await pause(s);
    f = await topFrame(s);
    check('A: pause while running', p.resp.success && p.stop, p.stop ? `reason=${p.stop.body.reason} top=${f.frames[0]?.name}` : p.resp.message);

    // Restart: should run on to app_main and stop there once
    mark = s.events.length;
    const rs = await s.request('restart', {}, 60000);
    const rstop = await s.waitEvent(isStopped(), 30000, mark);
    await sleep(2000);
    const stopsAfterRestart = s.events.slice(mark).filter((e) => e.event === 'stopped');
    f = await topFrame(s);
    check('A: restart answered', rs.success, rs.message || '');
    check(
        'A: restart stops at app_main',
        rstop && f.frames[0]?.name?.includes('app_main'),
        `stops=${stopsAfterRestart.map((e) => e.body.reason).join(',')} top=${f.frames[0]?.name}:${f.frames[0]?.line}`
    );
    check('A: restart reports one stop', stopsAfterRestart.length === 1, `${stopsAfterRestart.length}`);

    // Stop the session right after a breakpoint hit (the old crash case)
    await s.request('setFunctionBreakpoints', { breakpoints: [{ name: 'branchy' }] }, 10000);
    ({ stop } = await contAndWait(s, null, 30000));
    f = await topFrame(s);
    check('A: hit branchy before stop', stop && f.frames[0]?.name?.includes('branchy'), f.frames[0]?.name);
    await disconnect(s, 'A');

    // ---------- Session B: immediate relaunch, trace capture ----------
    s = await launch('B');
    if (!hasTrace) {
        f = await topFrame(s);
        check('B: relaunch stops at app_main', f.frames[0]?.name?.includes('app_main'), `${f.frames[0]?.name}:${f.frames[0]?.line}`);
        await disconnect(s, 'B');
        summarize();
        return;
    }

    const probe = await traceCmd(s, 'trace-probe');
    const probeOut = JSON.stringify(probe.body ?? {}) + s.outputText();
    check('B: trace-probe lists riscv_trace commands', probe.success && /riscv_trace (start|stop|dump|info)/.test(probeOut), probe.message || '');

    const info = await traceCmd(s, 'trace-status');
    check('B: trace-status (info)', info.success, (info.message || JSON.stringify(info.body)).slice(0, 300));

    // Loop capture: start, run, pause, stop
    const loopFile = path.join(outDir, 'loop.esptrace');
    let r = await traceCmd(s, 'trace-start', { file: loopFile, mode: 'loop' });
    check('B: loop start', r.success, r.message || '');
    f = await topFrame(s);
    await s.request('continue', { threadId: (await topFrame(s)).threadId });
    await sleep(1500);
    // A second start while one runs must be refused with OpenOCD's reason
    p = await pause(s);
    r = await traceCmd(s, 'trace-start', { file: path.join(outDir, 'dup.esptrace'), mode: 'loop' });
    check('B: second start refused with reason', !r.success && /:/.test(r.message || ''), r.message || 'accepted');
    r = await traceCmd(s, 'trace-stop');
    check('B: loop stop', r.success, r.message || '');
    await sleep(500);
    check('B: loop file written', fs.existsSync(loopFile) && fs.statSync(loopFile).size > 100, fileInfo(loopFile));

    // Dump after stop
    const dumpFile = path.join(outDir, 'dump.esptrace');
    r = await traceCmd(s, 'trace-dump', { file: dumpFile });
    await sleep(500);
    check('B: dump after stop', r.success && fs.existsSync(dumpFile), (r.message || '') + ' ' + fileInfo(dumpFile));

    // Timed loop capture that ends by itself, then stop -> "nothing to stop"
    const timedFile = path.join(outDir, 'timed.esptrace');
    r = await traceCmd(s, 'trace-start', { file: timedFile, mode: 'loop', timeoutMs: 300 });
    check('B: timed start', r.success, r.message || '');
    await s.request('continue', { threadId: (await topFrame(s)).threadId });
    await sleep(2000);
    p = await pause(s);
    check('B: timed file written by OpenOCD', fs.existsSync(timedFile), fileInfo(timedFile));
    r = await traceCmd(s, 'trace-stop');
    check('B: stop after timed end reports nothing to stop', !r.success && /nothing to stop/i.test(r.message || ''), r.message || 'succeeded');

    // Stream capture
    const streamFile = path.join(outDir, 'stream.esptrace');
    r = await traceCmd(s, 'trace-start', { file: streamFile, mode: 'stream', pollMs: 10 });
    check('B: stream start', r.success, r.message || '');
    await s.request('continue', { threadId: (await topFrame(s)).threadId });
    await sleep(3000);
    p = await pause(s);
    r = await traceCmd(s, 'trace-stop');
    check('B: stream stop', r.success, r.message || '');
    await sleep(500);
    check('B: stream file written', fs.existsSync(streamFile) && fs.statSync(streamFile).size > 100, fileInfo(streamFile));

    // Panic during a loop capture
    const panicFile = path.join(outDir, 'panic.esptrace');
    r = await traceCmd(s, 'trace-start', { file: panicFile, mode: 'loop' });
    check('B: panic capture start', r.success, r.message || '');
    r = await s.request('execute-command', { command: 'set var g_trigger_panic = 1' });
    check('B: set panic flag', r.success, r.message || '');
    mark = s.events.length;
    await s.request('continue', { threadId: (await topFrame(s)).threadId });
    const pstop = await s.waitEvent(isStopped(), 20000, mark);
    const pf = await topFrame(s);
    check('B: halted at panic', !!pstop, `${pstop?.body.reason} top=${pf.frames.slice(0, 4).map((x) => x.name).join(' < ')}`);
    r = await traceCmd(s, 'trace-stop');
    await sleep(500);
    check('B: panic capture written', fs.existsSync(panicFile), (r.success ? 'stop ok' : r.message) + ' ' + fileInfo(panicFile));

    await disconnect(s, 'B');

    fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(results, null, 1));
    summarize();
}

main().catch((e) => {
    console.error('DRIVER ERROR', e);
    process.exit(2);
});

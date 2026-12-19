// Drives the built debug adapter (dist/adapter.js) over DAP against a real
// board, the way VS Code does, and prints PASS/FAIL per check.
//
// Usage:
//   node hw-test/dap_driver.js dist/adapter.js hw-test/c6trace <out dir>
// Environment:
//   PATH                 must find `platformio` (the adapter spawns `platformio debug`)
//   PLATFORMIO_CORE_DIR  optional, a separate PlatformIO folder
//   HW_ENV               PlatformIO environment, default c6
//   SCENARIO=stream      run only the stream stop and panic scenario
// Each DAP session is logged to <out dir>/dap-<tag>.log; captures land in <out dir>.
'use strict';
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const [adapterJs, projectDir, outDir] = process.argv.slice(2).map((p) => path.resolve(p));
const envName = process.env.HW_ENV || 'c6';
const core = process.env.PLATFORMIO_CORE_DIR || path.join(require('os').homedir(), '.platformio');
const executable = path.join(projectDir, `.pio/build/${envName}/firmware.elf`);
const toolchainBinDir = path.join(core, 'packages/toolchain-riscv32-esp/bin');
fs.mkdirSync(outDir, { recursive: true });

const results = [];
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
    const leftovers = execSync("ps -axo pid,command | grep -E 'openocd|riscv32-esp-elf-gdb|platformio debug' | grep -v grep || true")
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
    const failed = results.filter((x) => !x.ok).length;
    console.log(`\n${results.length - failed}/${results.length} passed`);
}

async function main() {
    if (process.env.SCENARIO === 'stream') return streamScenario();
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
    const failed = results.filter((x) => !x.ok).length;
    console.log(`\n${results.length - failed}/${results.length} passed`);
}

main().catch((e) => {
    console.error('DRIVER ERROR', e);
    process.exit(2);
});

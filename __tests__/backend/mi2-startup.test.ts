/**
 * MI2.connect: startup must settle when GDB answers, when a command fails,
 * when the process cannot start, and when it exits before answering.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MI2 } from '../../src/backend/mi2/mi2';

// A stand-in GDB in Node: answers every numbered MI command with ^done,
// or with ^error for commands containing "fail"; exits on gdb-exit.
const FAKE_GDB = [
    "process.stdout.write('(gdb)\\n');",
    "let buf = '';",
    "process.stdin.on('data', (d) => {",
    "    buf += d;",
    "    let i;",
    "    while ((i = buf.indexOf('\\n')) >= 0) {",
    "        const line = buf.slice(0, i); buf = buf.slice(i + 1);",
    "        const m = /^(\\d*)-(.*)$/.exec(line);",
    "        if (!m) continue;",
    "        if (/gdb-exit/.test(m[2])) { process.stdout.write(m[1] + '^exit\\n'); process.exit(0); }",
    "        process.stdout.write(m[1] + (/fail/.test(m[2]) ? '^error,msg=\"boom\"' : '^done') + '\\n(gdb)\\n');",
    "    }",
    "});",
].join('\n');

let scriptDir: string;
const script = (name: string, body: string): string => {
    const file = path.join(scriptDir, name);
    fs.writeFileSync(file, body);
    return file;
};

beforeAll(() => {
    scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mi2-startup-'));
});
afterAll(() => {
    fs.rmSync(scriptDir, { recursive: true, force: true });
});

// On Windows MI2 starts GDB through the shell, which breaks the unquoted
// node path (C:\Program Files\...) these tests use; they run on POSIX only.
const posixDescribe = process.platform === 'win32' ? describe.skip : describe;
const windowsTest = process.platform === 'win32' ? test : test.skip;

posixDescribe('MI2.connect', () => {
    test('resolves when GDB answers every startup command', async () => {
        const mi = new MI2(process.execPath, [script('gdb.js', FAKE_GDB)]);
        await expect(mi.connect(process.cwd(), ['interpreter-exec console "source .pioinit"'])).resolves.toBe(true);
        const quit = new Promise((resolve) => mi.once('quit', resolve));
        await mi.stop();
        await quit;
    });

    test('rejects with GDB message when a startup command fails', async () => {
        const mi = new MI2(process.execPath, [script('gdb.js', FAKE_GDB)]);
        await expect(mi.connect(process.cwd(), ['interpreter-exec console "fail"'])).rejects.toMatchObject({ message: 'boom' });
        await mi.stop();
    });

    test('rejects when the process exits before answering', async () => {
        const exiting = script(
            'exits.js',
            "process.stderr.write('.pioinit:29: Error in sourced command file:\\nNo such file or directory.\\n'); setTimeout(() => process.exit(1), 100);"
        );
        const mi = new MI2(process.execPath, [exiting]);
        const quit = jest.fn();
        mi.on('quit', quit);
        await expect(mi.connect(process.cwd(), ['interpreter-exec console "source .pioinit"'])).rejects.toThrow(
            'GDB exited during startup (exit code 1): .pioinit:29: Error in sourced command file: | No such file or directory.'
        );
        expect(quit).toHaveBeenCalled();
    });

    test('rejects when the program cannot be started', async () => {
        const mi = new MI2('/nonexistent/platformio-for-test', []);
        mi.on('launcherror', () => undefined);
        await expect(mi.connect(process.cwd(), [])).rejects.toThrow(/ENOENT/);
    });

    // Fake GDB that appends every MI command it receives to argv[2] and answers
    // ^error for commands matching the regular expression in argv[3].
    const RECORDING_GDB = [
        "const fs = require('fs');",
        'const [log, failing] = process.argv.slice(2);',
        "process.stdout.write('(gdb)\\n');",
        "let buf = '';",
        "process.stdin.on('data', (d) => {",
        '    buf += d;',
        '    let i;',
        "    while ((i = buf.indexOf('\\n')) >= 0) {",
        '        const line = buf.slice(0, i); buf = buf.slice(i + 1);',
        '        const m = /^(\\d*)-(.*)$/.exec(line);',
        '        if (!m) continue;',
        "        if (/gdb-exit/.test(m[2])) { process.stdout.write(m[1] + '^exit\\n'); process.exit(0); }",
        "        fs.appendFileSync(log, m[2] + '\\n');",
        "        process.stdout.write(m[1] + (failing && new RegExp(failing).test(m[2]) ? '^error,msg=\"undefined\"' : '^done') + '\\n(gdb)\\n');",
        '    }',
        '});',
    ].join('\n');

    const startupCommands = async (failing: string): Promise<string[]> => {
        const log = path.join(scriptDir, `commands-${Date.now()}-${Math.random()}.log`);
        const mi = new MI2(process.execPath, [script('recording.js', RECORDING_GDB), log, failing]);
        mi.on('msg', () => undefined);
        await expect(mi.connect(process.cwd(), ['interpreter-exec console "source .pioinit"'])).resolves.toBe(true);
        await mi.stop();
        return fs.readFileSync(log, 'utf8').trim().split('\n');
    };

    test('enables async mode with mi-async only, without the deprecated target-async', async () => {
        await expect(startupCommands('')).resolves.toEqual(['gdb-set mi-async on', 'interpreter-exec console "source .pioinit"']);
    });

    test('falls back to target-async before .pioinit when GDB lacks mi-async (before 7.8)', async () => {
        await expect(startupCommands('mi-async')).resolves.toEqual([
            'gdb-set mi-async on',
            'gdb-set target-async on',
            'interpreter-exec console "source .pioinit"',
        ]);
    });

    test('recognises GDB script error split across output chunks', async () => {
        const expected =
            'GDB exited during startup (exit code 1): .pioinit:29: Error in sourced command file: | No symbol table is loaded.';
        const oneChunk = script(
            'one-chunk.js',
            "process.stderr.write('OpenOCD: Error: unable to open ftdi device\\n.pioinit:29: Error in sourced command file:\\nNo symbol table is loaded.\\n'); setTimeout(() => process.exit(1), 100);"
        );
        const twoChunks = script(
            'two-chunks.js',
            "process.stderr.write('OpenOCD: Error: unable to open ftdi device\\n.pioinit:29: Error in sourced comm');" +
                " setTimeout(() => process.stderr.write('and file:\\nNo symbol table is loaded.\\n'), 50);" +
                ' setTimeout(() => process.exit(1), 150);'
        );
        for (const file of [oneChunk, twoChunks]) {
            const mi = new MI2(process.execPath, [file]);
            await expect(mi.connect(process.cwd(), ['interpreter-exec console "source .pioinit"'])).rejects.toThrow(expected);
        }
    });

    test('includes output that arrives after GDB exits', async () => {
        // A child that shares stderr (like OpenOCD under PlatformIO) writes after the parent exited.
        const late = script(
            'late.js',
            "const { spawn } = require('child_process');" +
                " spawn(process.execPath, ['-e', \"setTimeout(() => process.stderr.write('Error: could not open flash bank\\\\n'), 300)\"], { stdio: ['ignore', 'ignore', 'inherit'] });" +
                ' process.exit(1);'
        );
        const mi = new MI2(process.execPath, [late]);
        await expect(mi.connect(process.cwd(), ['interpreter-exec console "source .pioinit"'])).rejects.toThrow(
            'GDB exited during startup (exit code 1): Error: could not open flash bank'
        );
    });

    test('does not wait forever for an output pipe that stays open', async () => {
        const holder = script(
            'holder.js',
            "const { spawn } = require('child_process');" +
                " spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: ['ignore', 'ignore', 'inherit'] });" +
                " process.stderr.write('.pioinit:12: Error in sourced command file:\\n'); process.exit(1);"
        );
        const mi = new MI2(process.execPath, [holder]);
        const started = Date.now();
        await expect(mi.connect(process.cwd(), ['interpreter-exec console "source .pioinit"'])).rejects.toThrow(
            'GDB exited during startup (exit code 1): .pioinit:12: Error in sourced command file:'
        );
        expect(Date.now() - started).toBeLessThan(MI2.STARTUP_CLOSE_WAIT_MS + 1500);
    });
});

describe('MI2.connect on Windows', () => {
    windowsTest('rejects when the program cannot be started', async () => {
        // Through the shell a missing program is a shell exit, not a spawn error.
        const mi = new MI2('C:\\nonexistent\\platformio-for-test.exe', []);
        mi.on('launcherror', () => undefined);
        await expect(mi.connect(process.cwd(), [])).rejects.toThrow(/GDB exited during startup|ENOENT/);
    });
});

describe('MI2.startupExitMessage', () => {
    test('prefers GDB script error over earlier OpenOCD errors', () => {
        const lines = [
            'Error: [esp32s31.hp.cpu0] Failed to read memory (addr=0x60)',
            'progbuf=failed (execute abstract failed)',
            'add symbol table from file "rom.elf"',
            '.pioinit:29: Error in sourced command file:',
            'No such file or directory.',
        ];
        expect(MI2.startupExitMessage(1, null, lines)).toBe(
            'GDB exited during startup (exit code 1): .pioinit:29: Error in sourced command file: | No such file or directory.'
        );
    });

    test('falls back to the last error lines, then to the last lines', () => {
        expect(MI2.startupExitMessage(2, null, ['a', 'Error: could not open device', 'b'])).toBe(
            'GDB exited during startup (exit code 2): Error: could not open device'
        );
        expect(MI2.startupExitMessage(null, 'SIGKILL', ['one', 'two', 'three', 'four'])).toBe(
            'GDB exited during startup (signal SIGKILL): two | three | four'
        );
        expect(MI2.startupExitMessage(0, null, [])).toBe('GDB exited during startup (exit code 0)');
    });
});

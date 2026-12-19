/**
 * Runs our trace commands for every case in $PARITY_DIR/cases.json into
 * $PARITY_DIR/ours/, resolving source lines from upstream's DWARF index
 * ($PARITY_DIR/<app ELF name>.dwarf.json) instead of addr2line.
 *
 * Not part of `npm test`. Run with:
 *   PARITY_DIR=<work dir> npx jest --testMatch '**' --runTestsByPath hw-test/parity/run-ours.parity.ts
 */
import * as fs from 'fs';
import * as path from 'path';

const WORK = process.env.PARITY_DIR ?? '';
const cases: any[] = WORK ? JSON.parse(fs.readFileSync(path.join(WORK, 'cases.json'), 'utf8')) : [];
const rowsByElf = new Map<string, [number, number, string, number][]>();
function rowsFor(elf: string): [number, number, string, number][] {
    let rows = rowsByElf.get(elf);
    if (!rows) {
        rows = JSON.parse(fs.readFileSync(path.join(WORK, `${path.basename(elf)}.dwarf.json`), 'utf8'));
        rows!.sort((a, b) => a[0] - b[0]);
        rowsByElf.set(elf, rows!);
    }
    return rows!;
}

jest.mock('../../src/trace/elf/addr2lineResolver', () => {
    const actual = jest.requireActual('../../src/trace/elf/addr2lineResolver');
    return {
        ...actual,
        resolveSourceLines: async (pcs: Iterable<number>, _addr2line: string, elfPath: string) => {
            const rows = rowsFor(elfPath);
            const map = new Map();
            for (const pc of new Set(pcs)) {
                let lo = 0;
                let hi = rows.length - 1;
                let hit = -1;
                while (lo <= hi) {
                    const m = (lo + hi) >> 1;
                    if (rows[m][0] <= pc) {
                        hit = m;
                        lo = m + 1;
                    } else {
                        hi = m - 1;
                    }
                }
                if (hit >= 0 && pc < rows[hit][1]) {
                    map.set(pc, { file: rows[hit][2], line: rows[hit][3] });
                }
            }
            return new actual.PrefetchedResolver(map);
        },
    };
});

import { decodeCapture, historyCapture, profileCapture, statsCapture } from '../../src/trace/commands';

const COMMANDS: Record<string, (cap: string, o: any) => Promise<{ lines: string[] }>> = {
    decode: decodeCapture,
    stats: statsCapture,
    history: historyCapture,
    profile: profileCapture,
};

test('our commands for every parity case', async () => {
    expect(WORK).not.toBe('');
    for (const c of cases) {
        const a: string[] = c.args;
        const value = (flag: string) => a[a.indexOf(flag) + 1];
        const o: any = { elfPath: c.elf, romElfPath: c.rom, addr2linePath: 'dwarf-index', quiet: true };
        if (a.includes('--last')) {
            if (c.cmd === 'decode') o.last = Number(value('--last'));
            else o.historyLast = Number(value('--last'));
        }
        if (a.includes('--debug')) o.debug = true;
        if (a.includes('--top')) o.top = Number(value('--top'));
        if (a.includes('--per-block')) o.perBlock = true;
        if (a.includes('--merge-cores')) {
            o.mergeCores = true;
            o.mergeProfiles = true;
        }
        if (a.includes('--json')) o.asJson = true;
        if (a.includes('--format')) o.profileFormat = value('--format');
        if (a.includes('--core')) o.core = Number(value('--core'));
        let out = '';
        let err = 'rc=0\n';
        try {
            const r = await COMMANDS[c.cmd](c.cap, o);
            out = r.lines.map((l) => l + '\n').join('');
        } catch (e: any) {
            err = 'rc=1\n' + (e?.message ?? String(e)) + '\n';
        }
        fs.writeFileSync(path.join(WORK, 'ours', `${c.name}.out`), out);
        fs.writeFileSync(path.join(WORK, 'ours', `${c.name}.err`), err);
    }
}, 3_600_000);

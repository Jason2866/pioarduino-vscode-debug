import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PersistentAddr2line } from '../../src/trace/addr2lineResolver';

// The fake addr2line is a /bin/sh script, which Windows cannot run.
(process.platform === 'win32' ? describe.skip : describe)('PersistentAddr2line', () => {
    let tempDir: string;
    let fakeAddr2line: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-addr2line-'));
        fakeAddr2line = path.join(tempDir, 'addr2line');
        fs.writeFileSync(fakeAddr2line, [
            '#!/bin/sh',
            'while IFS= read -r addr; do',
            '  printf \'%s\\n\' "$addr"',
            '  printf \'func_%s\\n\' "$addr"',
            '  printf \'/tmp/src/file.c:123\\n\'',
            'done',
            '',
        ].join('\n'));
        fs.chmodSync(fakeAddr2line, 0o755);
    });

    afterEach(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('resolves a batch of addresses through a persistent process', async () => {
        const resolver = new PersistentAddr2line(fakeAddr2line, '/fake/firmware.elf');
        try {
            const results = await resolver.resolveBatch(['0x1000', '0x2000']);
            expect(results).toEqual([
                { address: '0x1000', function: 'func_0x1000', file: '/tmp/src/file.c', line: '123' },
                { address: '0x2000', function: 'func_0x2000', file: '/tmp/src/file.c', line: '123' },
            ]);
        } finally {
            resolver.dispose();
        }
    });

    test('reassembles a multibyte filename split across stdout chunks', async () => {
        // 'é' is 0xC3 0xA9 in UTF-8; emit the two bytes in separate writes so
        // they can arrive as distinct stream chunks.
        fs.writeFileSync(fakeAddr2line, [
            '#!/bin/sh',
            'while IFS= read -r addr; do',
            '  printf \'%s\\n\' "$addr"',
            '  printf \'main\\n\'',
            '  printf \'/tmp/caf\'',
            '  printf \'\\303\'',
            '  sleep 0.05',
            '  printf \'\\251.cpp:7\\n\'',
            'done',
            '',
        ].join('\n'));
        fs.chmodSync(fakeAddr2line, 0o755);

        const resolver = new PersistentAddr2line(fakeAddr2line, '/fake/firmware.elf');
        try {
            const results = await resolver.resolveBatch(['0x1000']);
            expect(results).toEqual([
                { address: '0x1000', function: 'main', file: '/tmp/café.cpp', line: '7' },
            ]);
        } finally {
            resolver.dispose();
        }
    });
});

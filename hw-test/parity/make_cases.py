"""Writes <work>/cases.json: every capture x the command variants both decoders run.

Usage: python3 -I make_cases.py <work dir> <app ELF> <ROM ELF> <capture> [<capture> ...]
"""
import json, os, sys

work, elf, rom, caps = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:]
variants = [('decode', []), ('decode', ['--last', '50']), ('decode', ['--debug']),
            ('stats', []), ('stats', ['--top', '0', '--per-block']), ('stats', ['--merge-cores']),
            ('history', []), ('history', ['--last', '0']), ('history', ['--json']),
            ('profile', []), ('profile', ['--format', 'speedscope']), ('profile', ['--merge-cores'])]
cases = []
for cap in caps:
    tag = os.path.basename(os.path.dirname(os.path.abspath(cap))) + '_' + os.path.splitext(os.path.basename(cap))[0]
    for cmd, args in variants:
        cases.append({'name': f"{tag}__{cmd}{''.join(a.strip('-') for a in args)}", 'cap': os.path.abspath(cap),
                      'elf': os.path.abspath(elf), 'rom': os.path.abspath(rom), 'cmd': cmd, 'args': args})
os.makedirs(os.path.join(work, 'up'), exist_ok=True)
os.makedirs(os.path.join(work, 'ours'), exist_ok=True)
json.dump(cases, open(os.path.join(work, 'cases.json'), 'w'), indent=0)
print(len(caps), 'captures', len(cases), 'cases')

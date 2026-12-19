"""Dumps upstream's DWARF line index of every ELF in <elf dir> to <out dir>/<name>.dwarf.json.

Our runner resolves source lines from this file instead of addr2line, so the
comparison checks decoding and analysis, not two line-table readers.
Usage: <upstream venv>/bin/python -I dump_dwarf.py <elf dir> <out dir>
"""
import json, sys, os
from esp_riscv_trace.elf.image import ElfImage
from esp_riscv_trace.elf.dwarf import DwarfResolver
F, out = sys.argv[1], sys.argv[2]
for elf in sorted(os.listdir(F)):
    if not elf.endswith('.elf') or 'coredump' in elf:
        continue
    img = ElfImage(os.path.join(F, elf)) if not hasattr(ElfImage, 'open') else ElfImage.open(os.path.join(F, elf))
    r = DwarfResolver(img)
    rows = [[lo, hi, loc.file, loc.line] for lo, hi, loc in r._build_index()]
    json.dump(rows, open(os.path.join(out, elf + '.dwarf.json'), 'w'))
    print(elf, len(rows))

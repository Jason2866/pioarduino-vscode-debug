"""Runs upstream esp-riscv-trace for every case in <work>/cases.json into <work>/up/.

Usage: python3 -I run_upstream.py <work dir> <path to esp-riscv-trace>
"""
import json, os, subprocess, sys

work, exe = sys.argv[1], sys.argv[2]
cases = json.load(open(f'{work}/cases.json'))
# Use only the ROM ELF given in the case, not one from an ESP-IDF environment
env = {k: v for k, v in os.environ.items() if k not in ('IDF_PATH', 'ESP_ROM_ELF_DIR')}
for c in cases:
    r = subprocess.run([exe, c['cmd'], c['cap'], '--elf', c['elf'], '--rom-elf', c['rom'], '--quiet', *c['args']],
                       capture_output=True, text=True, env=env, timeout=900)
    open(f"{work}/up/{c['name']}.out", 'w').write(r.stdout)
    open(f"{work}/up/{c['name']}.err", 'w').write(f"rc={r.returncode}\n" + r.stderr)
print('done')

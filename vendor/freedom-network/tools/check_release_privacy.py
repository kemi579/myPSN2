"""Check public source for common accidental private artifacts; print locations only."""
from pathlib import Path
import ipaddress
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
BAD_DIRS = {'.git', 'node_modules', '.deps', '__pycache__', 'build', 'dist',
            'logs', 'data', 'captures', 'exports', 'offact-templates'}
BAD_EXT = {'.elf', '.self', '.prx', '.pkg', '.pup', '.bin', '.dat', '.hbc',
           '.log', '.db', '.sqlite', '.pcap', '.pcapng', '.p12', '.pfx', '.key',
           '.zip', '.tgz', '.gz', '.png', '.jpg', '.wav', '.mp4', '.deflate', '.pyc'}
findings = []
for p in sorted(ROOT.rglob('*')):
    if not p.is_file():
        continue
    rel = p.relative_to(ROOT)
    # Git metadata is never part of an archive; permit an initialized local repo.
    if '.git' in rel.parts:
        continue
    if p.is_symlink():
        findings.append((str(rel), 0, 'symlink requires manual review'))
        continue
    if any(part in BAD_DIRS for part in rel.parts[:-1]) or p.suffix.lower() in BAD_EXT:
        findings.append((str(rel), 0, 'private or generated artifact'))
        continue
    if p.name.upper() == 'HANDOFF.MD' or (p.name == '.env' or p.suffix == '.env') or '.private.' in p.name:
        findings.append((str(rel), 0, 'private input filename'))
        continue
    try:
        text = p.read_text(encoding='utf-8')
    except UnicodeDecodeError:
        findings.append((str(rel), 0, 'non-text file requires manual review'))
        continue
    for n, line in enumerate(text.splitlines(), 1):
        if re.search(r'-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----', line):
            findings.append((str(rel), n, 'private key material'))
        if re.search(r'\b(?:ghp_|github_pat_|AKIA|ASIA|sk_live_)[A-Za-z0-9_]{16,}', line):
            findings.append((str(rel), n, 'credential-like literal'))
        for match in re.finditer(r'(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])', line):
            value = match.group()
            try:
                ipaddress.ip_address(value)
            except ValueError:
                continue
            if value in {'0.0.0.0', '127.0.0.1', '255.255.255.255'} or value.startswith(('192.0.2.', '198.51.100.', '203.0.113.')):
                continue
            findings.append((str(rel), n, 'non-example network address'))
for file, line, kind in findings:
    print(f'{file}:{line}: {kind}')
if findings:
    print(f'FAIL: {len(findings)} location(s) require review; no values printed.')
    sys.exit(1)
print('PASS: no prohibited artifacts, key patterns, or non-example IPv4 addresses found.')
print('This check complements manual review; it cannot certify arbitrary source as secret-free.')

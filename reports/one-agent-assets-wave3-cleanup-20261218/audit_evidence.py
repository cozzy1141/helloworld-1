import hashlib, json, re
from pathlib import Path
root = Path('/work/oa-assets-2133')
assets = root/'public/assets'
beta_assets = Path('/tmp/oa-assets-2133/beta/public/assets')
def load(p):
    lines = Path(p).read_text().splitlines()
    return set(lines[1:])
beta_live = load('/tmp/oa-assets-2133/beta-live.txt')
beta_chu = load('/tmp/oa-assets-2133/beta-chu.txt')
beta_cq = load('/tmp/oa-assets-2133/beta-cq.txt')
main_bz = load('/tmp/oa-assets-2133/main-bz.txt')
names = sorted([p.name for p in assets.iterdir() if p.is_file() and p.name.startswith('wave3-app-')])
texts = []
for p in root.rglob('*'):
    if not p.is_file() or p.is_symlink(): continue
    rel = p.relative_to(root).as_posix()
    if rel.startswith('.git/') or rel.startswith('public/assets/'): continue
    try: data = p.read_text(errors='ignore')
    except Exception: continue
    texts.append((rel, data))
rows = []
for n in names:
    p = assets/n
    h = hashlib.sha256(p.read_bytes()).hexdigest()
    refs = [rel for rel, data in texts if n in data]
    nonreport = [r for r in refs if not r.startswith('reports/')]
    rows.append(dict(name=n, size=p.stat().st_size, sha256=h,
        in_main_bz=n in main_bz, in_beta_live=n in beta_live, in_beta_chu=n in beta_chu, in_beta_cq=n in beta_cq,
        outside_refs=refs, nonreport_refs=nonreport))
print('name\tsize\tsha16\tmainBZ\tbLive\tbChu\tbCQ\tnonreport_refs')
for r in rows:
    print(f"{r['name']}\t{r['size']}\t{r['sha256'][:16]}\t{int(r['in_main_bz'])}\t{int(r['in_beta_live'])}\t{int(r['in_beta_chu'])}\t{int(r['in_beta_cq'])}\t{','.join(r['nonreport_refs']) or '-'}")
Path('/tmp/oa-assets-2133/evidence.json').write_text(json.dumps(rows, indent=2))
allnames = {p.name for p in assets.iterdir() if p.is_file()}
missing = []
for n in main_bz:
    data = (assets/n).read_text(errors='ignore')
    for m in re.findall(r'wave3-app-[A-Za-z0-9_.\-]+\.(?:js|css|wasm)', data):
        if m not in allnames: missing.append((n,m))
print('BZ missing refs:', sorted(set(missing)))
mainh = {r['name']: r['sha256'] for r in rows}
betah = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in beta_assets.iterdir() if p.is_file() and p.name.startswith('wave3-app-')}
print('main wave3 files byte-identical to a beta wave3 file:')
for n,h in mainh.items():
    same = [bn for bn,bh in betah.items() if bh==h]
    if same: print(' ', n, '==', ','.join(same))

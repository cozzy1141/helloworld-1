import sys, re
from pathlib import Path

def closure(assets: Path, entry: str):
    names = sorted((p.name for p in assets.iterdir() if p.is_file()), key=len, reverse=True)
    pat = re.compile('|'.join(re.escape(n) for n in names))
    graph = {}
    for name in names:
        data = (assets/name).read_text(errors='ignore')
        graph[name] = set(pat.findall(data)) - {name}
    seen, stack = set(), [entry]
    while stack:
        n = stack.pop()
        if n in seen: continue
        seen.add(n); stack.extend(graph.get(n, ()))
    return seen

if __name__ == '__main__':
    seen = closure(Path(sys.argv[1]), sys.argv[2])
    print(len(seen))
    for n in sorted(seen): print(n)

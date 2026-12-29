"""gate 分层门: file-size lint + boundaries(低层禁 import 高层)。"""
import os, re, sys

def _py_files(root):
    for dp, _, fns in os.walk(root):
        for fn in fns:
            if fn.endswith('.py'):
                yield os.path.join(dp, fn)

def check_file_sizes(root, max_lines=1000):
    out = []
    for p in _py_files(root):
        with open(p, encoding='utf-8', errors='ignore') as f:
            n = sum(1 for _ in f)
        if n > max_lines:
            out.append(f"{os.path.relpath(p, root)}: {n} lines > {max_lines}")
    return sorted(out)

def check_boundaries(root, layers):
    """layers 低->高; 低层文件 import 高层包 = 违规。"""
    out = []
    rank = {name: i for i, name in enumerate(layers)}
    for p in _py_files(root):
        rel = os.path.relpath(p, root)
        top = rel.split(os.sep)[0]
        if top not in rank:
            continue
        with open(p, encoding='utf-8', errors='ignore') as f:
            for line in f:
                m = re.match(r'\s*(?:from|import)\s+([A-Za-z_][\w]*)', line)
                if m and m.group(1) in rank and rank[m.group(1)] > rank[top]:
                    out.append(f"{top} imports {m.group(1)}: {rel}")
    return sorted(out)

def verdict(violations):
    return {True:'FAIL',False:'PASS'}[bool(violations)]

if __name__ == '__main__':
    root = sys.argv[1] if len(sys.argv) > 1 else '.'
    layers = sys.argv[2].split(',') if len(sys.argv) > 2 else []
    v = check_file_sizes(root) + (check_boundaries(root, layers) if layers else [])
    for x in v:
        print(x)
    print(verdict(v), len(v))
    sys.exit(1 if v else 0)

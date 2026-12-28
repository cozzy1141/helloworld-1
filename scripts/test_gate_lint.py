import os, sys, tempfile
sys.path.insert(0, '/tmp/reuse3')
from gate_lint import check_file_sizes, check_boundaries, verdict

d = tempfile.mkdtemp()
# file-size: oversized file flagged, small ok
open(os.path.join(d,'big.py'),'w').write('x=1\n'*2000)
open(os.path.join(d,'small.py'),'w').write('x=1\n')
v = check_file_sizes(d, max_lines=1000)
assert any('big.py' in x for x in v) and not any('small.py' in x for x in v), v
# boundaries: lower layer must not import upper layer
os.makedirs(os.path.join(d,'core')); os.makedirs(os.path.join(d,'app'))
open(os.path.join(d,'core','a.py'),'w').write('import app.b\n')
open(os.path.join(d,'app','b.py'),'w').write('import core.a\n')
bv = check_boundaries(d, layers=['core','app'])
assert any('core' in x and 'app' in x for x in bv), bv
assert not any(x.startswith('app') for x in bv), bv
assert verdict([])=='PASS' and verdict(['x'])=='FAIL'
print('gate_lint tests PASS')

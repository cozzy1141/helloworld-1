#!/usr/bin/env python3
"""C4 fail-first: toolchain 只留 d 一套，a 内嵌版删除，cell 嵌入 d 源码。

契约（04-c4.md 裁决细则 1-4 + 验收门 1-3）：
- 渲染 cell 不含 urlretrieve 内嵌下载，含 d EMBEDDED_MANIFEST pin sha；
- 假 fetcher 离线跑 ensure 步 ready=true、bin 探针过、env 注入子进程；
- 篡改 sha -> ready=false 且 claim_loop 不被进入（build fail-closed）；
- session 路径透传不变，provider_bootstrap 不在 patch 面内。
零网络：假 artifact + 注入 fetcher，root 落 tmp。
"""
import hashlib, io, json, os, subprocess, sys, tarfile, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
PATCHED = os.path.join(HERE, '..')
sys.path.insert(0, PATCHED)

import harness.build_bootstrap as bb
from harness.build_bootstrap import BuildBootstrapSpec, WiringError, render_build_cell
from harness.build_lease import LeaseKind
from harness.build_wiring import BootstrapRouter

TOOLCHAIN_JSON = os.path.join(
    PATCHED, 'harness', 'build_toolchain', 'toolchain.json')
TOOLCHAIN_PY = os.path.join(
    PATCHED, 'harness', 'build_toolchain', 'ensure_toolchain.py')


def spec(**kw):
    base = dict(lease_id='lease-build-1',
                queue_url='https://bridge.example.com/v1')
    base.update(kw)
    return BuildBootstrapSpec(**base)


def make_tgz(files):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode='w:gz') as tf:
        for name, (data, mode) in files.items():
            ti = tarfile.TarInfo(name)
            ti.size, ti.mode = len(data), mode
            tf.addfile(ti, io.BytesIO(data))
    return buf.getvalue()


def sh(body):
    return (('#!/bin/sh\n%s\n' % body).encode(), 0o755)


def fake_manifest(tamper=None):
    """go+crane 两件假工具，形态同 d tests。tamper=name 时毁其 sha。"""
    fake = {
        'go': ({'go/bin/go': sh('echo "go version go9.9.9 linux/amd64"'),
                'go/bin/gofmt': sh('echo gofmt')}, 1,
               {'go': 'bin/go', 'gofmt': 'bin/gofmt'},
               ['go', 'version'], 'go9.9.9'),
        'crane': ({'crane': sh('echo "v9.9.9"'), 'gcrane': sh('echo g')}, 0,
                  {'crane': 'crane', 'gcrane': 'gcrane'},
                  ['crane', 'version'], '9.9.9'),
    }
    tools, payloads = [], {}
    for name, (files, strip, bins, argv, expect) in fake.items():
        data = make_tgz(files)
        url = 'https://example.invalid/%s-9.9.9.tar.gz' % name
        payloads[url] = data
        sha = hashlib.sha256(data).hexdigest()
        if tamper == name:
            sha = '0' * 64
        tools.append({
            'name': name, 'version': '9.9.9',
            'archive': {'strip_components': strip}, 'bins': bins,
            'probe': {'argv': argv, 'expect': expect},
            'artifacts': {'amd64': {'url': url, 'mirrors': [],
                                    'sha256': sha, 'size': len(data)}}})
    return {'schema': 1, 'bundle': {'url': None, 'sha256': None},
            'tools': tools}, payloads


class Fetcher:
    def __init__(self, payloads):
        self.payloads, self.calls = payloads, []

    def __call__(self, url, dest, timeout=120):
        self.calls.append(url)
        if url not in self.payloads:
            raise OSError('fetch failed %s' % url)
        with open(dest, 'wb') as f:
            f.write(self.payloads[url])


def exec_cell(cell):
    ns = {'__name__': 'build_cell_under_test'}
    exec(compile(cell, '<build-cell>', 'exec'), ns)
    return ns


class SingleImplementation(unittest.TestCase):
    def test_a_embedded_downloader_gone_d_embedded(self):
        cell = render_build_cell(spec())
        self.assertNotIn('urlretrieve', cell)          # a 永不解包版已删
        self.assertNotIn('ToolchainPin', cell)
        self.assertIn('EMBEDDED_MANIFEST', cell)        # d 源码整段嵌入
        self.assertIn('def ensure_toolchain_step(', cell)
        manifest = json.load(open(TOOLCHAIN_JSON))
        for tool in manifest['tools']:                  # pin 单源：全 sha 在 cell
            for art in tool['artifacts'].values():
                self.assertIn(art['sha256'], cell, tool['name'])

    def test_pin_field_abolished(self):
        self.assertFalse(hasattr(bb, 'ToolchainPin'))
        with self.assertRaises(TypeError):
            spec(toolchain=())                          # 第二份手写 pin 拒收
        cell = render_build_cell(spec())
        self.assertNotIn("'toolchain': [", cell)        # CONFIG 无 pin 列表

    def test_deterministic_and_source_fingerprint(self):
        self.assertEqual(render_build_cell(spec()), render_build_cell(spec()))
        src = open(TOOLCHAIN_PY, 'rb').read()
        self.assertIn(hashlib.sha256(src).hexdigest(),
                      render_build_cell(spec()))

    def test_step_order_and_main_order(self):
        cell = render_build_cell(spec())
        defs = ['assert_cpu', 'ensure_toolchain_step',
                'ensure_git_credentials', 'disk_preflight', 'claim_loop']
        pos = [cell.index('def %s(' % d) for d in defs]
        self.assertEqual(pos, sorted(pos))
        main = cell[cell.index('def main():'):]
        calls = [main.index('%s()' % d) for d in defs]
        self.assertEqual(calls, sorted(calls))

    def test_bad_or_missing_toolchain_source_fail_closed(self):
        with self.assertRaises(WiringError):
            render_build_cell(spec(), toolchain_source='x = 1\n')
        with self.assertRaises(WiringError):            # 秘密形源码拒嵌
            render_build_cell(spec(), toolchain_source=(
                'EMBEDDED_MANIFEST = {}\n'
                'def ensure_toolchain(): pass\n'
                'api_key = "ghp_' + 'a' * 36 + '"\n'))
        orig = bb._TOOLCHAIN_PATH
        bb._TOOLCHAIN_PATH = orig + '.missing'
        try:
            with self.assertRaises(WiringError):        # 缺 d 不回退 a
                render_build_cell(spec())
        finally:
            bb._TOOLCHAIN_PATH = orig

    def test_toolchain_root_validated(self):
        for bad in ('relative/path', '/', '/opt'):
            with self.assertRaises(WiringError):
                render_build_cell(spec(toolchain_root=bad))
        self.assertIn('/opt/toolchain', render_build_cell(spec()))


class CellExecution(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='c4-test-')
        self.root = os.path.join(self.tmp, 'opt-toolchain')
        self._env = dict(os.environ)

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self._env)

    def run_step(self, ns, manifest, payloads):
        return ns['ensure_toolchain_step'](
            manifest=manifest, fetcher=Fetcher(payloads), root=self.root,
            arch='x86_64', system_path=os.path.join(self.tmp, 'empty'))

    def test_ensure_ready_bins_and_env(self):
        ns = exec_cell(render_build_cell(spec()))
        manifest, payloads = fake_manifest()
        cap = self.run_step(ns, manifest, payloads)
        self.assertTrue(cap['ready'], cap['degraded_reasons'])
        self.assertEqual(cap['bin'], os.path.join(self.root, 'bin'))
        # 子进程 env：PATH 首位 bin、GOROOT、GOTOOLCHAIN=local（细则 4）
        env = ns['_build_env']()
        self.assertEqual(env['PATH'].split(os.pathsep)[0], cap['bin'])
        self.assertEqual(env['GOROOT'], os.path.join(self.root, 'go-9.9.9'))
        self.assertEqual(env['GOTOOLCHAIN'], 'local')
        out = subprocess.run(['crane', 'version'], env=env,
                             capture_output=True, text=True)
        self.assertIn('9.9.9', out.stdout)              # 裸名靠 env PATH 找到
        self.assertIn('env=_build_env()',
                      render_build_cell(spec()))        # executor 真传 env

    def test_tampered_sha_fail_closed_claim_never_entered(self):
        ns = exec_cell(render_build_cell(spec()))
        manifest, payloads = fake_manifest(tamper='crane')
        entered = []
        orig_step = ns['ensure_toolchain_step']
        ns['ensure_toolchain_step'] = lambda: orig_step(
            manifest=manifest, fetcher=Fetcher(payloads), root=self.root,
            arch='x86_64', system_path=os.path.join(self.tmp, 'empty'))
        ns['ensure_git_credentials'] = lambda: entered.append('gitcred')
        ns['disk_preflight'] = lambda: entered.append('disk')
        ns['claim_loop'] = lambda: entered.append('claim')
        with self.assertRaises(RuntimeError):
            ns['main']()
        self.assertEqual(entered, [])                   # claim 前硬门
        self.assertFalse(ns['TOOLCHAIN_CAPABILITY']['ready'])


class SessionUntouched(unittest.TestCase):
    def test_router_session_delegated_build_embeds_d(self):
        calls = []
        router = BootstrapRouter(
            session_renderer=lambda s: calls.append(s) or 'SESSION-CELL')
        sentinel = object()
        self.assertEqual(router.render(LeaseKind.SESSION, sentinel),
                         'SESSION-CELL')
        self.assertEqual(calls, [sentinel])
        cell = router.render(LeaseKind.BUILD, spec())
        self.assertIn('EMBEDDED_MANIFEST', cell)
        self.assertNotIn('urlretrieve', cell)

    def test_patch_scope_excludes_provider_bootstrap(self):
        patch = os.path.join(HERE, '..', 'c4-toolchain-wiring.patch')
        if not os.path.exists(patch):
            self.skipTest('patch not generated yet')
        heads = [ln for ln in open(patch) if ln.startswith('diff --git')]
        self.assertTrue(heads)
        for h in heads:
            self.assertNotIn('provider_bootstrap', h)
            self.assertTrue('build_bootstrap.py' in h
                            or 'build_wiring.py' in h, h)


if __name__ == '__main__':
    unittest.main()

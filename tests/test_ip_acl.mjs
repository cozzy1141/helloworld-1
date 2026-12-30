// Node-runnable unit tests for src/ip_acl.js (pure logic, no Worker bindings).
// Run: node tests/test_ip_acl.mjs
import {
  parseAllowIps, ipMatchesEntry, checkIpAllowlist,
} from '../src/ip_acl.js';

let pass = 0, fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log('  ok  -', name); }
  else { fail++; console.log('  FAIL-', name, detail ? ':: ' + detail : ''); }
}
function eq(name, got, want) {
  check(name, JSON.stringify(got) === JSON.stringify(want), `got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
}

console.log('== parseAllowIps ==');
eq('comma separated', parseAllowIps('1.2.3.4,5.6.7.8'), ['1.2.3.4', '5.6.7.8']);
eq('newline separated', parseAllowIps('1.2.3.4\n5.6.7.8'), ['1.2.3.4', '5.6.7.8']);
eq('spaces stripped', parseAllowIps(' 1.2.3.4 , 5.6.7.8 '), ['1.2.3.4', '5.6.7.8']);
eq('dedup + empty dropped', parseAllowIps('1.2.3.4,,1.2.3.4,\n'), ['1.2.3.4']);
eq('array input', parseAllowIps(['1.2.3.4', '5.6.7.8']), ['1.2.3.4', '5.6.7.8']);
eq('null -> []', parseAllowIps(null), []);
eq('empty -> []', parseAllowIps(''), []);

console.log('== ipMatchesEntry: single IP ==');
check('exact IPv4 match', ipMatchesEntry('1.2.3.4', '1.2.3.4'));
check('exact IPv4 mismatch', !ipMatchesEntry('1.2.3.5', '1.2.3.4'));
check('IPv4 leading zero rejected', !ipMatchesEntry('01.2.3.4', '1.2.3.4'));
check('IPv4 octet 256 invalid', !ipMatchesEntry('256.2.3.4', '256.2.3.4'));
check('exact IPv6 match (lowercase)', ipMatchesEntry('2001:db8::1', '2001:db8::1'));
check('exact IPv6 match (case-insensitive)', ipMatchesEntry('2001:DB8::1', '2001:db8::1'));
check('IPv6 mismatch', !ipMatchesEntry('2001:db8::2', '2001:db8::1'));
check('v4 vs v6 never equal', !ipMatchesEntry('1.2.3.4', '::1'));
check('mapped v4 equals plain v4', ipMatchesEntry('::ffff:1.2.3.4', '1.2.3.4'));

console.log('== ipMatchesEntry: IPv4 CIDR (mirrors net.ParseCIDR + Contains) ==');
check('192.168.1.10 in /24', ipMatchesEntry('192.168.1.10', '192.168.1.0/24'));
check('192.168.2.10 not in /24', !ipMatchesEntry('192.168.2.10', '192.168.1.0/24'));
check('network address in /24', ipMatchesEntry('192.168.1.0', '192.168.1.0/24'));
check('broadcast address in /24', ipMatchesEntry('192.168.1.255', '192.168.1.0/24'));
check('/32 is exact', ipMatchesEntry('10.0.0.1', '10.0.0.1/32'));
check('/32 excludes neighbor', !ipMatchesEntry('10.0.0.2', '10.0.0.1/32'));
check('/0 matches all IPv4', ipMatchesEntry('8.8.8.8', '0.0.0.0/0'));
check('host bits need not be zero', ipMatchesEntry('192.168.1.7', '192.168.1.99/24'));
check('invalid prefix rejected', !ipMatchesEntry('1.2.3.4', '1.2.3.4/33'));
check('CIDR family mismatch (v4 ip, v6 cidr)', !ipMatchesEntry('1.2.3.4', '2001:db8::/32'));

console.log('== ipMatchesEntry: IPv6 CIDR ==');
check('2001:db8::1 in /32', ipMatchesEntry('2001:db8::1', '2001:db8::/32'));
check('2001:db9::1 not in /32', !ipMatchesEntry('2001:db9::1', '2001:db8::/32'));
check('/0 matches all IPv6', ipMatchesEntry('fe80::1', '::/0'));
check('expanded form matches compressed cidr', ipMatchesEntry('2001:0db8:0000:0000:0000:0000:0000:0001', '2001:db8::/32'));
check('invalid ipv6 rejected', !ipMatchesEntry('2001:db8:::1', '2001:db8::/32'));

console.log('== checkIpAllowlist (fail-closed decision) ==');
eq('no allowlist -> not enforced', checkIpAllowlist('', '1.2.3.4'), { enforced: false, allowed: true });
eq('undefined allowlist -> not enforced', checkIpAllowlist(undefined, '1.2.3.4'), { enforced: false, allowed: true });
eq('matching single IP', checkIpAllowlist('1.2.3.4', '1.2.3.4'), { enforced: true, allowed: true, matched: '1.2.3.4' });
check('matching CIDR', (() => { const d = checkIpAllowlist('10.0.0.0/8', '10.5.6.7'); return d.enforced && d.allowed; })());
eq('non-matching -> denied', checkIpAllowlist('1.2.3.4', '9.9.9.9'), { enforced: true, allowed: false, reason: 'ip_not_allowed' });
eq('unresolved client -> denied', checkIpAllowlist('1.2.3.4', ''), { enforced: true, allowed: false, reason: 'unresolved_client_ip' });
eq('malformed client -> denied', checkIpAllowlist('1.2.3.4', 'not-an-ip'), { enforced: true, allowed: false, reason: 'unresolved_client_ip' });
eq('null client -> denied', checkIpAllowlist('1.2.3.4', null), { enforced: true, allowed: false, reason: 'unresolved_client_ip' });
check('one of several entries matches', (() => { const d = checkIpAllowlist('1.2.3.4\n10.0.0.0/8\n2001:db8::/32', '10.9.9.9'); return d.enforced && d.allowed && d.matched === '10.0.0.0/8'; })());

console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
process.exit(fail === 0 ? 0 : 1);

// GAP-002: the D1 lease — live holder blocks, expired holder is taken over,
// release frees it, renew extends past the original TTL.
import {
  setup, acquirePollLease, check, named, finish, LEASE_OPTION_KEY,
} from './task_polling_harness.mjs';

named('D1 lease: block, takeover, release, renew');
const h = await setup();
const row = async () => h.DB.prepare('SELECT value FROM options WHERE key = ?').bind(LEASE_OPTION_KEY).first();
const a = (token, at) => acquirePollLease(h.DB, { now: at, env: {}, deps: { token } });

const l1 = await a('one', h.clock);
check('first acquires', l1.acquired === true, JSON.stringify(l1));
const l2 = await a('two', h.clock);
check('live holder blocks', l2.acquired === false && l2.holder === 'one', JSON.stringify(l2));
h.clock += 51;
const l3 = await a('three', h.clock);
check('expired holder is taken over', l3.acquired === true && l3.token === 'three', JSON.stringify(l3));
await l3.release();
check('release frees the lease', (await row()) === null);
const l4 = await a('four', h.clock);
check('re-acquires after release', l4.acquired === true, JSON.stringify(l4));
h.clock += 30;
const renewed = await l4.renew(h.clock);
check('renew succeeds while held', renewed.renewed === true, JSON.stringify(renewed));
h.clock += 30; // +60 s from acquisition (> 50 s TTL) but inside the renewal
const l5 = await a('five', h.clock);
check('renewed lease still blocks past the original TTL', l5.acquired === false, JSON.stringify(l5));
h.clock += 21;
const l6 = await a('six', h.clock);
check('after the renewed window it can be taken', l6.acquired === true, JSON.stringify(l6));
await l6.release();
finish();

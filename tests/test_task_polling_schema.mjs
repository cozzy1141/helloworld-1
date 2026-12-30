// GAP-002: the lazy additive migration adds poll_failures to a table that
// shipped without it; repeating it is a benign duplicate-column error.
import { setup, store, check, named, finish } from './task_polling_harness.mjs';

named('lazy schema adds poll_failures to a pre-GAP-002 table');
const h = await setup();
const cols = async () => (await h.DB.prepare("SELECT name FROM pragma_table_info('task')").all()).results.map((c) => c.name);
check('fixture starts without the column', !(await cols()).includes('poll_failures'));
await store.ensureTaskSchema(h.DB);
check('ensureTaskSchema adds it', (await cols()).includes('poll_failures'));
let dup = '';
try {
  await h.DB.prepare('ALTER TABLE task ADD COLUMN poll_failures INTEGER NOT NULL DEFAULT 0').run();
} catch (e) { dup = String(e?.message || e); }
check('re-applying reports duplicate column (which ensureTaskSchema swallows)', /duplicate column name/i.test(dup), dup);
finish();

# super-2 scenarios extracted verbatim from test_ready2.py on
# feat/super-2-event-dispatch-20261229 (shared file, assertions unchanged);
# only the local sys.path hack and ci-1 section dropped.
from event_dispatch import Dispatcher

got=[]; batched=[]
d=Dispatcher(batch_size=2)
d.subscribe("task.", lambda e:e.get("prio")=="P0", lambda evs: got.extend(e["id"] for e in evs), direct=True)
d.subscribe("task.", None, lambda evs: batched.extend(e["id"] for e in evs))
d.publish({"id":1,"topic":"task.done","prio":"P0"})
d.publish({"id":2,"topic":"task.done","prio":"P2"})
d.publish({"id":3,"topic":"other.x","prio":"P0"})
assert got==[1], got
assert batched==[1,2], batched  # batch flush at 2, other.x filtered level1

"""keeper tick caller for task-table DB truth (db-hub P2 wiring)."""
try:
    from scripts.session_actions.db_hub_p2_tasktable.tasktable_db import TaskTableTruth
except ImportError:
    from tasktable_db import TaskTableTruth


def keeper_tick_tasktable(rows, epoch=1, db_available=True):
    truth = TaskTableTruth(rows, epoch=epoch)
    truth.register_writer("keeper")
    if db_available:
        truth.switch_to_db(epoch)
    result = truth.keeper_tick(broker_down=not db_available)
    keywords = " ".join(
        str(e.get("keywords") or e.get("keyword") or "") for e in truth.events()
    )
    return {
        "ok": result["ok"],
        "epoch": result["epoch"],
        "truth_source": result["truth_source"],
        "line": result["line"],
        "keywords": keywords,
        "events": truth.events(),
    }

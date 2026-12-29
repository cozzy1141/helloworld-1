import json,pathlib
V=json.loads(pathlib.Path(__file__).with_name("contract_vectors.json").read_text())
def test_tiers(): assert set(V["tiers"])=={"resident","lease","bounded"}
def test_actions_no_relay(): assert V["actions_relay"] is False
def test_close_codes(): assert V["close_codes"]["4409"]=="epoch_replaced"
def test_streams_accounted(): assert "acp" in V["streams"] and V["wire_truncate_kb"]==16

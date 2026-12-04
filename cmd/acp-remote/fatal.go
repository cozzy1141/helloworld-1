package main

import (
	"encoding/json"
	"fmt"

	"github.com/stickland1101/bridge/internal/sessionclient"
)

func (r *acpRunner) notePromptRequest(line []byte) {
	if method, id := parseDeferTarget(line); method == "session/prompt" {
		r.promptMu.Lock()
		r.pendingPrompt, r.pendingPromptSID = id, parseSessionSID(line)
		r.promptMu.Unlock()
	}
}

func (r *acpRunner) notePromptResponse(line []byte) {
	var msg struct {
		Method string          `json:"method"`
		ID     json.RawMessage `json:"id"`
		Result json.RawMessage `json:"result"`
		Error  json.RawMessage `json:"error"`
	}
	if json.Unmarshal(line, &msg) != nil || msg.Method != "" || (msg.Result == nil && msg.Error == nil) {
		return
	}
	r.promptMu.Lock()
	if string(msg.ID) == string(r.pendingPrompt) {
		r.pendingPrompt, r.pendingPromptSID = nil, ""
	}
	r.promptMu.Unlock()
}

func (r *acpRunner) surfaceFatal(code, backend, detail string) {
	if code == "" {
		code = "remote_session_failed"
	}
	text := redactSecrets(fmt.Sprintf("会话中断 (error_code=%s backend=%s trace=%s): %s", code, backend, r.cfg.trace, detail))
	r.promptMu.Lock()
	id, sid := r.pendingPrompt, r.pendingPromptSID
	r.pendingPrompt, r.pendingPromptSID = nil, ""
	r.promptMu.Unlock()
	if sid == "" {
		sid = r.currentSID()
	}
	if sid != "" {
		r.writeUpstream(sessionclient.AgentMessageChunk(sid, text))
	}
	if len(id) > 0 {
		frame, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0", "id": id,
			"error": map[string]any{"code": -32000, "message": text},
		})
		r.writeUpstream(frame)
	}
}

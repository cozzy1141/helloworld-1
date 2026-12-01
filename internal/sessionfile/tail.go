package sessionfile

// 本文件识别「会话文件尾部是否停在一个未完成的 turn」。
//
// 迁移时 session/load 只负责把历史读回来；如果 pi 在旧租约上是
// 「turn 进行到一半被传输层死亡打断」，load 之后 turn 不会自己继续。
// 控制面必须显式补一条 continue prompt，否则 codeg 那条 prompt 永远
// 等不到响应（线上 conv 1819：tail 是 aborted 的空 assistant，迁移后
// transcript 冻结、DB 一直 in_progress）。
//
// 判断只依赖 pi JSONL 的 message 记录，不猜业务语义：
//   - 最后一条 assistant 的 stopReason=aborted / 空 content -> 未完成；
//   - 最后一条是 user/toolResult -> 模型还没给出收尾 -> 未完成；
//   - 最后一条 assistant 有实质内容且正常 stop -> 完成，绝不重放。

import (
	"encoding/json"
	"strings"
	"time"
)

// HeaderLine 生成一个只有 header 的合法 pi 会话文件内容。
//
// 首回合内死亡时执行端可能还没来得及把会话文件写出来；控制面在会话建立
// 时先落一份 header 副本，push-session 就永远不会因为「没有文件」把迁移
// 直接判成预算耗尽（conv 1816）。header id 必须等于 ACP sessionId。
func HeaderLine(id, cwd string, now time.Time) []byte {
	if now.IsZero() {
		now = time.Now()
	}
	h := map[string]any{
		"type":      "session",
		"id":        id,
		"cwd":       cwd,
		"timestamp": now.UTC().Format("2006-01-02T15:04:05.000Z"),
		"version":   3,
	}
	b, _ := json.Marshal(h)
	return append(b, '\n')
}

// TailInterrupted 判断 JSONL 尾部是否停在一个未完成的 turn。
// reason 仅用于日志/测试；文件为空或最后一条不是 message 时返回 false。
func TailInterrupted(data []byte) (bool, string) {
	lines := splitAllLines(data)
	if len(lines) == 0 {
		return false, ""
	}
	// 尾部可能混有 compact/状态行；从后往前找最后一条 message。
	for i := len(lines) - 1; i >= 0; i-- {
		var rec struct {
			Type    string `json:"type"`
			Message struct {
				Role         string          `json:"role"`
				StopReason   string          `json:"stopReason"`
				ErrorMessage string          `json:"errorMessage"`
				Content      json.RawMessage `json:"content"`
			} `json:"message"`
		}
		if err := json.Unmarshal(lines[i], &rec); err != nil {
			continue
		}
		if rec.Type != "message" {
			continue
		}
		role := strings.ToLower(rec.Message.Role)
		switch role {
		case "assistant":
			stop := strings.ToLower(strings.TrimSpace(rec.Message.StopReason))
			switch stop {
			case "aborted", "abort", "interrupted":
				return true, "assistant_aborted"
			case "tooluse", "tool_use", "tool_call":
				// 最后一条就是带 toolCall 的 assistant：toolResult 还没回来。
				return true, "tool_call_without_result"
			}
			if emptyContent(rec.Message.Content) {
				return true, "empty_assistant"
			}
			if strings.Contains(strings.ToLower(rec.Message.ErrorMessage), "abort") {
				return true, "assistant_aborted"
			}
			return false, ""
		case "user", "toolresult", "tool_result":
			return true, "in_flight_" + role
		default:
			// system/developer 等收尾行不构成 turn 状态，继续往前找。
			continue
		}
	}
	return false, ""
}

// HasMessages 判断会话文件是否已经有任何 message（header-only 视为空）。
func HasMessages(data []byte) bool {
	for _, ln := range splitAllLines(data) {
		var rec struct {
			Type string `json:"type"`
		}
		if json.Unmarshal(ln, &rec) == nil && rec.Type == "message" {
			return true
		}
	}
	return false
}

func emptyContent(raw json.RawMessage) bool {
	s := strings.TrimSpace(string(raw))
	if s == "" || s == "null" || s == "[]" || s == `""` {
		return true
	}
	var arr []json.RawMessage
	if json.Unmarshal(raw, &arr) == nil && len(arr) == 0 {
		return true
	}
	return false
}

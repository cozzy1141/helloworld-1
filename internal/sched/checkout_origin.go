package sched

import (
	"fmt"
	"regexp"
	"strings"
)

// Checkout origin 失败分型。门必须保留 git 的失败原文，否则 403/404/DNS/
// 缺 insteadOf/空载都会折叠成同一句“origin 不可达”，无法判断是仓库授权、
// 网络还是探测语义问题。
const (
	OriginFailureDNS         = "dns"
	OriginFailureAuth        = "auth"
	OriginFailureNoInsteadOf = "no-insteadof"
	OriginFailureEmpty       = "empty"
	OriginFailureTimeout     = "timeout"
	OriginFailureExec        = "exec"
	OriginFailureUnknown     = "unknown"
)

var (
	originHTTPCodeRe = regexp.MustCompile(`(?i)(?:returned error|error|http(?: status)?|status(?: code)?)\D{0,8}([45][0-9]{2})`)
	originURLUserRe  = regexp.MustCompile(`(?i)(https?://)[^/@\s]+@`)
)

// OriginFailureLabel 返回失败分型的中文标签；HTTP 状态码单独成类。
func OriginFailureLabel(kind string) string {
	switch strings.TrimSpace(kind) {
	case "":
		return ""
	case OriginFailureDNS:
		return "DNS 解析失败"
	case OriginFailureAuth:
		return "缺凭据"
	case OriginFailureNoInsteadOf:
		return "缺 insteadOf 改写"
	case OriginFailureEmpty:
		return "空载（0 refs）"
	case OriginFailureTimeout:
		return "超时"
	case OriginFailureExec:
		return "探测执行失败"
	case OriginFailureUnknown:
		return "未分类错误"
	}
	if strings.HasPrefix(kind, "http-") {
		return "HTTP " + strings.TrimPrefix(kind, "http-")
	}
	return kind
}

// SanitizeOriginDetail 保留 git 失败原文用于分型日志，但折叠换行、去掉
// URL 内嵌凭据并限制长度，避免把大段输出或 secret 带进隔离原因。
func SanitizeOriginDetail(raw string) string {
	raw = strings.ReplaceAll(raw, "\r\n", "\n")
	raw = strings.ReplaceAll(raw, "\r", "\n")
	var lines []string
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		lines = append(lines, line)
		if len(lines) >= 8 {
			break
		}
	}
	detail := strings.Join(lines, " | ")
	detail = originURLUserRe.ReplaceAllString(detail, "${1}<redacted>@")
	runes := []rune(detail)
	if len(runes) > 600 {
		detail = string(runes[:600]) + "…"
	}
	return detail
}

func originIsUsernamePrompt(lower string) bool {
	return strings.Contains(lower, "could not read username") ||
		strings.Contains(lower, "could not read password") ||
		strings.Contains(lower, "terminal prompts disabled") ||
		strings.Contains(lower, "authentication failed")
}

func originIsDNS(lower string) bool {
	return strings.Contains(lower, "could not resolve host") ||
		strings.Contains(lower, "name or service not known") ||
		strings.Contains(lower, "temporary failure in name resolution") ||
		strings.Contains(lower, "nodename nor servname") ||
		strings.Contains(lower, "no such host") ||
		strings.Contains(lower, "failed to resolve")
}

func originIsTimeout(lower string) bool {
	return strings.Contains(lower, "timed out") ||
		strings.Contains(lower, "timeout") ||
		strings.Contains(lower, "operation too slow")
}

// ClassifyCheckoutOriginFailure 把一次 ls-remote 结果归类为可区分的失败。
// rc=0 且 refs>0 为可达；rc=0 且 0 refs 是“空载”，不能当成就绪。
// stderr 原文保留在 detail 中（脱敏、截断），供日志和隔离原因使用。
func ClassifyCheckoutOriginFailure(rc, refs int, configuredOrigin, effectiveOrigin, stderr string) (kind, detail string) {
	detail = SanitizeOriginDetail(stderr)
	if rc == 0 {
		if refs > 0 {
			return "", ""
		}
		if detail == "" {
			detail = "ls-remote --heads origin 成功但 0 refs"
		}
		return OriginFailureEmpty, detail
	}
	lower := strings.ToLower(stderr)
	configured := strings.TrimSpace(configuredOrigin)
	effective := strings.TrimSpace(effectiveOrigin)
	rewritten := effective != "" && effective != configured
	switch {
	case !rewritten && originIsUsernamePrompt(lower):
		// 本地 origin 没被 insteadOf 改写成 broker 路径，凭据 helper 也不会
		// 向未改写 host 提供 token；显式区分为缺 insteadOf。
		kind = OriginFailureNoInsteadOf
	case originIsDNS(lower):
		kind = OriginFailureDNS
	case originHTTPCodeRe.MatchString(lower):
		kind = "http-" + originHTTPCodeRe.FindStringSubmatch(lower)[1]
	case strings.Contains(lower, "repository not found") ||
		strings.Contains(lower, "not a git repository"):
		kind = "http-404"
	case originIsUsernamePrompt(lower):
		kind = OriginFailureAuth
	case originIsTimeout(lower):
		kind = OriginFailureTimeout
	default:
		kind = OriginFailureUnknown
	}
	if detail == "" {
		detail = fmt.Sprintf("ls-remote --heads origin rc=%d refs=%d", rc, refs)
	}
	return kind, detail
}

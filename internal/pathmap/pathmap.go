// Package pathmap 处理控制面与执行面之间的路径映射。
//
// 为什么必需：HF Space 只允许在 /work 下写，而控制面的工作目录是
// /home/collin/one-agent。没有映射，远端会直接拒绝或写到错误位置。
//
// 规则按前缀长度降序匹配，保证 /a/b 优先于 /a。
package pathmap

import (
	"sort"
	"strings"
)

// Map 把本地路径转成远端路径；无匹配则原样返回。
func Map(p string, rules map[string]string) string {
	if len(rules) == 0 {
		return p
	}
	keys := make([]string, 0, len(rules))
	for k := range rules {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return len(keys[i]) > len(keys[j]) })
	for _, from := range keys {
		to := rules[from]
		if p == from {
			return to
		}
		if strings.HasPrefix(p, from+"/") {
			return strings.TrimSuffix(to, "/") + p[len(from):]
		}
	}
	return p
}

// Reverse 把远端路径还原成本地路径，用于 pull。
func Reverse(p string, rules map[string]string) string {
	if len(rules) == 0 {
		return p
	}
	type pair struct{ to, from string }
	ps := make([]pair, 0, len(rules))
	for from, to := range rules {
		ps = append(ps, pair{to: to, from: from})
	}
	sort.Slice(ps, func(i, j int) bool { return len(ps[i].to) > len(ps[j].to) })
	for _, x := range ps {
		if p == x.to {
			return x.from
		}
		if strings.HasPrefix(p, x.to+"/") {
			return strings.TrimSuffix(x.from, "/") + p[len(x.to):]
		}
	}
	return p
}

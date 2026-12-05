package dash

import (
	"fmt"
	"strings"
	"testing"
)

type jsDelimiter struct {
	ch  byte
	pos int
}

func extractPageScripts(t *testing.T, html string) []string {
	t.Helper()
	const open, close = "<script>", "</script>"
	var scripts []string
	for rest := html; ; {
		start := strings.Index(rest, open)
		if start < 0 {
			break
		}
		rest = rest[start+len(open):]
		end := strings.Index(rest, close)
		if end < 0 {
			t.Fatalf("script block has no closing tag")
		}
		scripts = append(scripts, rest[:end])
		rest = rest[end+len(close):]
	}
	if len(scripts) == 0 {
		t.Fatal("page has no script blocks")
	}
	return scripts
}

func checkJSDelimiters(script string) error {
	var stack []jsDelimiter
	for i := 0; i < len(script); i++ {
		if script[i] == '/' && i+1 < len(script) && script[i+1] == '/' {
			i += 2
			for i < len(script) && script[i] != '\n' {
				i++
			}
			i--
			continue
		}
		if script[i] == '/' && i+1 < len(script) && script[i+1] == '*' {
			i += 2
			for i+1 < len(script) && !(script[i] == '*' && script[i+1] == '/') {
				i++
			}
			if i+1 >= len(script) {
				return fmt.Errorf("unterminated block comment at %d", i)
			}
			i++
			continue
		}
		if script[i] == '/' && isJSRegexStart(script, i) {
			i++
			inClass := false
			for i < len(script) {
				if script[i] == '\\' {
					i += 2
					continue
				}
				if script[i] == '[' {
					inClass = true
				} else if script[i] == ']' {
					inClass = false
				} else if script[i] == '/' && !inClass {
					break
				}
				i++
			}
			if i >= len(script) {
				return fmt.Errorf("unterminated regular expression at %d", i)
			}
			for i+1 < len(script) && ((script[i+1] >= 'a' && script[i+1] <= 'z') || (script[i+1] >= 'A' && script[i+1] <= 'Z')) {
				i++
			}
			continue
		}
		if script[i] == '\'' || script[i] == '"' {
			quote := script[i]
			for i++; i < len(script); i++ {
				if script[i] == '\\' {
					i++
					continue
				}
				if script[i] == quote {
					break
				}
				if script[i] == '\n' {
					return fmt.Errorf("unterminated string at %d", i)
				}
			}
			if i >= len(script) {
				return fmt.Errorf("unterminated string at %d", i)
			}
			continue
		}
		switch script[i] {
		case '(', '[', '{':
			stack = append(stack, jsDelimiter{ch: script[i], pos: i})
		case ')', ']', '}':
			if len(stack) == 0 {
				return fmt.Errorf("unexpected %c at %d", script[i], i)
			}
			want := map[byte]byte{')': '(', ']': '[', '}': '{'}[script[i]]
			last := stack[len(stack)-1]
			if last.ch != want {
				return fmt.Errorf("mismatched %c at %d, opened %c at %d", script[i], i, last.ch, last.pos)
			}
			stack = stack[:len(stack)-1]
		}
	}
	if len(stack) != 0 {
		last := stack[len(stack)-1]
		return fmt.Errorf("unclosed %c at %d", last.ch, last.pos)
	}
	return nil
}

func isJSRegexStart(script string, slash int) bool {
	for i := slash - 1; i >= 0; i-- {
		switch script[i] {
		case ' ', '\t', '\r', '\n':
			continue
		case '=', '(', '[', '{', ',', ':', ';', '!', '&', '|', '?':
			return true
		default:
			return false
		}
	}
	return true
}

func functionBodyContainsAssignment(script, functionName, assignment string) bool {
	functionAt := strings.Index(script, "function "+functionName+"(")
	assignmentAt := strings.Index(script, assignment)
	if functionAt < 0 || assignmentAt < 0 || assignmentAt < functionAt {
		return false
	}
	openAt := strings.IndexByte(script[functionAt:], '{')
	if openAt < 0 {
		return false
	}
	openAt += functionAt
	depth := 0
	for i := openAt; i < len(script); i++ {
		switch script[i] {
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				return assignmentAt > openAt && assignmentAt < i
			}
		}
	}
	return false
}

func TestPageScriptsAreBalancedAndFloorRendersInsideThreePool(t *testing.T) {
	scripts := extractPageScripts(t, Page)
	for i, script := range scripts {
		if err := checkJSDelimiters(script); err != nil {
			t.Fatalf("script %d delimiters invalid: %v", i+1, err)
		}
	}
	var threePoolScript string
	for _, script := range scripts {
		if strings.Contains(script, "function renderThreePool(") {
			threePoolScript = script
			break
		}
	}
	if threePoolScript == "" {
		t.Fatal("renderThreePool function not found")
	}
	if !functionBodyContainsAssignment(threePoolScript, "renderThreePool", "threePoolFloor.innerHTML=") {
		t.Fatal("threePoolFloor assignment is outside renderThreePool")
	}
}

package credtools

import "strings"

const EnvDirectPush = "BRIDGE_CRED_DIRECT_PUSH"
const directPushPrefix = "bridge-direct-push://github.com"

func DirectPushEnabled(getenv func(string) string) bool {
 if getenv == nil { return false }
 switch strings.ToLower(strings.TrimSpace(getenv(EnvDirectPush))) {
 case "1", "true", "yes", "on": return true
 }
 return false
}

package credbroker

import (
	"net/http"
)

// GitRelay is the smart-HTTP data plane. It is wired in the skeleton commit
// and filled in by the next commit (see docs/cred-broker-poc-20261214.md).
type GitRelay struct {
	store   *Store
	audit   *AuditLog
	entries map[string]Entry
}

// NewGitRelay builds the relay over a capability store and a set of entries.
func NewGitRelay(store *Store, audit *AuditLog, entries map[string]Entry) *GitRelay {
	return &GitRelay{store: store, audit: audit, entries: entries}
}

func (g *GitRelay) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	writeDenial(w, http.StatusNotImplemented, &Denial{Code: CodeBadRequest, Hint: "git relay not wired yet"})
}

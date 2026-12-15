package credbroker

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"sync"
	"time"
)

// Limits for the POC. A receive-pack body is buffered because the command
// list (the only place ref names and old/new oids appear) must be parsed
// before the pack is forwarded. A larger body is refused with a clear code
// rather than forwarded unchecked (design doc §5.1 step 2, §7.4 risk 1).
const (
	maxPushBody      = 256 << 20
	maxAdvertiseBody = 16 << 20
	maxPktLine       = 65520
)

// repoPattern restricts forwarded paths to owner/repo.git: no traversal, no
// empty segments.
var repoPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*\.git$`)

// GitRelay is the smart-HTTP data plane. It speaks the same endpoints a git
// client uses against a normal host (info/refs, git-upload-pack,
// git-receive-pack), verifies the capability token on every request, injects
// the upstream credential only on the outbound hop, and enforces the ref
// policy on the receive-pack command list.
type GitRelay struct {
	store   *Store
	audit   *AuditLog
	entries map[string]Entry
	client  *http.Client
	locks   keyedMutex
	gitBin  string
}

// NewGitRelay builds the relay over a capability store and a set of entries.
func NewGitRelay(store *Store, audit *AuditLog, entries map[string]Entry) *GitRelay {
	tr := &http.Transport{
		// No proxy inheritance: the broker is the egress point (OSS report
		// §5.3 anti-SSRF table: Transport.Proxy = nil).
		Proxy: nil,
		DialContext: (&net.Dialer{
			Timeout:   10 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: 60 * time.Second,
		ExpectContinueTimeout: time.Second,
		MaxIdleConnsPerHost:   4,
		ForceAttemptHTTP2:     false, // git smart HTTP is h1 (Daytona h2 caveat, OSS §2.1)
	}
	bin, _ := exec.LookPath("git")
	return &GitRelay{
		store:   store,
		audit:   audit,
		entries: entries,
		client:  &http.Client{Transport: tr},
		gitBin:  bin,
	}
}

type gitRoute struct {
	entryName string
	entry     Entry
	repo      string // owner/repo.git, decoded and validated
	repoEsc   string // escaped form for the upstream URL
	tail      string // info/refs | git-upload-pack | git-receive-pack
	tailEsc   string
	op        string
	rawQuery  string
}

func (g *GitRelay) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	rt, d := g.route(r)
	if d != nil {
		g.deny(w, nil, d, r)
		return
	}

	token := tokenFromRequest(r)
	// Push requests carry no ref at the HTTP level (the advertisement is
	// read-only, the command list arrives in the body), so they are gated on
	// entry+op+repo here; every command in the body is judged later.
	var cap *Capability
	if rt.op == OpPush {
		cap, d = g.store.AuthorizeOp(token, rt.entryName, rt.repo, rt.op)
	} else {
		cap, d = g.store.Authorize(token, rt.entryName, rt.repo, rt.op, "")
	}
	if d != nil {
		g.deny(w, cap, d, r)
		return
	}

	switch {
	case rt.op == OpPush && rt.tail == "info/refs":
		if d := g.auditAllow(cap, rt, ""); d != nil {
			g.deny(w, cap, d, r)
			return
		}
		g.forwardAdvertise(w, r, rt)
	case rt.op == OpPush:
		g.handleReceivePack(w, r, rt, cap)
	default:
		// upload-pack POST bodies carry the want/have negotiation and are
		// forwarded verbatim — with one exception: git gzip-compresses large
		// bodies (Content-Encoding: gzip). Two shapes cross the compression
		// threshold: a batch promisor fetch on checkout of a tree:0/blob:none
		// partial clone (thousands of wants), and the ls-refs listing a
		// multi-refspec fetch sends first (one prefix line per requested
		// ref; dozens of long branch names are enough). upstreamRequest
		// deliberately does not forward Content-Encoding, so forwarding the
		// compressed bytes would make the upstream parse gzip as pkt-lines
		// (HTTP 400, "expected 'packfile'" for fetch and "expected flush
		// after ref listing" for ls-refs on the client; single-refspec/small
		// bodies stay uncompressed and used to work). Decode here, the same
		// way readPushBody already does for receive-pack, and refuse
		// encodings we cannot decode instead of forwarding them blind.
		body, err := io.ReadAll(io.LimitReader(r.Body, maxPushBody+1))
		if err != nil || len(body) > maxPushBody {
			g.deny(w, cap, &Denial{Code: CodeBadRequest, Entry: rt.entryName, Op: rt.op,
				Hint: "request body unreadable or too large"}, r)
			return
		}
		body, d = decodeRequestBody(body, r.Header.Get("Content-Encoding"), "upload-pack")
		if d != nil {
			d.Entry, d.Op = rt.entryName, rt.op
			g.deny(w, cap, d, r)
			return
		}
		if d := g.auditAllow(cap, rt, ""); d != nil {
			g.deny(w, cap, d, r)
			return
		}
		g.forward(w, r, rt, body)
	}
}

// handleReceivePack validates the command list (entry/op/ref/delete) and the
// fast-forward property, then forwards the untouched bytes upstream.
func (g *GitRelay) handleReceivePack(w http.ResponseWriter, r *http.Request, rt *gitRoute, cap *Capability) {
	if r.Method != http.MethodPost {
		g.deny(w, cap, &Denial{Code: CodeBadRequest, Entry: rt.entryName, Op: OpPush,
			Hint: "receive-pack requires POST"}, r)
		return
	}
	body, d := readPushBody(r)
	if d != nil {
		d.Entry, d.Op = rt.entryName, OpPush
		g.deny(w, cap, d, r)
		return
	}
	cmds, packOff, d := parsePushCommands(body)
	if d != nil {
		d.Entry, d.Op = rt.entryName, OpPush
		g.deny(w, cap, d, r)
		return
	}

	// Serialize receive-packs per token: interleaved branch updates on one
	// ticket would race the upstream (design doc §5.1 并发).
	unlock := g.locks.lock(cap.ID)
	defer unlock()

	for _, cmd := range cmds {
		if d := g.checkPushCommand(cap, rt, cmd); d != nil {
			g.deny(w, cap, d, r)
			return
		}
	}
	if d := g.checkAncestry(r.Context(), rt, cmds, body[packOff:]); d != nil {
		g.deny(w, cap, d, r)
		return
	}
	if d := g.auditAllow(cap, rt, pushScope(cmds)); d != nil {
		g.deny(w, cap, d, r)
		return
	}
	g.forward(w, r, rt, body)
}

// route splits /v1/git/<entry>/<owner>/<repo>.git/<tail>. The entry may be
// escaped (git%2Fgithub) or span several segments (git/github), so the longest
// configured prefix wins.
func (g *GitRelay) route(r *http.Request) (*gitRoute, *Denial) {
	esc := r.URL.EscapedPath()
	if !strings.HasPrefix(esc, "/v1/git/") {
		return nil, &Denial{Code: CodeBadRequest, Hint: "unknown route"}
	}
	segs := strings.Split(strings.TrimPrefix(esc, "/v1/git/"), "/")
	name, entry, used := "", Entry{}, 0
	for i := len(segs); i >= 1; i-- {
		cand, err := url.PathUnescape(strings.Join(segs[:i], "/"))
		if err != nil {
			continue
		}
		if e, ok := g.entries[cand]; ok {
			name, entry, used = cand, e, i
			break
		}
	}
	if name == "" {
		return nil, &Denial{Code: CodeBadRequest, Hint: "unknown entry"}
	}
	rest := segs[used:]
	dot := -1
	for i, s := range rest {
		if strings.HasSuffix(s, ".git") {
			dot = i
			break
		}
	}
	if dot < 0 {
		return nil, &Denial{Code: CodeBadRequest, Entry: name, Hint: "path does not name a <owner>/<repo>.git"}
	}
	repoEsc := strings.Join(rest[:dot+1], "/")
	repo, err := url.PathUnescape(repoEsc)
	if err != nil || !repoPattern.MatchString(repo) || strings.Contains(repo, "..") {
		return nil, &Denial{Code: CodeBadRequest, Entry: name, Hint: "malformed repository path"}
	}
	tailEsc := strings.Join(rest[dot+1:], "/")
	tail, err := url.PathUnescape(tailEsc)
	if err != nil {
		return nil, &Denial{Code: CodeBadRequest, Entry: name, Hint: "malformed path"}
	}

	rt := &gitRoute{
		entryName: name, entry: entry, repo: repo, repoEsc: repoEsc,
		tail: tail, tailEsc: tailEsc, rawQuery: r.URL.RawQuery,
	}
	switch tail {
	case "info/refs":
		switch r.URL.Query().Get("service") {
		case "git-upload-pack":
			rt.op = OpFetch
		case "git-receive-pack":
			rt.op = OpPush
		default:
			return nil, &Denial{Code: CodeBadRequest, Entry: name,
				Hint: "info/refs without a supported service"}
		}
	case "git-upload-pack":
		rt.op = OpFetch
	case "git-receive-pack":
		rt.op = OpPush
	default:
		return nil, &Denial{Code: CodeBadRequest, Entry: name, Hint: "unsupported endpoint"}
	}
	return rt, nil
}

// forward performs the outbound request with the upstream credential injected.
// The lane's Authorization (its capability token) is never forwarded.
func (g *GitRelay) forward(w http.ResponseWriter, r *http.Request, rt *gitRoute, body []byte) {
	req, secret, err := g.upstreamRequest(r, rt, body)
	if err != nil {
		_ = g.audit.Write(Event{Actor: "lane", Event: "use.git", Entry: rt.entryName,
			Op: rt.op, Decision: "allow", Result: "error", Code: "upstream-error",
			Detail: "upstream credential unavailable"})
		writeDenial(w, http.StatusBadGateway, &Denial{Code: "upstream-error", Entry: rt.entryName,
			Op: rt.op, Hint: "upstream credential unavailable"})
		return
	}
	_ = secret

	resp, err := g.client.Do(req)
	if err != nil {
		_ = g.audit.Write(Event{Actor: "lane", Event: "use.git", Entry: rt.entryName,
			Op: rt.op, Decision: "allow", Result: "error", Code: "upstream-error",
			Detail: "upstream request failed"})
		writeDenial(w, http.StatusBadGateway, &Denial{Code: "upstream-error", Entry: rt.entryName,
			Op: rt.op, Hint: "upstream request failed"})
		return
	}
	defer resp.Body.Close()
	copyResponseHeaders(w.Header(), resp.Header)
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
}

// forwardAdvertise buffers the receive-pack advertisement, drops the thin-pack
// capability and forwards it. Without thin-pack the client sends a
// self-contained pack, which is what lets the broker index the received pack
// to check fast-forwardness (see checkAncestry).
func (g *GitRelay) forwardAdvertise(w http.ResponseWriter, r *http.Request, rt *gitRoute) {
	req, _, err := g.upstreamRequest(r, rt, nil)
	if err != nil {
		writeDenial(w, http.StatusBadGateway, &Denial{Code: "upstream-error", Entry: rt.entryName, Op: rt.op})
		return
	}
	resp, err := g.client.Do(req)
	if err != nil {
		writeDenial(w, http.StatusBadGateway, &Denial{Code: "upstream-error", Entry: rt.entryName, Op: rt.op})
		return
	}
	defer resp.Body.Close()
	copyResponseHeaders(w.Header(), resp.Header)
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxAdvertiseBody))
	if err != nil {
		writeDenial(w, http.StatusBadGateway, &Denial{Code: "upstream-error", Entry: rt.entryName, Op: rt.op})
		return
	}
	if out, err := dropPktCapabilities(raw, "thin-pack"); err == nil {
		raw = out
	}
	w.Header().Set("Content-Length", fmt.Sprintf("%d", len(raw)))
	w.WriteHeader(resp.StatusCode)
	_, _ = w.Write(raw)
}

// upstreamRequest builds the outbound request: upstream URL + injected Basic
// credential, with only the protocol headers git needs forwarded.
// Content-Encoding is intentionally absent from that set: callers must hand
// over a decoded body (fetch via decodeRequestBody, push via readPushBody),
// never compressed bytes paired with a stripped header.
func (g *GitRelay) upstreamRequest(r *http.Request, rt *gitRoute, body []byte) (*http.Request, string, error) {
	secret, err := rt.entry.Secret()
	if err != nil {
		return nil, "", err
	}
	target := strings.TrimSuffix(rt.entry.Upstream, "/") + "/" + rt.repoEsc + "/" + rt.tailEsc
	if rt.rawQuery != "" {
		target += "?" + rt.rawQuery
	}
	var rd io.Reader
	if len(body) > 0 {
		rd = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(r.Context(), r.Method, target, rd)
	if err != nil {
		return nil, "", err
	}
	for _, h := range []string{"Accept", "Content-Type", "Git-Protocol", "Accept-Language", "User-Agent"} {
		if v := r.Header.Get(h); v != "" {
			req.Header.Set(h, v)
		}
	}
	if req.Header.Get("User-Agent") == "" {
		req.Header.Set("User-Agent", "cred-broker-poc")
	}
	user := rt.entry.Username
	if user == "" {
		user = "x-access-token"
	}
	req.SetBasicAuth(user, secret)
	if len(body) > 0 {
		req.ContentLength = int64(len(body))
	}
	return req, secret, nil
}

func copyResponseHeaders(dst, src http.Header) {
	for k, vs := range src {
		switch http.CanonicalHeaderKey(k) {
		case "Www-Authenticate", "Set-Cookie", "Connection", "Content-Length", "Transfer-Encoding":
			continue
		}
		for _, v := range vs {
			dst.Add(k, v)
		}
	}
}

// checkPushCommand judges the ref dimension of one command: scope, protected
// refs and deletion. Fast-forwardness is checked separately.
//
// Create and fast-forward update are deliberately indistinguishable here:
// Authorize judges the ref name only, and checkAncestry judges the update
// against the live upstream tip (never the client-sent old value), so an
// authorized lane ref may be created and then advanced by fast-forward for
// the life of the capability. Deletion is the one operation with no
// fast-forward analogue, so it is gated separately: it needs Grant.Delete
// (which the keystore only issues when the entry policy carries
// AllowDelete) on top of the normal ref authorization, and protected refs
// (main/master/beta) can never be deleted through the relay — not even with
// a Delete grant or a merge grant. Without Grant.Delete the denial code is
// always the explicit delete-denied, for lane refs and protected refs alike
// (a protected target reached through a merge grant still gets
// delete-denied; without one Authorize has already refused it as
// protected-ref above).
func (g *GitRelay) checkPushCommand(cap *Capability, rt *gitRoute, cmd pushCommand) *Denial {
	if d := cap.Authorize(g.store.now(), rt.entryName, rt.repo, OpPush, cmd.Ref); d != nil {
		return d
	}
	if isZeroOID(cmd.New) {
		gr := cap.grant(rt.entryName)
		if protectedPush(cmd.Ref) || gr == nil || !gr.Delete {
			return &Denial{Code: CodeDeleteDenied, Entry: rt.entryName, Op: OpPush, Scope: cmd.Ref,
				Hint: "ref deletion requires a delete grant on a non-protected ref"}
		}
		return nil
	}
	return nil
}

// checkAncestry refuses non-fast-forward updates. It fetches the current tip
// of each updated ref into a throwaway mirror (depth 1), indexes the received
// pack there and asks git itself whether tip is an ancestor of the new oid.
// This is what catches `git push --force`: the client sends old == current tip
// in that case, so comparing old with the tip is not enough.
//
// Smart-HTTP clients can send a thin pack even when the advertisement omits
// thin-pack (git send-pack --stateless-rpc --thin). A thin pack's REF_DELTA
// bases may be objects reachable from any advertised branch, not just the
// updated ref, and may be historical objects outside a depth-1 snapshot. We
// therefore index with --fix-thin and, if a base is still missing, add all
// current heads (depth 1 first, then full history as a fallback) before
// retrying. Policy checks run on the command list before this point and are
// unchanged.
//
// Fail-closed: if the pack cannot be indexed or the walk cannot be completed,
// the update is refused as non-fast-forward.
func (g *GitRelay) checkAncestry(ctx context.Context, rt *gitRoute, cmds []pushCommand, pack []byte) *Denial {
	if g.gitBin == "" {
		return &Denial{Code: "upstream-error", Entry: rt.entryName, Op: OpPush,
			Hint: "git binary unavailable; cannot verify fast-forward"}
	}
	tmp, err := os.MkdirTemp("", "cred-broker-push-*")
	if err != nil {
		return &Denial{Code: "upstream-error", Entry: rt.entryName, Op: OpPush, Hint: "cannot create mirror"}
	}
	defer os.RemoveAll(tmp)

	if _, err := g.runGit(ctx, tmp, nil, nil, "init", "--bare", "-q"); err != nil {
		return &Denial{Code: "upstream-error", Entry: rt.entryName, Op: OpPush, Hint: "cannot init mirror"}
	}
	secret, err := rt.entry.Secret()
	if err != nil {
		return &Denial{Code: "upstream-error", Entry: rt.entryName, Op: OpPush, Hint: "upstream credential unavailable"}
	}
	user := rt.entry.Username
	if user == "" {
		user = "x-access-token"
	}
	basic := base64.StdEncoding.EncodeToString([]byte(user + ":" + secret))
	env := append(os.Environ(),
		"GIT_TERMINAL_PROMPT=0",
		"GIT_ASKPASS=",
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_COUNT=1",
		"GIT_CONFIG_KEY_0=http.extraHeader",
		"GIT_CONFIG_VALUE_0=Authorization: Basic "+basic,
	)
	upstream := strings.TrimSuffix(rt.entry.Upstream, "/") + "/" + rt.repoEsc

	tips := map[string]string{}
	for _, ref := range uniqueRefs(cmds) {
		// ls-remote tells "ref does not exist yet" apart from "fetch failed";
		// the former legitimately allows creating the ref.
		out, err := g.runGit(ctx, tmp, env, nil, "ls-remote", "--heads", upstream, ref)
		if err != nil {
			return &Denial{Code: "upstream-error", Entry: rt.entryName, Op: OpPush,
				Hint: "cannot read upstream refs"}
		}
		if strings.TrimSpace(string(out)) == "" {
			continue
		}
		local := "refs/cred/" + strings.TrimPrefix(ref, "refs/heads/")
		if _, err := g.runGit(ctx, tmp, env, nil, "fetch", "-q", "--no-tags", "--depth=1",
			upstream, "+"+ref+":"+local); err != nil {
			return &Denial{Code: "upstream-error", Entry: rt.entryName, Op: OpPush,
				Hint: "cannot fetch the upstream tip"}
		}
		if sha, err := g.runGit(ctx, tmp, nil, nil, "rev-parse", "--verify", local); err == nil {
			tips[ref] = strings.TrimSpace(string(sha))
		}
	}

	fetchAllHeads := func(full bool) error {
		args := []string{"fetch", "-q", "--no-tags"}
		if !full {
			args = append(args, "--depth=1")
		}
		args = append(args, upstream, "+refs/heads/*:refs/cred/base/*")
		if _, err := g.runGit(ctx, tmp, env, nil, args...); err != nil {
			// A fetch refspec matching nothing (empty upstream) returns an
			// error in some git versions; distinguish it from a real failure.
			if out, lerr := g.runGit(ctx, tmp, env, nil, "ls-remote", "--heads", upstream); lerr == nil && len(bytes.TrimSpace(out)) == 0 {
				return nil
			}
			return err
		}
		return nil
	}
	resetMirror := func() error {
		if err := os.RemoveAll(tmp); err != nil {
			return err
		}
		if err := os.MkdirAll(tmp, 0700); err != nil {
			return err
		}
		_, err := g.runGit(ctx, tmp, nil, nil, "init", "--bare", "-q")
		return err
	}
	rebuildTips := func() {
		tips = map[string]string{}
		for _, ref := range uniqueRefs(cmds) {
			local := "refs/cred/base/" + strings.TrimPrefix(ref, "refs/heads/")
			if sha, err := g.runGit(ctx, tmp, nil, nil, "rev-parse", "--verify", local); err == nil {
				tips[ref] = strings.TrimSpace(string(sha))
			}
		}
	}
	indexPack := func() error {
		_, err := g.runGit(ctx, tmp, nil, bytes.NewReader(pack), "index-pack", "--stdin", "--fix-thin")
		return err
	}

	// fullMirror records whether the throwaway mirror already holds the
	// complete history of every current head. Only then is a failed
	// ancestry walk a proof of non-fast-forwardness; in the depth-1
	// mirror a lost walk can be an artifact (see below).
	fullMirror := false

	if len(pack) > 0 {
		err := indexPack()
		if err != nil {
			// Bases may live on another branch's depth-1 snapshot (typical for
			// a new lane branch based on beta/main). Note this fetch grafts
			// every head tip at the shallow boundary; the walk below must
			// not treat a path through such a graft as disproof.
			if ferr := fetchAllHeads(false); ferr == nil {
				err = indexPack()
			}
		}
		if err != nil {
			// Rare: a thin delta bases on an older historical object. Fall
			// back to a complete mirror of all current heads.
			if rerr := resetMirror(); rerr != nil {
				return &Denial{Code: "upstream-error", Entry: rt.entryName, Op: OpPush,
					Hint: "cannot reset mirror"}
			}
			if ferr := fetchAllHeads(true); ferr != nil {
				return &Denial{Code: "upstream-error", Entry: rt.entryName, Op: OpPush,
					Hint: "cannot fetch upstream objects"}
			}
			fullMirror = true
			rebuildTips()
			err = indexPack()
		}
		if err != nil {
			return &Denial{Code: CodeNonFastForward, Entry: rt.entryName, Op: OpPush,
				Hint: "received pack cannot be verified; refusing the update"}
		}
	}

	// checkAncestryWalk asks git whether each updated ref's current tip is
	// an ancestor of the pushed oid, in whatever mirror state is current.
	checkAncestryWalk := func() *Denial {
		for _, cmd := range cmds {
			tip := tips[cmd.Ref]
			if tip == "" || strings.EqualFold(tip, cmd.New) {
				continue // creating a ref, or no-op update
			}
			if _, err := g.runGit(ctx, tmp, nil, nil, "merge-base", "--is-ancestor", tip, cmd.New); err != nil {
				return &Denial{Code: CodeNonFastForward, Entry: rt.entryName, Op: OpPush, Scope: cmd.Ref,
					Hint: "update is not a fast-forward of the current upstream tip"}
			}
		}
		return nil
	}

	if d := checkAncestryWalk(); d != nil {
		if fullMirror {
			return d // already verified against complete histories
		}
		// The depth-1 (possibly grafted) mirror cannot prove a negative
		// for merge pushes. Two artifacts lose a valid fast-forward walk:
		// (1) the depth-1 fetch-all-heads fallback above grafts every
		// head tip, cutting parent edges the proof path may need (e.g.
		// beta tip reached through the merged feature tip); (2) the push
		// pack excludes commits the server already has under other
		// advertised refs (the merged feature tip is such a "have"),
		// so a merge parent object is absent from the mirror and
		// --is-ancestor bails on the missing object before reaching the
		// tip (observed with equal commit timestamps in multi-merge
		// pushes). Re-verify in a fresh complete mirror — full history
		// of all heads, pack re-indexed — and refuse only if the walk
		// still fails there. A true non-fast-forward (force) update
		// fails in the complete graph too, so the gate is unchanged;
		// the full fetch is paid only on this fast-path failure.
		if rerr := resetMirror(); rerr != nil {
			return &Denial{Code: "upstream-error", Entry: rt.entryName, Op: OpPush,
				Hint: "cannot reset mirror"}
		}
		if ferr := fetchAllHeads(true); ferr != nil {
			return &Denial{Code: "upstream-error", Entry: rt.entryName, Op: OpPush,
				Hint: "cannot fetch upstream objects"}
		}
		fullMirror = true
		rebuildTips()
		if len(pack) > 0 {
			if err := indexPack(); err != nil {
				return &Denial{Code: CodeNonFastForward, Entry: rt.entryName, Op: OpPush,
					Hint: "received pack cannot be verified; refusing the update"}
			}
		}
		return checkAncestryWalk()
	}
	return nil
}

func (g *GitRelay) runGit(ctx context.Context, dir string, env []string, stdin io.Reader, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, g.gitBin, args...)
	cmd.Dir = dir
	if env != nil {
		cmd.Env = env
	} else {
		cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "GIT_ASKPASS=")
	}
	if stdin != nil {
		cmd.Stdin = stdin
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return stdout.Bytes(), fmt.Errorf("git %s: %w", args[0], err)
	}
	return stdout.Bytes(), nil
}

// auditAllow writes the allow row before the upstream call: a use we cannot
// account for must not happen (fail-closed, design doc §2.4).
func (g *GitRelay) auditAllow(cap *Capability, rt *gitRoute, scope string) *Denial {
	ev := eventFor(cap)
	ev.Event = "use.git"
	ev.Entry = rt.entryName
	ev.Op = rt.op
	ev.Scope = scope
	// Attribute the allow row to the basis actually used for this push: the
	// merge binding only when pushing its exact bound ref, otherwise the
	// ordinary ref_allow/policy path.
	if rt.op == OpPush && scope != "" {
		if ev.GrantType == "merge" && scope != ev.TargetRef {
			ev.GrantType = "standard"
		}
		ev.TargetRef = scope
	} else {
		ev.GrantType = "standard"
		ev.TargetRef = ""
	}
	ev.Decision = "allow"
	ev.Result = "ok"
	ev.Detail = "repo=" + rt.repo + " endpoint=" + rt.tail
	if err := g.audit.Write(ev); err != nil {
		return &Denial{Code: CodeAuditDown, Entry: rt.entryName, Op: rt.op,
			Hint: "audit log unavailable; refusing the request"}
	}
	return nil
}

func (g *GitRelay) deny(w http.ResponseWriter, cap *Capability, d *Denial, r *http.Request) {
	ev := eventFor(cap)
	ev.Event = "deny"
	ev.Entry = d.Entry
	ev.Op = d.Op
	ev.Scope = d.Scope
	if d.Op == OpPush && d.Scope != "" {
		if ev.GrantType == "merge" && d.Scope != ev.TargetRef {
			ev.GrantType = "standard"
		}
		ev.TargetRef = d.Scope
	} else {
		ev.GrantType = "standard"
		ev.TargetRef = ""
	}
	ev.Decision = "deny"
	ev.Result = "denied"
	ev.Code = string(d.Code)
	ev.Detail = "method=" + r.Method + " path=" + r.URL.Path
	// An audit failure must not turn a denial into an allow.
	_ = g.audit.Write(ev)
	writeDenial(w, statusFor(d.Code), d)
}

func eventFor(cap *Capability) Event {
	ev := Event{Actor: "lane"}
	if cap == nil {
		return ev
	}
	ev.TokenID = cap.ID
	ev.Trace = cap.Trace
	ev.Session = cap.Session
	ev.Lane = cap.Lane
	ev.Backend = cap.Backend
	ev.Lease = cap.Lease
	ev.GrantType, ev.TargetRef = cap.auditGrants()
	return ev
}

func statusFor(code DenialCode) int {
	switch code {
	case CodeTokenMissing, CodeTokenExpired, CodeTokenRevoked:
		return http.StatusUnauthorized
	case CodeBadRequest, CodeBundleInvalid, CodeBundleIncomplete:
		return http.StatusBadRequest
	case CodeRenewTooSoon, CodeRenewCapReached:
		return http.StatusTooManyRequests
	case CodeBundleTooLarge:
		return http.StatusRequestEntityTooLarge
	case CodeStaleBase:
		return http.StatusConflict
	case CodeAuditDown, CodeUpstreamError:
		return http.StatusBadGateway
	default:
		return http.StatusForbidden
	}
}

// tokenFromRequest accepts both shapes a git client can produce:
//
//	Authorization: Bearer cbt_...
//	Authorization: Basic base64("x-access-token:cbt_...")
//
// The Basic form is what the credential helper produces, so the helper never
// has to know the relay's header format.
func tokenFromRequest(r *http.Request) string {
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if auth == "" {
		return ""
	}
	if len(auth) > 6 && strings.EqualFold(auth[:6], "bearer") {
		return strings.TrimSpace(auth[6:])
	}
	if len(auth) > 5 && strings.EqualFold(auth[:5], "basic") {
		raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(auth[5:]))
		if err != nil {
			return ""
		}
		if i := strings.IndexByte(string(raw), ':'); i >= 0 {
			pw := strings.TrimSpace(string(raw)[i+1:])
			if strings.HasPrefix(pw, "cbt_") {
				return pw
			}
		}
	}
	return ""
}

// pushCommand is one line of the receive-pack command list.
type pushCommand struct {
	Old string
	New string
	Ref string
}

func isZeroOID(s string) bool {
	if s == "" {
		return true
	}
	for _, c := range s {
		if c != '0' {
			return false
		}
	}
	return true
}

func isHexOID(s string) bool {
	if len(s) != 40 && len(s) != 64 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

func uniqueRefs(cmds []pushCommand) []string {
	seen := map[string]bool{}
	var out []string
	for _, c := range cmds {
		if isZeroOID(c.New) || seen[c.Ref] {
			continue
		}
		seen[c.Ref] = true
		out = append(out, c.Ref)
	}
	return out
}

// parsePushCommands reads the pkt-line command section of a receive-pack
// request and returns the commands plus the offset where the pack starts.
func parsePushCommands(body []byte) ([]pushCommand, int, *Denial) {
	var out []pushCommand
	i := 0
	for {
		if i+4 > len(body) {
			return nil, 0, &Denial{Code: CodeBadRequest, Hint: "truncated pkt-line header"}
		}
		var n int
		if _, err := fmt.Sscanf(string(body[i:i+4]), "%04x", &n); err != nil {
			return nil, 0, &Denial{Code: CodeBadRequest, Hint: "malformed pkt-line length"}
		}
		if n == 0 {
			i += 4
			break // flush: end of the command list
		}
		if n < 4 || n > maxPktLine || i+n > len(body) {
			return nil, 0, &Denial{Code: CodeBadRequest, Hint: "pkt-line length out of range"}
		}
		payload := body[i+4 : i+n]
		i += n
		if len(out) == 0 {
			// A push from a shallow clone may announce its shallow boundary
			// before the command list. These lines are not commands and are
			// forwarded to upstream untouched; accept only a well-formed oid.
			line := bytes.TrimRight(payload, "\r\n")
			boundary := false
			for _, prefix := range []string{"shallow ", "unshallow "} {
				if rest, ok := bytes.CutPrefix(line, []byte(prefix)); ok {
					if !isHexOID(string(rest)) {
						return nil, 0, &Denial{Code: CodeBadRequest, Hint: "malformed shallow boundary"}
					}
					boundary = true
					break
				}
			}
			if boundary {
				continue
			}
		}
		if j := bytes.IndexByte(payload, 0); j >= 0 {
			payload = payload[:j] // first command carries capabilities after NUL
		}
		payload = bytes.TrimRight(payload, "\n")
		fields := bytes.SplitN(payload, []byte(" "), 3)
		if len(fields) != 3 {
			return nil, 0, &Denial{Code: CodeBadRequest, Hint: "malformed receive-pack command"}
		}
		cmd := pushCommand{Old: string(fields[0]), New: string(fields[1]), Ref: string(fields[2])}
		if !isHexOID(cmd.Old) || !isHexOID(cmd.New) || !strings.HasPrefix(cmd.Ref, "refs/") {
			return nil, 0, &Denial{Code: CodeBadRequest, Hint: "malformed receive-pack command"}
		}
		out = append(out, cmd)
	}
	if len(out) == 0 {
		return nil, 0, &Denial{Code: CodeBadRequest, Hint: "empty receive-pack command list"}
	}
	return out, i, nil
}

// dropPktCapabilities removes named capabilities from the first ref line of a
// pkt-line advertisement and recomputes that line's length.
func dropPktCapabilities(raw []byte, drop ...string) ([]byte, error) {
	dropSet := map[string]bool{}
	for _, d := range drop {
		dropSet[d] = true
	}
	var out bytes.Buffer
	i := 0
	rewritten := false
	for i+4 <= len(raw) {
		var n int
		if _, err := fmt.Sscanf(string(raw[i:i+4]), "%04x", &n); err != nil {
			return nil, fmt.Errorf("cred-broker: malformed advertisement")
		}
		if n == 0 {
			out.Write(raw[i : i+4])
			i += 4
			continue
		}
		if n < 4 || i+n > len(raw) {
			return nil, fmt.Errorf("cred-broker: malformed advertisement")
		}
		payload := raw[i+4 : i+n]
		i += n
		start := i - n
		if rewritten {
			out.Write(raw[start:i])
			continue
		}
		j := bytes.IndexByte(payload, 0)
		if j < 0 {
			out.Write(raw[start:i])
			continue
		}
		lineEnd := ""
		body := payload[j+1:]
		if bytes.HasSuffix(body, []byte("\n")) {
			lineEnd = "\n"
			body = body[:len(body)-1]
		}
		var kept []string
		for _, c := range strings.Fields(string(body)) {
			if !dropSet[c] {
				kept = append(kept, c)
			}
		}
		np := make([]byte, 0, len(payload))
		np = append(np, payload[:j+1]...)
		np = append(np, []byte(strings.Join(kept, " "))...)
		np = append(np, []byte(lineEnd)...)
		fmt.Fprintf(&out, "%04x", len(np)+4)
		out.Write(np)
		rewritten = true
	}
	if i < len(raw) {
		out.Write(raw[i:])
	}
	return out.Bytes(), nil
}

// gunzipBody decodes one gzip layer, bounded by the POC buffer limit.
func gunzipBody(raw []byte, what string) ([]byte, *Denial) {
	zr, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		return nil, &Denial{Code: CodeBadRequest, Hint: "gzip " + what + " body unreadable"}
	}
	defer zr.Close()
	plain, err := io.ReadAll(io.LimitReader(zr, maxPushBody+1))
	if err != nil {
		return nil, &Denial{Code: CodeBadRequest, Hint: "gzip " + what + " body unreadable"}
	}
	if len(plain) > maxPushBody {
		return nil, &Denial{Code: CodeBadRequest, Hint: "gzip " + what + " body exceeds the POC buffer limit"}
	}
	return plain, nil
}

// decodeRequestBody transparently gunzips a compressed request body.
// `what` only flavours the denial hints ("push" / "upload-pack"). A body we
// cannot decode is refused, never forwarded blind.
//
// Content-Encoding may arrive as a comma-separated list (applied in listed
// order, so decoded in reverse); git/curl send a single "gzip". If no
// encoding is declared but the body starts with the gzip magic, decode it
// anyway: both upload-pack and receive-pack bodies start with an ASCII
// pkt-line length, so 0x1f 0x8b can never be a legitimate plain body, and an
// ingress that strips the header (observed in front of the production
// broker, where a gzipped ls-refs body draws HTTP 400 "expected flush after
// ref listing" upstream) must not turn into a blind forward of compressed
// bytes. A corrupt gzip stream behind the magic is a clear local 400.
func decodeRequestBody(raw []byte, encoding, what string) ([]byte, *Denial) {
	var tokens []string
	for _, tok := range strings.Split(encoding, ",") {
		if tok = strings.ToLower(strings.TrimSpace(tok)); tok != "" {
			tokens = append(tokens, tok)
		}
	}
	if len(tokens) == 0 {
		if len(raw) >= 2 && raw[0] == 0x1f && raw[1] == 0x8b {
			return gunzipBody(raw, what)
		}
		return raw, nil
	}
	body := raw
	for i := len(tokens) - 1; i >= 0; i-- {
		switch tokens[i] {
		case "identity":
		case "gzip", "x-gzip":
			plain, d := gunzipBody(body, what)
			if d != nil {
				return nil, d
			}
			body = plain
		default:
			return nil, &Denial{Code: CodeBadRequest, Hint: "unsupported Content-Encoding"}
		}
	}
	return body, nil
}

// readPushBody buffers the receive-pack request, transparently gunzipping a
// compressed body so the pkt-line command section can be inspected. A body we
// cannot inspect is refused, never forwarded blind.
func readPushBody(r *http.Request) ([]byte, *Denial) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxPushBody+1))
	if err != nil {
		return nil, &Denial{Code: CodeBadRequest, Hint: "cannot read request body"}
	}
	if len(raw) > maxPushBody {
		return nil, &Denial{Code: CodeBadRequest, Hint: "push body exceeds the POC buffer limit"}
	}
	return decodeRequestBody(raw, r.Header.Get("Content-Encoding"), "push")
}

// pushScope renders the refs of a push for the audit row.
func pushScope(cmds []pushCommand) string {
	refs := make([]string, 0, len(cmds))
	for _, c := range cmds {
		refs = append(refs, c.Ref)
	}
	return strings.Join(refs, ",")
}

// keyedMutex serializes work per key (capability id) without a global lock.
type keyedMutex struct {
	mu sync.Mutex
	m  map[string]*sync.Mutex
}

func (k *keyedMutex) lock(key string) func() {
	k.mu.Lock()
	if k.m == nil {
		k.m = map[string]*sync.Mutex{}
	}
	m, ok := k.m[key]
	if !ok {
		m = &sync.Mutex{}
		k.m[key] = m
	}
	k.mu.Unlock()
	m.Lock()
	return m.Unlock
}

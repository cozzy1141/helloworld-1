// Package evidence is the Go port of the C1 Evidence Registry reference
// implementation (funnel128 02/pkg/registry.py + schema.sql + api.md §6).
//
// 1:1 mapping, no redesign: same tables, same gap codes, same pipeline
// stages V0..V6, same HTTP status semantics. The registry stores evidence
// completeness only; done/true_row transitions belong to C3/C7 — there is
// structurally no verdict write path here.
package evidence

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
)

//go:embed schema.sql
var Schema string

var (
	sha40Re  = regexp.MustCompile(`^[0-9a-f]{40}$`)
	digestRe = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
)

var Stages = map[string]bool{
	"register": true, "push": true, "build": true, "deploy": true,
	"enable": true, "true_row": true, "settlement": true,
}

type kindDef struct {
	layer    string
	required []string
}

// KindsV1 seeded into kind_schemas v1 (kind -> layer, required fields).
var KindsV1 = map[string]kindDef{
	"session_submission": {"task", []string{"session", "head_sha", "tests", "smoke", "conflicts", "depends"}},
	"funnel_row":         {"task", []string{"row_id", "stage", "owner", "deadline", "evidence_refs"}},
	"build_result":       {"build", []string{"head_sha", "digest", "builder", "tests"}},
	"deploy_result":      {"env", []string{"digest", "target", "pin_readback", "rollback_digest"}},
	"flag_registration":  {"env", []string{"name", "default_value", "consumer", "exit_condition"}},
	"enable_claim":       {"env", []string{"flag", "target", "canary", "rollback", "owner", "deadline"}},
	// v2 B4-3: trunk gate evidence kinds (k8-5 §3).
	"trunk_gate_run":    {"build", []string{"gate", "base_sha", "registry_hash", "combination_tree_hash", "green", "kicked", "fulltree_verify"}},
	"trunk_gate_sla":    {"env", []string{"gate", "host", "snapshot_sha256", "snapshot_ts", "enforce_env", "sla"}},
	"trunk_gate_schema": {"build", []string{"namespace", "train_id", "base_sha", "candidate_sha", "kind", "schema_decision", "landed", "collision_count", "scan_complete"}},
}

// ErrResolverDown: external truth (ls-remote) unavailable -> 503 UNKNOWN,
// never accept, never fill 0.
var ErrResolverDown = errors.New("resolver down")

// HeadResolver returns the server-side ls-remote readback sha40 for ref.
type HeadResolver func(ref string) (string, error)

// Reject mirrors registry.Reject{status, stage, gaps}.
type Reject struct {
	Status int
	Stage  string
	Gaps   []string
}

func (r *Reject) Error() string { return fmt.Sprintf("%d %s %v", r.Status, r.Stage, r.Gaps) }

type Registry struct {
	db       *sql.DB
	resolver HeadResolver
	Shadow   bool
	Now      func() time.Time // server clock; injectable for tests
}

func New(db *sql.DB, resolver HeadResolver, shadow bool) *Registry {
	return &Registry{db: db, resolver: resolver, Shadow: shadow,
		Now: func() time.Time { return time.Now().UTC() }}
}

// Migrate applies schema.sql verbatim and seeds kind_schemas v1.
func (r *Registry) Migrate(ctx context.Context) error {
	if _, err := r.db.ExecContext(ctx, Schema); err != nil {
		return err
	}
	if err := r.migrateV2(ctx); err != nil {
		return err
	}
	for kind, def := range KindsV1 {
		req, _ := json.Marshal(def.required)
		if _, err := r.db.ExecContext(ctx,
			`INSERT OR IGNORE INTO kind_schemas VALUES (?,?,?,?)`,
			kind, 1, def.layer, string(req)); err != nil {
			return err
		}
	}
	return nil
}

func (r *Registry) now() string { return r.Now().UTC().Format("2006-01-02T15:04:05Z") }

func hashStr(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func newID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b[:])
}

// Canon is Python json.dumps(obj, sort_keys=True, separators=(',',':'))
// with ensure_ascii=True, so payload/row hashes match the reference.
func Canon(v any) string {
	var sb strings.Builder
	writeCanon(&sb, v)
	return sb.String()
}

func writeCanon(sb *strings.Builder, v any) {
	switch t := v.(type) {
	case nil:
		sb.WriteString("null")
	case bool:
		if t {
			sb.WriteString("true")
		} else {
			sb.WriteString("false")
		}
	case json.Number:
		sb.WriteString(canonNumber(string(t)))
	case float64:
		sb.WriteString(canonNumber(strconv.FormatFloat(t, 'g', -1, 64)))
	case int:
		sb.WriteString(strconv.Itoa(t))
	case int64:
		sb.WriteString(strconv.FormatInt(t, 10))
	case string:
		writeCanonString(sb, t)
	case []any:
		sb.WriteByte('[')
		for i, e := range t {
			if i > 0 {
				sb.WriteByte(',')
			}
			writeCanon(sb, e)
		}
		sb.WriteByte(']')
	case []string:
		sb.WriteByte('[')
		for i, e := range t {
			if i > 0 {
				sb.WriteByte(',')
			}
			writeCanonString(sb, e)
		}
		sb.WriteByte(']')
	case map[string]any:
		keys := make([]string, 0, len(t))
		for k := range t {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		sb.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				sb.WriteByte(',')
			}
			writeCanonString(sb, k)
			sb.WriteByte(':')
			writeCanon(sb, t[k])
		}
		sb.WriteByte('}')
	default:
		b, _ := json.Marshal(t)
		sb.Write(b)
	}
}

// canonNumber: v2 B1 numeric identity — 1 and 1.0 are the same
// evidence (integral floats render bare). Non-integral floats keep
// shortest repr. This intentionally breaks v1 payload hashes for
// float-bearing payloads; content_id backfill uses v2 canon.
func canonNumber(s string) string {
	if i, err := strconv.ParseInt(s, 10, 64); err == nil {
		return strconv.FormatInt(i, 10)
	}
	if f, err := strconv.ParseFloat(s, 64); err == nil {
		return strconv.FormatFloat(f, 'g', -1, 64)
	}
	return s
}

func writeCanonString(sb *strings.Builder, s string) {
	sb.WriteByte('"')
	for _, rn := range s {
		switch rn {
		case '"':
			sb.WriteString(`\"`)
		case '\\':
			sb.WriteString(`\\`)
		case '\n':
			sb.WriteString(`\n`)
		case '\r':
			sb.WriteString(`\r`)
		case '\t':
			sb.WriteString(`\t`)
		case '\b':
			sb.WriteString(`\b`)
		case '\f':
			sb.WriteString(`\f`)
		default:
			if rn < 0x20 || rn > 0x7e {
				if rn > 0xffff {
					hi, lo := utf16.EncodeRune(rn)
					fmt.Fprintf(sb, `\u%04x\u%04x`, hi, lo)
				} else {
					fmt.Fprintf(sb, `\u%04x`, rn)
				}
			} else {
				sb.WriteRune(rn)
			}
		}
	}
	sb.WriteByte('"')
}

// Decode parses JSON preserving numbers (UseNumber) for canon hashing.
func Decode(raw []byte) (map[string]any, error) {
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.UseNumber()
	var m map[string]any
	if err := dec.Decode(&m); err != nil {
		return nil, err
	}
	return m, nil
}

func str(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	if v == nil {
		return ""
	}
	return fmt.Sprint(v)
}

func truthy(v any) bool {
	switch t := v.(type) {
	case nil:
		return false
	case bool:
		return t
	case string:
		return t != ""
	case []any:
		return len(t) > 0
	case map[string]any:
		return len(t) > 0
	case json.Number:
		f, _ := t.Float64()
		return f != 0
	}
	return true
}

// validate runs pipeline V0..V5; returns layer, schema version, baseRef.
func (r *Registry) validate(ctx context.Context, p map[string]any) (string, int, any, error) {
	var gaps []string
	if p == nil || len(Canon(p)) > 65536 {
		return "", 0, nil, &Reject{422, "V0", []string{"shape:object_required_or_too_large"}}
	}
	for _, f := range []string{"idempotency_key", "kind", "subject_ref", "stage", "fields"} {
		if _, ok := p[f]; !ok {
			gaps = append(gaps, "missing:"+f)
		}
	}
	if len(gaps) > 0 {
		return "", 0, nil, &Reject{422, "V0", gaps}
	}
	if !Stages[str(p["stage"])] {
		return "", 0, nil, &Reject{422, "V0", []string{"stage:unknown:" + str(p["stage"])}}
	}
	// V1 kind/schema version
	ver := 1
	if v, ok := p["schema_version"]; ok {
		if n, ok := v.(json.Number); ok {
			if iv, err := n.Int64(); err == nil {
				ver = int(iv)
			}
		}
	}
	var layer, reqJSON string
	err := r.db.QueryRowContext(ctx,
		`SELECT layer, required_fields FROM kind_schemas WHERE kind=? AND schema_version=?`,
		str(p["kind"]), ver).Scan(&layer, &reqJSON)
	if err == sql.ErrNoRows {
		return "", 0, nil, &Reject{422, "V1", []string{fmt.Sprintf("kind:unknown:%s@%d", str(p["kind"]), ver)}}
	} else if err != nil {
		return "", 0, nil, err
	}
	var required []string
	_ = json.Unmarshal([]byte(reqJSON), &required)
	fields, _ := p["fields"].(map[string]any)
	if fields == nil {
		fields = map[string]any{}
	}
	// V2 required fields present and non-empty
	for _, f := range required {
		v := fields[f]
		if v == nil || (isString(v) && strings.TrimSpace(v.(string)) == "") {
			gaps = append(gaps, "missing:"+f)
		}
	}
	if len(gaps) > 0 {
		return "", 0, nil, &Reject{422, "V2", gaps}
	}
	// V3 format
	if v, ok := fields["head_sha"]; ok && !sha40Re.MatchString(str(v)) {
		gaps = append(gaps, "format:head_sha_not_40hex")
	}
	if v, ok := fields["digest"]; ok && !digestRe.MatchString(str(v)) {
		gaps = append(gaps, "format:digest_not_sha256")
	}
	if d, ok := fields["depends"]; ok {
		if arr, isArr := d.([]any); isArr && len(arr) == 0 {
			gaps = append(gaps, "depends:empty_list_forbidden_use_unknown_or_list")
		} else if !(str(d) == "unknown" && isString(d)) && !isNonEmptyStringList(d) {
			gaps = append(gaps, "depends:must_be_unknown_or_nonempty_list")
		}
	}
	if len(gaps) > 0 {
		return "", 0, nil, &Reject{422, "V3", gaps}
	}
	// V4 external truth
	var baseRef any
	if hv, ok := fields["head_sha"]; ok {
		ref := str(fields["branch_ref"])
		if ref == "" {
			ref = str(p["subject_ref"])
		}
		if r.resolver == nil {
			return "", 0, nil, &Reject{503, "V4", []string{"truth:resolver_unconfigured_UNKNOWN"}}
		}
		remote, err := r.resolver(ref)
		if err != nil {
			if errors.Is(err, ErrResolverDown) {
				return "", 0, nil, &Reject{503, "V4", []string{"truth:ls_remote_unavailable_UNKNOWN"}}
			}
			return "", 0, nil, err
		}
		baseRef = remote
		if remote != str(hv) {
			return "", 0, nil, &Reject{422, "V4", []string{fmt.Sprintf(
				"truth:head_mismatch:claimed=%s:remote=%s", trunc12(str(hv)), trunc12(remote))}}
		}
	}
	// V5 cross-field binding
	for _, f := range []string{"tests", "smoke"} {
		v, isMap := fields[f].(map[string]any)
		if !isMap {
			continue
		}
		if hv, ok := fields["head_sha"]; ok {
			if bh, has := v["head_sha"]; has && bh != nil && str(bh) != str(hv) {
				gaps = append(gaps, "binding:"+f+"_bound_to_other_head")
			}
		}
		if str(v["verdict"]) == "PASS" && !truthy(v["handle"]) {
			gaps = append(gaps, "binding:"+f+"_pass_without_handle")
		}
	}
	if _, ok := fields["base_ref"]; ok {
		gaps = append(gaps, "binding:base_ref_client_supplied_forbidden")
	}
	if len(gaps) > 0 {
		return "", 0, nil, &Reject{422, "V5", gaps}
	}
	return layer, ver, baseRef, nil
}

func isString(v any) bool { _, ok := v.(string); return ok }

func isNonEmptyStringList(v any) bool {
	arr, ok := v.([]any)
	if !ok || len(arr) == 0 {
		return false
	}
	for _, e := range arr {
		if s, ok := e.(string); !ok || s == "" {
			return false
		}
	}
	return true
}

func trunc12(s string) string {
	if len(s) > 12 {
		return s[:12]
	}
	return s
}

func (r *Registry) logReject(ctx context.Context, p map[string]any, rej *Reject) {
	shadow := 0
	if r.Shadow {
		shadow = 1
	}
	gapsJSON, _ := json.Marshal(rej.Gaps)
	var key, kind any
	if p != nil {
		key, kind = p["idempotency_key"], p["kind"]
	}
	_, _ = r.db.ExecContext(ctx,
		`INSERT INTO rejection_log(idempotency_key,kind,stage_failed,gap_codes,shadow,created_at)
		 VALUES (?,?,?,?,?,?)`, key, kind, rej.Stage, string(gapsJSON), shadow, r.now())
}

// Submit -> (status, body). 201 created / 200 replay or content
// dedup / 409 same key different content / 422 gaps / 503 truth
// UNKNOWN / 202 shadow would-reject.
//
// v2 B1判定序: V0 shape -> replay/content lookup (no resolver) ->
// V1..V5 truth validation only for new evidence.
func (r *Registry) Submit(ctx context.Context, p map[string]any) (int, map[string]any, error) {
	if rej := shapeReject(p); rej != nil {
		r.logReject(ctx, p, rej)
		if r.Shadow {
			return 202, map[string]any{"shadow": true, "would_reject": rej.Gaps,
				"stage_failed": rej.Stage}, nil
		}
		return rej.Status, map[string]any{"gaps": rej.Gaps, "stage_failed": rej.Stage}, nil
	}
	payloadHash := hashStr(Canon(StripVolatile(p)))
	contentID := ContentID(p)
	key := str(p["idempotency_key"])
	conflict := func() (int, map[string]any, error) {
		rej := &Reject{409, "V6", []string{"idempotency:key_reused_with_different_payload"}}
		r.logReject(ctx, p, rej)
		return 409, map[string]any{"gaps": rej.Gaps, "stage_failed": "V6"}, nil
	}
	// Replay lookup first: key, then alias key, then content.
	var oldID, oldHash string
	var oldContent sql.NullString
	err := r.db.QueryRowContext(ctx,
		`SELECT id, payload_hash, content_id FROM submissions WHERE idempotency_key=?`,
		key).Scan(&oldID, &oldHash, &oldContent)
	if err == nil {
		if oldHash == payloadHash || (oldContent.Valid && oldContent.String == contentID) {
			return 200, map[string]any{"id": oldID, "content_id": contentID,
				"idempotent_replay": true}, nil
		}
		return conflict()
	} else if err != sql.ErrNoRows {
		return 0, nil, err
	}
	err = r.db.QueryRowContext(ctx,
		`SELECT submission_id, payload_hash FROM submission_key_aliases WHERE idempotency_key=?`,
		key).Scan(&oldID, &oldHash)
	if err == nil {
		var oc sql.NullString
		_ = r.db.QueryRowContext(ctx,
			`SELECT content_id FROM submissions WHERE id=?`, oldID).Scan(&oc)
		if oldHash == payloadHash || (oc.Valid && oc.String == contentID) {
			return 200, map[string]any{"id": oldID, "content_id": contentID,
				"idempotent_replay": true}, nil
		}
		return conflict()
	} else if err != sql.ErrNoRows {
		return 0, nil, err
	}
	err = r.db.QueryRowContext(ctx,
		`SELECT id FROM submissions WHERE content_id=?`, contentID).Scan(&oldID)
	if err == nil {
		// Content dedup: register alias key for later 409判定, no new row.
		if _, err := r.db.ExecContext(ctx,
			`INSERT OR IGNORE INTO submission_key_aliases VALUES (?,?,?,?)`,
			key, oldID, payloadHash, r.now()); err != nil {
			return 0, nil, err
		}
		return 200, map[string]any{"id": oldID, "content_id": contentID,
			"content_dedup": true}, nil
	} else if err != sql.ErrNoRows {
		return 0, nil, err
	}
	// New evidence only: V1..V5 (validate repeats V0 harmlessly).
	layer, ver, baseRef, err := r.validate(ctx, p)
	if err != nil {
		var rej *Reject
		if errors.As(err, &rej) {
			r.logReject(ctx, p, rej)
			if r.Shadow && rej.Status == 422 {
				return 202, map[string]any{"shadow": true, "would_reject": rej.Gaps,
					"stage_failed": rej.Stage}, nil
			}
			return rej.Status, map[string]any{"gaps": rej.Gaps, "stage_failed": rej.Stage}, nil
		}
		return 0, nil, err
	}
	sid := newID()
	fields, _ := p["fields"].(map[string]any)
	if _, err := r.db.ExecContext(ctx,
		`INSERT INTO submissions(id,idempotency_key,payload_hash,content_id,kind,schema_version,
		 layer,subject_ref,stage,fields_json,base_ref,provenance,evidence_state,
		 gaps_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		sid, key, payloadHash, contentID, str(p["kind"]), ver, layer,
		str(p["subject_ref"]), str(p["stage"]), Canon(fields), baseRef,
		"live", "complete", "[]", r.now()); err != nil {
		return 0, nil, err
	}
	if str(p["kind"]) == "flag_registration" {
		if _, err := r.db.ExecContext(ctx,
			`INSERT OR REPLACE INTO flag_registry VALUES (?,?,?,?,?,?)`,
			str(fields["name"]), str(fields["default_value"]), str(fields["consumer"]),
			str(fields["exit_condition"]), sid, r.now()); err != nil {
			return 0, nil, err
		}
	}
	if baseRef != nil {
		if _, _, err := r.AppendEvidence(ctx, sid, map[string]any{
			"kind": "head_readback", "sha_or_digest": baseRef,
			"observed_at": r.now(), "source": "ls-remote",
			"verdict_inputs": map[string]any{}}); err != nil {
			return 0, nil, err
		}
	}
	return 201, map[string]any{"id": sid, "content_id": contentID,
		"evidence_state": "complete", "base_ref": baseRef}, nil
}

// AppendEvidence: append-only, hash-chained; inputs only, self-verdict refused.
func (r *Registry) AppendEvidence(ctx context.Context, sid string, ev map[string]any) (int, map[string]any, error) {
	var one int
	err := r.db.QueryRowContext(ctx, `SELECT 1 FROM submissions WHERE id=?`, sid).Scan(&one)
	if err == sql.ErrNoRows {
		return 404, map[string]any{"gaps": []string{"submission:not_found"}}, nil
	} else if err != nil {
		return 0, nil, err
	}
	if ev["verdict"] != nil || ev["done"] != nil {
		return 422, map[string]any{"gaps": []string{"evidence:self_verdict_forbidden_inputs_only"}}, nil
	}
	for _, f := range []string{"kind", "observed_at", "source"} {
		if !truthy(ev[f]) {
			return 422, map[string]any{"gaps": []string{"missing:" + f}}, nil
		}
	}
	rowID := EvidenceRowID(ev)
	var existingHash string
	err = r.db.QueryRowContext(ctx,
		`SELECT row_hash FROM evidence_rows WHERE submission_id=? AND evidence_row_id=?`,
		sid, rowID).Scan(&existingHash)
	if err == nil {
		return 200, map[string]any{"row_hash": existingHash,
			"evidence_row_id": rowID, "dedup": true}, nil
	} else if err != sql.ErrNoRows {
		return 0, nil, err
	}
	prev := "GENESIS"
	var last sql.NullString
	err = r.db.QueryRowContext(ctx,
		`SELECT row_hash FROM evidence_rows WHERE submission_id=? ORDER BY seq DESC LIMIT 1`,
		sid).Scan(&last)
	if err == nil && last.Valid {
		prev = last.String
	} else if err != nil && err != sql.ErrNoRows {
		return 0, nil, err
	}
	inputs := ev["verdict_inputs"]
	if inputs == nil {
		inputs = map[string]any{}
	}
	rowHash := hashStr(prev + Canon(map[string]any{
		"kind": ev["kind"], "sha_or_digest": ev["sha_or_digest"],
		"observed_at": ev["observed_at"], "source": ev["source"],
		"verdict_inputs": inputs}))
	if _, err := r.db.ExecContext(ctx,
		`INSERT INTO evidence_rows(submission_id,kind,sha_or_digest,observed_at,source,
		 verdict_inputs,prev_hash,row_hash,created_at,evidence_row_id)
		 VALUES (?,?,?,?,?,?,?,?,?,?)`,
		sid, str(ev["kind"]), ev["sha_or_digest"], str(ev["observed_at"]),
		str(ev["source"]), Canon(inputs), prev, rowHash, r.now(), rowID); err != nil {
		return 0, nil, err
	}
	return 201, map[string]any{"row_hash": rowHash, "prev_hash": prev,
		"evidence_row_id": rowID}, nil
}

func (r *Registry) Get(ctx context.Context, sid string) (int, map[string]any, error) {
	var kind, layer, stage, state, gapsJSON, provenance string
	err := r.db.QueryRowContext(ctx,
		`SELECT kind,layer,stage,evidence_state,gaps_json,provenance FROM submissions WHERE id=?`,
		sid).Scan(&kind, &layer, &stage, &state, &gapsJSON, &provenance)
	if err == sql.ErrNoRows {
		return 404, map[string]any{"gaps": []string{"submission:not_found"}}, nil
	} else if err != nil {
		return 0, nil, err
	}
	rows, err := r.db.QueryContext(ctx,
		`SELECT kind,sha_or_digest,observed_at,source,row_hash FROM evidence_rows
		 WHERE submission_id=? ORDER BY seq`, sid)
	if err != nil {
		return 0, nil, err
	}
	defer rows.Close()
	ev := []map[string]any{}
	for rows.Next() {
		var k, observed, source, rowHash string
		var sha sql.NullString
		if err := rows.Scan(&k, &sha, &observed, &source, &rowHash); err != nil {
			return 0, nil, err
		}
		var shaV any
		if sha.Valid {
			shaV = sha.String
		}
		ev = append(ev, map[string]any{"kind": k, "sha_or_digest": shaV,
			"observed_at": observed, "source": source, "row_hash": rowHash})
	}
	var gaps []string
	_ = json.Unmarshal([]byte(gapsJSON), &gaps)
	return 200, map[string]any{"id": sid, "kind": kind, "layer": layer, "stage": stage,
		"evidence_state": state, "gaps": gaps, "provenance": provenance, "evidence": ev}, nil
}

// Gaps: keeper read surface (gapped/legacy_unverified, machine codes).
func (r *Registry) Gaps(ctx context.Context, stage string) ([]map[string]any, error) {
	q := `SELECT subject_ref,stage,kind,gaps_json,evidence_state FROM submissions
	      WHERE evidence_state<>'complete'`
	var args []any
	if stage != "" {
		q += ` AND stage=?`
		args = append(args, stage)
	}
	rows, err := r.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var subject, st, kind, gapsJSON, state string
		if err := rows.Scan(&subject, &st, &kind, &gapsJSON, &state); err != nil {
			return nil, err
		}
		out = append(out, map[string]any{"subject_ref": subject, "stage": st,
			"kind": kind, "gaps_json": gapsJSON, "evidence_state": state})
	}
	return out, rows.Err()
}

// MigrateLegacy imports old rows as-is with computed gaps; idempotent;
// reconciles rows_in = complete + gapped + rejected.
func (r *Registry) MigrateLegacy(ctx context.Context, batchID string, rows []map[string]any, sourceDesc string) (map[string]any, error) {
	var one int
	err := r.db.QueryRowContext(ctx,
		`SELECT 1 FROM migration_ledger WHERE batch_id=?`, batchID).Scan(&one)
	if err == nil {
		return map[string]any{"batch_id": batchID, "already_ran": true}, nil
	} else if err != sql.ErrNoRows {
		return nil, err
	}
	complete, gapped, rejected := 0, 0, 0
	for _, row := range rows {
		if !truthy(row["row_id"]) {
			rejected++
			continue
		}
		key := fmt.Sprintf("legacy:%s:%s", batchID, str(row["row_id"]))
		fields, _ := row["fields"].(map[string]any)
		if fields == nil {
			fields = map[string]any{}
		}
		var gaps []string
		for _, f := range KindsV1["session_submission"].required {
			v := fields[f]
			if v == nil || v == "" || (isEmptyList(v)) {
				gaps = append(gaps, "legacy_missing:"+f)
			}
		}
		if hv := fields["head_sha"]; truthy(hv) && !sha40Re.MatchString(str(hv)) {
			gaps = append(gaps, "legacy:head_not_40hex_tgz_or_short")
		}
		state := "complete"
		if len(gaps) > 0 {
			state = "gapped"
			if str(row["claimed_state"]) == "done" {
				state = "legacy_unverified"
			}
		}
		if gaps == nil {
			gaps = []string{}
		}
		gapsJSON, _ := json.Marshal(gaps)
		if _, err := r.db.ExecContext(ctx,
			`INSERT OR IGNORE INTO submissions(id,idempotency_key,payload_hash,content_id,kind,
			 schema_version,layer,subject_ref,stage,fields_json,base_ref,provenance,
			 evidence_state,gaps_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			newID(), key, hashStr(Canon(StripVolatile(row))),
			ContentID(map[string]any{"kind": "session_submission",
				"subject_ref": str(row["row_id"]), "stage": "settlement", "fields": fields}),
			"session_submission", 1, "task",
			str(row["row_id"]), "settlement", Canon(fields), nil, "legacy_import",
			state, string(gapsJSON), r.now()); err != nil {
			return nil, err
		}
		if state == "complete" {
			complete++
		} else {
			gapped++
		}
	}
	if _, err := r.db.ExecContext(ctx,
		`INSERT INTO migration_ledger VALUES (?,?,?,?,?,?,?)`,
		batchID, sourceDesc, len(rows), complete, gapped, rejected, r.now()); err != nil {
		return nil, err
	}
	return map[string]any{"batch_id": batchID, "rows_in": len(rows),
		"complete": complete, "gapped": gapped, "rejected": rejected,
		"reconciles": len(rows) == complete+gapped+rejected}, nil
}

func isEmptyList(v any) bool {
	arr, ok := v.([]any)
	return ok && len(arr) == 0
}

// Metrics: every number carries denominator+source+observed_at;
// no denominator = UNKNOWN, never 0.
func (r *Registry) Metrics(ctx context.Context) (map[string]any, error) {
	count := func(q string) (int, error) {
		var n int
		err := r.db.QueryRowContext(ctx, q).Scan(&n)
		return n, err
	}
	m := func(value, denom int, source string) map[string]any {
		var v any = "UNKNOWN"
		if denom != 0 {
			v = value
		}
		return map[string]any{"value": v, "denominator": denom,
			"source": source, "observed_at": r.now()}
	}
	tot, err := count(`SELECT COUNT(*) FROM submissions`)
	if err != nil {
		return nil, err
	}
	comp, err := count(`SELECT COUNT(*) FROM submissions WHERE evidence_state='complete'`)
	if err != nil {
		return nil, err
	}
	rej, err := count(`SELECT COUNT(*) FROM rejection_log WHERE shadow=0`)
	if err != nil {
		return nil, err
	}
	shadowRej, err := count(`SELECT COUNT(*) FROM rejection_log WHERE shadow=1`)
	if err != nil {
		return nil, err
	}
	rows, err := r.db.QueryContext(ctx, `SELECT gap_codes FROM rejection_log`)
	if err != nil {
		return nil, err
	}
	hist := map[string]int{}
	for rows.Next() {
		var codesJSON string
		if err := rows.Scan(&codesJSON); err != nil {
			rows.Close()
			return nil, err
		}
		var codes []string
		_ = json.Unmarshal([]byte(codesJSON), &codes)
		for _, g := range codes {
			k := g
			if parts := strings.Split(g, ":"); len(parts) >= 2 {
				k = parts[0] + ":" + parts[1]
			}
			hist[k]++
		}
	}
	rows.Close()
	legacyTot, err := count(`SELECT COUNT(*) FROM submissions WHERE provenance='legacy_import'`)
	if err != nil {
		return nil, err
	}
	legacyGap, err := count(`SELECT COUNT(*) FROM submissions WHERE provenance='legacy_import' AND evidence_state<>'complete'`)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"evidence_complete_rate": m(comp, tot, "submissions"),
		"rejections_total":       m(rej, rej+tot, "rejection_log"),
		"shadow_would_reject":    m(shadowRej, shadowRej+tot, "rejection_log:shadow"),
		"gap_code_histogram": map[string]any{"value": hist,
			"source": "rejection_log", "observed_at": r.now()},
		"legacy_gap_remaining": m(legacyGap, legacyTot, "submissions:legacy_import"),
	}, nil
}

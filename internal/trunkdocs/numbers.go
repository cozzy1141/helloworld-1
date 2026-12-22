package trunkdocs

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path"
	"strings"
	"time"
)

// ErrNumberTaken means an ADR/RFC number is already owned by another document
// or a document already owns a different number. Allocation is never
// best-effort: a collision must fail, not renumber silently.
var ErrNumberTaken = errors.New("trunkdocs: adr/rfc number already taken")

// NumberStore is the database-backed reservation surface. Reserve is
// idempotent per docPath; Claim is used when a document already carries a
// number and must prove it owns it.
type NumberStore interface {
	Reserve(ctx context.Context, kind Kind, docPath string) (int, error)
	Claim(ctx context.Context, kind Kind, number int, docPath string) error
}

// SQLNumberStore reserves numbers in the docs_numbers table. BEGIN IMMEDIATE
// transactions (the unified DB DSN uses _txlock=immediate) serialize writers
// across processes, so two lanes can never receive the same number.
type SQLNumberStore struct {
	DB  *sql.DB
	Now func() time.Time
}

func (s *SQLNumberStore) now() int64 {
	if s.Now != nil {
		return s.Now().UTC().UnixMilli()
	}
	return time.Now().UTC().UnixMilli()
}

func validateNumberKind(kind Kind) error {
	if kind != KindADR && kind != KindRFC {
		return fmt.Errorf("trunkdocs: numbering applies to adr/rfc, got %q", kind)
	}
	return nil
}

func validateNumberPath(kind Kind, docPath string) error {
	if docPath == "" {
		return nil
	}
	docPath = path.Clean(docPath)
	got, ok := KindForPath(docPath)
	if !ok || got != kind {
		return fmt.Errorf("trunkdocs: %s is not under the %s root", docPath, kind)
	}
	return nil
}

// Reserve returns the number already reserved for docPath, or atomically
// allocates max(number)+1. An empty docPath allocates a fresh number each call.
func (s *SQLNumberStore) Reserve(ctx context.Context, kind Kind, docPath string) (int, error) {
	if s == nil || s.DB == nil {
		return 0, errors.New("trunkdocs: number store has no database")
	}
	if err := validateNumberKind(kind); err != nil {
		return 0, err
	}
	docPath = strings.TrimSpace(docPath)
	if err := validateNumberPath(kind, docPath); err != nil {
		return 0, err
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	if docPath != "" {
		var n int
		err := tx.QueryRowContext(ctx, `SELECT number FROM docs_numbers WHERE kind=? AND doc_path=?`, string(kind), docPath).Scan(&n)
		if err == nil {
			return n, tx.Commit()
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return 0, err
		}
	}
	var n int
	if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(number),0)+1 FROM docs_numbers WHERE kind=?`, string(kind)).Scan(&n); err != nil {
		return 0, err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO docs_numbers(kind,number,doc_path,reserved_at_ms) VALUES(?,?,?,?)`,
		string(kind), n, docPath, s.now()); err != nil {
		return 0, fmt.Errorf("trunkdocs: reserve %s number: %w", kind, err)
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return n, nil
}

// Claim records that number belongs to docPath. It succeeds only when the
// number is free or already owned by the same path, and the path does not own
// a different number.
func (s *SQLNumberStore) Claim(ctx context.Context, kind Kind, number int, docPath string) error {
	if s == nil || s.DB == nil {
		return errors.New("trunkdocs: number store has no database")
	}
	if err := validateNumberKind(kind); err != nil {
		return err
	}
	if number <= 0 {
		return fmt.Errorf("trunkdocs: number must be positive")
	}
	docPath = strings.TrimSpace(docPath)
	if docPath == "" {
		return fmt.Errorf("trunkdocs: claim needs a doc path")
	}
	if err := validateNumberPath(kind, docPath); err != nil {
		return err
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var owner string
	err = tx.QueryRowContext(ctx, `SELECT doc_path FROM docs_numbers WHERE kind=? AND number=?`, string(kind), number).Scan(&owner)
	switch {
	case err == nil:
		if owner != docPath {
			return fmt.Errorf("%w: %s %d is owned by %q", ErrNumberTaken, kind, number, owner)
		}
	case errors.Is(err, sql.ErrNoRows):
		var existing int
		err := tx.QueryRowContext(ctx, `SELECT number FROM docs_numbers WHERE kind=? AND doc_path=?`, string(kind), docPath).Scan(&existing)
		if err == nil && existing != number {
			return fmt.Errorf("%w: %s already owns number %d", ErrNumberTaken, docPath, existing)
		}
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO docs_numbers(kind,number,doc_path,reserved_at_ms) VALUES(?,?,?,?)`,
			string(kind), number, docPath, s.now()); err != nil {
			return fmt.Errorf("trunkdocs: claim %s %d: %w", kind, number, err)
		}
	default:
		return err
	}
	return tx.Commit()
}

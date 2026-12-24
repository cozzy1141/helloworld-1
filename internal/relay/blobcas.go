package relay

// Blob-cas wire have/want hook (enable claim item 3, relay side).
//
// The relay data plane is a byte stream, so $blob reference substitution
// cannot be spliced into stream copying without a negotiated framing
// change. This file provides the gated encode/resolve surface the ACP
// payload path calls: Config.BlobCAS is nil by default (zero wire
// change); when an operator wires a blobcaswire.Wire (BRIDGE_BLOB_CAS
// shadow/on), EncodeBlobPayload sends reference-only for payloads the
// peer already has and ResolveBlobPayload expands references from the
// local store. Stream-level negotiation remains a canary-gated follow-up;
// nothing here turns itself on.

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"

	"github.com/stickland1101/bridge/internal/blobcas"
)

// EncodeBlobPayload builds the wire form for one ACP payload. With no
// BlobCAS configured it is always inline (hash included for have/want
// bookkeeping by the caller).
func (s *Server) EncodeBlobPayload(payload []byte, peerHas func(hash string) bool) (blobcas.WireBlob, error) {
	if s == nil || s.cfg.BlobCAS == nil {
		sum := sha256.Sum256(payload)
		return blobcas.WireBlob{
			Hash:  hex.EncodeToString(sum[:]),
			Bytes: int64(len(payload)),
			Data:  payload,
		}, nil
	}
	return s.cfg.BlobCAS.EncodePayload(payload, peerHas)
}

// ResolveBlobPayload returns the payload for a wire blob: inline data is
// hash-verified (and stored when a store is configured); reference-only
// resolves from the local CAS and errors explicitly when unconfigured.
func (s *Server) ResolveBlobPayload(wb blobcas.WireBlob) ([]byte, error) {
	if s == nil || s.cfg.BlobCAS == nil {
		if len(wb.Data) == 0 {
			return nil, fmt.Errorf("relay: reference-only blob %s but blob-cas not configured", wb.Hash)
		}
		sum := sha256.Sum256(wb.Data)
		if hex.EncodeToString(sum[:]) != wb.Hash {
			return nil, fmt.Errorf("relay: blob %s hash mismatch", wb.Hash)
		}
		return wb.Data, nil
	}
	return s.cfg.BlobCAS.ResolvePayload(wb)
}

// BlobHas answers have/want negotiation from the local CAS (false when
// unconfigured, so peers always send data).
func (s *Server) BlobHas(hash string) bool {
	return s != nil && s.cfg.BlobCAS != nil && s.cfg.BlobCAS.Has(hash)
}

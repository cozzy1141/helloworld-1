package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"

	"github.com/stickland1101/bridge/internal/mailbox"
)

// cmdMailbox wires internal/mailbox store to CLI:
// bridge mailbox [-db path] bind|send|poll|ack [flags], JSON to stdout.
func cmdMailbox(args []string) {
	if err := runMailbox(args, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "mailbox:", err)
		os.Exit(1)
	}
}

func runMailbox(args []string, out io.Writer) error {
	fs := flag.NewFlagSet("mailbox", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	dbPath := fs.String("db", "", "unified DB path (empty = bridgedb default)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	rest := fs.Args()
	if len(rest) == 0 {
		return fmt.Errorf("usage: mailbox [-db path] bind|send|poll|ack [flags]")
	}
	ctx := context.Background()
	store, err := mailbox.Open(ctx, mailbox.Options{Path: *dbPath, Role: "mailbox-cli"})
	if err != nil {
		return err
	}
	defer store.Close()

	enc := json.NewEncoder(out)
	sub, subArgs := rest[0], rest[1:]
	switch sub {
	case "bind":
		f := flag.NewFlagSet("mailbox bind", flag.ContinueOnError)
		f.SetOutput(io.Discard)
		lane := f.String("lane", "", "session/lane id")
		lease := f.String("lease", "", "lease id")
		epoch := f.Int64("epoch", 0, "lease epoch (0 = keep/increment)")
		session := f.String("session", "", "session id (informational)")
		if err := f.Parse(subArgs); err != nil {
			return err
		}
		b, err := store.BindLane(ctx, mailbox.Binding{
			LaneID: *lane, LeaseID: *lease, LeaseEpoch: *epoch, SessionID: *session,
		})
		if err != nil {
			return err
		}
		return enc.Encode(b)
	case "send":
		f := flag.NewFlagSet("mailbox send", flag.ContinueOnError)
		f.SetOutput(io.Discard)
		from := f.String("from", "", "sender session id")
		to := f.String("to", "", "recipient session id")
		topic := f.String("topic", "", "topic (instead of -to)")
		dedup := f.String("dedup-key", "", "idempotency key (required)")
		kind := f.String("kind", mailbox.KindEvent, "request|response|event|control|handoff")
		body := f.String("body", "", "message body")
		payloadRef := f.String("payload-ref", "", "payload reference")
		corr := f.String("correlation-id", "", "correlation id")
		replyTo := f.String("reply-to", "", "reply-to message id")
		if err := f.Parse(subArgs); err != nil {
			return err
		}
		res, err := store.Send(ctx, mailbox.SendInput{
			FromLane: *from, ToLane: *to, Topic: *topic,
			IdempotencyKey: *dedup, Kind: *kind, Body: *body,
			PayloadRef: *payloadRef, CorrelationID: *corr, ReplyTo: *replyTo,
		})
		if err != nil {
			return err
		}
		return enc.Encode(res)
	case "poll":
		f := flag.NewFlagSet("mailbox poll", flag.ContinueOnError)
		f.SetOutput(io.Discard)
		lane := f.String("lane", "", "session/lane id")
		lease := f.String("lease", "", "lease id (empty = current binding)")
		epoch := f.Int64("epoch", 0, "lease epoch (0 = current binding)")
		limit := f.Int("limit", 0, "max messages (0 = unlimited)")
		if err := f.Parse(subArgs); err != nil {
			return err
		}
		res, err := store.Poll(ctx, mailbox.PollInput{
			LaneID: *lane, LeaseID: *lease, LeaseEpoch: *epoch, Limit: *limit,
		})
		if err != nil {
			return err
		}
		if res.Messages == nil {
			res.Messages = []mailbox.Message{}
		}
		if res.Cursors == nil {
			res.Cursors = map[string]int64{}
		}
		return enc.Encode(res)
	case "ack":
		f := flag.NewFlagSet("mailbox ack", flag.ContinueOnError)
		f.SetOutput(io.Discard)
		lane := f.String("lane", "", "session/lane id")
		msg := f.String("message", "", "message id")
		lease := f.String("lease", "", "lease id (empty = current binding)")
		epoch := f.Int64("epoch", 0, "lease epoch (0 = current binding)")
		result := f.String("result", mailbox.ResultOK, "accepted|done|rejected|failed|ok")
		detailRef := f.String("detail-ref", "", "detail reference")
		if err := f.Parse(subArgs); err != nil {
			return err
		}
		leaseID, leaseEpoch := *lease, *epoch
		if leaseID == "" {
			b, found, err := store.LookupBinding(ctx, *lane)
			if err != nil {
				return err
			}
			if !found {
				return fmt.Errorf("%w: no binding for lane %q; bind first or pass -lease/-epoch", mailbox.ErrNotFound, *lane)
			}
			leaseID, leaseEpoch = b.LeaseID, b.LeaseEpoch
		}
		res, err := store.Ack(ctx, mailbox.AckInput{
			MessageID: *msg, LaneID: *lane, LeaseID: leaseID,
			LeaseEpoch: leaseEpoch, Result: *result, DetailRef: *detailRef,
		})
		if err != nil {
			return err
		}
		return enc.Encode(res)
	default:
		return fmt.Errorf("unknown mailbox subcommand %q (bind|send|poll|ack)", sub)
	}
}

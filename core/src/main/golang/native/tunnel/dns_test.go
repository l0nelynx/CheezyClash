package tunnel

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/dns"
	D "github.com/miekg/dns"
)

// Hold the first query on the old link until the second one has returned.
type handoverDNS struct {
	started chan struct{}
	release chan struct{}
	calls   atomic.Int32
}

func (*handoverDNS) Address() string  { return "test" }
func (*handoverDNS) ResetConnection() {}

func (c *handoverDNS) ExchangeContext(ctx context.Context, m *D.Msg) (*D.Msg, error) {
	if c.calls.Add(1) == 1 {
		close(c.started)
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-c.release:
		}
	}
	return new(D.Msg).SetReply(m), nil
}

func TestDNSHandoverDoesNotJoinOldLookup(t *testing.T) {
	client := &handoverDNS{started: make(chan struct{}), release: make(chan struct{})}
	r := dns.NewResolverFromClient(client)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	query := func() error {
		_, err := r.ExchangeContext(ctx, new(D.Msg).SetQuestion("handover.test.", D.TypeA))
		return err
	}
	done := make(chan error, 1)
	go func() { done <- query() }()
	defer func() {
		close(client.release)
		<-done
	}()
	select {
	case <-client.started:
	case <-ctx.Done():
		t.Fatal("old lookup did not start")
	}
	r.ClearCache()
	r.ResetConnection()
	if err := query(); err != nil {
		t.Fatalf("new lookup failed while the old network was unresponsive: %v", err)
	}
	if got := client.calls.Load(); got != 2 {
		t.Fatalf("expected a fresh lookup, got %d calls", got)
	}
}

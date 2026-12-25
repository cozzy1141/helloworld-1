package main

import (
	"context"
	"errors"
	"testing"
)

// checkwire held_red 重放一格：repair 本身出错（manifest/push）此前返回裸
// error 不写隔离，调用方只认 errCheckoutQuarantined 换候选，终局不换。
type checkoutRepairFailClient struct {
	checkoutGateClient
}

func (f *checkoutRepairFailClient) PushDirStream(context.Context, string, string, int64) (int64, error) {
	return 0, errors.New("push stream broken")
}

func TestCheckoutRepairErrorQuarantinesAndSwitches(t *testing.T) {
	local := writeWorkspace(t, map[string]string{"go.mod": "module x\n"})
	remote := "/work/repair-fail"
	st := checkoutGateState(t)
	fc := &checkoutRepairFailClient{checkoutGateClient: checkoutGateClient{probeOut: "exists=1\nentries=1\n"}}
	r := checkoutGateRunner(t, local, remote, st)
	err := r.ensureCheckoutReady(context.Background(), fc, "colab-a", remote)
	if err == nil {
		t.Fatal("repair 失败不得放行")
	}
	if !errors.Is(err, errCheckoutQuarantined) {
		t.Fatalf("repair error 须包装 errCheckoutQuarantined 换候选，got %v", err)
	}
	st.Reload()
	h, ok := st.Health["colab-a"]
	if !ok || !h.CheckoutQuarantined {
		t.Fatalf("repair error 须写隔离记录：ok=%v health=%+v", ok, h)
	}
}

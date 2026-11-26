package agents

import (
	"os"
	"path/filepath"
	"testing"
)

func TestAppendAndReadOps(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "agent-ops.jsonl")

	op1, err := AppendOp(p, Op{Kind: OpCreate, RegistryID: "TEST-codebuddy", Actor: "alice",
		Args: map[string]any{"resident": false}})
	if err != nil {
		t.Fatal(err)
	}
	if op1.ID == "" || op1.Status != OpPending || op1.TS == 0 {
		t.Errorf("入队记录未补全: %+v", op1)
	}
	op2, err := AppendOp(p, Op{Kind: OpUnload, RegistryID: "TEST-codebuddy", Actor: "bob"})
	if err != nil {
		t.Fatal(err)
	}
	if op1.ID == op2.ID {
		t.Errorf("id 应唯一: %q == %q", op1.ID, op2.ID)
	}

	ops, err := ReadOps(p, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(ops) != 2 {
		t.Fatalf("读到 %d 条，期望 2", len(ops))
	}
	// 新的在前。
	if ops[0].ID != op2.ID || ops[1].ID != op1.ID {
		t.Errorf("顺序不对（应新在前）: %q, %q", ops[0].ID, ops[1].ID)
	}
	if ops[1].Actor != "alice" {
		t.Errorf("actor 丢了: %q", ops[1].Actor)
	}
}

func TestAppendOpValidation(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "q.jsonl")
	if _, err := AppendOp(p, Op{Kind: "bogus", RegistryID: "x"}); err == nil {
		t.Error("非法 kind 应报错")
	}
	if _, err := AppendOp(p, Op{Kind: OpLoad, RegistryID: ""}); err == nil {
		t.Error("缺 registryId 应报错")
	}
}

func TestReadOpsLimitsAndTolerant(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "q.jsonl")
	for i := 0; i < 5; i++ {
		if _, err := AppendOp(p, Op{Kind: OpLoad, RegistryID: "TEST-a"}); err != nil {
			t.Fatal(err)
		}
	}
	// 混入一行损坏数据，读取应跳过而不报错。
	f, _ := os.OpenFile(p, os.O_APPEND|os.O_WRONLY, 0o600)
	f.WriteString("{not json}\n")
	f.Close()

	ops, err := ReadOps(p, 3)
	if err != nil {
		t.Fatalf("损坏行不该让读取失败: %v", err)
	}
	if len(ops) != 3 {
		t.Errorf("n=3 应只返回 3 条，得到 %d", len(ops))
	}
}

func TestReadOpsMissingFile(t *testing.T) {
	ops, err := ReadOps(filepath.Join(t.TempDir(), "nope.jsonl"), 0)
	if err != nil {
		t.Fatalf("缺失文件应返回空而非错误: %v", err)
	}
	if len(ops) != 0 {
		t.Errorf("期望空，得到 %d", len(ops))
	}
}

func TestValidOpKind(t *testing.T) {
	for _, k := range []OpKind{OpCreate, OpLoad, OpUnload, OpPurge, OpResident} {
		if !ValidOpKind(k) {
			t.Errorf("%q 应合法", k)
		}
	}
	if ValidOpKind("nope") {
		t.Error("nope 应非法")
	}
}

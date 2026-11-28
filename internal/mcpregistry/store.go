package mcpregistry

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"sync"
)

// Store 是注册表的持久化接口。内存存储与文件存储都实现它；
// 注册表只依赖这个接口，不关心落盘方式。
type Store interface {
	// Load 返回全部记录；空存储返回空切片与 nil 错误。
	Load() ([]Record, error)
	// Save 原子替换全部记录。
	Save(records []Record) error
}

// MemoryStore 是进程内存储，主要用于测试与纯内存注册表。
type MemoryStore struct {
	mu      sync.RWMutex
	records []Record
}

// NewMemoryStore 创建一个空的内存存储。
func NewMemoryStore() *MemoryStore {
	return &MemoryStore{}
}

// Load 返回当前记录副本。
func (s *MemoryStore) Load() ([]Record, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]Record, 0, len(s.records))
	for _, rec := range s.records {
		out = append(out, cloneRecord(rec))
	}
	return out, nil
}

// Save 用给定记录替换内存内容（会先复制，调用方可继续修改原切片）。
func (s *MemoryStore) Save(records []Record) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.records = make([]Record, 0, len(records))
	for _, rec := range records {
		s.records = append(s.records, cloneRecord(rec))
	}
	return nil
}

// FileStore 把记录以 JSON 数组持久化到调用方指定的文件路径。
type FileStore struct {
	mu   sync.Mutex
	path string
}

// NewFileStore 创建指向 path 的文件存储；目录会在首次 Save 时创建。
func NewFileStore(path string) *FileStore {
	return &FileStore{path: path}
}

// Path 返回底层文件路径。
func (s *FileStore) Path() string { return s.path }

// Load 读取并解析 JSON 文件。文件不存在视为空存储；
// 文件存在但内容损坏则返回错误，不静默清空。
func (s *FileStore) Load() ([]Record, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	data, err := os.ReadFile(s.path)
	if err != nil {
		if os.IsNotExist(err) {
			return []Record{}, nil
		}
		return nil, fmt.Errorf("read %s: %w", s.path, err)
	}
	var records []Record
	if err := json.Unmarshal(data, &records); err != nil {
		return nil, fmt.Errorf("parse %s: %w", s.path, err)
	}
	for i, rec := range records {
		if !json.Valid(rec.InputSchema) {
			return nil, fmt.Errorf("%s: record %d (%q from %q) has invalid inputSchema", s.path, i, rec.ToolName, rec.ServerID)
		}
	}
	return records, nil
}

// Save 原子写入：先写同目录临时文件再 rename，避免半截文件。
// 输出顺序按 (serverId, toolName) 排序，保证文件内容可复现。
func (s *FileStore) Save(records []Record) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	sorted := make([]Record, len(records))
	for i, rec := range records {
		sorted[i] = cloneRecord(rec)
	}
	sort.Slice(sorted, func(i, j int) bool {
		if sorted[i].ServerID != sorted[j].ServerID {
			return sorted[i].ServerID < sorted[j].ServerID
		}
		return sorted[i].ToolName < sorted[j].ToolName
	})

	data, err := json.MarshalIndent(sorted, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal records: %w", err)
	}
	data = append(data, '\n')

	dir := filepath.Dir(s.path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("create dir %s: %w", dir, err)
	}
	tmp, err := os.CreateTemp(dir, ".mcpregistry-*.tmp")
	if err != nil {
		return fmt.Errorf("create temp file in %s: %w", dir, err)
	}
	tmpName := tmp.Name()
	defer func() {
		// rename 成功后 tmpName 已不存在，Remove 会返回 ENOENT，可忽略。
		_ = os.Remove(tmpName)
	}()
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return fmt.Errorf("write temp file: %w", err)
	}
	if err := tmp.Chmod(0o644); err != nil {
		tmp.Close()
		return fmt.Errorf("chmod temp file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp file: %w", err)
	}
	if err := os.Rename(tmpName, s.path); err != nil {
		return fmt.Errorf("rename temp file to %s: %w", s.path, err)
	}
	return nil
}

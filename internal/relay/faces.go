package relay

import ("net"; "sync/atomic")

type FaceBytes struct { In uint64 `json:"in"`; Out uint64 `json:"out"` }
type faceCounters struct { in, out atomic.Uint64 }
func (f *faceCounters) snapshot() (map[string]FaceBytes, uint64, uint64) {
 in, out := f.in.Load(), f.out.Load()
 if in == 0 && out == 0 { return nil, 0, 0 }
 return map[string]FaceBytes{"payload": {In: in, Out: out}}, in, out
}
type faceConn struct { net.Conn; f *faceCounters }
func newFaceConn(c net.Conn, f *faceCounters) net.Conn { if f == nil { return c }; return &faceConn{c, f} }
func (c *faceConn) Read(b []byte) (int, error) { n, err := c.Conn.Read(b); if n > 0 { c.f.in.Add(uint64(n)) }; return n, err }
func (c *faceConn) Write(b []byte) (int, error) { n, err := c.Conn.Write(b); if n > 0 { c.f.out.Add(uint64(n)) }; return n, err }

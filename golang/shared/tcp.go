//go:build nolibopusfile

package shared

import (
	"context"
	"errors"
	"net"
	"strconv"
	"sync"
	"time"
)

type Conn struct {
	conn   net.Conn
	mu     sync.Mutex
	closed bool
}

func DialTCP(ctx context.Context, host string, port int, timeout time.Duration) (*Conn, error) {
	dialer := net.Dialer{Timeout: timeout}
	raw, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort(host, strconv.Itoa(port)))
	if err != nil {
		return nil, err
	}
	return &Conn{conn: raw}, nil
}

func (c *Conn) Open() bool {
	if c == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return !c.closed
}

func (c *Conn) Send(raw []byte) error {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return errors.New("connection closed")
	}
	conn := c.conn
	c.mu.Unlock()
	_ = conn.SetWriteDeadline(time.Now().Add(ConnectTimeout))
	_, err := conn.Write(raw)
	return err
}

func (c *Conn) Read(buf []byte) (int, error) {
	return c.conn.Read(buf)
}

func (c *Conn) Close() error {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil
	}
	c.closed = true
	conn := c.conn
	c.mu.Unlock()
	return conn.Close()
}

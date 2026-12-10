//go:build nolibopusfile

package shared

import (
	"bytes"
	"io"
	"os/exec"
	"strings"
	"sync"
	"time"
)

type Command struct {
	Cmd        *exec.Cmd
	Stdout     io.ReadCloser
	Stderr     io.ReadCloser
	errCh      chan struct{}
	stderrText string
	once       sync.Once
	code       int
	waitErr    error
}

func Spawn(args []string) (*Command, error) {
	cmd := exec.Command(args[0], args[1:]...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	run := &Command{Cmd: cmd, Stdout: stdout, Stderr: stderr, errCh: make(chan struct{})}
	go func() {
		var buf bytes.Buffer
		_, _ = io.Copy(&buf, io.LimitReader(stderr, MaxMessageBytes))
		_, _ = io.Copy(io.Discard, stderr)
		run.stderrText = strings.TrimSpace(buf.String())
		close(run.errCh)
	}()
	return run, nil
}

func (c *Command) Wait() (int, string, error) {
	if c == nil || c.Cmd == nil {
		return 0, "", nil
	}
	c.once.Do(func() {
		<-c.errCh
		c.waitErr = c.Cmd.Wait()
		if c.Cmd.ProcessState != nil {
			c.code = c.Cmd.ProcessState.ExitCode()
		} else if c.waitErr != nil {
			c.code = 1
		}
	})
	return c.code, c.stderrText, c.waitErr
}

func (c *Command) Reap() error {
	if c == nil || c.Cmd == nil || c.Cmd.Process == nil {
		return nil
	}
	_ = c.Stdout.Close()
	done := make(chan struct{})
	go func() {
		_, _, _ = c.Wait()
		close(done)
	}()
	select {
	case <-done:
		return nil
	case <-time.After(100 * time.Millisecond):
	}
	_ = c.Cmd.Process.Kill()
	select {
	case <-done:
	case <-time.After(time.Second):
	}
	return nil
}

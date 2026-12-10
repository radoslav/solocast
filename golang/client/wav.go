//go:build nolibopusfile

package main

import (
	"errors"
	"fmt"
	"io"
	"strconv"
	"sync"
	"sync/atomic"

	"io.github.radoslav/solocast/shared"
)

type pcmSource struct {
	inner     *pcmReader
	realtime  bool
	queue     chan pcmItem
	dropped   atomic.Int64
	stopCh    chan struct{}
	stopOnce  sync.Once
	framePool *sync.Pool
}

type pcmItem struct {
	frame []byte
	err   error
}

type pcmReader struct {
	r          io.Reader
	onEOF      func() error
	extra      []byte
	out        []byte
	stopped    atomic.Bool
	cmd        *shared.Command
	frameMs    int
	frameBytes int
}

func openFileSource(path string) (*pcmSource, error) {
	return openPcmSource(fileArgs(path), "ffmpeg", false, shared.FrameMS)
}

func openMonitorSource(realtime bool, frameMs int) (*pcmSource, error) {
	if frameMs <= 0 {
		frameMs = shared.FrameMS
	}
	return openPcmSource(monitorArgs(frameMs), "parec", realtime, frameMs)
}

func openPcmSource(args []string, label string, realtime bool, frameMs int) (*pcmSource, error) {
	if frameMs <= 0 {
		frameMs = shared.FrameMS
	}
	cmd, err := shared.Spawn(args)
	if err != nil {
		return nil, err
	}
	reader := &pcmReader{
		r: cmd.Stdout, cmd: cmd,
		frameMs: frameMs, frameBytes: shared.FrameBytesFor(frameMs),
		onEOF: func() error {
			code, text, _ := cmd.Wait()
			if code != 0 {
				if text != "" {
					return errors.New(text)
				}
				return fmt.Errorf("%s exited %d", label, code)
			}
			return nil
		},
	}
	source := &pcmSource{inner: reader, realtime: realtime, stopCh: make(chan struct{})}
	if realtime {
		source.queue = make(chan pcmItem, shared.LiveQueueFrames(frameMs))
		source.framePool = &sync.Pool{}
		go source.pump()
	}
	return source, nil
}

func (s *pcmSource) SetFrameSize(frameMs int) {
	if s == nil || s.realtime || s.inner == nil || frameMs <= 0 {
		return
	}
	s.inner.frameMs = frameMs
	s.inner.frameBytes = shared.FrameBytesFor(frameMs)
}

func (s *pcmSource) FrameMS() int {
	if s == nil || s.inner == nil || s.inner.frameMs <= 0 {
		return shared.FrameMS
	}
	return s.inner.frameMs
}

func (s *pcmSource) Next() ([]byte, error) {
	if !s.realtime {
		return s.inner.Next()
	}
	item, ok := s.recv()
	if !ok {
		return nil, io.EOF
	}
	skipped := 0
	for {
		next, ok := s.tryRecv()
		if !ok {
			break
		}
		if item.err == nil && item.frame != nil {
			s.release(item.frame)
			skipped++
		}
		item = next
	}
	s.addDropped(skipped)
	return item.frame, item.err
}

func (s *pcmSource) recv() (pcmItem, bool) {
	select {
	case <-s.stopCh:
		return pcmItem{}, false
	case item := <-s.queue:
		return item, true
	}
}

func (s *pcmSource) tryRecv() (pcmItem, bool) {
	select {
	case <-s.stopCh:
		return pcmItem{}, false
	case item := <-s.queue:
		return item, true
	default:
		return pcmItem{}, false
	}
}

func (s *pcmSource) TakeDropped() int {
	return int(s.dropped.Swap(0))
}

func (s *pcmSource) addDropped(n int) {
	if n != 0 {
		s.dropped.Add(int64(n))
	}
}

func (s *pcmSource) Stop() {
	s.stopOnce.Do(func() { close(s.stopCh) })
	if s.inner != nil {
		s.inner.Stop()
	}
}

func (s *pcmSource) Close() error {
	s.Stop()
	if s.inner == nil || s.inner.cmd == nil {
		return nil
	}
	return s.inner.cmd.Reap()
}

func (s *pcmSource) pump() {
	frameBytes := s.inner.frameBytes
	if frameBytes <= 0 {
		frameBytes = shared.FrameBytes
	}
	for {
		buf := s.take(frameBytes)
		n, err := s.inner.readInto(buf)
		select {
		case <-s.stopCh:
			s.release(buf)
			return
		default:
		}
		frame, err := s.inner.ownedFrame(buf, n, err)
		if frame == nil {
			s.release(buf)
		}
		if err != nil || frame == nil {
			select {
			case s.queue <- pcmItem{frame: frame, err: err}:
			case <-s.stopCh:
				s.release(frame)
			}
			return
		}
		select {
		case s.queue <- pcmItem{frame: frame}:
		case <-s.stopCh:
			s.release(frame)
			return
		default:
			s.addDropped(1)
			select {
			case old := <-s.queue:
				s.release(old.frame)
				s.addDropped(1)
			default:
			}
			select {
			case s.queue <- pcmItem{frame: frame}:
			case <-s.stopCh:
				s.release(frame)
				return
			}
		}
	}
}

func (s *pcmSource) take(n int) []byte {
	if s.framePool != nil {
		if v := s.framePool.Get(); v != nil {
			buf := v.([]byte)
			if cap(buf) >= n {
				return buf[:n]
			}
		}
	}
	return make([]byte, n)
}

func (s *pcmSource) release(frame []byte) {
	if s == nil || s.framePool == nil || frame == nil {
		return
	}
	s.framePool.Put(frame[:0])
}

func (rd *pcmReader) Stop() {
	rd.stopped.Store(true)
	if rd.cmd != nil && rd.cmd.Cmd != nil && rd.cmd.Cmd.Process != nil {
		_ = rd.cmd.Cmd.Process.Kill()
	}
}

func (rd *pcmReader) Next() ([]byte, error) {
	if rd.stopped.Load() {
		return nil, io.EOF
	}
	frameBytes := rd.frameBytes
	if frameBytes <= 0 {
		frameBytes = shared.FrameBytes
	}
	if cap(rd.out) < frameBytes {
		rd.out = make([]byte, frameBytes)
	}
	out := rd.out[:frameBytes]
	n, err := rd.readInto(out)
	frame, err := rd.ownedFrame(out, n, err)
	if err != nil || frame == nil {
		return nil, err
	}
	if len(frame) == frameBytes {
		return frame, nil
	}
	tail := make([]byte, len(frame))
	copy(tail, frame)
	return tail, nil
}

func (rd *pcmReader) readInto(dst []byte) (int, error) {
	if rd.stopped.Load() {
		return 0, io.EOF
	}
	filled := copy(dst, rd.extra)
	rd.extra = rd.extra[filled:]
	for filled < len(dst) {
		if rd.stopped.Load() {
			return 0, io.EOF
		}
		n, err := rd.r.Read(dst[filled:])
		filled += n
		if err != nil {
			if rd.stopped.Load() {
				return 0, io.EOF
			}
			return filled, err
		}
		if n == 0 {
			return filled, io.ErrNoProgress
		}
	}
	return filled, nil
}

func (rd *pcmReader) ownedFrame(buf []byte, n int, err error) ([]byte, error) {
	if rd.stopped.Load() {
		return nil, io.EOF
	}
	if err == nil {
		if n != len(buf) {
			return nil, io.ErrUnexpectedEOF
		}
		return buf, nil
	}
	if !errors.Is(err, io.EOF) {
		return nil, err
	}
	if n == 0 {
		if rd.onEOF != nil {
			if e := rd.onEOF(); e != nil {
				return nil, e
			}
		}
		return nil, io.EOF
	}
	if n%shared.BytesPerSampleFrame != 0 {
		return nil, fmt.Errorf("PCM byte length must be a multiple of 4 (s16le stereo)")
	}
	return buf[:n], nil
}

func monitorArgs(frameMs int) []string {
	if frameMs <= 0 {
		frameMs = shared.FrameMS
	}
	return []string{
		"parec", "--raw", "--format=s16le", "--rate=48000", "--channels=2",
		"--latency-msec=" + strconv.Itoa(frameMs), "--device=@DEFAULT_MONITOR@",
	}
}

func fileArgs(path string) []string {
	return []string{
		"ffmpeg", "-hide_banner", "-loglevel", "error", "-i", path, "-vn",
		"-af", "aresample=48000:resampler=swr:filter_size=64:phase_shift=10:cutoff=0.97",
		"-f", "s16le", "-acodec", "pcm_s16le", "-ar", "48000", "-ac", "2", "pipe:1",
	}
}

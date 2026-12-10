//go:build nolibopusfile

package shared

import (
	"context"
	"fmt"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
)

type DataChannelWriter struct {
	channel    *webrtc.DataChannel
	high       int
	low        int
	congestion time.Duration
	live       bool
	mu         sync.Mutex
	aborted    bool
	endSent    bool
	lowNotify  chan struct{}
	closed     chan struct{}
	closeOnce  sync.Once
}

func NewDataChannelWriter(channel *webrtc.DataChannel, live bool) *DataChannelWriter {
	writer := &DataChannelWriter{
		channel:    channel,
		high:       FlacHighWatermark,
		low:        FlacLowWatermark,
		congestion: FlacLiveCongestion,
		live:       live,
		lowNotify:  make(chan struct{}, 1),
		closed:     make(chan struct{}),
	}
	channel.SetBufferedAmountLowThreshold(uint64(writer.low))
	channel.OnBufferedAmountLow(func() {
		select {
		case writer.lowNotify <- struct{}{}:
		default:
		}
	})
	channel.OnClose(func() {
		writer.closeOnce.Do(func() { close(writer.closed) })
	})
	return writer
}

func (w *DataChannelWriter) EndSent() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.endSent
}

func (w *DataChannelWriter) Abort() {
	w.mu.Lock()
	w.aborted = true
	w.mu.Unlock()
	select {
	case w.lowNotify <- struct{}{}:
	default:
	}
}

func (w *DataChannelWriter) Send(ctx context.Context, frame FlacFrame) error {
	raw, err := EncodeFlacFrame(frame)
	if err != nil {
		return err
	}
	w.mu.Lock()
	aborted := w.aborted
	w.mu.Unlock()
	if aborted {
		return fmt.Errorf("DataChannel writer aborted")
	}
	if w.channel.ReadyState() != webrtc.DataChannelStateOpen {
		return fmt.Errorf("DataChannel %s", w.channel.ReadyState())
	}
	if int(w.channel.BufferedAmount()) > w.high {
		if err := w.waitForAmount(ctx, w.low, w.congestionTimeout(), false); err != nil {
			return err
		}
	}
	if err := w.channel.Send(raw); err != nil {
		if IsClosedUDPRefused(err) {
			return fmt.Errorf("DataChannel closed")
		}
		return err
	}
	if frame.Type == "end" {
		w.mu.Lock()
		w.endSent = true
		w.mu.Unlock()
	}
	return nil
}

func (w *DataChannelWriter) Finish(ctx context.Context, endSampleIndex uint64) error {
	if err := w.Send(ctx, FlacFrame{Type: "end", SampleIndex: endSampleIndex}); err != nil {
		return err
	}
	return w.waitForAmount(ctx, 0, FinishTimeout, true)
}

func (w *DataChannelWriter) congestionTimeout() time.Duration {
	if w.live {
		return w.congestion
	}
	return -1
}

func (w *DataChannelWriter) waitForAmount(ctx context.Context, target int, timeout time.Duration, allowCloseAfterEnd bool) error {
	w.mu.Lock()
	if w.aborted {
		w.mu.Unlock()
		return fmt.Errorf("DataChannel writer aborted")
	}
	endSent := w.endSent
	w.mu.Unlock()
	state := w.channel.ReadyState()
	if state == webrtc.DataChannelStateClosed || state == webrtc.DataChannelStateClosing {
		if allowCloseAfterEnd && endSent {
			return nil
		}
		return fmt.Errorf("DataChannel %s", state)
	}
	if int(w.channel.BufferedAmount()) <= target {
		return nil
	}
	w.channel.SetBufferedAmountLowThreshold(uint64(target))
	defer w.channel.SetBufferedAmountLowThreshold(uint64(w.low))
	var timer *time.Timer
	var timeoutCh <-chan time.Time
	if timeout >= 0 {
		timer = time.NewTimer(timeout)
		defer timer.Stop()
		timeoutCh = timer.C
	}
	tick := time.NewTicker(50 * time.Millisecond)
	defer tick.Stop()
	for int(w.channel.BufferedAmount()) > target {
		state := w.channel.ReadyState()
		if state == webrtc.DataChannelStateClosed || state == webrtc.DataChannelStateClosing {
			w.mu.Lock()
			endSent = w.endSent
			aborted := w.aborted
			w.mu.Unlock()
			if allowCloseAfterEnd && endSent && !aborted {
				return nil
			}
			return fmt.Errorf("DataChannel closed")
		}
		select {
		case <-w.lowNotify:
		case <-w.closed:
			continue
		case <-tick.C:
		case <-timeoutCh:
			if target == 0 {
				return fmt.Errorf("DataChannel drain timeout")
			}
			return fmt.Errorf("DataChannel congestion")
		case <-ctx.Done():
			return ctx.Err()
		}
		w.mu.Lock()
		aborted := w.aborted
		w.mu.Unlock()
		if aborted {
			return fmt.Errorf("DataChannel writer aborted")
		}
	}
	return nil
}

func WaitDataChannelOpen(ctx context.Context, channel *webrtc.DataChannel, timeout time.Duration) error {
	if channel.ReadyState() == webrtc.DataChannelStateOpen {
		return nil
	}
	if channel.ReadyState() == webrtc.DataChannelStateClosed || channel.ReadyState() == webrtc.DataChannelStateClosing {
		return fmt.Errorf("DataChannel %s", channel.ReadyState())
	}
	open := make(chan struct{})
	var once sync.Once
	channel.OnOpen(func() { once.Do(func() { close(open) }) })
	if channel.ReadyState() == webrtc.DataChannelStateOpen {
		return nil
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	for {
		if channel.ReadyState() == webrtc.DataChannelStateClosed || channel.ReadyState() == webrtc.DataChannelStateClosing {
			return fmt.Errorf("DataChannel closed")
		}
		select {
		case <-open:
			return nil
		case <-ticker.C:
		case <-timer.C:
			return fmt.Errorf("DataChannel open timeout")
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

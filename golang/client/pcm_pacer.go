//go:build nolibopusfile

package main

import (
	"context"
	"time"
)

type clock func() time.Time

func runPcmSendLoop(ctx context.Context, source *pcmSource, media ClientMedia, active func() bool, onFrame func()) error {
	return runPcmSendLoopClock(ctx, source, media, active, onFrame, time.Now, newPacerPause())
}

func runPcmSendLoopClock(ctx context.Context, source *pcmSource, media ClientMedia, active func() bool, onFrame func(), now clock, pause func(context.Context, time.Duration) error) error {
	realtime := source.realtime
	frameMs := time.Duration(source.FrameMS()) * time.Millisecond
	started := now()
	sentIndex := 0
	for active() {
		if err := ctx.Err(); err != nil {
			return err
		}
		if realtime {
			delay := started.Add(time.Duration(sentIndex) * frameMs).Sub(now())
			if delay < -200*time.Millisecond {
				started = now().Add(-time.Duration(sentIndex) * frameMs)
				delay = 0
			}
			if sentIndex > 0 || delay > 0 {
				if err := pause(ctx, max(0, delay)); err != nil {
					return err
				}
			}
			if !active() || ctx.Err() != nil {
				return ctx.Err()
			}
		}
		frame, err := source.Next()
		if err != nil {
			return err
		}
		if frame == nil || !active() {
			source.release(frame)
			return ctx.Err()
		}
		dropped := 0
		if realtime {
			dropped = source.TakeDropped()
		}
		if dropped > 0 {
			media.SkipDroppedFrames(dropped)
		}
		if !realtime {
			delay := started.Add(time.Duration(sentIndex) * frameMs).Sub(now())
			if delay < -200*time.Millisecond {
				started = now().Add(-time.Duration(sentIndex) * frameMs)
				delay = 0
			}
			if delay > 0 {
				if err := pause(ctx, delay); err != nil {
					source.release(frame)
					return err
				}
			}
		}
		if !active() || ctx.Err() != nil {
			source.release(frame)
			return ctx.Err()
		}
		if err := media.SendPCM(ctx, frame); err != nil {
			source.release(frame)
			return err
		}
		source.release(frame)
		onFrame()
		sentIndex++
	}
	return ctx.Err()
}

func newPacerPause() func(context.Context, time.Duration) error {
	timer := time.NewTimer(0)
	if !timer.Stop() {
		<-timer.C
	}
	return func(ctx context.Context, delay time.Duration) error {
		if delay <= 0 {
			return ctx.Err()
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		timer.Reset(delay)
		select {
		case <-timer.C:
			return nil
		case <-ctx.Done():
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			return ctx.Err()
		}
	}
}

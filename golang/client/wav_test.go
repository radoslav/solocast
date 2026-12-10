//go:build nolibopusfile

package main

import (
	"bytes"
	"errors"
	"io"
	"os/exec"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"io.github.radoslav/solocast/shared"
)

func volPtr(n int) *int { return &n }

func TestParseArgs(t *testing.T) {
	clearEnv := func(t *testing.T) {
		t.Setenv("NS_HOST", "")
		t.Setenv("NS_PORT", "")
		t.Setenv("NS_FILE", "")
		t.Setenv("NS_CODEC", "")
		t.Setenv("NS_AUTH_TOKEN", "")
	}
	cases := []struct {
		name    string
		args    []string
		env     map[string]string
		host    string
		port    int
		file    string
		codec   shared.CodecName
		token   string
		volume  *int
		wantErr bool
	}{
		{name: "defaults", host: "127.0.0.1", port: 47000, codec: shared.CodecOpus},
		{name: "positional host", args: []string{"192.0.2.1"}, host: "192.0.2.1", port: 47000, codec: shared.CodecOpus},
		{name: "host flag wins", args: []string{"--host", "192.0.2.2", "192.0.2.1"}, host: "192.0.2.2", port: 47000, codec: shared.CodecOpus},
		{name: "env", env: map[string]string{"NS_HOST": "192.0.2.3", "NS_PORT": "47001", "NS_FILE": "env.wav"}, host: "192.0.2.3", port: 47001, file: "env.wav", codec: shared.CodecOpus},
		{name: "port flag wins", args: []string{"--port", "47002"}, env: map[string]string{"NS_PORT": "47001"}, host: "127.0.0.1", port: 47002, codec: shared.CodecOpus},
		{name: "file short", args: []string{"-f", "a.wav"}, host: "127.0.0.1", port: 47000, file: "a.wav", codec: shared.CodecOpus},
		{name: "file long", args: []string{"--file", "b.wav"}, host: "127.0.0.1", port: 47000, file: "b.wav", codec: shared.CodecOpus},
		{name: "volume zero", args: []string{"--volume", "0"}, host: "127.0.0.1", port: 47000, codec: shared.CodecOpus, volume: volPtr(0)},
		{name: "volume max", args: []string{"--volume", "150"}, host: "127.0.0.1", port: 47000, codec: shared.CodecOpus, volume: volPtr(150)},
		{name: "codec flac", args: []string{"--codec", "flac"}, host: "127.0.0.1", port: 47000, codec: shared.CodecFLAC},
		{name: "volume too high", args: []string{"--volume", "151"}, wantErr: true},
		{name: "volume text", args: []string{"--volume", "x"}, wantErr: true},
		{name: "port zero", args: []string{"--port", "0"}, wantErr: true},
		{name: "port too high", args: []string{"--port", "65536"}, wantErr: true},
		{name: "port text", args: []string{"--port", "x"}, wantErr: true},
		{name: "two positional", args: []string{"a", "b"}, wantErr: true},
		{name: "bad codec", args: []string{"--codec", "mp3"}, wantErr: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			clearEnv(t)
			for key, value := range tc.env {
				t.Setenv(key, value)
			}
			got, err := parseArgs(tc.args)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("accepted: %+v", got)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if got.host != tc.host || got.port != tc.port || got.file != tc.file || got.codec != tc.codec {
				t.Fatalf("%+v", got)
			}
			if tc.token != "" && got.authToken != tc.token {
				t.Fatalf("token mismatch")
			}
			if tc.volume == nil {
				if got.volume != nil {
					t.Fatalf("volume %d", *got.volume)
				}
			} else if got.volume == nil || *got.volume != *tc.volume {
				t.Fatalf("%+v", got.volume)
			}
		})
	}
}

func TestReapKillsBlockedWriter(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh missing")
	}
	cmd, err := shared.Spawn([]string{"sh", "-c", `trap "" TERM PIPE; while true; do printf x || true; done`})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if cmd.Cmd.Process != nil {
			_ = cmd.Cmd.Process.Kill()
		}
	})
	time.Sleep(50 * time.Millisecond)
	done := make(chan struct{})
	go func() {
		_ = cmd.Reap()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("reap hung")
	}
}

func TestShortTailAndPartialFrame(t *testing.T) {
	full := bytes.Repeat([]byte{9}, shared.FrameBytes)
	tail := []byte{1, 2, 3, 4, 5, 6, 7, 8}
	rd := &pcmReader{r: bytes.NewReader(append(full, tail...))}
	frame, err := rd.Next()
	if err != nil || len(frame) != shared.FrameBytes {
		t.Fatalf("full %d %v", len(frame), err)
	}
	frame, err = rd.Next()
	if err != nil || !bytes.Equal(frame, tail) {
		t.Fatalf("tail %v %v", frame, err)
	}
	_, err = rd.Next()
	if !errors.Is(err, io.EOF) {
		t.Fatal(err)
	}
	bad := &pcmReader{r: bytes.NewReader([]byte{1, 2, 3})}
	if _, err := bad.Next(); err == nil {
		t.Fatal("accepted partial frame")
	}
}

func TestSourceExitError(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh missing")
	}
	source, err := openPcmSource([]string{"sh", "-c", "echo boom >&2; exit 3"}, "sh", false, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = source.Close() })
	_, err = source.Next()
	if err == nil || !strings.Contains(err.Error(), "boom") {
		t.Fatalf("%v", err)
	}
}

func TestVolumeApplyPending(t *testing.T) {
	apply := &volumeApply{}
	ack := 3
	apply.Push(12, 4, &ack)
	var gotLevel, gotRevision int
	var gotAck *int
	apply.Bind(func(level, revision int, ack *int) {
		gotLevel = level
		gotRevision = revision
		gotAck = ack
	})
	if gotLevel != 12 || gotRevision != 4 || gotAck == nil || *gotAck != 3 {
		t.Fatalf("level %d revision %d ack %v", gotLevel, gotRevision, gotAck)
	}
	apply.Push(40, 5, nil)
	if gotLevel != 40 || gotRevision != 5 || gotAck != nil {
		t.Fatalf("level %d revision %d ack %v", gotLevel, gotRevision, gotAck)
	}
}

func TestLiveSourceResyncsToNewest(t *testing.T) {
	source := &pcmSource{realtime: true, queue: make(chan pcmItem, 4), stopCh: make(chan struct{})}
	for i := byte(0); i < 4; i++ {
		source.queue <- pcmItem{frame: []byte{i}}
	}
	frame, err := source.Next()
	if err != nil || len(frame) != 1 || frame[0] != 3 {
		t.Fatalf("%v %v", frame, err)
	}
	if source.TakeDropped() != 3 {
		t.Fatalf("dropped %d", source.TakeDropped())
	}
}

func TestLiveSourceKeepsSingleFrame(t *testing.T) {
	source := &pcmSource{realtime: true, queue: make(chan pcmItem, 4), stopCh: make(chan struct{})}
	source.queue <- pcmItem{frame: []byte{7}}
	frame, err := source.Next()
	if err != nil || len(frame) != 1 || frame[0] != 7 {
		t.Fatalf("%v %v", frame, err)
	}
	if source.TakeDropped() != 0 {
		t.Fatalf("dropped %d", source.TakeDropped())
	}
}

func TestDroppedConcurrent(t *testing.T) {
	source := &pcmSource{}
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for n := 0; n < 100; n++ {
				source.addDropped(1)
			}
		}()
	}
	wg.Wait()
	if source.TakeDropped() != 800 {
		t.Fatalf("%d", source.TakeDropped())
	}
}

func TestSourceArgs(t *testing.T) {
	if !reflect.DeepEqual(monitorArgs(20), []string{
		"parec", "--raw", "--format=s16le", "--rate=48000", "--channels=2",
		"--latency-msec=20", "--device=@DEFAULT_MONITOR@",
	}) {
		t.Fatal(monitorArgs(20))
	}
	if monitorArgs(10)[5] != "--latency-msec=10" || monitorArgs(5)[5] != "--latency-msec=5" {
		t.Fatalf("%v %v", monitorArgs(10), monitorArgs(5))
	}
	if shared.LiveQueueFrames(20) != 10 || shared.LiveQueueFrames(10) != 20 || shared.LiveQueueFrames(5) != 40 {
		t.Fatalf("%d %d %d", shared.LiveQueueFrames(20), shared.LiveQueueFrames(10), shared.LiveQueueFrames(5))
	}
	file := fileArgs("music.mp3")
	if file[0] != "ffmpeg" || file[len(file)-1] != "pipe:1" {
		t.Fatal(file)
	}
}

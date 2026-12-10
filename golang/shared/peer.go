//go:build nolibopusfile

package shared

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/interceptor"
	pionnack "github.com/pion/interceptor/pkg/nack"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

type Peer struct {
	pc           *webrtc.PeerConnection
	track        *webrtc.TrackLocalStaticRTP
	channel      *webrtc.DataChannel
	writer       *DataChannelWriter
	live         bool
	mu           sync.Mutex
	offer        string
	offerErr     error
	gathered     chan struct{}
	gatherOnce   sync.Once
	connCh       chan struct{}
	failCh       chan struct{}
	connOnce     sync.Once
	failOnce     sync.Once
	failText     string
	closed       bool
	clock        rtpClock
	lastSeq      int
	lastTS       int
	hasLastRTP   bool
	sendMu       sync.Mutex
	packet       rtp.Packet
	payload      []byte
	stop         func()
	frameSamples uint32
	opusProfile  string
}

type rtpClock struct {
	seq   uint16
	ts    uint32
	ssrc  uint32
	pt    uint8
	first bool
	ready bool
}

func NewAudioPeer(profile string) (*Peer, error) {
	parsed, ok := LookupLatencyProfile(profile)
	if !ok {
		return nil, fmt.Errorf("unknown Opus profile: %s", profile)
	}
	fmtp, err := OpusFmtpForProfile(parsed.Name)
	if err != nil {
		return nil, err
	}
	pc, err := newPeerConnection(true, fmtp, parsed.FrameMs != 5)
	if err != nil {
		return nil, err
	}
	track, err := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{
		MimeType:    webrtc.MimeTypeOpus,
		ClockRate:   SampleRate,
		Channels:    FrameChannels,
		SDPFmtpLine: fmtp,
	}, "audio", "solocast")
	if err != nil {
		_ = pc.Close()
		return nil, err
	}
	if _, err := pc.AddTransceiverFromTrack(track, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionSendonly}); err != nil {
		_ = pc.Close()
		return nil, err
	}
	peer := newPeer(pc)
	peer.track = track
	peer.opusProfile = parsed.Name
	peer.frameSamples = uint32(parsed.FrameSamples)
	return peer, nil
}

func NewDataPeer(live bool) (*Peer, *webrtc.DataChannel, error) {
	pc, err := newPeerConnection(false, "", false)
	if err != nil {
		return nil, nil, err
	}
	ordered := true
	protocol := FlacChannelProtocol
	channel, err := pc.CreateDataChannel(FlacChannelLabel, &webrtc.DataChannelInit{Ordered: &ordered, Protocol: &protocol})
	if err != nil {
		_ = pc.Close()
		return nil, nil, err
	}
	peer := newPeer(pc)
	peer.channel = channel
	peer.live = live
	peer.writer = NewDataChannelWriter(channel, live)
	return peer, channel, nil
}

func newPeer(pc *webrtc.PeerConnection) *Peer {
	peer := &Peer{
		pc:       pc,
		gathered: make(chan struct{}),
		connCh:   make(chan struct{}),
		failCh:   make(chan struct{}),
	}
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		switch state {
		case webrtc.PeerConnectionStateConnected:
			peer.markConnected()
		case webrtc.PeerConnectionStateFailed, webrtc.PeerConnectionStateClosed:
			peer.markFailed(state.String())
		}
	})
	pc.OnICEConnectionStateChange(func(state webrtc.ICEConnectionState) {
		switch state {
		case webrtc.ICEConnectionStateConnected, webrtc.ICEConnectionStateCompleted:
			peer.markConnected()
		case webrtc.ICEConnectionStateFailed, webrtc.ICEConnectionStateClosed:
			peer.markFailed(state.String())
		}
	})
	return peer
}

func newPeerConnection(audio bool, fmtp string, nack bool) (*webrtc.PeerConnection, error) {
	var se webrtc.SettingEngine
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4, webrtc.NetworkTypeUDP6})
	se.SetICEMulticastDNSMode(ice.MulticastDNSModeQueryOnly)
	se.SetIncludeLoopbackCandidate(true)
	media := &webrtc.MediaEngine{}
	if audio {
		feedback := []webrtc.RTCPFeedback{}
		if nack {
			feedback = []webrtc.RTCPFeedback{{Type: "nack"}}
		}
		if err := media.RegisterCodec(webrtc.RTPCodecParameters{
			RTPCodecCapability: webrtc.RTPCodecCapability{
				MimeType:     webrtc.MimeTypeOpus,
				ClockRate:    SampleRate,
				Channels:     FrameChannels,
				SDPFmtpLine:  fmtp,
				RTCPFeedback: feedback,
			},
			PayloadType: 111,
		}, webrtc.RTPCodecTypeAudio); err != nil {
			return nil, err
		}
	}
	registry := &interceptor.Registry{}
	if err := webrtc.ConfigureRTCPReports(registry); err != nil {
		return nil, err
	}
	if nack {
		responder, err := pionnack.NewResponderInterceptor()
		if err != nil {
			return nil, err
		}
		registry.Add(responder)
	}
	api := webrtc.NewAPI(webrtc.WithMediaEngine(media), webrtc.WithInterceptorRegistry(registry), webrtc.WithSettingEngine(se))
	return api.NewPeerConnection(webrtc.Configuration{})
}

func (p *Peer) SetStop(stop func()) {
	p.stop = stop
}

func (p *Peer) Writer() *DataChannelWriter {
	return p.writer
}

func (p *Peer) GatherOffer(ctx context.Context) (string, error) {
	p.gatherOnce.Do(func() { go p.gather() })
	select {
	case <-p.gathered:
		p.mu.Lock()
		defer p.mu.Unlock()
		return p.offer, p.offerErr
	case <-ctx.Done():
		return "", ctx.Err()
	}
}

func (p *Peer) gather() {
	defer close(p.gathered)
	offer, err := p.pc.CreateOffer(nil)
	if err != nil {
		p.failOffer(err)
		return
	}
	gatherDone := webrtc.GatheringCompletePromise(p.pc)
	if err := p.pc.SetLocalDescription(offer); err != nil {
		p.failOffer(err)
		return
	}
	<-gatherDone
	local := p.pc.LocalDescription()
	if local == nil || local.SDP == "" {
		p.failOffer(errors.New("missing local offer"))
		return
	}
	sdp := local.SDP
	if p.opusProfile != "" {
		fmtp, err := OpusFmtpForProfile(p.opusProfile)
		if err != nil {
			p.failOffer(err)
			return
		}
		profile, _ := LookupLatencyProfile(p.opusProfile)
		sdp = ApplyOpusSDP(sdp, fmtp, profile.FrameMs, profile.FrameMs != 5)
	}
	p.mu.Lock()
	p.offer = sdp
	p.mu.Unlock()
}

func (p *Peer) failOffer(err error) {
	p.mu.Lock()
	p.offerErr = err
	p.mu.Unlock()
}

func (p *Peer) SetAnswer(ctx context.Context, sdp string) error {
	return p.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: sdp})
}

func (p *Peer) WaitConnected(ctx context.Context) error {
	deadline := time.Now().Add(ConnectTimeout)
	timer := time.NewTimer(ConnectTimeout)
	defer timer.Stop()
	if !p.isConnected() {
		select {
		case <-p.connCh:
		case <-p.failCh:
			return errors.New(p.failText)
		case <-timer.C:
			return errors.New("connect timeout")
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	if p.channel == nil {
		return nil
	}
	remain := time.Until(deadline)
	if remain <= 0 {
		return errors.New("connect timeout")
	}
	return WaitDataChannelOpen(ctx, p.channel, remain)
}

func (p *Peer) isConnected() bool {
	select {
	case <-p.connCh:
		return true
	default:
		return false
	}
}

func (p *Peer) markConnected() {
	p.connOnce.Do(func() { close(p.connCh) })
}

func (p *Peer) markFailed(text string) {
	p.mu.Lock()
	if p.failText == "" {
		p.failText = text
	}
	p.mu.Unlock()
	p.failOnce.Do(func() { close(p.failCh) })
}

func (p *Peer) StopSending() {
	if p.stop != nil {
		p.stop()
	}
}

func (p *Peer) WriteOpus(payload []byte) error {
	p.sendMu.Lock()
	defer p.sendMu.Unlock()

	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil
	}
	if !p.clock.ready {
		var raw [6]byte
		_, _ = rand.Read(raw[:])
		p.clock = rtpClock{
			seq:   binary.BigEndian.Uint16(raw[:2]),
			ts:    binary.BigEndian.Uint32(raw[2:]),
			pt:    111,
			first: true,
			ready: true,
		}
	}
	if cap(p.payload) < len(payload) {
		p.payload = make([]byte, len(payload))
	}
	p.payload = p.payload[:len(payload)]
	copy(p.payload, payload)
	p.packet = rtp.Packet{
		Header: rtp.Header{
			Version:        2,
			PayloadType:    p.clock.pt,
			SequenceNumber: p.clock.seq,
			Timestamp:      p.clock.ts,
			Marker:         p.clock.first,
		},
		Payload: p.payload,
	}
	seq := int(p.clock.seq)
	ts := int(p.clock.ts)
	ticks := p.frameSamples
	if ticks == 0 {
		ticks = FrameSamples
	}
	p.clock.seq++
	p.clock.ts += ticks
	p.clock.first = false
	track := p.track
	p.mu.Unlock()
	if err := track.WriteRTP(&p.packet); err != nil {
		p.mu.Lock()
		closed := p.closed
		p.mu.Unlock()
		if closed || IsClosedUDPRefused(err) {
			return nil
		}
		return err
	}
	p.mu.Lock()
	if !p.closed {
		p.lastSeq = seq
		p.lastTS = ts
		p.hasLastRTP = true
	}
	p.mu.Unlock()
	return nil
}

func (p *Peer) SkipTimestamp(ticks uint32) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.clock.ready {
		return
	}
	p.clock.ts += ticks
}

func (p *Peer) LastRTP() (int, int, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.hasLastRTP {
		return 0, 0, false
	}
	return p.lastSeq, p.lastTS, true
}

func (p *Peer) Close() error {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil
	}
	p.closed = true
	writer := p.writer
	p.mu.Unlock()
	if writer != nil {
		writer.Abort()
	}
	return p.pc.Close()
}

func (p *Peer) SendFlac(ctx context.Context, frame FlacFrame) error {
	if p.writer == nil {
		return fmt.Errorf("missing FLAC writer")
	}
	return p.writer.Send(ctx, frame)
}

func (p *Peer) FinishFlac(ctx context.Context, sampleIndex uint64) error {
	if p.writer == nil {
		return fmt.Errorf("missing FLAC writer")
	}
	return p.writer.Finish(ctx, sampleIndex)
}

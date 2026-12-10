//go:build nolibopusfile

package shared

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"
)

type memSender struct {
	mu  sync.Mutex
	raw [][]byte
}

func (s *memSender) Open() bool { return true }

func (s *memSender) Send(raw []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.raw = append(s.raw, append([]byte(nil), raw...))
	return nil
}

func (s *memSender) len() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.raw)
}

func (s *memSender) at(i int) []byte {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]byte(nil), s.raw[i]...)
}

type memPeer struct {
	offer string
}

func (p *memPeer) GatherOffer(context.Context) (string, error) { return p.offer, nil }
func (p *memPeer) SetAnswer(context.Context, string) error     { return nil }
func (p *memPeer) WaitConnected(context.Context) error         { return nil }
func (p *memPeer) StopSending()                                {}
func (p *memPeer) Close() error                                { return nil }

func testOffer() string {
	return "v=0\r\n" +
		"o=- 0 0 IN IP4 127.0.0.1\r\n" +
		"s=-\r\n" +
		"t=0 0\r\n" +
		"a=fingerprint:sha-256 AA:BB\r\n" +
		"a=ice-ufrag:ufrag\r\n" +
		"a=ice-pwd:passwordpassword\r\n" +
		"m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" +
		"a=rtpmap:111 opus/48000/2\r\n" +
		"a=fmtp:111 minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1\r\n" +
		"a=ptime:20\r\n" +
		"a=rtcp-fb:111 nack\r\n" +
		"a=sendonly\r\n" +
		"a=rtcp-mux\r\n" +
		"a=candidate:1 1 udp 2130706431 127.0.0.1 9 typ host\r\n"
}

func testAnswer() string {
	return "v=0\r\n" +
		"o=- 0 0 IN IP4 127.0.0.1\r\n" +
		"s=-\r\n" +
		"t=0 0\r\n" +
		"a=fingerprint:sha-256 AA:BB\r\n" +
		"a=ice-ufrag:ufrag\r\n" +
		"a=ice-pwd:passwordpassword\r\n" +
		"m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" +
		"a=rtpmap:111 opus/48000/2\r\n" +
		"a=fmtp:111 useinbandfec=1\r\n" +
		"a=ptime:20\r\n" +
		"a=rtcp-fb:111 nack\r\n" +
		"a=recvonly\r\n" +
		"a=rtcp-mux\r\n" +
		"a=candidate:1 1 udp 2130706431 127.0.0.1 9 typ host\r\n"
}

func TestSessionInitialVolumeUsesFirstSequence(t *testing.T) {
	sender := &memSender{}
	level := 40
	session := NewCastSession(&memPeer{offer: testOffer()}, sender, CodecFLAC, &level, "")
	errCh := make(chan error, 1)
	go func() { errCh <- session.Start(context.Background()) }()
	waitSent(t, sender, 1)
	raw := sender.at(0)
	message, ok, err := ParseServerMessage(string(raw[:len(raw)-1]))
	if err != nil || !ok || message.Type != "volume" || message.Level == nil || *message.Level != 40 || message.Seq == nil || *message.Seq != 1 || message.Revision != nil {
		t.Fatalf("%+v %v %v", message, ok, err)
	}
	session.Abort()
	if err := <-errCh; err == nil {
		t.Fatal("start succeeded after abort")
	}
}

func TestSessionRequiresActiveAndFinished(t *testing.T) {
	sender := &memSender{}
	session := NewCastSession(&memPeer{offer: testOffer()}, sender, CodecOpus, nil, "20-280")
	session.SetTimeouts(50*time.Millisecond, 50*time.Millisecond, 50*time.Millisecond, time.Millisecond)
	ctx := context.Background()
	errCh := make(chan error, 1)
	go func() { errCh <- session.Start(ctx) }()
	waitSent(t, sender, 1)
	raw := sender.at(0)
	offer, ok, err := ParseServerMessage(string(raw[:len(raw)-1]))
	if err != nil || !ok || offer.Type != "offer" || offer.SessionID == "" || offer.Codec != CodecOpus {
		t.Fatalf("%+v %v", offer, err)
	}
	session.OnMessage(Message{V: 1, Type: "answer", SessionID: offer.SessionID, OfferID: offer.OfferID, Codec: CodecOpus, Profile: "20-280", SDP: testAnswer()})
	select {
	case err := <-errCh:
		if err == nil || err.Error() != "active timeout" {
			t.Fatalf("start without active: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("start hung")
	}
	if session.State() == StateCasting {
		t.Fatal("casting without active")
	}
}

func TestAnswerProfileMustMatch(t *testing.T) {
	sender := &memSender{}
	session := NewCastSession(&memPeer{offer: testOffer()}, sender, CodecOpus, nil, "20-280")
	session.SetTimeouts(time.Second, time.Second, time.Second, time.Millisecond)
	errCh := make(chan error, 1)
	go func() { errCh <- session.Start(context.Background()) }()
	waitSent(t, sender, 1)
	raw := sender.at(0)
	offer, ok, err := ParseServerMessage(string(raw[:len(raw)-1]))
	if err != nil || !ok || offer.Profile != "20-280" {
		t.Fatalf("%+v %v %s", offer, err, raw)
	}
	session.OnMessage(Message{V: 1, Type: "answer", SessionID: offer.SessionID, OfferID: offer.OfferID, Codec: CodecOpus, Profile: "10-120", SDP: testAnswer()})
	select {
	case err := <-errCh:
		if err == nil || err.Error() != "answer Opus profile does not match offer" {
			t.Fatalf("%v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("start hung")
	}
}

func TestForeignReplacedIgnored(t *testing.T) {
	sender := &memSender{}
	session := NewCastSession(&memPeer{offer: testOffer()}, sender, CodecOpus, nil, "20-280")
	session.OnMessage(Message{V: 1, Type: "replaced", SessionID: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", OfferID: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"})
	if session.Replaced() || session.State() == StateDone {
		t.Fatal("foreign replaced ended session")
	}
	session.OnMessage(Message{V: 1, Type: "error", Fatal: true, Code: "invalid_volume", Text: "nope", SessionID: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", OfferID: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"})
	if session.State() == StateDone {
		t.Fatal("foreign error ended session")
	}
	level := 3
	session.OnMessage(Message{V: 1, Type: "error", Fatal: false, HasFatal: true, Code: "invalid_volume", Text: "bad", Level: &level})
	if session.State() == StateDone {
		t.Fatal("nonfatal ended session")
	}
}

func TestFinishRequiresFinished(t *testing.T) {
	sender := &memSender{}
	peer := &memPeer{offer: testOffer()}
	session := NewCastSession(peer, sender, CodecOpus, nil, "20-280")
	session.SetTimeouts(time.Second, time.Second, 40*time.Millisecond, time.Millisecond)
	session.mu.Lock()
	session.state = StateCasting
	session.mu.Unlock()
	seq, ts := 1, 960
	err := session.Finish(context.Background(), FinishOptions{Seq: &seq, Timestamp: &ts})
	if err == nil || err.Error() != "finished timeout" {
		t.Fatalf("%v", err)
	}
}

func TestFLACFinishDoesNotSendJSONEos(t *testing.T) {
	sender := &memSender{}
	session := NewCastSession(&memPeer{offer: testOffer()}, sender, CodecFLAC, nil, "")
	session.SetTimeouts(time.Second, time.Second, time.Second, time.Millisecond)
	session.mu.Lock()
	session.state = StateCasting
	session.mu.Unlock()
	done := make(chan error, 1)
	go func() {
		done <- session.Finish(context.Background(), FinishOptions{Finalize: func(context.Context) error { return nil }})
	}()
	time.Sleep(20 * time.Millisecond)
	for i := 0; i < sender.len(); i++ {
		if strings.Contains(string(sender.at(i)), `"type":"eos"`) {
			t.Fatalf("flac sent eos %s", sender.at(i))
		}
	}
	ids := session.IDs()
	session.OnMessage(Message{V: 1, Type: "finished", SessionID: ids.SessionID, OfferID: ids.OfferID})
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func waitSent(t *testing.T, sender *memSender, n int) {
	t.Helper()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if sender.len() >= n {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("sent %d", sender.len())
}

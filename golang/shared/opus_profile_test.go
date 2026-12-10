//go:build nolibopusfile

package shared

import (
	"strconv"
	"strings"
	"testing"
)

func TestOpusProfilesRoundTrip(t *testing.T) {
	id := SessionID{SessionID: "11111111-1111-1111-1111-111111111111", OfferID: "22222222-2222-2222-2222-222222222222"}
	expected := []struct {
		name    string
		frameMs int
	}{
		{"20-320", 20},
		{"20-280", 20},
		{"20-240", 20},
		{"20-200", 20},
		{"10-160", 10},
		{"10-140", 10},
		{"10-120", 10},
		{"10-100", 10},
		{"5-70", 5},
		{"5-60", 5},
		{"5-50", 5},
		{"5-40", 5},
	}
	names := LatencyProfileNames()
	if len(names) != len(expected) {
		t.Fatalf("%v", names)
	}
	for i, want := range expected {
		if names[i] != want.name {
			t.Fatalf("profile %d: got %q, want %q", i, names[i], want.name)
		}
		name := names[i]
		profile, ok := LookupLatencyProfile(name)
		if !ok {
			t.Fatal(name)
		}
		if profile.FrameMs != want.frameMs || profile.FrameSamples != want.frameMs*48 || profile.FECAllowed != (want.frameMs != 5) {
			t.Fatalf("%s %+v", name, profile)
		}
		ready := `{"v":1,"type":"ready","capabilities":{"codecs":["opus"],"opus":{"profile":"` + name + `","features":["nack","fec"]}},"maxMessageBytes":65536}`
		msg, ok, err := ParseServerMessage(ready)
		if err != nil || !ok || msg.Capabilities.Opus == nil || msg.Capabilities.Opus.Profile != name {
			t.Fatalf("%s %+v %v", name, msg, err)
		}
		sdp := profileSDP(profile.FrameMs, profile.FECAllowed, profile.FrameMs != 5)
		raw, err := EncodeOffer(id, CodecOpus, sdp, name)
		if err != nil {
			t.Fatal(err)
		}
		offer, ok, err := ParseServerMessage(strings.TrimRight(string(raw), "\n"))
		if err != nil || !ok || offer.Profile != name || !strings.Contains(string(raw), `"profile":"`+name+`"`) {
			t.Fatalf("offer %s %+v %v %s", name, offer, err, raw)
		}
		validated, err := ValidateOfferSDP(CodecOpus, sdp, name)
		if err != nil {
			t.Fatalf("%s %v\n%s", name, err, sdp)
		}
		if validated.OpusProfile != name || validated.Nack != (profile.FrameMs != 5) || validated.FEC != profile.FECAllowed {
			t.Fatalf("%s %+v", name, validated)
		}
		if profile.FrameMs == 5 && (strings.Contains(sdp, "nack") || !strings.Contains(sdp, "useinbandfec=0") || !strings.Contains(sdp, "a=ptime:5")) {
			t.Fatalf("%s", sdp)
		}
		answer := `{"v":1,"type":"answer","sessionId":"` + id.SessionID + `","offerId":"` + id.OfferID + `","codec":"opus","opus":{"profile":"` + name + `"},"sdp":"v=0"}`
		parsed, ok, err := ParseServerMessage(answer)
		if err != nil || !ok || parsed.Profile != name {
			t.Fatalf("answer %s %+v %v", name, parsed, err)
		}
	}
	raw, err := EncodeOffer(id, CodecFLAC, "v=0", "")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "opus") {
		t.Fatalf("%s", raw)
	}
	msg, ok, err := ParseServerMessage(`{"v":1,"type":"error","code":"unsupported_profile","fatal":true,"message":"Opus profile is not supported by the client","profile":"10-120"}`)
	if err != nil || !ok || msg.Code != "unsupported_profile" || msg.Profile != "10-120" || strings.Contains(msg.Text, "10") {
		t.Fatalf("%+v %v", msg, err)
	}
	if _, _, err := ParseServerMessage(`{"v":1,"type":"hello","capabilities":{"codecs":["opus"],"opus":{"features":[]}}}`); err == nil {
		t.Fatal("accepted opus hello without frame sizes")
	}
	if _, _, err := ParseServerMessage(`{"v":1,"type":"offer","sessionId":"11111111-1111-1111-1111-111111111111","offerId":"22222222-2222-2222-2222-222222222222","codec":"opus","format":{"sampleRate":48000,"channels":2,"bitsPerSample":16},"opus":{"profile":"nope"},"sdp":"v=0"}`); err == nil {
		t.Fatal("accepted unknown offer profile")
	}
}

func TestApplyOpusSDPStripsFiveMsNack(t *testing.T) {
	in := "v=0\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10;useinbandfec=1\r\na=rtcp-fb:111 nack\r\na=ptime:20\r\n"
	fmtp, err := OpusFmtpForProfile("5-40")
	if err != nil {
		t.Fatal(err)
	}
	out := ApplyOpusSDP(in, fmtp, 5, false)
	if strings.Contains(out, "nack") || !strings.Contains(out, "useinbandfec=0") || !strings.Contains(out, "a=ptime:5") || strings.Contains(out, "a=ptime:20") {
		t.Fatalf("%s", out)
	}
	validated, err := ValidateOfferSDP(CodecOpus, profileSDP(5, false, false), "5-70")
	if err != nil || validated.Nack || validated.FEC {
		t.Fatalf("%+v %v", validated, err)
	}
	if _, err := ValidateOfferSDP(CodecOpus, strings.ReplaceAll(profileSDP(10, true, true), "maxaveragebitrate=128000", "maxaveragebitrate=1.5"), "10-120"); err == nil {
		t.Fatal("accepted non-finite maxaveragebitrate")
	}
}

func profileSDP(frameMs int, fec bool, nack bool) string {
	fecValue := "0"
	if fec {
		fecValue = "1"
	}
	minptime := frameMs
	if minptime > 10 {
		minptime = 10
	}
	nackLine := ""
	if nack {
		nackLine = "a=rtcp-fb:111 nack\r\n"
	}
	return "v=0\r\n" +
		"o=- 0 0 IN IP4 127.0.0.1\r\n" +
		"s=-\r\n" +
		"t=0 0\r\n" +
		"a=fingerprint:sha-256 AA:BB\r\n" +
		"a=ice-ufrag:ufrag\r\n" +
		"a=ice-pwd:passwordpassword\r\n" +
		"m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" +
		"a=rtpmap:111 opus/48000/2\r\n" +
		"a=fmtp:111 minptime=" + strconv.Itoa(minptime) + ";useinbandfec=" + fecValue + ";stereo=1;sprop-stereo=1;maxaveragebitrate=128000\r\n" +
		"a=ptime:" + strconv.Itoa(frameMs) + "\r\n" +
		nackLine +
		"a=sendonly\r\n" +
		"a=rtcp-mux\r\n" +
		"a=candidate:1 1 udp 2130706431 127.0.0.1 9 typ host\r\n"
}

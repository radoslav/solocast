//go:build nolibopusfile

package shared

import (
	"slices"
	"strconv"
	"strings"
)

type SdpProfile struct {
	Codec       CodecName
	SDP         string
	Direction   string
	PayloadType int
	HasPayload  bool
	Nack        bool
	FEC         bool
	OpusProfile string
}

var secureRTP = map[string]struct{}{
	"UDP/TLS/RTP/SAVPF": {},
	"UDP/TLS/RTP/SAVP":  {},
	"RTP/SAVPF":         {},
	"RTP/SAVP":          {},
}

var flacProtocols = map[string]struct{}{
	"UDP/DTLS/SCTP": {},
	"TCP/DTLS/SCTP": {},
	"DTLS/SCTP":     {},
}

func ValidateOfferSDP(codec CodecName, sdp string, profile string) (SdpProfile, error) {
	if codec == CodecOpus && !IsLatencyProfileName(profile) {
		return SdpProfile{}, invalidSDP("offer", "missing Opus profile")
	}
	return validateSDP("offer", codec, sdp, profile)
}

func ValidateAnswerSDP(codec CodecName, offer SdpProfile, answerSDP string) (SdpProfile, error) {
	if offer.Codec != codec {
		return SdpProfile{}, NewSignalError("invalid_answer", "invalid answer: offer and answer codecs do not match", true)
	}
	if codec == CodecOpus && !IsLatencyProfileName(offer.OpusProfile) {
		return SdpProfile{}, invalidSDP("answer", "missing Opus profile in the offer")
	}
	answer, err := validateSDP("answer", codec, answerSDP, offer.OpusProfile)
	if err != nil {
		return SdpProfile{}, err
	}
	if codec == CodecOpus {
		if !answer.HasPayload || answer.PayloadType != offer.PayloadType {
			return SdpProfile{}, NewSignalError("invalid_answer", "invalid answer: Opus payload type does not match the offer", true)
		}
		if answer.Nack && !offer.Nack {
			return SdpProfile{}, NewSignalError("invalid_answer", "invalid answer: answer adds NACK that was not present in the offer", true)
		}
		answer.Nack = answer.Nack && offer.Nack
	}
	return answer, nil
}

func validateSDP(kind string, codec CodecName, sdp string, profile string) (SdpProfile, error) {
	session, media, err := parseSDP(kind, sdp)
	if err != nil {
		return SdpProfile{}, err
	}
	if session.version != 0 {
		return SdpProfile{}, invalidSDP(kind, "SDP version must be 0")
	}
	if len(session.media) != 1 {
		return SdpProfile{}, invalidSDP(kind, codec.String()+" requires exactly one media section")
	}
	section := media
	if codec == CodecOpus && section.kind != "audio" {
		return SdpProfile{}, invalidSDP(kind, "Opus requires one audio m-line and no other media")
	}
	if codec == CodecOpus {
		if _, ok := secureRTP[section.protocol]; !ok {
			return SdpProfile{}, invalidSDP(kind, "Opus requires a secure RTP m-line")
		}
	}
	if codec == CodecFLAC {
		if section.kind != "application" {
			return SdpProfile{}, invalidSDP(kind, "FLAC requires one application/SCTP m-line and no other media")
		}
		if _, ok := flacProtocols[section.protocol]; !ok {
			return SdpProfile{}, invalidSDP(kind, "FLAC requires one application/SCTP m-line and no other media")
		}
		if !section.dataChannel {
			return SdpProfile{}, invalidSDP(kind, "FLAC requires an SDP DataChannel")
		}
	}
	if err := validateCommon(kind, session, section); err != nil {
		return SdpProfile{}, err
	}
	direction := section.direction
	if direction == "" {
		direction = session.direction
	}
	if direction == "" {
		direction = "sendrecv"
	}
	if codec == CodecFLAC {
		return SdpProfile{Codec: codec, SDP: sdp, Direction: direction}, nil
	}
	allowed := []string{"sendonly", "sendrecv"}
	if kind == "answer" {
		allowed = []string{"recvonly", "sendrecv"}
	}
	if !slices.Contains(allowed, direction) {
		return SdpProfile{}, invalidSDP(kind, "Opus "+kind+" direction must be "+strings.Join(allowed, " or "))
	}
	if !section.rtcpMux {
		return SdpProfile{}, invalidSDP(kind, "Opus requires rtcp-mux")
	}
	frameMs := 20
	if codec == CodecOpus {
		parsed, ok := LookupLatencyProfile(profile)
		if !ok {
			return SdpProfile{}, invalidSDP(kind, "missing Opus profile")
		}
		frameMs = parsed.FrameMs
		if section.ptimeInvalid || !section.ptimeSet || section.ptime != frameMs {
			return SdpProfile{}, invalidSDP(kind, "Opus ptime must be "+strconv.Itoa(frameMs))
		}
		if section.maxptimeInvalid || (section.maxptimeSet && section.maxptime < frameMs) {
			return SdpProfile{}, invalidSDP(kind, "Opus maxptime must be at least "+strconv.Itoa(frameMs))
		}
	}
	pt, err := selectOpusPayload(kind, section)
	if err != nil {
		return SdpProfile{}, err
	}
	fec, err := validateOpusFmtp(kind, section, pt, frameMs)
	if err != nil {
		return SdpProfile{}, err
	}
	nack := hasBareNack(section, pt)
	if frameMs == 5 {
		nack = false
	}
	return SdpProfile{
		Codec: codec, SDP: sdp, Direction: direction, PayloadType: pt, HasPayload: true,
		Nack: nack, FEC: fec, OpusProfile: profile,
	}, nil
}

func (c CodecName) String() string {
	if c == CodecFLAC {
		return "FLAC"
	}
	return "Opus"
}

func invalidSDP(kind, message string) error {
	return NewSignalError("invalid_"+kind, "invalid "+kind+": "+message, true)
}

type sdpSession struct {
	version   int
	direction string
	iceUfrag  string
	icePwd    string
	fpType    string
	fpHash    string
	media     []sdpMedia
}

type sdpMedia struct {
	kind            string
	protocol        string
	payloads        []string
	direction       string
	iceUfrag        string
	icePwd          string
	fpType          string
	fpHash          string
	rtcpMux         bool
	ptime           int
	ptimeSet        bool
	ptimeInvalid    bool
	maxptime        int
	maxptimeSet     bool
	maxptimeInvalid bool
	rtp             []rtpMap
	fmtp            []fmtpLine
	rtcpFb          []rtcpFeedback
	candidates      []string
	dataChannel     bool
	sctpApp         string
}

type rtpMap struct {
	payload  int
	codec    string
	rate     int
	channels int
}

type fmtpLine struct {
	payload int
	config  string
}

type rtcpFeedback struct {
	payload int
	star    bool
	typ     string
	subtype string
}

func parseSDP(kind, sdp string) (sdpSession, sdpMedia, error) {
	text := strings.ReplaceAll(sdp, "\r\n", "\n")
	text = strings.TrimRight(text, "\n")
	if strings.TrimSpace(text) == "" {
		return sdpSession{}, sdpMedia{}, invalidSDP(kind, "malformed SDP")
	}
	var session sdpSession
	session.version = -1
	var current *sdpMedia
	for _, line := range strings.Split(text, "\n") {
		if line == "" {
			continue
		}
		if len(line) < 2 || line[1] != '=' {
			return sdpSession{}, sdpMedia{}, invalidSDP(kind, "malformed SDP")
		}
		key, value := line[0], line[2:]
		if key == 'm' {
			section, err := parseMedia(kind, value)
			if err != nil {
				return sdpSession{}, sdpMedia{}, err
			}
			session.media = append(session.media, section)
			current = &session.media[len(session.media)-1]
			continue
		}
		target := current
		if key == 'v' {
			n, err := strconv.Atoi(value)
			if err != nil {
				return sdpSession{}, sdpMedia{}, invalidSDP(kind, "malformed SDP")
			}
			session.version = n
			continue
		}
		if key != 'a' {
			continue
		}
		name, rest, _ := strings.Cut(value, ":")
		name = strings.ToLower(name)
		applyAttribute(&session, target, name, rest, value)
	}
	if len(session.media) == 0 {
		return sdpSession{}, sdpMedia{}, invalidSDP(kind, "malformed SDP")
	}
	return session, session.media[0], nil
}

func parseMedia(kind, value string) (sdpMedia, error) {
	fields := strings.Fields(value)
	if len(fields) < 3 {
		return sdpMedia{}, invalidSDP(kind, "malformed SDP")
	}
	section := sdpMedia{kind: strings.ToLower(fields[0]), protocol: strings.ToUpper(fields[2])}
	for _, token := range fields[3:] {
		section.payloads = append(section.payloads, token)
		if strings.EqualFold(token, "webrtc-datachannel") {
			section.dataChannel = true
		}
	}
	return section, nil
}

func applyAttribute(session *sdpSession, media *sdpMedia, name, rest, raw string) {
	set := func(assign func(string)) {
		assign(rest)
	}
	switch name {
	case "sendonly", "sendrecv", "recvonly", "inactive":
		if media != nil {
			media.direction = name
		} else {
			session.direction = name
		}
	case "ice-ufrag":
		if media != nil {
			set(func(v string) { media.iceUfrag = v })
		} else {
			session.iceUfrag = rest
		}
	case "ice-pwd":
		if media != nil {
			media.icePwd = rest
		} else {
			session.icePwd = rest
		}
	case "fingerprint":
		typ, hash, _ := strings.Cut(rest, " ")
		if media != nil {
			media.fpType, media.fpHash = typ, hash
		} else {
			session.fpType, session.fpHash = typ, hash
		}
	case "rtcp-mux":
		if media != nil {
			media.rtcpMux = true
		}
	case "ptime":
		if media != nil {
			n, err := strconv.Atoi(strings.TrimSpace(rest))
			if err != nil {
				media.ptimeInvalid = true
				return
			}
			media.ptime = n
			media.ptimeSet = true
		}
	case "maxptime":
		if media != nil {
			n, err := strconv.Atoi(strings.TrimSpace(rest))
			if err != nil {
				media.maxptimeInvalid = true
				return
			}
			media.maxptime = n
			media.maxptimeSet = true
		}
	case "rtpmap":
		if media == nil {
			return
		}
		if mapped, ok := parseRtpmap(rest); ok {
			media.rtp = append(media.rtp, mapped)
		}
	case "fmtp":
		if media == nil {
			return
		}
		payload, config, ok := strings.Cut(rest, " ")
		pt, err := strconv.Atoi(payload)
		if err != nil {
			return
		}
		if !ok {
			config = ""
		}
		media.fmtp = append(media.fmtp, fmtpLine{payload: pt, config: config})
	case "rtcp-fb":
		if media == nil {
			return
		}
		media.rtcpFb = append(media.rtcpFb, parseRtcpFb(rest))
	case "candidate":
		if media != nil {
			media.candidates = append(media.candidates, rest)
		}
	case "sctpmap":
		if media == nil {
			return
		}
		parts := strings.Fields(rest)
		if len(parts) >= 2 {
			media.sctpApp = parts[1]
			if strings.EqualFold(parts[1], "webrtc-datachannel") {
				media.dataChannel = true
			}
		}
	}
}

func parseRtpmap(rest string) (rtpMap, bool) {
	payload, body, ok := strings.Cut(rest, " ")
	if !ok {
		return rtpMap{}, false
	}
	pt, err := strconv.Atoi(payload)
	if err != nil {
		return rtpMap{}, false
	}
	parts := strings.Split(body, "/")
	if len(parts) < 2 {
		return rtpMap{}, false
	}
	rate, err := strconv.Atoi(parts[1])
	if err != nil {
		return rtpMap{}, false
	}
	channels := 1
	if len(parts) >= 3 {
		channels, err = strconv.Atoi(parts[2])
		if err != nil {
			return rtpMap{}, false
		}
	}
	return rtpMap{payload: pt, codec: parts[0], rate: rate, channels: channels}, true
}

func parseRtcpFb(rest string) rtcpFeedback {
	fields := strings.Fields(rest)
	fb := rtcpFeedback{}
	if len(fields) == 0 {
		return fb
	}
	if fields[0] == "*" {
		fb.star = true
	} else if pt, err := strconv.Atoi(fields[0]); err == nil {
		fb.payload = pt
	}
	if len(fields) > 1 {
		fb.typ = strings.ToLower(fields[1])
	}
	if len(fields) > 2 {
		fb.subtype = strings.ToLower(fields[2])
	}
	return fb
}

func validateCommon(kind string, session sdpSession, media sdpMedia) error {
	ufrag := media.iceUfrag
	if ufrag == "" {
		ufrag = session.iceUfrag
	}
	pwd := media.icePwd
	if pwd == "" {
		pwd = session.icePwd
	}
	fpType, fpHash := media.fpType, media.fpHash
	if fpType == "" || fpHash == "" {
		fpType, fpHash = session.fpType, session.fpHash
	}
	if ufrag == "" {
		return invalidSDP(kind, "missing ICE ufrag")
	}
	if pwd == "" {
		return invalidSDP(kind, "missing ICE pwd")
	}
	if fpType == "" || fpHash == "" {
		return invalidSDP(kind, "missing DTLS fingerprint")
	}
	if kind == "offer" && !hasHost(media.candidates) {
		return invalidSDP(kind, "missing host ICE candidate")
	}
	if kind == "answer" && len(media.candidates) > 0 && !hasHost(media.candidates) {
		return invalidSDP(kind, "missing host ICE candidate")
	}
	return nil
}

func hasHost(candidates []string) bool {
	for _, candidate := range candidates {
		fields := strings.Fields(strings.ToLower(candidate))
		for i := 0; i < len(fields)-1; i++ {
			if fields[i] == "typ" && fields[i+1] == "host" {
				return true
			}
		}
	}
	return false
}

func selectOpusPayload(kind string, media sdpMedia) (int, error) {
	if len(media.payloads) == 0 {
		return 0, invalidSDP(kind, "audio media has no payload types")
	}
	payloads := map[int]struct{}{}
	for _, token := range media.payloads {
		pt, err := strconv.Atoi(token)
		if err != nil || pt < 0 || pt > 127 {
			return 0, invalidSDP(kind, "audio media has an invalid payload type")
		}
		payloads[pt] = struct{}{}
	}
	var opus []rtpMap
	for _, rtp := range media.rtp {
		if strings.EqualFold(rtp.codec, "opus") {
			opus = append(opus, rtp)
		}
	}
	if len(opus) == 0 {
		return 0, invalidSDP(kind, "missing Opus rtpmap")
	}
	var compatible []rtpMap
	for _, rtp := range opus {
		if rtp.payload < 0 || rtp.payload > 127 {
			return 0, invalidSDP(kind, "invalid Opus payload type")
		}
		if rtp.rate == SampleRate && rtp.channels == 2 {
			compatible = append(compatible, rtp)
		}
	}
	if len(compatible) == 0 {
		return 0, invalidSDP(kind, "Opus rtpmap must be opus/48000/2")
	}
	var selected []rtpMap
	for _, rtp := range compatible {
		if _, ok := payloads[rtp.payload]; ok {
			selected = append(selected, rtp)
		}
	}
	if len(selected) == 0 {
		return 0, invalidSDP(kind, "Opus payload type is not advertised in the audio m-line")
	}
	if len(selected) > 1 {
		return 0, invalidSDP(kind, "multiple Opus payload types are ambiguous")
	}
	return selected[0].payload, nil
}

func validateOpusFmtp(kind string, media sdpMedia, payloadType int, frameMs int) (bool, error) {
	fec := false
	minptime := frameMs
	if minptime > 10 {
		minptime = 10
	}
	for _, line := range media.fmtp {
		if line.payload != payloadType {
			continue
		}
		for _, raw := range strings.Split(line.config, ";") {
			parameter := strings.TrimSpace(raw)
			if parameter == "" {
				continue
			}
			name, valueText, hasValue := strings.Cut(parameter, "=")
			name = strings.ToLower(strings.TrimSpace(name))
			valueText = strings.TrimSpace(valueText)
			var value int
			numeric := false
			if hasValue {
				parsed, err := strconv.Atoi(valueText)
				if err == nil && parsed >= 0 && strconv.Itoa(parsed) == valueText {
					value = parsed
					numeric = true
				}
			}
			switch name {
			case "ptime":
				if !numeric || value != frameMs {
					return false, invalidSDP(kind, "Opus ptime must be "+strconv.Itoa(frameMs))
				}
			case "minptime":
				if !numeric || value != minptime {
					return false, invalidSDP(kind, "Opus minptime must be "+strconv.Itoa(minptime))
				}
			case "maxptime":
				if !numeric || value < frameMs {
					return false, invalidSDP(kind, "Opus maxptime must be at least "+strconv.Itoa(frameMs))
				}
			case "maxaveragebitrate":
				if !numeric || value > OpusBitrate {
					return false, invalidSDP(kind, "Opus maxaveragebitrate must not exceed "+strconv.Itoa(OpusBitrate))
				}
			case "maxplaybackrate":
				if !numeric || (value != 0 && value != SampleRate) {
					return false, invalidSDP(kind, "Opus maxplaybackrate must be 0 or 48000")
				}
			case "usedtx":
				if !numeric || value != 0 {
					return false, invalidSDP(kind, "Opus usedtx must be 0")
				}
			case "stereo", "sprop-stereo":
				if numeric && value != 1 {
					return false, invalidSDP(kind, "Opus "+name+" must be 1 when present")
				}
				if !numeric && hasValue {
					return false, invalidSDP(kind, "Opus "+name+" must be 1 when present")
				}
			case "useinbandfec":
				if !numeric || (value != 0 && value != 1) {
					return false, invalidSDP(kind, "Opus useinbandfec must be 0 or 1")
				}
				if frameMs == 5 && value != 0 {
					return false, invalidSDP(kind, "Opus useinbandfec must be 0 at 5 ms")
				}
				fec = value == 1
			}
		}
	}
	return fec, nil
}

func hasBareNack(media sdpMedia, payloadType int) bool {
	for _, fb := range media.rtcpFb {
		if (fb.star || fb.payload == payloadType) && fb.typ == "nack" && fb.subtype == "" {
			return true
		}
	}
	return false
}

func ApplyOpusSDP(sdp, fmtp string, frameMs int, nack bool) string {
	newline := "\n"
	if strings.Contains(sdp, "\r\n") {
		newline = "\r\n"
	}
	raw := strings.ReplaceAll(sdp, "\r\n", "\n")
	lines := strings.Split(raw, "\n")
	opusPts := map[string]struct{}{}
	for _, line := range lines {
		payload, ok := opusPayload(line)
		if ok {
			opusPts[payload] = struct{}{}
		}
	}
	written := map[string]struct{}{}
	out := make([]string, 0, len(lines)+2)
	for _, line := range lines {
		if payload, ok := opusPayload(line); ok {
			out = append(out, line)
			if _, done := written[payload]; !done {
				out = append(out, "a=fmtp:"+payload+" "+fmtp)
				out = append(out, "a=ptime:"+strconv.Itoa(frameMs))
				written[payload] = struct{}{}
			}
			continue
		}
		if payload, ok := fmtpPayload(line); ok {
			if _, isOpus := opusPts[payload]; isOpus {
				continue
			}
		}
		if strings.HasPrefix(strings.ToLower(line), "a=ptime:") {
			continue
		}
		if !nack && isNackLine(line, opusPts) {
			continue
		}
		out = append(out, line)
	}
	return strings.Join(out, newline)
}

func opusPayload(line string) (string, bool) {
	if !strings.HasPrefix(strings.ToLower(line), "a=rtpmap:") {
		return "", false
	}
	rest := line[len("a=rtpmap:"):]
	payload, mapping, ok := strings.Cut(rest, " ")
	if !ok || !strings.HasPrefix(strings.ToLower(mapping), "opus/48000") {
		return "", false
	}
	return payload, true
}

func fmtpPayload(line string) (string, bool) {
	lower := strings.ToLower(line)
	if !strings.HasPrefix(lower, "a=fmtp:") {
		return "", false
	}
	rest := line[len("a=fmtp:"):]
	payload, _, _ := strings.Cut(rest, " ")
	if payload == "" {
		return "", false
	}
	return payload, true
}

func isNackLine(line string, opusPts map[string]struct{}) bool {
	lower := strings.ToLower(line)
	if !strings.HasPrefix(lower, "a=rtcp-fb:") {
		return false
	}
	rest := strings.TrimSpace(line[len("a=rtcp-fb:"):])
	fields := strings.Fields(rest)
	if len(fields) < 2 || !strings.EqualFold(fields[1], "nack") {
		return false
	}
	if len(fields) > 2 {
		return false
	}
	if fields[0] == "*" {
		return true
	}
	_, ok := opusPts[fields[0]]
	return ok
}

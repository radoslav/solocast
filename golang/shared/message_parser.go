//go:build nolibopusfile

package shared

import (
	"encoding/json"
	"io"
	"math"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

var (
	uuidPattern = regexp.MustCompile(`(?i)^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$`)
	knownTypes  = map[string]struct{}{
		"snapshot": {}, "line": {}, "hello": {}, "ready": {}, "volume": {}, "error": {},
		"offer": {}, "answer": {}, "active": {}, "finished": {}, "replaced": {}, "eos": {},
	}
)

func IsUUID(value string) bool {
	return uuidPattern.MatchString(value)
}

func ParseServerMessage(text string) (Message, bool, error) {
	if !utf8.ValidString(text) {
		return Message{}, false, NewSignalError("invalid_message", "invalid message", true)
	}
	var value any
	dec := json.NewDecoder(strings.NewReader(text))
	dec.UseNumber()
	if err := dec.Decode(&value); err != nil {
		return Message{}, false, NewSignalError("invalid_message", "invalid message", true)
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return Message{}, false, NewSignalError("invalid_message", "invalid message", true)
	}
	record, ok := value.(map[string]any)
	if !ok {
		return Message{}, false, NewSignalError("invalid_message", "invalid message", true)
	}
	typ, _ := record["type"].(string)
	if typ == "" {
		return Message{}, false, NewSignalError("invalid_message", "invalid message", true)
	}
	if _, known := knownTypes[typ]; !known {
		return Message{}, false, nil
	}
	msg, err := parseKnown(record, typ)
	if err != nil {
		return Message{}, false, err
	}
	return msg, true, nil
}

func parseKnown(value map[string]any, typ string) (Message, error) {
	if typ == "snapshot" {
		return readSnapshot(value)
	}
	if typ == "line" {
		text, ok := value["text"].(string)
		if !ok {
			return Message{}, NewSignalError("invalid_message", "invalid line", true)
		}
		return Message{Type: "line", LineText: text}, nil
	}
	version, ok := value["v"]
	if !ok || !numberIs(version, 1) {
		return Message{}, NewSignalError("invalid_version", "unsupported protocol version", true)
	}
	switch typ {
	case "hello":
		return readHello(value)
	case "ready":
		return readReady(value)
	case "volume":
		return readVolume(value)
	case "error":
		return readError(value)
	case "offer":
		return readOffer(value)
	case "answer":
		return readAnswer(value)
	case "active", "finished":
		id, err := requiredID(value)
		if err != nil {
			return Message{}, err
		}
		return Message{V: 1, Type: typ, SessionID: id.SessionID, OfferID: id.OfferID}, nil
	case "replaced":
		return readReplaced(value)
	case "eos":
		return readEos(value)
	default:
		return Message{}, NewSignalError("invalid_message", "invalid message", true)
	}
}

func readVolume(value map[string]any) (Message, error) {
	level, ok := integerIn(value["level"], 0, MaxVolume)
	if !ok {
		return Message{}, NewSignalError("invalid_volume", "invalid volume", false)
	}
	msg := Message{V: 1, Type: "volume", Level: &level}
	if _, hasRevision := value["revision"]; hasRevision {
		revision, revisionOK := integerIn(value["revision"], 0, MaxSafeInt)
		_, hasSeq := value["seq"]
		if !revisionOK || hasSeq {
			return Message{}, NewSignalError("invalid_volume", "invalid volume", false)
		}
		msg.Revision = &revision
		if _, hasAck := value["ack"]; hasAck {
			ack, ackOK := integerIn(value["ack"], 1, MaxSafeInt)
			if !ackOK {
				return Message{}, NewSignalError("invalid_volume", "invalid volume", false)
			}
			msg.Ack = &ack
		}
		return msg, nil
	}
	seq, seqOK := integerIn(value["seq"], 1, MaxSafeInt)
	_, hasAck := value["ack"]
	if !seqOK || hasAck {
		return Message{}, NewSignalError("invalid_volume", "invalid volume", false)
	}
	msg.Seq = &seq
	return msg, nil
}

func readSnapshot(value map[string]any) (Message, error) {
	raw, ok := value["lines"].([]any)
	if !ok {
		return Message{}, NewSignalError("invalid_message", "invalid snapshot", true)
	}
	lines := make([]string, 0, len(raw))
	for _, item := range raw {
		text, ok := item.(string)
		if !ok {
			return Message{}, NewSignalError("invalid_message", "invalid snapshot", true)
		}
		lines = append(lines, text)
	}
	msg := Message{Type: "snapshot", Lines: lines}
	_, hasLevel := value["level"]
	_, hasRevision := value["revision"]
	if hasLevel != hasRevision {
		return Message{}, NewSignalError("invalid_message", "invalid snapshot", true)
	}
	if hasLevel {
		level, levelOK := integerIn(value["level"], 0, MaxVolume)
		revision, revisionOK := integerIn(value["revision"], 0, MaxSafeInt)
		if !levelOK || !revisionOK {
			return Message{}, NewSignalError("invalid_message", "invalid snapshot", true)
		}
		msg.Level = &level
		msg.Revision = &revision
	}
	return msg, nil
}

func readHello(value map[string]any) (Message, error) {
	caps, err := readCapabilities(value["capabilities"], "hello")
	if err != nil {
		return Message{}, err
	}
	msg := Message{V: 1, Type: "hello", Capabilities: caps}
	if token, present := value["token"]; present {
		text, ok := token.(string)
		if !ok || text == "" || len(text) > 256 {
			return Message{}, NewSignalError("invalid_message", "invalid hello token", true)
		}
		msg.Token = text
		msg.HasToken = true
	}
	return msg, nil
}

func readReady(value map[string]any) (Message, error) {
	caps, err := readCapabilities(value["capabilities"], "ready")
	if err != nil {
		return Message{}, err
	}
	limit, ok := integerIn(value["maxMessageBytes"], MaxMessageBytes, MaxMessageBytes)
	if !ok {
		return Message{}, NewSignalError("invalid_message", "invalid ready message limit", true)
	}
	return Message{V: 1, Type: "ready", Capabilities: caps, MaxMessageBytes: limit}, nil
}

func readCapabilities(value any, kind string) (Capabilities, error) {
	record, ok := value.(map[string]any)
	if !ok {
		return Capabilities{}, NewSignalError("invalid_message", "invalid capabilities", true)
	}
	codecs, err := readCapabilityStrings(record["codecs"], "codec")
	if err != nil {
		return Capabilities{}, err
	}
	var opus *OpusCapabilities
	if !(kind == "hello" && !slices.Contains(codecs, string(CodecOpus))) {
		opus, err = readOpusCapabilities(record["opus"])
		if err != nil {
			return Capabilities{}, err
		}
	}
	if kind == "hello" && slices.Contains(codecs, string(CodecOpus)) && (opus == nil || len(opus.FrameSizes) == 0) {
		return Capabilities{}, NewSignalError("invalid_message", "missing Opus frame sizes", true)
	}
	if kind == "ready" && slices.Contains(codecs, string(CodecOpus)) && (opus == nil || !IsLatencyProfileName(opus.Profile)) {
		return Capabilities{}, NewSignalError("invalid_message", "missing Opus profile", true)
	}
	return Capabilities{Codecs: codecs, Opus: opus}, nil
}

func readOpusCapabilities(value any) (*OpusCapabilities, error) {
	if value == nil {
		return nil, nil
	}
	record, ok := value.(map[string]any)
	if !ok {
		return nil, NewSignalError("invalid_message", "invalid Opus capabilities", true)
	}
	features, err := readCapabilityStrings(record["features"], "feature")
	if err != nil {
		return nil, err
	}
	var frameSizes []int
	if raw, present := record["frameSizes"]; present {
		items, ok := raw.([]any)
		if !ok || len(items) > 32 {
			return nil, NewSignalError("invalid_message", "invalid Opus frame sizes", true)
		}
		frameSizes = make([]int, 0, len(items))
		for _, item := range items {
			n, ok := integerIn(item, -1<<31, 1<<31-1)
			if !ok {
				return nil, NewSignalError("invalid_message", "invalid Opus frame sizes", true)
			}
			if slices.Contains(frameSizes, n) {
				continue
			}
			frameSizes = append(frameSizes, n)
		}
	}
	var profile string
	if raw, present := record["profile"]; present {
		text, ok := raw.(string)
		if !ok || !IsLatencyProfileName(text) {
			return nil, NewSignalError("invalid_message", "invalid Opus profile", true)
		}
		profile = text
	}
	if frameSizes == nil && profile == "" {
		return nil, NewSignalError("invalid_message", "empty Opus capabilities", true)
	}
	return &OpusCapabilities{FrameSizes: frameSizes, Profile: profile, Features: features}, nil
}

func readOpusSelection(value map[string]any, codec CodecName, code string) (string, error) {
	raw, present := value["opus"]
	if codec == CodecFLAC {
		if present {
			return "", NewSignalError(code, "Opus profile is not valid for FLAC", true)
		}
		return "", nil
	}
	record, ok := raw.(map[string]any)
	profile, _ := record["profile"].(string)
	if !present || !ok || profile == "" {
		return "", NewSignalError(code, "missing Opus profile", true)
	}
	if !IsLatencyProfileName(profile) {
		if code == "invalid_offer" {
			return "", NewSignalError("unsupported_profile", "unsupported Opus profile", true)
		}
		return "", NewSignalError(code, "unsupported Opus profile", true)
	}
	return profile, nil
}

func readCapabilityStrings(value any, kind string) ([]string, error) {
	raw, ok := value.([]any)
	if !ok || len(raw) > 32 {
		return nil, NewSignalError("invalid_message", "invalid "+kind+" capabilities", true)
	}
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		text, ok := item.(string)
		if !ok || text == "" || len(text) > 64 {
			return nil, NewSignalError("invalid_message", "invalid "+kind+" capabilities", true)
		}
		if slices.Contains(out, text) {
			continue
		}
		out = append(out, text)
	}
	return out, nil
}

func readError(value map[string]any) (Message, error) {
	code, _ := value["code"].(string)
	text, textOK := value["message"].(string)
	fatal, fatalOK := value["fatal"].(bool)
	if code == "" || !textOK || !fatalOK {
		return Message{}, NewSignalError("invalid_message", "invalid error", true)
	}
	id, err := optionalID(value)
	if err != nil {
		return Message{}, err
	}
	msg := Message{
		V: 1, Type: "error", Code: code, Fatal: fatal, HasFatal: true, Text: text,
		SessionID: id.SessionID, OfferID: id.OfferID,
	}
	if raw, present := value["profile"]; present {
		profile, ok := raw.(string)
		if !ok || !IsLatencyProfileName(profile) {
			return Message{}, NewSignalError("invalid_message", "invalid error", true)
		}
		msg.Profile = profile
	}
	return msg, nil
}

func readOffer(value map[string]any) (Message, error) {
	id, err := requiredID(value)
	if err != nil {
		return Message{}, err
	}
	sdp, _ := value["sdp"].(string)
	codec, _ := value["codec"].(string)
	if sdp == "" {
		return Message{}, NewSignalError("invalid_offer", "invalid sdp", true)
	}
	if !IsCodec(codec) {
		return Message{}, NewSignalError("unsupported_codec", "unsupported codec", true)
	}
	if err := readFormat(value["format"]); err != nil {
		return Message{}, err
	}
	profile, err := readOpusSelection(value, CodecName(codec), "invalid_offer")
	if err != nil {
		return Message{}, err
	}
	return Message{
		V: 1, Type: "offer", SessionID: id.SessionID, OfferID: id.OfferID,
		Codec: CodecName(codec), Format: PCMFormat(), SDP: sdp, Profile: profile,
	}, nil
}

func readAnswer(value map[string]any) (Message, error) {
	id, err := requiredID(value)
	if err != nil {
		return Message{}, err
	}
	sdp, _ := value["sdp"].(string)
	codec, _ := value["codec"].(string)
	if sdp == "" || !IsCodec(codec) {
		return Message{}, NewSignalError("invalid_message", "invalid answer", true)
	}
	profile, err := readOpusSelection(value, CodecName(codec), "invalid_answer")
	if err != nil {
		return Message{}, err
	}
	return Message{
		V: 1, Type: "answer", SessionID: id.SessionID, OfferID: id.OfferID,
		Codec: CodecName(codec), SDP: sdp, Profile: profile,
	}, nil
}

func readReplaced(value map[string]any) (Message, error) {
	id, err := requiredID(value)
	if err != nil {
		return Message{}, err
	}
	msg := Message{V: 1, Type: "replaced", SessionID: id.SessionID, OfferID: id.OfferID}
	_, hasSession := value["bySessionId"]
	_, hasOffer := value["byOfferId"]
	if !hasSession && !hasOffer {
		return msg, nil
	}
	bySession, _ := value["bySessionId"].(string)
	byOffer, _ := value["byOfferId"].(string)
	if !IsUUID(bySession) || !IsUUID(byOffer) {
		return Message{}, NewSignalError("invalid_message", "invalid replacement identifiers", true)
	}
	msg.BySessionID = bySession
	msg.ByOfferID = byOffer
	msg.HasReplacement = true
	return msg, nil
}

func readEos(value map[string]any) (Message, error) {
	id, err := requiredID(value)
	if err != nil {
		return Message{}, err
	}
	_, hasSeq := value["lastSeq"]
	_, hasTimestamp := value["lastTimestamp"]
	if hasSeq != hasTimestamp {
		return Message{}, NewSignalError("invalid_message", "invalid eos", true)
	}
	msg := Message{V: 1, Type: "eos", SessionID: id.SessionID, OfferID: id.OfferID}
	if hasSeq {
		seq, ok := integerIn(value["lastSeq"], 0, MaxSeq)
		ts, tsOK := integerIn(value["lastTimestamp"], 0, MaxTimestamp)
		if !ok || !tsOK {
			return Message{}, NewSignalError("invalid_message", "invalid eos", true)
		}
		msg.LastSeq = &seq
		msg.LastTimestamp = &ts
	}
	return msg, nil
}

func readFormat(value any) error {
	record, ok := value.(map[string]any)
	if !ok || !numberIs(record["sampleRate"], SampleRate) || !numberIs(record["channels"], FrameChannels) || !numberIs(record["bitsPerSample"], BitsPerSample) {
		return NewSignalError("unsupported_format", "unsupported PCM format", true)
	}
	return nil
}

func requiredID(value map[string]any) (SessionID, error) {
	sessionID, _ := value["sessionId"].(string)
	offerID, _ := value["offerId"].(string)
	if !IsUUID(sessionID) || !IsUUID(offerID) {
		return SessionID{}, NewSignalError("invalid_message", "invalid session identifiers", true)
	}
	return SessionID{SessionID: sessionID, OfferID: offerID}, nil
}

func optionalID(value map[string]any) (SessionID, error) {
	_, hasSession := value["sessionId"]
	_, hasOffer := value["offerId"]
	if !hasSession && !hasOffer {
		return SessionID{}, nil
	}
	return requiredID(value)
}

func numberIs(value any, want int) bool {
	got, ok := integerIn(value, want, want)
	return ok && got == want
}

func integerIn(value any, min, max int) (int, bool) {
	switch n := value.(type) {
	case json.Number:
		parsed, err := n.Int64()
		if err != nil || parsed < int64(min) || parsed > int64(max) {
			return 0, false
		}
		return int(parsed), true
	case float64:
		if n < float64(min) || n > float64(max) || n != math.Trunc(n) {
			return 0, false
		}
		return int(n), true
	default:
		return 0, false
	}
}

func TokenBytes(token string) int {
	return len(token)
}

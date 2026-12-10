//go:build nolibopusfile

package shared

import "fmt"

type LatencyProfile struct {
	Name         string
	FrameMs      int
	FrameSamples int
	FECAllowed   bool
}

var latencyProfileSpecs = []struct {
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

var latencyProfiles = make(map[string]LatencyProfile, len(latencyProfileSpecs))

func init() {
	for _, spec := range latencyProfileSpecs {
		latencyProfiles[spec.name] = LatencyProfile{
			Name:         spec.name,
			FrameMs:      spec.frameMs,
			FrameSamples: spec.frameMs * 48,
			FECAllowed:   spec.frameMs != 5,
		}
	}
}

func IsLatencyProfileName(value string) bool {
	_, ok := latencyProfiles[value]
	return ok
}

func LookupLatencyProfile(name string) (LatencyProfile, bool) {
	profile, ok := latencyProfiles[name]
	return profile, ok
}

func LatencyProfileNames() []string {
	names := make([]string, 0, len(latencyProfileSpecs))
	for _, spec := range latencyProfileSpecs {
		names = append(names, spec.name)
	}
	return names
}

func OpusFmtpForProfile(name string) (string, error) {
	profile, ok := LookupLatencyProfile(name)
	if !ok {
		return "", fmt.Errorf("unknown Opus profile: %s", name)
	}
	minptime := profile.FrameMs
	if minptime > 10 {
		minptime = 10
	}
	fec := 0
	if profile.FECAllowed {
		fec = 1
	}
	return fmt.Sprintf("minptime=%d;useinbandfec=%d;stereo=1;sprop-stereo=1;maxaveragebitrate=%d", minptime, fec, OpusBitrate), nil
}

func FrameBytesFor(frameMs int) int {
	return frameMs * 48 * BytesPerSampleFrame
}

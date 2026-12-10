//go:build nolibopusfile

package shared

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestGeneratedOffersMatchProfile(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	audio, err := NewAudioPeer("20-280")
	if err != nil {
		t.Fatal(err)
	}
	defer audio.Close()
	offer, err := audio.GatherOffer(ctx)
	if err != nil {
		t.Fatal(err)
	}
	profile, err := ValidateOfferSDP(CodecOpus, offer, "20-280")
	if err != nil {
		t.Fatal(err)
	}
	if !profile.Nack || !profile.FEC || !strings.Contains(offer, "useinbandfec=1") || !strings.Contains(offer, "a=ptime:20") || strings.Contains(offer, "transport-cc") {
		t.Fatalf("nack=%v fec=%v\n%s", profile.Nack, profile.FEC, offer)
	}
	short, err := NewAudioPeer("5-40")
	if err != nil {
		t.Fatal(err)
	}
	defer short.Close()
	shortOffer, err := short.GatherOffer(ctx)
	if err != nil {
		t.Fatal(err)
	}
	shortProfile, err := ValidateOfferSDP(CodecOpus, shortOffer, "5-40")
	if err != nil || shortProfile.Nack || shortProfile.FEC || !strings.Contains(shortOffer, "useinbandfec=0") || !strings.Contains(shortOffer, "a=ptime:5") || strings.Contains(shortOffer, "nack") || strings.Contains(shortOffer, "transport-cc") {
		t.Fatalf("nack=%v fec=%v err=%v\n%s", shortProfile.Nack, shortProfile.FEC, err, shortOffer)
	}
	data, _, err := NewDataPeer(false)
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	offer, err = data.GatherOffer(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ValidateOfferSDP(CodecFLAC, offer, ""); err != nil {
		t.Fatalf("%v\n%s", err, offer)
	}
}

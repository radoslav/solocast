//go:build nolibopusfile

package main

import "io.github.radoslav/solocast/shared"

func createNodeCastPeer(peer *shared.Peer, stop func()) shared.CastPeer {
	peer.SetStop(stop)
	return peer
}

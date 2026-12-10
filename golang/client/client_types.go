//go:build nolibopusfile

package main

import "io.github.radoslav/solocast/shared"

type ClientExit struct {
	Code  int
	Error error
}

type RunOptions struct {
	Host      string
	Port      int
	File      string
	Codec     shared.CodecName
	AuthToken string
	Volume    *int
}

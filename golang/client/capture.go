//go:build nolibopusfile

package main

func openCapture(realtime bool, frameMs int) (*pcmSource, error) {
	return openMonitorSource(realtime, frameMs)
}

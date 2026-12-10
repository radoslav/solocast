//go:build nolibopusfile

package shared

import (
	"errors"
	"syscall"
)

func IsClosedUDPRefused(err error) bool {
	return errors.Is(err, syscall.ECONNREFUSED)
}

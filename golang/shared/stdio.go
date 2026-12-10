//go:build nolibopusfile

package shared

import (
	"io"
	"strings"
)

func CollectText(r io.Reader) string {
	if r == nil {
		return ""
	}
	buf, err := io.ReadAll(r)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(buf))
}

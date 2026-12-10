//go:build nolibopusfile

package shared

import "fmt"

func MessageOf(err error, fallback string) string {
	if err == nil {
		return fallback
	}
	if err.Error() != "" {
		return err.Error()
	}
	return fallback
}

func ParsePort(value string, fallback int) (int, error) {
	if value == "" {
		return fallback, nil
	}
	var port int
	if _, err := fmt.Sscanf(value, "%d", &port); err != nil || fmt.Sprintf("%d", port) != value || port < 1 || port > 65535 {
		return 0, fmt.Errorf("invalid port")
	}
	return port, nil
}

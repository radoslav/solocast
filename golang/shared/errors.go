//go:build nolibopusfile

package shared

type SignalError struct {
	Code      string
	Fatal     bool
	Scope     string
	SessionID string
	OfferID   string
	Profile   string
	Handshake bool
	text      string
}

func (e *SignalError) Error() string {
	if e == nil {
		return ""
	}
	if e.text != "" {
		return e.text
	}
	return e.Code
}

func NewSignalError(code, message string, fatal bool) *SignalError {
	return &SignalError{Code: code, Fatal: fatal, Scope: "connection", text: message}
}

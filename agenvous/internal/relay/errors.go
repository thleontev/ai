package relay

import "net/http"

type apiError struct {
	status int
	code   string
}

func (e *apiError) Error() string { return e.code }

var (
	errInvalid      = &apiError{http.StatusBadRequest, "INVALID"}
	errUnauthorized = &apiError{http.StatusUnauthorized, "UNAUTHORIZED"}
	errForbidden    = &apiError{http.StatusForbidden, "FORBIDDEN"}
	errConflict     = &apiError{http.StatusConflict, "CONFLICT"}
	errGone         = &apiError{http.StatusGone, "GONE"}
	errLimited      = &apiError{http.StatusTooManyRequests, "LIMITED"}
	errUnavailable  = &apiError{http.StatusServiceUnavailable, "UNAVAILABLE"}
	errNotFound     = &apiError{http.StatusNotFound, "NOT_FOUND"}
)

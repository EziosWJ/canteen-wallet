package httpapi

import (
	"context"
	"net/http"
	"strconv"
	"time"
)

// maxPollWait caps how long a long-poll request may stay open. It stays below
// the usual reverse-proxy read timeout while still cutting request volume to a
// couple of requests per minute per open page.
const maxPollWait = 20 * time.Second

// parsePollWait reads ?wait=<seconds> for long-polling endpoints. Absent or
// invalid values mean zero, which keeps the original immediate response.
func parsePollWait(r *http.Request) time.Duration {
	raw := r.URL.Query().Get("wait")
	if raw == "" {
		return 0
	}
	seconds, err := strconv.Atoi(raw)
	if err != nil || seconds <= 0 {
		return 0
	}
	wait := time.Duration(seconds) * time.Second
	if wait > maxPollWait {
		wait = maxPollWait
	}
	return wait
}

// waitForChange blocks until a state change is broadcast, until the deadline,
// or until the client disconnects. It returns false only when the request
// context is gone and the caller should stop.
func waitForChange(ctx context.Context, wake <-chan struct{}, until time.Time) bool {
	if ctx.Err() != nil {
		return false
	}
	delay := time.Until(until)
	if delay <= 0 {
		return true
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-wake:
		return true
	case <-timer.C:
		return true
	}
}
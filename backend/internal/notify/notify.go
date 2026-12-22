// Package notify is a process-local broadcast signal used by long-polling
// HTTP endpoints. It carries no state: a woken waiter re-reads the
// authoritative record from the database and decides whether it is done.
//
// The service is a single process with one writer connection, so an in-memory
// broadcast is enough and avoids adding cross-process messaging.
package notify

import "sync"

var (
	mu      sync.Mutex
	current = make(chan struct{})
)

// Subscribe returns a channel that is closed on the next Changed broadcast.
// Call it before reading the state the caller waits on, so a change committed
// between the read and the wait cannot be missed.
func Subscribe() <-chan struct{} {
	mu.Lock()
	defer mu.Unlock()
	return current
}

// Changed wakes every waiter subscribed so far. It is safe to call from any
// goroutine and for mutations no waiter is interested in; extra wakeups only
// make a waiter re-read its record once.
func Changed() {
	mu.Lock()
	close(current)
	current = make(chan struct{})
	mu.Unlock()
}
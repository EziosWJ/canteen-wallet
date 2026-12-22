package acceptance

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"testing"
	"time"
)

type pollAnswer struct {
	status int
	body   []byte
	err    error
	at     time.Time
}

// startLongPoll issues a GET in the background so a test can mutate state while
// the request is held open by the server.
func startLongPoll(ctx context.Context, base, path, token string, out chan<- pollAnswer) {
	go func() {
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, base+path, nil)
		if err != nil {
			out <- pollAnswer{err: err}
			return
		}
		request.Header.Set("Authorization", "Bearer "+token)
		client := &http.Client{Timeout: 15 * time.Second}
		response, err := client.Do(request)
		if err != nil {
			out <- pollAnswer{err: err}
			return
		}
		defer response.Body.Close()
		body, err := io.ReadAll(io.LimitReader(response.Body, 1<<20))
		out <- pollAnswer{status: response.StatusCode, body: body, err: err, at: time.Now()}
	}()
}

func waitPollAnswer(t *testing.T, answers <-chan pollAnswer, limit time.Duration) pollAnswer {
	t.Helper()
	select {
	case answer := <-answers:
		if answer.err != nil {
			t.Fatalf("long poll failed: %v", answer.err)
		}
		return answer
	case <-time.After(limit):
		t.Fatalf("long poll did not answer within %s", limit)
		return pollAnswer{}
	}
}

// TestPresentationLongPollWakesOnScan covers the employee page waiting for a
// scan result: with ?wait= the status request stays open and answers as soon as
// the scan settles the flow instead of only on the next polling tick.
func TestPresentationLongPollWakesOnScan(t *testing.T) {
	e := newEnv(t)
	e.activateMeal(defaultMealCode, defaultMealName, mealPrice, 30*time.Minute, 30*time.Minute)
	worker := e.newEmployee("P001", "13800000901", "顾青")
	e.recharge(worker.id, 5000, "R-P001")
	credential := e.terminal("terminal-1", "一号终端")

	issued := e.issue(worker.session, "")
	answers := make(chan pollAnswer, 1)
	started := time.Now()
	startLongPoll(t.Context(), e.public.URL, "/api/me/payment-presentation?wait=10", worker.session, answers)
	time.Sleep(150 * time.Millisecond)
	if scan := e.scan(credential, issued.Token); scan.Status != "SUCCESS" {
		t.Fatalf("scan returned %s/%s, want SUCCESS", scan.Status, scan.Code)
	}
	answer := waitPollAnswer(t, answers, 3*time.Second)
	if answer.status != http.StatusOK {
		t.Fatalf("long poll answered HTTP %d: %s", answer.status, answer.body)
	}
	var status presentationStatus
	if err := json.Unmarshal(answer.body, &status); err != nil {
		t.Fatalf("decode presentation status: %v", err)
	}
	if status.State != "SUCCESS" {
		t.Fatalf("long poll reported state %s, want SUCCESS", status.State)
	}
	if elapsed := answer.at.Sub(started); elapsed > 2*time.Second {
		t.Fatalf("long poll took %s to wake on scan, want under 2s", elapsed)
	}
}

// TestPendingLongPollWakesOnDecision covers both sides of a repeated-meal
// confirmation: the terminal's pending query and the employee's presentation
// query stay open and answer as soon as the employee confirms.
func TestPendingLongPollWakesOnDecision(t *testing.T) {
	e := newEnv(t)
	e.activateMeal(defaultMealCode, defaultMealName, mealPrice, 30*time.Minute, 30*time.Minute)
	worker := e.newEmployee("P002", "13800000902", "沈舟")
	e.recharge(worker.id, 5000, "R-P002")
	credential := e.terminal("terminal-1", "一号终端")

	pending := e.scanPending(t, worker, credential)
	terminalAnswers := make(chan pollAnswer, 1)
	phoneAnswers := make(chan pollAnswer, 1)
	started := time.Now()
	startLongPoll(t.Context(), e.internal.URL,
		"/api/v1/terminal/pending/"+pending.result.PendingID+"?wait=10", credential, terminalAnswers)
	startLongPoll(t.Context(), e.public.URL,
		"/api/me/payment-presentation?wait=10&id="+url.QueryEscape(pending.flow), worker.session, phoneAnswers)
	time.Sleep(200 * time.Millisecond)

	response, result := e.decide(worker.session, pending.result.PendingID, "confirm")
	if response.status != http.StatusOK || result.Status != "SUCCESS" {
		t.Fatalf("confirm answered HTTP %d %s/%s, want 200 SUCCESS", response.status, result.Status, result.Code)
	}

	terminalAnswer := waitPollAnswer(t, terminalAnswers, 3*time.Second)
	var terminalResult scanResult
	if err := json.Unmarshal(terminalAnswer.body, &terminalResult); err != nil {
		t.Fatalf("decode terminal pending answer: %v", err)
	}
	if terminalResult.Status != "SUCCESS" {
		t.Fatalf("terminal long poll reported %s/%s, want SUCCESS", terminalResult.Status, terminalResult.Code)
	}
	if elapsed := terminalAnswer.at.Sub(started); elapsed > 2*time.Second {
		t.Fatalf("terminal long poll took %s to wake on confirm, want under 2s", elapsed)
	}

	phoneAnswer := waitPollAnswer(t, phoneAnswers, 3*time.Second)
	var phoneStatus presentationStatus
	if err := json.Unmarshal(phoneAnswer.body, &phoneStatus); err != nil {
		t.Fatalf("decode phone presentation answer: %v", err)
	}
	if phoneStatus.State != "SUCCESS" {
		t.Fatalf("phone long poll reported state %s, want SUCCESS", phoneStatus.State)
	}
}

// TestPresentationLongPollTimesOutWithCurrentState covers the wait window: when
// nothing changes, the request returns the current state after roughly ?wait=
// seconds, so the page can re-check token rotation.
func TestPresentationLongPollTimesOutWithCurrentState(t *testing.T) {
	e := newEnv(t)
	e.activateMeal(defaultMealCode, defaultMealName, mealPrice, 30*time.Minute, 30*time.Minute)
	worker := e.newEmployee("P003", "13800000903", "陆遥")
	e.recharge(worker.id, 5000, "R-P003")

	issued := e.issue(worker.session, "")
	started := time.Now()
	response := e.get(e.public.URL,
		"/api/me/payment-presentation?wait=1&id="+url.QueryEscape(issued.PresentationID), worker.session)
	elapsed := time.Since(started)
	response.expect(t, http.StatusOK, nil)
	var status presentationStatus
	if err := json.Unmarshal(response.body, &status); err != nil {
		t.Fatalf("decode presentation status: %v", err)
	}
	if status.State != "WAITING" {
		t.Fatalf("timed-out long poll reported state %s, want WAITING", status.State)
	}
	if elapsed < 700*time.Millisecond || elapsed > 3*time.Second {
		t.Fatalf("long poll with wait=1 took %s, want about 1s", elapsed)
	}
}

// TestMobileVerifyLongPollWakesOnDecision covers the phone verification page:
// its pending query with ?wait= wakes as soon as the employee confirms on their
// own phone, instead of waiting for the next two-second poll.
func TestMobileVerifyLongPollWakesOnDecision(t *testing.T) {
	e := newEnv(t)
	e.activateMeal(defaultMealCode, defaultMealName, mealPrice, 30*time.Minute, 30*time.Minute)
	worker := e.newEmployee("P004", "13800000904", "温言")
	e.recharge(worker.id, 5000, "R-P004")

	first := e.issue(worker.session, "")
	if response, scan := e.mobileVerifyScan(first.Token); response.status != http.StatusOK || scan.Status != "SUCCESS" {
		t.Fatalf("first mobile verify scan returned HTTP %d %s/%s, want 200 SUCCESS", response.status, scan.Status, scan.Code)
	}
	e.ageFirstScanEvents(5 * time.Second)
	second := e.issue(worker.session, newPresentationID(t))
	_, pending := e.mobileVerifyScan(second.Token)
	if pending.Status != "PENDING" || pending.PendingID == "" {
		t.Fatalf("repeat mobile verify scan returned %s/%s, want PENDING with id", pending.Status, pending.Code)
	}

	answers := make(chan pollAnswer, 1)
	started := time.Now()
	startLongPoll(t.Context(), e.public.URL,
		"/api/admin/mobile-verify/pending/"+pending.PendingID+"?wait=10", e.adminToken, answers)
	time.Sleep(200 * time.Millisecond)
	if response, result := e.decide(worker.session, pending.PendingID, "cancel"); response.status != http.StatusOK || result.Status != "FAILED" {
		t.Fatalf("cancel answered HTTP %d %s/%s, want 200 FAILED", response.status, result.Status, result.Code)
	}
	answer := waitPollAnswer(t, answers, 3*time.Second)
	var final scanResult
	if err := json.Unmarshal(answer.body, &final); err != nil {
		t.Fatalf("decode mobile verify pending answer: %v", err)
	}
	if final.Status != "FAILED" || final.Code != "CANCELLED" {
		t.Fatalf("mobile verify long poll reported %s/%s, want FAILED/CANCELLED", final.Status, final.Code)
	}
	if elapsed := answer.at.Sub(started); elapsed > 2*time.Second {
		t.Fatalf("mobile verify long poll took %s to wake, want under 2s", elapsed)
	}
}
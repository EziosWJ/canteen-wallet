package acceptance

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

// mobileVerifyTerminalID is the built-in terminal the phone verification
// endpoints attribute scans and pending consumptions to.
const mobileVerifyTerminalID = "terminal_mobile_verify"

// mobileVerifyScan posts a code to the administrator-protected phone
// verification endpoint and decodes the business result of a 200 response.
func (e *env) mobileVerifyScan(token string) (apiResponse, scanResult) {
	e.t.Helper()
	response := e.post(e.public.URL, "/api/admin/mobile-verify/scan", e.adminToken,
		map[string]string{"token": token})
	var result scanResult
	if response.status == http.StatusOK {
		if err := json.Unmarshal(response.body, &result); err != nil {
			e.t.Fatalf("decode mobile verification result %s: %v", response.body, err)
		}
	}
	return response, result
}

// mobileVerifyPending reads one pending consumption through the administrator
// session the phone verification page uses.
func (e *env) mobileVerifyPending(pendingID string) (apiResponse, scanResult) {
	e.t.Helper()
	response := e.get(e.public.URL, "/api/admin/mobile-verify/pending/"+pendingID, e.adminToken)
	var result scanResult
	if response.status == http.StatusOK {
		if err := json.Unmarshal(response.body, &result); err != nil {
			e.t.Fatalf("decode mobile verification pending %s: %v", response.body, err)
		}
	}
	return response, result
}

// TestMobileVerifyRequiresAdministratorSession covers the access rule: both
// phone verification endpoints refuse a request without an administrator
// session, so neither can be reached from the public employee surface.
func TestMobileVerifyRequiresAdministratorSession(t *testing.T) {
	e := newEnv(t)

	e.post(e.public.URL, "/api/admin/mobile-verify/scan", "", map[string]string{"token": "pmt_invalid"}).
		expect(t, http.StatusUnauthorized, nil)
	e.get(e.public.URL, "/api/admin/mobile-verify/pending/pnd_0123456789abcdef0123456789abcdef", "").
		expect(t, http.StatusUnauthorized, nil)
}

// TestMobileVerifyRejectsInvalidToken covers the invalid-code outcome of the
// scan endpoint: a well-formed request with an unknown code answers with the
// same FAILED/TOKEN_INVALID result the scanner API uses, while an empty or
// oversized code is refused before it reaches the terminal service.
func TestMobileVerifyRejectsInvalidToken(t *testing.T) {
	e := newEnv(t)

	response, result := e.mobileVerifyScan("not-a-payment-code")
	if response.status != http.StatusOK {
		t.Fatalf("invalid token scan returned %d: %s", response.status, response.body)
	}
	if result.Status != "FAILED" || result.Code != "TOKEN_INVALID" {
		t.Fatalf("invalid token scan returned %s/%s, want FAILED/TOKEN_INVALID", result.Status, result.Code)
	}

	for name, token := range map[string]string{
		"empty":    "",
		"too long": strings.Repeat("a", 129),
	} {
		var body struct {
			Code string `json:"code"`
		}
		e.post(e.public.URL, "/api/admin/mobile-verify/scan", e.adminToken,
			map[string]string{"token": token}).expect(t, http.StatusBadRequest, &body)
		if body.Code != "INVALID_REQUEST" {
			t.Fatalf("%s token was rejected with code %s, want INVALID_REQUEST", name, body.Code)
		}
	}
}

// TestMobileVerifyConsumesIssuedCode covers the complete scan path: an issued
// code scanned from the phone page charges the meal through the built-in
// terminal and leaves both the fund flow and the scan event attributed to it.
func TestMobileVerifyConsumesIssuedCode(t *testing.T) {
	e := newEnv(t)
	e.activateMeal(defaultMealCode, defaultMealName, mealPrice, 30*time.Minute, 30*time.Minute)
	worker := e.newEmployee("MV001", "13800000301", "苏禾")
	e.recharge(worker.id, 5000, "R-MV001")

	issued := e.issue(worker.session, "")
	response, result := e.mobileVerifyScan(issued.Token)
	if response.status != http.StatusOK {
		t.Fatalf("mobile verification scan returned %d: %s", response.status, response.body)
	}
	if result.Status != "SUCCESS" || result.Code != "CONSUMED" {
		t.Fatalf("mobile verification scan returned %s/%s, want SUCCESS/CONSUMED", result.Status, result.Code)
	}
	if result.TransactionID == 0 || result.EmployeeName != worker.name ||
		result.MealCode != defaultMealCode || result.AmountCents != mealPrice {
		t.Fatalf("mobile verification result is incomplete: %+v", result)
	}

	if balance := e.employeeBalance(worker.session); balance != 5000-mealPrice {
		t.Fatalf("balance is %d after the verification consumption, want %d", balance, 5000-mealPrice)
	}
	flows := e.transactions(worker.id, "CONSUME")
	if len(flows) != 1 || flows[0].ID != result.TransactionID ||
		flows[0].TerminalID != mobileVerifyTerminalID {
		t.Fatalf("consumption flows are %+v, want one flow %d attributed to %s",
			flows, result.TransactionID, mobileVerifyTerminalID)
	}
	events := e.scanEvents()
	if len(events) != 1 {
		t.Fatalf("%d scan events were recorded, want 1: %+v", len(events), events)
	}
	if events[0].TerminalID != mobileVerifyTerminalID || events[0].ResultCode != "CONSUMED" ||
		events[0].Transaction != result.TransactionID {
		t.Fatalf("scan event is %+v, want CONSUMED on %s for transaction %d",
			events[0], mobileVerifyTerminalID, result.TransactionID)
	}
}

// TestMobileVerifyTerminalIsHiddenAndUnmanageable covers the built-in terminal
// boundary: it attributes phone verification events but is not a managed scanner
// terminal, so it never appears in the admin list and terminal management cannot
// read its credential, reset its key, or rename/disable it.
func TestMobileVerifyTerminalIsHiddenAndUnmanageable(t *testing.T) {
	e := newEnv(t)
	if items := e.terminalList(); len(items) != 0 {
		t.Fatalf("terminal list exposed the built-in phone verification terminal: %+v", items)
	}
	e.get(e.public.URL, "/api/admin/terminals/"+mobileVerifyTerminalID+"/credential", e.adminToken).
		expect(t, http.StatusNotFound, nil)
	e.post(e.public.URL, "/api/admin/terminals/"+mobileVerifyTerminalID+"/reset-key", e.adminToken, nil).
		expect(t, http.StatusNotFound, nil)
	e.request(http.MethodPatch, e.public.URL, "/api/admin/terminals/"+mobileVerifyTerminalID, e.adminToken,
		map[string]any{"name": "改名", "enabled": false}).expect(t, http.StatusNotFound, nil)
}

// TestMobileVerifyPendingConfirmation covers the repeated-consumption path: the
// same employee in the same meal gets a pending request from the phone page,
// can read it back through the pending endpoint, and the employee's own
// confirmation turns that same request into a completed consumption.
func TestMobileVerifyPendingConfirmation(t *testing.T) {
	e := newEnv(t)
	e.activateMeal(defaultMealCode, defaultMealName, mealPrice, 30*time.Minute, 30*time.Minute)
	worker := e.newEmployee("MV002", "13800000302", "顾行")
	e.recharge(worker.id, 5000, "R-MV002")

	first := e.issue(worker.session, "")
	if _, consumed := e.mobileVerifyScan(first.Token); consumed.Status != "SUCCESS" {
		t.Fatalf("first mobile verification scan returned %s/%s, want SUCCESS",
			consumed.Status, consumed.Code)
	}

	// Close the fixed three-second window before asking for a second
	// consumption in the same meal.
	e.ageFirstScanEvents(5 * time.Second)
	second := e.issue(worker.session, newPresentationID(t))
	response, pending := e.mobileVerifyScan(second.Token)
	if response.status != http.StatusOK {
		t.Fatalf("repeat mobile verification scan returned %d: %s", response.status, response.body)
	}
	if pending.Status != "PENDING" || pending.Code != "CONFIRM_REQUIRED" {
		t.Fatalf("repeat mobile verification scan returned %s/%s, want PENDING/CONFIRM_REQUIRED",
			pending.Status, pending.Code)
	}
	if pending.PendingID == "" || pending.TransactionID != 0 {
		t.Fatalf("pending result is incomplete: %+v", pending)
	}
	if balance := e.employeeBalance(worker.session); balance != 5000-mealPrice {
		t.Fatalf("balance is %d before confirmation, want %d", balance, 5000-mealPrice)
	}

	method := e.post(e.public.URL, "/api/admin/mobile-verify/pending/"+pending.PendingID,
		e.adminToken, nil)
	method.expect(t, http.StatusMethodNotAllowed, nil)
	if allow := method.header("Allow"); allow != "GET" {
		t.Fatalf("pending endpoint answered Allow %q, want GET", allow)
	}
	e.get(e.public.URL, "/api/admin/mobile-verify/pending/"+pending.PendingID+"/extra", e.adminToken).
		expect(t, http.StatusNotFound, nil)

	response, status := e.mobileVerifyPending(pending.PendingID)
	if response.status != http.StatusOK {
		t.Fatalf("pending lookup returned %d: %s", response.status, response.body)
	}
	if status.Status != "PENDING" || status.Code != "CONFIRM_REQUIRED" ||
		status.PendingID != pending.PendingID {
		t.Fatalf("pending lookup returned %+v, want the waiting request %s", status, pending.PendingID)
	}

	decision, confirmed := e.decide(worker.session, pending.PendingID, "confirm")
	if decision.status != http.StatusOK {
		t.Fatalf("employee confirmation returned %d: %s", decision.status, decision.body)
	}
	if confirmed.Status != "SUCCESS" || confirmed.Code != "CONSUMED" || confirmed.TransactionID == 0 {
		t.Fatalf("employee confirmation returned %s/%s, want SUCCESS/CONSUMED with a transaction",
			confirmed.Status, confirmed.Code)
	}

	response, final := e.mobileVerifyPending(pending.PendingID)
	if response.status != http.StatusOK {
		t.Fatalf("final pending lookup returned %d: %s", response.status, response.body)
	}
	if final.Status != "SUCCESS" || final.Code != "CONSUMED" ||
		final.TransactionID != confirmed.TransactionID {
		t.Fatalf("final pending lookup returned %+v, want SUCCESS/CONSUMED for transaction %d",
			final, confirmed.TransactionID)
	}
	if balance := e.employeeBalance(worker.session); balance != 5000-2*mealPrice {
		t.Fatalf("balance is %d after confirmation, want %d", balance, 5000-2*mealPrice)
	}
}

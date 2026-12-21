package acceptance

import (
	"net/http"
	"testing"
	"time"
)

// transactionMealSnapshot mirrors the meal_snapshot object returned by the
// employee and administrator transaction endpoints and the export columns.
type transactionMealSnapshot struct {
	Source       string  `json:"source"`
	MealCode     string  `json:"meal_code"`
	MealName     *string `json:"meal_name"`
	BusinessDate string  `json:"business_date"`
	AmountCents  int64   `json:"amount_cents"`
}

type employeeTransactionItem struct {
	ID                   int64                    `json:"id"`
	TransactionNo        string                   `json:"transaction_no"`
	Type                 string                   `json:"type"`
	AmountCents          int64                    `json:"amount_cents"`
	BalanceAfterCents    int64                    `json:"balance_after_cents"`
	RelatedTransactionID int64                    `json:"related_transaction_id"`
	CreatedAt            string                   `json:"created_at"`
	MealSnapshot         *transactionMealSnapshot `json:"meal_snapshot"`
}

type employeeTransactionsPage struct {
	Items      []employeeTransactionItem `json:"items"`
	NextCursor any                       `json:"next_cursor"`
}

func (e *env) employeeTransactions(session string) employeeTransactionsPage {
	e.t.Helper()
	var page employeeTransactionsPage
	e.get(e.public.URL, "/api/me/transactions", session).expect(e.t, http.StatusOK, &page)
	return page
}

func findEmployeeTransaction(t *testing.T, items []employeeTransactionItem, id int64) *employeeTransactionItem {
	t.Helper()
	for index := range items {
		if items[index].ID == id {
			return &items[index]
		}
	}
	return nil
}

func assertMealSnapshot(t *testing.T, label string, got *transactionMealSnapshot, source, code, date string, amount int64, name *string) {
	t.Helper()
	if got == nil {
		t.Fatalf("%s meal snapshot is missing", label)
	}
	if got.Source != source || got.MealCode != code || got.BusinessDate != date || got.AmountCents != amount {
		t.Fatalf("%s meal snapshot = %+v, want source=%s code=%s date=%s amount=%d", label, got, source, code, date, amount)
	}
	if name == nil {
		if got.MealName != nil {
			t.Fatalf("%s meal name = %q, want null", label, *got.MealName)
		}
		return
	}
	if got.MealName == nil || *got.MealName != *name {
		t.Fatalf("%s meal name = %v, want %q", label, got.MealName, *name)
	}
}

func TestEmployeeTransactionsRequireSession(t *testing.T) {
	e := newEnv(t)
	e.get(e.public.URL, "/api/me/transactions", "").expect(t, http.StatusUnauthorized, nil)
}

func TestEmployeeTransactionsExposeMealSnapshots(t *testing.T) {
	e := newEnv(t)
	e.selfServiceRequiresMeal()
	worker := e.newEmployee("EMP-TXN-001", "13800000701", "流水餐次甲")
	e.recharge(worker.id, 10000, "EMP-TXN-R1")

	preview := e.openSelfService(worker.session)
	_, outcome := e.confirmSelfService(worker.session, preview.IntentID)
	if outcome.Status != "SUCCESS" || outcome.Consumption == nil {
		t.Fatalf("create self-service consumption: %+v", outcome)
	}
	consumeID := outcome.Consumption.TransactionID

	items := e.employeeTransactions(worker.session).Items
	consume := findEmployeeTransaction(t, items, consumeID)
	if consume == nil {
		t.Fatalf("employee transaction list omitted consumption %d: %+v", consumeID, items)
	}
	if consume.Type != "CONSUME" || consume.AmountCents != -mealPrice ||
		consume.BalanceAfterCents != 10000-mealPrice || consume.TransactionNo == "" || consume.CreatedAt == "" {
		t.Fatalf("employee consumption row lost its original fields: %+v", consume)
	}
	mealName := defaultMealName
	assertMealSnapshot(t, "employee consumption", consume.MealSnapshot, "SELF_SERVICE", defaultMealCode,
		preview.BusinessDate, mealPrice, &mealName)

	e.refund(consumeID)
	var refundID int64
	if err := e.db.QueryRowContext(t.Context(),
		`SELECT id FROM transactions WHERE type='REFUND' AND related_transaction_id=?`, consumeID).Scan(&refundID); err != nil {
		t.Fatalf("find refund transaction: %v", err)
	}
	items = e.employeeTransactions(worker.session).Items
	refund := findEmployeeTransaction(t, items, refundID)
	if refund == nil {
		t.Fatalf("employee transaction list omitted refund %d: %+v", refundID, items)
	}
	if refund.Type != "REFUND" || refund.RelatedTransactionID != consumeID || refund.AmountCents != mealPrice {
		t.Fatalf("employee refund row lost its original fields: %+v", refund)
	}
	assertMealSnapshot(t, "employee refund", refund.MealSnapshot, "SELF_SERVICE", defaultMealCode,
		preview.BusinessDate, mealPrice, &mealName)
}

func TestEmployeeTransactionsManualSupplySnapshot(t *testing.T) {
	e := newEnv(t)
	worker := e.newEmployee("EMP-TXN-002", "13800000702", "流水餐次乙")
	e.recharge(worker.id, 3000, "EMP-TXN-M-R")
	e.postManualSupply(worker.id, "EMP-TXN-M-S", "2026-08-03", 1200)

	var consumeID int64
	if err := e.db.QueryRowContext(t.Context(),
		`SELECT transaction_id FROM manual_supplies WHERE receipt_ref=?`, "EMP-TXN-M-S").Scan(&consumeID); err != nil {
		t.Fatalf("read manual supply transaction: %v", err)
	}
	items := e.employeeTransactions(worker.session).Items
	consume := findEmployeeTransaction(t, items, consumeID)
	if consume == nil || consume.Type != "CONSUME" {
		t.Fatalf("employee list omitted manual supply consumption %d: %+v", consumeID, items)
	}
	assertMealSnapshot(t, "employee manual supply", consume.MealSnapshot, "MANUAL_SUPPLY", defaultMealCode,
		"2026-08-03", 1200, nil)
}

func TestEmployeeTransactionsLegacyMealBusinessIDFallback(t *testing.T) {
	e := newEnv(t)
	worker := e.newEmployee("EMP-TXN-003", "13800000703", "流水餐次丙")
	e.recharge(worker.id, 5000, "EMP-TXN-L-R")

	var balance int64
	if err := e.db.QueryRowContext(t.Context(),
		`SELECT balance FROM accounts WHERE employee_id=?`, worker.id).Scan(&balance); err != nil {
		t.Fatalf("read balance fixture: %v", err)
	}
	result, err := e.db.ExecContext(t.Context(), `INSERT INTO transactions
		(transaction_no,account_id,type,amount,before_balance,after_balance,administrator_id,terminal_id,business_type,business_id,idempotency_key,reason,created_at)
		VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		"LEGACY-MEAL-001", e.accountID(worker.id), "CONSUME", int64(-1500), balance, balance-1500,
		nil, "legacy-terminal", "MEAL_PERIOD", "2026-08-01|DINNER", "acceptance-legacy-meal-1", nil,
		time.Now().UTC().Format(time.RFC3339Nano))
	if err != nil {
		t.Fatalf("insert legacy meal transaction: %v", err)
	}
	legacyID, err := result.LastInsertId()
	if err != nil {
		t.Fatalf("read legacy transaction id: %v", err)
	}

	items := e.employeeTransactions(worker.session).Items
	legacy := findEmployeeTransaction(t, items, legacyID)
	if legacy == nil || legacy.Type != "CONSUME" {
		t.Fatalf("employee list omitted legacy consumption %d: %+v", legacyID, items)
	}
	assertMealSnapshot(t, "employee legacy consumption", legacy.MealSnapshot, "MEAL_PERIOD", "DINNER",
		"2026-08-01", 1500, nil)
}

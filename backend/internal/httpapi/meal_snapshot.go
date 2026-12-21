package httpapi

import (
	"context"
	"database/sql"
	"strings"
	"time"
)

// mealSnapshot is the immutable meal identity of one consumption, taken from
// the records written when it happened. Callers must not reconstruct it from
// the current meal configuration.
type mealSnapshot struct {
	Source       string  `json:"source"`
	MealCode     string  `json:"meal_code"`
	MealName     *string `json:"meal_name"`
	BusinessDate string  `json:"business_date"`
	AmountCents  int64   `json:"amount_cents"`
}

// mealTargetInfo is the part of a transaction the snapshot lookup needs.
type mealTargetInfo struct {
	kind         string
	relatedID    int64
	businessType string
	businessID   string
	amount       int64
}

type consumptionDetailSnapshot struct {
	mealCode     string
	mealName     string
	businessDate string
	amount       int64
}

type manualSupplySnapshot struct {
	mealCode     string
	businessDate string
	amount       int64
}

// loadMealSnapshots resolves the meal snapshot for the given fund
// transactions. CONSUME rows use their own record; REFUND rows use the
// original consumption named by related_transaction_id; every other type has
// none. All lookups are batched so a page costs a constant number of queries.
//
// store.Open limits the pool to one connection, so callers must close their
// result rows before calling this function.
func loadMealSnapshots(ctx context.Context, db *sql.DB, transactionIDs []int64) (map[int64]*mealSnapshot, error) {
	snapshots := make(map[int64]*mealSnapshot)
	if len(transactionIDs) == 0 {
		return snapshots, nil
	}
	ids := uniquePositiveIDs(transactionIDs)
	if len(ids) == 0 {
		return snapshots, nil
	}
	infos, err := queryMealTargetTransactions(ctx, db, ids)
	if err != nil {
		return nil, err
	}

	// Map each requested transaction to the row that owns the meal identity.
	targets := make(map[int64]int64, len(ids))
	extra := make([]int64, 0)
	extraSeen := make(map[int64]bool)
	for _, id := range ids {
		info, ok := infos[id]
		if !ok {
			continue
		}
		target := int64(0)
		switch info.kind {
		case "CONSUME":
			target = id
		case "REFUND":
			target = info.relatedID
		}
		if target <= 0 {
			continue
		}
		targets[id] = target
		if _, ok := infos[target]; !ok && !extraSeen[target] {
			extraSeen[target] = true
			extra = append(extra, target)
		}
	}
	if len(extra) > 0 {
		// Refunded originals usually sit on the same page, but a filtered list
		// may only contain the refund, so fetch the missing originals.
		originals, err := queryMealTargetTransactions(ctx, db, extra)
		if err != nil {
			return nil, err
		}
		for id, info := range originals {
			infos[id] = info
		}
	}

	targetIDs := make([]int64, 0, len(targets))
	seenTarget := make(map[int64]bool, len(targets))
	receiptRefs := make([]string, 0, len(targets))
	seenRef := make(map[string]bool, len(targets))
	for _, target := range targets {
		if seenTarget[target] {
			continue
		}
		seenTarget[target] = true
		targetIDs = append(targetIDs, target)
		info, ok := infos[target]
		if !ok {
			continue
		}
		// Manual supplies store their receipt reference as the transaction's
		// business ID and never capture a meal name.
		if info.businessType == "MANUAL_SUPPLY" && info.businessID != "" && !seenRef[info.businessID] {
			seenRef[info.businessID] = true
			receiptRefs = append(receiptRefs, info.businessID)
		}
	}

	details, err := queryConsumptionDetails(ctx, db, targetIDs)
	if err != nil {
		return nil, err
	}
	manuals, err := queryPostedManualSupplies(ctx, db, receiptRefs)
	if err != nil {
		return nil, err
	}

	for requested, target := range targets {
		info, ok := infos[target]
		if !ok {
			continue
		}
		if snapshot := mealSnapshotForTarget(info, details[target], manuals[info.businessID]); snapshot != nil {
			snapshots[requested] = snapshot
		}
	}
	return snapshots, nil
}

// mealSnapshotForTarget prefers the immutable consumption detail row, then a
// posted manual supply, then the historical "business_date|meal_code"
// business ID. Names are only ever taken from consumption_details; manual
// supplies and legacy rows never stored one.
func mealSnapshotForTarget(info mealTargetInfo, detail consumptionDetailSnapshot, manual manualSupplySnapshot) *mealSnapshot {
	if detail.mealCode != "" || detail.businessDate != "" {
		name := detail.mealName
		return &mealSnapshot{
			Source:       info.businessType,
			MealCode:     detail.mealCode,
			MealName:     &name,
			BusinessDate: detail.businessDate,
			AmountCents:  detail.amount,
		}
	}
	if info.businessType == "MANUAL_SUPPLY" && manual.mealCode != "" {
		return &mealSnapshot{
			Source:       "MANUAL_SUPPLY",
			MealCode:     manual.mealCode,
			MealName:     nil,
			BusinessDate: manual.businessDate,
			AmountCents:  manual.amount,
		}
	}
	if info.businessType == "MEAL_PERIOD" || info.businessType == "SELF_SERVICE" {
		if date, code, ok := splitLegacyMealBusinessID(info.businessID); ok {
			amount := info.amount
			if amount < 0 {
				amount = -amount
			}
			return &mealSnapshot{
				Source:       info.businessType,
				MealCode:     code,
				MealName:     nil,
				BusinessDate: date,
				AmountCents:  amount,
			}
		}
	}
	return nil
}

func uniquePositiveIDs(values []int64) []int64 {
	ids := make([]int64, 0, len(values))
	seen := make(map[int64]bool, len(values))
	for _, value := range values {
		if value <= 0 || seen[value] {
			continue
		}
		seen[value] = true
		ids = append(ids, value)
	}
	return ids
}

func sqlPlaceholders(count int) string {
	if count <= 0 {
		return ""
	}
	return strings.Repeat("?,", count-1) + "?"
}

func queryMealTargetTransactions(ctx context.Context, db *sql.DB, ids []int64) (map[int64]mealTargetInfo, error) {
	infos := make(map[int64]mealTargetInfo, len(ids))
	if len(ids) == 0 {
		return infos, nil
	}
	args := make([]any, len(ids))
	for index, id := range ids {
		args[index] = id
	}
	rows, err := db.QueryContext(ctx, `SELECT id,type,COALESCE(related_transaction_id,0),business_type,business_id,amount
		FROM transactions WHERE id IN (`+sqlPlaceholders(len(ids))+`)`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		var info mealTargetInfo
		if err := rows.Scan(&id, &info.kind, &info.relatedID, &info.businessType, &info.businessID, &info.amount); err != nil {
			return nil, err
		}
		infos[id] = info
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return infos, nil
}

func queryConsumptionDetails(ctx context.Context, db *sql.DB, transactionIDs []int64) (map[int64]consumptionDetailSnapshot, error) {
	details := make(map[int64]consumptionDetailSnapshot, len(transactionIDs))
	if len(transactionIDs) == 0 {
		return details, nil
	}
	args := make([]any, len(transactionIDs))
	for index, id := range transactionIDs {
		args[index] = id
	}
	rows, err := db.QueryContext(ctx, `SELECT transaction_id,meal_code,meal_name,business_date,amount_cents
		FROM consumption_details WHERE transaction_id IN (`+sqlPlaceholders(len(transactionIDs))+`)`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		var detail consumptionDetailSnapshot
		if err := rows.Scan(&id, &detail.mealCode, &detail.mealName, &detail.businessDate, &detail.amount); err != nil {
			return nil, err
		}
		details[id] = detail
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return details, nil
}

func queryPostedManualSupplies(ctx context.Context, db *sql.DB, receiptRefs []string) (map[string]manualSupplySnapshot, error) {
	manuals := make(map[string]manualSupplySnapshot, len(receiptRefs))
	if len(receiptRefs) == 0 {
		return manuals, nil
	}
	args := make([]any, len(receiptRefs))
	for index, ref := range receiptRefs {
		args[index] = ref
	}
	rows, err := db.QueryContext(ctx, `SELECT receipt_ref,meal_code,business_date,amount_cents
		FROM manual_supplies WHERE status='POSTED' AND receipt_ref IN (`+sqlPlaceholders(len(receiptRefs))+`)`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var ref string
		var manual manualSupplySnapshot
		if err := rows.Scan(&ref, &manual.mealCode, &manual.businessDate, &manual.amount); err != nil {
			return nil, err
		}
		manuals[ref] = manual
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return manuals, nil
}

// splitLegacyMealBusinessID parses the historical "business_date|meal_code"
// business ID written before consumption_details existed.
func splitLegacyMealBusinessID(value string) (date, code string, ok bool) {
	parts := strings.SplitN(value, "|", 2)
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return "", "", false
	}
	if _, err := time.Parse("2006-01-02", parts[0]); err != nil {
		return "", "", false
	}
	return parts[0], parts[1], true
}

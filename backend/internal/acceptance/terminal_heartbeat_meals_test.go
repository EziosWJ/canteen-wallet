package acceptance

import (
	"net/http"
	"strings"
	"testing"
)

type heartbeatMealPeriod struct {
	Code      string `json:"code"`
	Name      string `json:"name"`
	StartTime string `json:"start_time"`
	EndTime   string `json:"end_time"`
	Enabled   bool   `json:"enabled"`
}

type heartbeatReply struct {
	Status      string                `json:"status"`
	MealPeriods []heartbeatMealPeriod `json:"meal_periods"`
}

func (e *env) heartbeat(key string) (heartbeatReply, apiResponse) {
	e.t.Helper()
	response := e.post(e.public.URL, "/api/v1/terminal/heartbeat", key,
		map[string]string{"scanner_status": "READY", "voice_status": "UNAVAILABLE"})
	var reply heartbeatReply
	response.expect(e.t, http.StatusOK, &reply)
	return reply, response
}

func TestTerminalHeartbeatReturnsLatestMealPeriods(t *testing.T) {
	e := newEnv(t)
	item := e.createTerminal("心跳餐次终端")
	key := e.terminalKey(item.ID)

	initial, response := e.heartbeat(key)
	if initial.Status != "ok" || len(initial.MealPeriods) != 3 {
		t.Fatalf("unexpected initial heartbeat response: %+v", initial)
	}
	wantInitial := []heartbeatMealPeriod{
		{Code: "BREAKFAST", Name: "早餐", StartTime: "06:00", EndTime: "09:00", Enabled: false},
		{Code: "LUNCH", Name: "午餐", StartTime: "11:00", EndTime: "14:00", Enabled: false},
		{Code: "DINNER", Name: "晚餐", StartTime: "17:00", EndTime: "20:00", Enabled: false},
	}
	for index, want := range wantInitial {
		if initial.MealPeriods[index] != want {
			t.Fatalf("initial meal_periods[%d] = %+v, want %+v", index, initial.MealPeriods[index], want)
		}
	}
	if strings.Contains(string(response.body), "price_cents") {
		t.Fatalf("heartbeat exposed meal price: %s", response.body)
	}

	updated := []mealPeriod{
		{Code: "BREAKFAST", Name: "早餐", StartTime: "06:30", EndTime: "09:15", PriceCents: 800, Enabled: true},
		{Code: "LUNCH", Name: "午餐", StartTime: "11:20", EndTime: "13:45", PriceCents: 1500, Enabled: false},
		{Code: "DINNER", Name: "晚餐", StartTime: "17:00", EndTime: "20:00", PriceCents: 1200, Enabled: true},
	}
	e.updateMealPeriods(e.adminToken, updated).expect(t, http.StatusOK, nil)

	var refreshed heartbeatReply
	response = e.post(e.public.URL, "/api/v1/terminal/heartbeat", key,
		map[string]string{"scanner_status": "READY", "voice_status": "UNAVAILABLE"}).
		expect(t, http.StatusOK, &refreshed)
	if refreshed.Status != "ok" || len(refreshed.MealPeriods) != 3 {
		t.Fatalf("unexpected refreshed heartbeat response: %+v", refreshed)
	}
	wantUpdated := []heartbeatMealPeriod{
		{Code: "BREAKFAST", Name: "早餐", StartTime: "06:30", EndTime: "09:15", Enabled: true},
		{Code: "LUNCH", Name: "午餐", StartTime: "11:20", EndTime: "13:45", Enabled: false},
		{Code: "DINNER", Name: "晚餐", StartTime: "17:00", EndTime: "20:00", Enabled: true},
	}
	for index, want := range wantUpdated {
		if refreshed.MealPeriods[index] != want {
			t.Fatalf("refreshed meal_periods[%d] = %+v, want %+v", index, refreshed.MealPeriods[index], want)
		}
	}
	if strings.Contains(string(response.body), "price_cents") {
		t.Fatalf("heartbeat exposed meal price: %s", response.body)
	}
}

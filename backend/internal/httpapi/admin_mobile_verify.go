package httpapi

import (
	"net/http"
	"strings"

	"github.com/EziosWJ/canteen-wallet/backend/internal/terminal"
)

// adminMobileVerifyRoutes exposes the phone verification page's scan flow. The
// built-in terminal terminal.MobileVerifyID only attributes the resulting scans
// and pending consumptions; it has no credential and cannot authenticate as a
// scanner.
func adminMobileVerifyRoutes(admin *http.ServeMux, service *terminal.Service) {
	admin.HandleFunc("/api/admin/mobile-verify/scan", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			methodPost(w)
			return
		}
		var input struct {
			Token string `json:"token"`
		}
		if !decodeJSON(w, r, 1024, &input) {
			return
		}
		if input.Token == "" || len(input.Token) > 128 {
			WriteError(w, http.StatusBadRequest, CodeInvalidRequest, "invalid token")
			return
		}
		result, err := service.Scan(r.Context(), terminal.MobileVerifyID, input.Token)
		terminalResult(w, result, err)
	})
	admin.HandleFunc("/api/admin/mobile-verify/pending/", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			WriteError(w, http.StatusMethodNotAllowed, CodeMethodNotAllowed, "method not allowed")
			return
		}
		id := strings.TrimPrefix(r.URL.Path, "/api/admin/mobile-verify/pending/")
		if id == "" || strings.Contains(id, "/") {
			notFound(w, r)
			return
		}
		// Same long-poll contract as the terminal endpoint: ?wait=<seconds>
		// answers as soon as the employee confirms, cancels or the request expires.
		servePendingWithWait(w, r, service, terminal.MobileVerifyID, id)
	})
}

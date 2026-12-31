package main

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"html/template"
	"io"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"

	_ "github.com/lib/pq"
)

const (
	cocoonInternalAddr = "127.0.0.1:8081"
	cocoonInternalURL  = "http://127.0.0.1:8081"
	minHandleLen       = 3
	maxHandleLen       = 18
)

var reservedHandles = map[string]bool{
	"www": true, "journals": true, "press": true, "storage": true, "api": true,
	"bluesky": true, "social": true, "mail": true, "admin": true, "dataverse": true,
	"pubpub": true, "oauth": true, "xrpc": true, "root": true, "support": true,
	"noreply": true, "obra": true, "scholar": true, "help": true, "blog": true,
	"docs": true, "status": true, "security": true, "about": true, "dev": true,
	"test": true, "info": true, "cosmicworld": true,
}

type sessionPayload struct {
	Orcid       string `json:"orcid,omitempty"`
	DID         string `json:"did,omitempty"`
	Handle      string `json:"handle,omitempty"`
	Name        string `json:"name,omitempty"`
	Email       string `json:"email,omitempty"`
	Affiliation string `json:"affiliation,omitempty"`
	Exp         int64  `json:"exp"`
}

type profileLinkItem struct {
	Title string `json:"title"`
	URL   string `json:"url"`
}

type orcidLinkRow struct {
	Orcid          string
	DID            string
	Handle         string
	Provider       string
	AppPasswordEnc string
}

type app struct {
	db            *sql.DB
	pubpubDB      *sql.DB
	proxy         *httputil.ReverseProxy
	sessionSecret []byte
	orcidID       string
	orcidSecret   string
	adminPass     string
	cfToken       string
	cfZoneID      string
	cfZoneCache   map[string]string
	cfZoneMu      sync.RWMutex
	hostname      string
	baseDomain    string
	extraDomains  []string
	allowedOrcids map[string]bool
}

func main() {
	if len(os.Args) > 1 && os.Args[1] != "run" {
		cmd := exec.Command("/cocoon", os.Args[1:]...)
		cmd.Stdin = os.Stdin
		cmd.Stdout = os.Stdout
		cmd.Stderr = os.Stderr
		if err := cmd.Run(); err != nil {
			os.Exit(1)
		}
		return
	}

	dsn := os.Getenv("COCOON_DATABASE_URL")
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		log.Fatalf("db open: %v", err)
	}
	defer db.Close()

	for i := 0; i < 15; i++ {
		if err = db.Ping(); err == nil {
			break
		}
		time.Sleep(time.Second)
	}
	if err != nil {
		log.Fatalf("db ping: %v", err)
	}

	if _, err := db.Exec(`
		CREATE TABLE IF NOT EXISTS openscience_orcid_links (
			orcid TEXT PRIMARY KEY,
			did TEXT NOT NULL UNIQUE,
			handle TEXT NOT NULL UNIQUE,
			provider TEXT NOT NULL DEFAULT 'cocoon',
			status TEXT NOT NULL DEFAULT 'profile_synced',
			created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
			updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
		);
		ALTER TABLE openscience_orcid_links ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'cocoon';
		ALTER TABLE openscience_orcid_links ADD COLUMN IF NOT EXISTS app_password_enc TEXT NOT NULL DEFAULT '';
	`); err != nil {
		log.Fatalf("schema init: %v", err)
	}

	cocoonCmd := exec.Command("/cocoon", "run")
	cocoonCmd.Env = append(os.Environ(), "COCOON_ADDR="+cocoonInternalAddr)
	cocoonCmd.Stdout = os.Stdout
	cocoonCmd.Stderr = os.Stderr
	if err := cocoonCmd.Start(); err != nil {
		log.Fatalf("start cocoon: %v", err)
	}

	target, _ := url.Parse(cocoonInternalURL)
	proxy := httputil.NewSingleHostReverseProxy(target)

	hostname := strings.TrimSpace(os.Getenv("COCOON_HOSTNAME"))
	if hostname == "" {
		hostname = "bluesky.openscience.ph"
	}
	baseDomain := "openscience.ph"
	if rawDomains := strings.TrimSpace(os.Getenv("COCOON_HANDLE_DOMAINS")); rawDomains != "" {
		first := strings.TrimPrefix(strings.TrimSpace(strings.Split(rawDomains, ",")[0]), ".")
		if first != "" {
			baseDomain = first
		}
	}
	var extraDomains []string
	for _, d := range strings.Split(os.Getenv("EXTRA_HANDLE_DOMAINS"), ",") {
		d = strings.ToLower(strings.TrimPrefix(strings.TrimSpace(d), "."))
		if d != "" && d != strings.ToLower(baseDomain) {
			extraDomains = append(extraDomains, d)
		}
	}
	allowedOrcids := map[string]bool{}
	for _, o := range strings.Split(os.Getenv("EXTRA_DOMAIN_ALLOWED_ORCIDS"), ",") {
		o = strings.TrimSpace(o)
		if o != "" {
			allowedOrcids[o] = true
		}
	}

	var pubpubDB *sql.DB
	if ppDSN := strings.TrimSpace(os.Getenv("PUBPUB_DATABASE_URL")); ppDSN != "" {
		if ppConn, ppErr := sql.Open("postgres", ppDSN); ppErr == nil {
			pubpubDB = ppConn
			defer pubpubDB.Close()
		}
	}

	a := &app{
		db:            db,
		pubpubDB:      pubpubDB,
		proxy:         proxy,
		sessionSecret: []byte(os.Getenv("COCOON_SESSION_SECRET")),
		orcidID:       os.Getenv("ORCID_CLIENT_ID"),
		orcidSecret:   os.Getenv("ORCID_CLIENT_SECRET"),
		adminPass:     os.Getenv("COCOON_ADMIN_PASSWORD"),
		cfToken:       strings.TrimSpace(os.Getenv("CLOUDFLARE_API_TOKEN")),
		cfZoneID:      strings.TrimSpace(os.Getenv("CLOUDFLARE_ZONE_TAG")),
		cfZoneCache:   map[string]string{},
		hostname:      hostname,
		baseDomain:    baseDomain,
		extraDomains:  extraDomains,
		allowedOrcids: allowedOrcids,
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/", a.route)

	srv := &http.Server{
		Addr:    ":8080",
		Handler: mux,
	}

	go func() {
		sigCh := make(chan os.Signal, 1)
		signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
		<-sigCh
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
		if cocoonCmd.Process != nil {
			_ = cocoonCmd.Process.Signal(syscall.SIGTERM)
		}
	}()

	log.Printf("openscience-pds-portal listening on :8080 (proxying ATProto to %s)", cocoonInternalAddr)
	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("http listen: %v", err)
	}
	_ = cocoonCmd.Wait()
}

func (a *app) route(w http.ResponseWriter, r *http.Request) {
	host := strings.ToLower(strings.Split(r.Host, ":")[0])
	if r.URL.Path == "/.well-known/atproto-did" && host != "" && host != a.hostname {
		var did string
		err := a.db.QueryRow(
			`SELECT did FROM openscience_orcid_links WHERE lower(handle) = lower($1) AND provider = 'external' LIMIT 1`,
			host,
		).Scan(&did)
		if err == nil && did != "" {
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, did)
			return
		}
	}
	if host == a.hostname {
		switch r.URL.Path {
		case "/":
			a.handleHome(w, r)
			return
		case "/auth/orcid":
			a.handleOrcidStart(w, r)
			return
		case "/auth/orcid/callback":
			a.handleOrcidCallback(w, r)
			return
		case "/auth/cocoon":
			a.handleCocoonLoginAPI(w, r)
			return
		case "/api/public-reset-password":
			a.handlePublicResetPasswordAPI(w, r)
			return
		case "/api/claim":
			a.handleClaimAPI(w, r)
			return
		case "/api/link-existing":
			a.handleLinkExistingAPI(w, r)
			return
		case "/api/update-handle":
			a.handleUpdateHandleAPI(w, r)
			return
		case "/api/sync-profile":
			a.handleSyncProfileAPI(w, r)
			return
		case "/api/verify-password":
			a.handleVerifyPasswordAPI(w, r)
			return
		case "/api/clear-password":
			a.handleClearPasswordAPI(w, r)
			return
		case "/api/update-profile":
			a.handleUpdateProfileAPI(w, r)
			return
		case "/api/update-email":
			a.handleUpdateEmailAPI(w, r)
			return
		case "/api/verify-email":
			a.handleVerifyEmailAPI(w, r)
			return
		case "/api/app-passwords/list":
			a.handleListAppPasswordsAPI(w, r)
			return
		case "/api/app-passwords/create":
			a.handleCreateAppPasswordAPI(w, r)
			return
		case "/api/app-passwords/revoke":
			a.handleRevokeAppPasswordAPI(w, r)
			return
		case "/api/reset-password":
			a.handleResetPasswordAPI(w, r)
			return
		case "/api/confirm-reset":
			a.handleConfirmResetAPI(w, r)
			return
		case "/api/deactivate":
			a.handleDeactivateAPI(w, r)
			return
		case "/api/disconnect":
			a.handleDisconnectAPI(w, r)
			return
		case "/logout":
			sess := a.readSession(r)
			a.clearSessionCookie(w)
			if sess == nil || sess.Orcid != "" {
				a.clearCrossSiteCookies(w)
			}
			a.setSsoPauseCookie(w)
			http.Redirect(w, r, "/", http.StatusFound)
			return
		}
	}
	a.proxy.ServeHTTP(w, r)
}

func (a *app) signSession(p sessionPayload) string {
	b, _ := json.Marshal(p)
	data := base64.RawURLEncoding.EncodeToString(b)
	mac := hmac.New(sha256.New, a.sessionSecret)
	mac.Write([]byte(data))
	sig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return data + "." + sig
}

func (a *app) readSession(r *http.Request) *sessionPayload {
	c, err := r.Cookie("os_pds_session")
	if err != nil {
		return nil
	}
	parts := strings.SplitN(c.Value, ".", 2)
	if len(parts) != 2 {
		return nil
	}
	mac := hmac.New(sha256.New, a.sessionSecret)
	mac.Write([]byte(parts[0]))
	expected := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	if !hmac.Equal([]byte(parts[1]), []byte(expected)) {
		return nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil
	}
	var p sessionPayload
	if err := json.Unmarshal(raw, &p); err != nil || p.Exp < time.Now().Unix() {
		return nil
	}
	if p.Orcid != "" {
		if pause, err := r.Cookie("os_sso_pause"); err == nil && pause.Value != "" {
			return nil
		}
	}
	return &p
}

func (a *app) setSessionCookie(w http.ResponseWriter, p sessionPayload) {
	http.SetCookie(w, &http.Cookie{
		Name:     "os_pds_session",
		Value:    a.signSession(p),
		Path:     "/",
		MaxAge:   86400,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteLaxMode,
	})
}

func (a *app) clearSessionCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     "os_pds_session",
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteLaxMode,
	})
}

func (a *app) clearCrossSiteCookies(w http.ResponseWriter) {
	for _, name := range []string{"os_session", "pp-lic", "os_orcid", "connect.sid"} {
		if a.baseDomain != "" {
			http.SetCookie(w, &http.Cookie{
				Name:     name,
				Value:    "",
				Domain:   "." + a.baseDomain,
				Path:     "/",
				MaxAge:   -1,
				Secure:   true,
				SameSite: http.SameSiteLaxMode,
			})
		}
		http.SetCookie(w, &http.Cookie{
			Name:     name,
			Value:    "",
			Path:     "/",
			MaxAge:   -1,
			Secure:   true,
			SameSite: http.SameSiteLaxMode,
		})
	}
}

func (a *app) clearSsoPauseCookie(w http.ResponseWriter) {
	if a.baseDomain != "" {
		http.SetCookie(w, &http.Cookie{
			Name:     "os_sso_pause",
			Value:    "",
			Domain:   "." + a.baseDomain,
			Path:     "/",
			MaxAge:   -1,
			Secure:   true,
			SameSite: http.SameSiteLaxMode,
		})
	}
	http.SetCookie(w, &http.Cookie{
		Name:     "os_sso_pause",
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		Secure:   true,
		SameSite: http.SameSiteLaxMode,
	})
}

func (a *app) setSsoPauseCookie(w http.ResponseWriter) {
	buf := make([]byte, 6)
	_, _ = rand.Read(buf)
	http.SetCookie(w, &http.Cookie{
		Name:     "os_sso_pause",
		Value:    hex.EncodeToString(buf),
		Domain:   "." + a.baseDomain,
		Path:     "/",
		MaxAge:   604800,
		HttpOnly: false,
		Secure:   true,
		SameSite: http.SameSiteLaxMode,
	})
}

func (a *app) handleOrcidStart(w http.ResponseWriter, r *http.Request) {
	if a.orcidID == "" {
		http.Error(w, "ORCID is not configured", http.StatusInternalServerError)
		return
	}
	a.clearSsoPauseCookie(w)
	stateBuf := make([]byte, 16)
	_, _ = rand.Read(stateBuf)
	state := hex.EncodeToString(stateBuf)
	http.SetCookie(w, &http.Cookie{
		Name:     "os_orcid_state",
		Value:    state,
		Path:     "/",
		MaxAge:   600,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteLaxMode,
	})
	redirectURI := fmt.Sprintf("https://%s/auth/orcid/callback", a.hostname)
	u := fmt.Sprintf(
		"https://orcid.org/oauth/authorize?client_id=%s&response_type=code&scope=/authenticate&redirect_uri=%s&state=%s",
		url.QueryEscape(a.orcidID),
		url.QueryEscape(redirectURI),
		url.QueryEscape(state),
	)
	http.Redirect(w, r, u, http.StatusFound)
}

func (a *app) handleOrcidCallback(w http.ResponseWriter, r *http.Request) {
	code := r.URL.Query().Get("code")
	state := r.URL.Query().Get("state")
	stateCookie, err := r.Cookie("os_orcid_state")
	if code == "" || err != nil || stateCookie.Value != state {
		http.Redirect(w, r, "/?error=orcid_state", http.StatusFound)
		return
	}

	redirectURI := fmt.Sprintf("https://%s/auth/orcid/callback", a.hostname)
	form := url.Values{
		"client_id":     {a.orcidID},
		"client_secret": {a.orcidSecret},
		"grant_type":    {"authorization_code"},
		"code":          {code},
		"redirect_uri":  {redirectURI},
	}
	resp, err := http.PostForm("https://orcid.org/oauth/token", form)
	if err != nil {
		http.Redirect(w, r, "/?error=orcid_exchange", http.StatusFound)
		return
	}
	defer resp.Body.Close()

	var tok struct {
		Orcid       string `json:"orcid"`
		Name        string `json:"name"`
		AccessToken string `json:"access_token"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&tok); err != nil || tok.Orcid == "" {
		http.Redirect(w, r, "/?error=orcid_token", http.StatusFound)
		return
	}

	email := fetchOrcidEmail(tok.Orcid, tok.AccessToken)
	affiliation := fetchOrcidAffiliation(tok.Orcid)

	if a.getLink(tok.Orcid) == nil && email != "" {
		if existingDID, existingHandle := a.findCocoonAccountByEmail(email); existingDID != "" {
			_, _ = a.db.Exec(
				`INSERT INTO openscience_orcid_links (orcid, did, handle, provider, status)
				 VALUES ($1, $2, $3, 'cocoon', 'profile_synced')
				 ON CONFLICT (orcid) DO NOTHING`,
				tok.Orcid, existingDID, existingHandle,
			)
		}
	}

	a.clearSsoPauseCookie(w)
	a.setSessionCookie(w, sessionPayload{
		Orcid:       tok.Orcid,
		Name:        strings.TrimSpace(tok.Name),
		Email:       email,
		Affiliation: affiliation,
		Exp:         time.Now().Add(24 * time.Hour).Unix(),
	})
	http.Redirect(w, r, "/", http.StatusFound)
}

func fetchOrcidEmail(orcid, token string) string {
	req, _ := http.NewRequest("GET", fmt.Sprintf("https://pub.orcid.org/v3.0/%s/email", url.PathEscape(orcid)), nil)
	req.Header.Set("Accept", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	client := &http.Client{Timeout: 4 * time.Second}
	resp, err := client.Do(req)
	if err != nil || resp.StatusCode != 200 {
		return ""
	}
	defer resp.Body.Close()
	var data struct {
		Email []struct {
			Email    string `json:"email"`
			Verified bool   `json:"verified"`
			Primary  bool   `json:"primary"`
		} `json:"email"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&data); err != nil {
		return ""
	}
	for _, e := range data.Email {
		if e.Verified && e.Primary && e.Email != "" {
			return strings.ToLower(strings.TrimSpace(e.Email))
		}
	}
	for _, e := range data.Email {
		if e.Verified && e.Email != "" {
			return strings.ToLower(strings.TrimSpace(e.Email))
		}
	}
	return ""
}

func fetchOrcidAffiliation(orcid string) string {
	req, _ := http.NewRequest("GET", fmt.Sprintf("https://pub.orcid.org/v3.0/%s/employments", url.PathEscape(orcid)), nil)
	req.Header.Set("Accept", "application/json")
	client := &http.Client{Timeout: 4 * time.Second}
	resp, err := client.Do(req)
	if err != nil || resp.StatusCode != 200 {
		return ""
	}
	defer resp.Body.Close()
	var data struct {
		AffiliationGroup []struct {
			Summaries []struct {
				EmploymentSummary *struct {
					RoleTitle    string `json:"role-title"`
					EndDate      any    `json:"end-date"`
					Organization struct {
						Name string `json:"name"`
					} `json:"organization"`
				} `json:"employment-summary"`
			} `json:"summaries"`
		} `json:"affiliation-group"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&data); err != nil {
		return ""
	}
	for _, g := range data.AffiliationGroup {
		for _, s := range g.Summaries {
			if s.EmploymentSummary != nil && s.EmploymentSummary.EndDate == nil && s.EmploymentSummary.Organization.Name != "" {
				org := strings.TrimSpace(s.EmploymentSummary.Organization.Name)
				role := strings.TrimSpace(s.EmploymentSummary.RoleTitle)
				if role != "" {
					return fmt.Sprintf("%s at %s", role, org)
				}
				return org
			}
		}
	}
	return ""
}

func (a *app) findCocoonAccountByEmail(email string) (string, string) {
	var did, handle string
	err := a.db.QueryRow(
		`SELECT a.did, a.handle
		 FROM actors a
		 JOIN repos r ON r.did = a.did
		 WHERE lower(r.email) = lower($1)
		 LIMIT 1`,
		email,
	).Scan(&did, &handle)
	if err != nil {
		return "", ""
	}
	return did, handle
}

func (a *app) getLink(orcid string) *orcidLinkRow {
	if orcid == "" {
		return nil
	}
	var row orcidLinkRow
	err := a.db.QueryRow(
		`SELECT orcid, did, handle, provider, COALESCE(app_password_enc, '') FROM openscience_orcid_links WHERE orcid = $1 LIMIT 1`,
		orcid,
	).Scan(&row.Orcid, &row.DID, &row.Handle, &row.Provider, &row.AppPasswordEnc)
	if err != nil {
		return nil
	}
	return &row
}

func (a *app) resolveAccount(sess *sessionPayload) *orcidLinkRow {
	if sess == nil {
		return nil
	}
	if sess.Orcid != "" {
		return a.getLink(sess.Orcid)
	}
	if sess.DID == "" {
		return nil
	}
	var did, handle string
	err := a.db.QueryRow(`SELECT did, handle FROM actors WHERE did = $1 LIMIT 1`, sess.DID).Scan(&did, &handle)
	if err != nil || did == "" {
		return nil
	}
	return &orcidLinkRow{
		DID:      did,
		Handle:   handle,
		Provider: "cocoon",
	}
}

func (a *app) handleCocoonLoginAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		Identifier string `json:"identifier"`
		Password   string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid request."})
		return
	}
	ident := strings.TrimPrefix(strings.TrimSpace(req.Identifier), "@")
	if ident == "" || strings.TrimSpace(req.Password) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Handle or email and password are required."})
		return
	}
	body, _ := json.Marshal(map[string]string{"identifier": ident, "password": req.Password})
	client := &http.Client{Timeout: 8 * time.Second}
	resp, err := client.Post(cocoonInternalURL+"/xrpc/com.atproto.server.createSession", "application/json", bytes.NewReader(body))
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "Could not reach PDS."})
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Invalid handle, email, or password."})
		return
	}
	var res struct {
		DID    string `json:"did"`
		Handle string `json:"handle"`
		Email  string `json:"email"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&res); err != nil || res.DID == "" {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "Could not complete sign-in."})
		return
	}
	a.setSessionCookie(w, sessionPayload{
		DID:    res.DID,
		Handle: res.Handle,
		Email:  res.Email,
		Exp:    time.Now().Add(24 * time.Hour).Unix(),
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "did": res.DID, "handle": res.Handle})
}

func (a *app) handlePublicResetPasswordAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		Email string `json:"email"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.Email) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Enter your account email."})
		return
	}
	email := strings.ToLower(strings.TrimSpace(req.Email))
	client := &http.Client{Timeout: 8 * time.Second}
	rBody, _ := json.Marshal(map[string]string{"email": email})
	resp, err := client.Post(cocoonInternalURL+"/xrpc/com.atproto.server.requestPasswordReset", "application/json", bytes.NewReader(rBody))
	if err != nil || resp.StatusCode >= 300 {
		if resp != nil {
			_ = resp.Body.Close()
		}
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "Could not send reset email right now."})
		return
	}
	_ = resp.Body.Close()
	writeJSON(w, http.StatusOK, map[string]string{"email": email})
}

func (a *app) encryptSecret(plain string) string {
	if plain == "" || len(a.sessionSecret) == 0 {
		return ""
	}
	key := sha256.Sum256(a.sessionSecret)
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return ""
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return ""
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return ""
	}
	sealed := gcm.Seal(nonce, nonce, []byte(plain), nil)
	return base64.RawURLEncoding.EncodeToString(sealed)
}

func (a *app) decryptSecret(enc string) string {
	if enc == "" || len(a.sessionSecret) == 0 {
		return ""
	}
	raw, err := base64.RawURLEncoding.DecodeString(enc)
	if err != nil {
		return ""
	}
	key := sha256.Sum256(a.sessionSecret)
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return ""
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil || len(raw) < gcm.NonceSize() {
		return ""
	}
	plain, err := gcm.Open(nil, raw[:gcm.NonceSize()], raw[gcm.NonceSize():], nil)
	if err != nil {
		return ""
	}
	return string(plain)
}

func (a *app) saveExternalAppPassword(orcid, pw string) {
	if enc := a.encryptSecret(strings.TrimSpace(pw)); enc != "" {
		_, _ = a.db.Exec(`UPDATE openscience_orcid_links SET app_password_enc = $1, updated_at = NOW() WHERE orcid = $2 AND provider = 'external'`, enc, orcid)
	}
}

func (a *app) clearExternalAppPassword(orcid string) {
	_, _ = a.db.Exec(`UPDATE openscience_orcid_links SET app_password_enc = '', updated_at = NOW() WHERE orcid = $1`, orcid)
}

func (a *app) resolveWritePassword(existing *orcidLinkRow, provided string) (string, bool) {
	if p := strings.TrimSpace(provided); p != "" {
		return p, false
	}
	if existing != nil && existing.Provider == "external" && existing.AppPasswordEnc != "" {
		if dec := a.decryptSecret(existing.AppPasswordEnc); dec != "" {
			return dec, true
		}
	}
	return "", false
}

func (a *app) getPubPubProfileURL(orcid string) string {
	if a.pubpubDB == nil || orcid == "" {
		return ""
	}
	var slug string
	err := a.pubpubDB.QueryRow(`SELECT COALESCE(slug, '') FROM "Users" WHERE orcid = $1 LIMIT 1`, orcid).Scan(&slug)
	if err != nil || strings.TrimSpace(slug) == "" {
		return ""
	}
	return "https://journals.openscience.ph/user/" + strings.TrimSpace(slug)
}

var (
	nonLabelRe = regexp.MustCompile(`[^a-z0-9-]+`)
	accentRepl = strings.NewReplacer(
		"á", "a", "à", "a", "â", "a", "ä", "a", "ã", "a", "å", "a",
		"é", "e", "è", "e", "ê", "e", "ë", "e",
		"í", "i", "ì", "i", "î", "i", "ï", "i",
		"ó", "o", "ò", "o", "ô", "o", "ö", "o", "õ", "o",
		"ú", "u", "ù", "u", "û", "u", "ü", "u",
		"ñ", "n", "ç", "c",
	)
)

func sanitizeLabel(raw string) string {
	s := accentRepl.Replace(strings.ToLower(strings.TrimSpace(raw)))
	label := nonLabelRe.ReplaceAllString(s, "")
	label = strings.Trim(label, "-")
	if len(label) > maxHandleLen {
		label = label[:maxHandleLen]
	}
	if len(label) == 1 || len(label) == 2 {
		label = label + "-ph"
	}
	if len(label) < minHandleLen || reservedHandles[label] {
		rnd := make([]byte, 3)
		_, _ = rand.Read(rnd)
		label = "os" + hex.EncodeToString(rnd)
	}
	return label
}

func (a *app) allowedDomainsForUser(orcid string) []string {
	domains := []string{a.baseDomain}
	if len(a.extraDomains) == 0 {
		return domains
	}
	if len(a.allowedOrcids) > 0 && !a.allowedOrcids[orcid] {
		return domains
	}
	return append(domains, a.extraDomains...)
}

func (a *app) resolveHandleDomain(rawHandle, requestedDomain, orcid string) (string, string, string) {
	allowed := a.allowedDomainsForUser(orcid)
	chosen := a.baseDomain
	reqDom := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(requestedDomain), "."))
	for _, d := range allowed {
		if reqDom != "" && strings.EqualFold(reqDom, d) {
			chosen = d
			break
		}
	}
	h := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(rawHandle, "@")))
	for _, d := range allowed {
		if strings.HasSuffix(h, "."+d) {
			if reqDom == "" {
				chosen = d
			}
			h = strings.TrimSuffix(h, "."+d)
			break
		}
	}
	label := sanitizeLabel(h)
	return label, chosen, label + "." + chosen
}

func (a *app) domainOfHandle(handle string) string {
	h := strings.ToLower(strings.TrimSpace(handle))
	for _, d := range append([]string{a.baseDomain}, a.extraDomains...) {
		if strings.HasSuffix(h, "."+d) {
			return d
		}
	}
	return a.baseDomain
}

func (a *app) zoneIDForDomain(domain string) string {
	d := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(domain), "."))
	if d == "" || strings.EqualFold(d, a.baseDomain) {
		return a.cfZoneID
	}
	a.cfZoneMu.RLock()
	if z, ok := a.cfZoneCache[d]; ok {
		a.cfZoneMu.RUnlock()
		return z
	}
	a.cfZoneMu.RUnlock()
	if a.cfToken == "" {
		return ""
	}
	client := &http.Client{Timeout: 5 * time.Second}
	req, _ := http.NewRequest("GET", "https://api.cloudflare.com/client/v4/zones?name="+url.QueryEscape(d), nil)
	req.Header.Set("Authorization", "Bearer "+a.cfToken)
	resp, err := client.Do(req)
	if err != nil || resp.StatusCode != 200 {
		if resp != nil {
			_ = resp.Body.Close()
		}
		return ""
	}
	defer resp.Body.Close()
	var res struct {
		Result []struct {
			ID string `json:"id"`
		} `json:"result"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&res); err == nil && len(res.Result) > 0 {
		a.cfZoneMu.Lock()
		a.cfZoneCache[d] = res.Result[0].ID
		a.cfZoneMu.Unlock()
		return res.Result[0].ID
	}
	return ""
}

func (a *app) isHandleFree(fullHandle string) bool {
	var count int
	_ = a.db.QueryRow(`SELECT COUNT(*) FROM actors WHERE lower(handle) = lower($1)`, fullHandle).Scan(&count)
	if count > 0 {
		return false
	}
	_ = a.db.QueryRow(`SELECT COUNT(*) FROM openscience_orcid_links WHERE lower(handle) = lower($1)`, fullHandle).Scan(&count)
	if count > 0 {
		return false
	}
	if a.pubpubDB != nil && strings.EqualFold(a.domainOfHandle(fullHandle), a.baseDomain) {
		label := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(fullHandle)), "."+strings.ToLower(a.baseDomain))
		if label != "" {
			var ppCount int
			_ = a.pubpubDB.QueryRow(`SELECT COUNT(*) FROM "Communities" WHERE lower(subdomain) = lower($1)`, label).Scan(&ppCount)
			if ppCount > 0 {
				return false
			}
			_ = a.pubpubDB.QueryRow(`SELECT COUNT(*) FROM "Orgs" WHERE lower(slug) = lower($1)`, label).Scan(&ppCount)
			if ppCount > 0 {
				return false
			}
		}
	}
	zoneID := a.zoneIDForDomain(a.domainOfHandle(fullHandle))
	if a.cfToken != "" && zoneID != "" {
		txtName := "_atproto." + fullHandle
		req, _ := http.NewRequest("GET", fmt.Sprintf("https://api.cloudflare.com/client/v4/zones/%s/dns_records?type=TXT&name=%s", zoneID, url.QueryEscape(txtName)), nil)
		req.Header.Set("Authorization", "Bearer "+a.cfToken)
		client := &http.Client{Timeout: 4 * time.Second}
		resp, err := client.Do(req)
		if err == nil {
			var cf struct {
				Result []any `json:"result"`
			}
			_ = json.NewDecoder(resp.Body).Decode(&cf)
			_ = resp.Body.Close()
			if len(cf.Result) > 0 {
				return false
			}
		}
	}
	return true
}

func (a *app) resolveAvailableLabel(firstName string) string {
	base := sanitizeLabel(firstName)
	for i := 0; i < 15; i++ {
		cand := base
		if i > 0 {
			suf := fmt.Sprintf("%d", i+1)
			head := base
			if len(head) > maxHandleLen-len(suf) {
				head = head[:maxHandleLen-len(suf)]
			}
			cand = strings.TrimRight(head, "-") + suf
		}
		if len(cand) < minHandleLen || reservedHandles[cand] {
			continue
		}
		if a.isHandleFree(cand + "." + a.baseDomain) {
			return cand
		}
	}
	return base
}

func friendlyCocoonError(raw string) string {
	lower := strings.ToLower(raw)
	switch {
	case strings.Contains(lower, "email") && (strings.Contains(lower, "exist") || strings.Contains(lower, "taken") || strings.Contains(lower, "use")):
		return "An account with this email already exists."
	case strings.Contains(lower, "handle") || strings.Contains(lower, "reserved"):
		return "That handle is unavailable. Please try a different one."
	case strings.Contains(lower, "password"):
		return "Please choose a stronger password (at least 8 characters)."
	default:
		return "Could not create your account right now. Please try again."
	}
}

func (a *app) handleLinkExistingAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	sess := a.readSession(r)
	if sess == nil {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Please sign in with ORCID first."})
		return
	}

	var req struct {
		ExistingHandle string `json:"existingHandle"`
		DesiredHandle  string `json:"desiredHandle"`
		Domain         string `json:"domain"`
		Password       string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid request."})
		return
	}

	existingHandle := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(req.ExistingHandle, "@")))
	if existingHandle == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Enter your current Bluesky handle."})
		return
	}
	if !strings.Contains(existingHandle, ".") {
		existingHandle = existingHandle + ".bsky.social"
	}

	client := &http.Client{Timeout: 6 * time.Second}
	resResp, err := client.Get("https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=" + url.QueryEscape(existingHandle))
	if err != nil || resResp.StatusCode != 200 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Could not find that Bluesky handle."})
		return
	}
	var resolved struct {
		DID string `json:"did"`
	}
	_ = json.NewDecoder(resResp.Body).Decode(&resolved)
	_ = resResp.Body.Close()
	if resolved.DID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Could not resolve that Bluesky account."})
		return
	}

	var cocoonHandle string
	_ = a.db.QueryRow(`SELECT COALESCE(handle, '') FROM actors WHERE did = $1 LIMIT 1`, resolved.DID).Scan(&cocoonHandle)
	if cocoonHandle != "" {
		_, err = a.db.Exec(
			`INSERT INTO openscience_orcid_links (orcid, did, handle, provider, status)
			 VALUES ($1, $2, $3, 'cocoon', 'profile_synced')
			 ON CONFLICT (orcid) DO UPDATE SET did = EXCLUDED.did, handle = EXCLUDED.handle, provider = 'cocoon', status = 'profile_synced', updated_at = NOW()`,
			sess.Orcid, resolved.DID, cocoonHandle,
		)
		if err != nil {
			writeJSON(w, http.StatusConflict, map[string]string{"error": "That Bluesky account is already linked."})
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"handle": cocoonHandle, "provider": "cocoon"})
		return
	}

	_, targetDomain, fullHandle := a.resolveHandleDomain(req.DesiredHandle, req.Domain, sess.Orcid)
	var cocoonCount int
	_ = a.db.QueryRow(`SELECT COUNT(*) FROM actors WHERE lower(handle) = lower($1)`, fullHandle).Scan(&cocoonCount)
	if cocoonCount > 0 {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "That handle is already hosted on Cocoon."})
		return
	}
	zoneID := a.zoneIDForDomain(targetDomain)
	if a.cfToken == "" || zoneID == "" {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "DNS handle linking is not configured for " + targetDomain + "."})
		return
	}

	// Upsert _atproto.<handle> TXT record (accommodating retries / same-user merges)
	txtName := "_atproto." + fullHandle
	listReq, _ := http.NewRequest("GET", fmt.Sprintf("https://api.cloudflare.com/client/v4/zones/%s/dns_records?type=TXT&name=%s", zoneID, url.QueryEscape(txtName)), nil)
	listReq.Header.Set("Authorization", "Bearer "+a.cfToken)
	var existingRecID string
	if lResp, lErr := client.Do(listReq); lErr == nil {
		var cf struct {
			Result []struct {
				ID string `json:"id"`
			} `json:"result"`
		}
		_ = json.NewDecoder(lResp.Body).Decode(&cf)
		_ = lResp.Body.Close()
		if len(cf.Result) > 0 {
			existingRecID = cf.Result[0].ID
		}
	}

	dnsPayload, _ := json.Marshal(map[string]any{
		"type":    "TXT",
		"name":    txtName,
		"content": fmt.Sprintf(`"did=%s"`, resolved.DID),
		"ttl":     1,
	})
	method := "POST"
	cfURL := fmt.Sprintf("https://api.cloudflare.com/client/v4/zones/%s/dns_records", zoneID)
	if existingRecID != "" {
		method = "PUT"
		cfURL = cfURL + "/" + existingRecID
	}
	dReq, _ := http.NewRequest(method, cfURL, bytes.NewReader(dnsPayload))
	dReq.Header.Set("Authorization", "Bearer "+a.cfToken)
	dReq.Header.Set("Content-Type", "application/json")
	dResp, err := client.Do(dReq)
	if err != nil || dResp.StatusCode >= 300 {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "Could not update DNS handle record."})
		return
	}
	_ = dResp.Body.Close()

	_, err = a.db.Exec(
		`INSERT INTO openscience_orcid_links (orcid, did, handle, provider, status)
		 VALUES ($1, $2, $3, 'external', 'profile_synced')
		 ON CONFLICT (orcid) DO UPDATE SET did = EXCLUDED.did, handle = EXCLUDED.handle, provider = 'external', status = 'profile_synced', updated_at = NOW()`,
		sess.Orcid, resolved.DID, fullHandle,
	)
	if err != nil {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "That Bluesky account is already linked."})
		return
	}

	var warning string
	if pw := strings.TrimSpace(req.Password); pw != "" {
		pdsURL := a.resolvePDS("external", resolved.DID)
		jwt, errMsg := a.pdsCreateSession(pdsURL, resolved.DID, pw)
		if errMsg != "" {
			warning = "Account linked, but Bluesky rejected the App Password: " + errMsg
		} else {
			a.saveExternalAppPassword(sess.Orcid, pw)
			if uErr := a.pdsUpdateHandleWithRetry(pdsURL, jwt, fullHandle, resolved.DID); uErr != "" {
				warning = "Account linked, but Bluesky could not switch handle yet: " + uErr
			}
		}
	}

	resp := map[string]string{"handle": fullHandle, "provider": "external"}
	if warning != "" {
		resp["warning"] = warning
	}
	writeJSON(w, http.StatusOK, resp)
}

func (a *app) pdsCreateSession(pdsURL, identifier, password string) (string, string) {
	pw := strings.TrimSpace(password)
	if pw == "" {
		return "", "Password is required."
	}
	client := &http.Client{Timeout: 10 * time.Second}
	sBody, _ := json.Marshal(map[string]string{"identifier": identifier, "password": pw})
	sResp, err := client.Post(pdsURL+"/xrpc/com.atproto.server.createSession", "application/json", bytes.NewReader(sBody))
	if err != nil {
		return "", "Could not reach Bluesky server."
	}
	defer sResp.Body.Close()
	if sResp.StatusCode != 200 {
		var pErr struct {
			Error   string `json:"error"`
			Message string `json:"message"`
		}
		_ = json.NewDecoder(sResp.Body).Decode(&pErr)
		if pErr.Error == "AuthFactorTokenRequired" {
			return "", "Two-factor authentication is enabled on Bluesky. Create an App Password instead."
		}
		if pErr.Message != "" {
			return "", pErr.Message
		}
		return "", "Incorrect password or App Password."
	}
	var sData struct {
		AccessJwt string `json:"accessJwt"`
	}
	_ = json.NewDecoder(sResp.Body).Decode(&sData)
	return sData.AccessJwt, ""
}

func (a *app) pdsUpdateHandle(pdsURL, accessJwt, newHandle string) string {
	client := &http.Client{Timeout: 10 * time.Second}
	uBody, _ := json.Marshal(map[string]string{"handle": newHandle})
	uReq, _ := http.NewRequest("POST", pdsURL+"/xrpc/com.atproto.identity.updateHandle", bytes.NewReader(uBody))
	uReq.Header.Set("Content-Type", "application/json")
	uReq.Header.Set("Authorization", "Bearer "+accessJwt)
	uResp, err := client.Do(uReq)
	if err != nil {
		return "Could not reach Bluesky server to update handle."
	}
	defer uResp.Body.Close()
	if uResp.StatusCode >= 300 {
		var pErr struct {
			Error   string `json:"error"`
			Message string `json:"message"`
		}
		_ = json.NewDecoder(uResp.Body).Decode(&pErr)
		if pErr.Message != "" {
			return pErr.Message
		}
		return "Could not update handle on Bluesky yet (DNS may still be propagating)."
	}
	return ""
}

func (a *app) waitForTxtDNS(handle, expectedDID string) {
	client := &http.Client{Timeout: 3 * time.Second}
	qName := "_atproto." + handle
	target := "did=" + expectedDID
	for i := 0; i < 5; i++ {
		resp, err := client.Get("https://dns.google/resolve?name=" + url.QueryEscape(qName) + "&type=TXT")
		if err == nil {
			var res struct {
				Answer []struct {
					Data string `json:"data"`
				} `json:"Answer"`
			}
			_ = json.NewDecoder(resp.Body).Decode(&res)
			_ = resp.Body.Close()
			for _, ans := range res.Answer {
				if strings.Contains(ans.Data, target) {
					return
				}
			}
		}
		time.Sleep(1500 * time.Millisecond)
	}
}

func (a *app) pdsUpdateHandleWithRetry(pdsURL, accessJwt, newHandle, expectedDID string) string {
	a.waitForTxtDNS(newHandle, expectedDID)
	var errMsg string
	for i := 0; i < 3; i++ {
		errMsg = a.pdsUpdateHandle(pdsURL, accessJwt, newHandle)
		if errMsg == "" {
			return ""
		}
		time.Sleep(1500 * time.Millisecond)
	}
	return errMsg
}

func (a *app) handleVerifyPasswordAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	sess := a.readSession(r)
	if sess == nil {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Please sign in first."})
		return
	}
	existing := a.resolveAccount(sess)
	if existing == nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "No linked account found."})
		return
	}
	var req struct {
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid request."})
		return
	}
	pdsURL := a.resolvePDS(existing.Provider, existing.DID)
	if _, errMsg := a.pdsCreateSession(pdsURL, existing.DID, req.Password); errMsg != "" {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": errMsg})
		return
	}
	if existing.Provider == "external" {
		a.saveExternalAppPassword(sess.Orcid, req.Password)
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (a *app) handleClearPasswordAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	sess := a.readSession(r)
	if sess == nil {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Please sign in with ORCID first."})
		return
	}
	a.clearExternalAppPassword(sess.Orcid)
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (a *app) resolvePDS(provider, did string) string {
	if provider != "external" {
		return cocoonInternalURL
	}
	client := &http.Client{Timeout: 4 * time.Second}
	resp, err := client.Get("https://plc.directory/" + url.PathEscape(did))
	if err != nil || resp.StatusCode != 200 {
		if resp != nil {
			_ = resp.Body.Close()
		}
		return "https://bsky.social"
	}
	defer resp.Body.Close()
	var doc struct {
		Service []struct {
			ID              string `json:"id"`
			ServiceEndpoint string `json:"serviceEndpoint"`
		} `json:"service"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&doc); err == nil {
		for _, s := range doc.Service {
			if s.ID == "#atproto_pds" && s.ServiceEndpoint != "" {
				return strings.TrimRight(s.ServiceEndpoint, "/")
			}
		}
	}
	return "https://bsky.social"
}

func (a *app) handleUpdateHandleAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	sess := a.readSession(r)
	if sess == nil {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Please sign in first."})
		return
	}
	existing := a.resolveAccount(sess)
	if existing == nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "No linked account found."})
		return
	}

	var req struct {
		Handle   string `json:"handle"`
		Domain   string `json:"domain"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid request."})
		return
	}

	_, targetDomain, newHandle := a.resolveHandleDomain(req.Handle, req.Domain, sess.Orcid)
	pw, fromDB := a.resolveWritePassword(existing, req.Password)
	if strings.EqualFold(newHandle, existing.Handle) && (existing.Provider != "external" || pw == "") {
		writeJSON(w, http.StatusOK, map[string]string{"handle": existing.Handle})
		return
	}

	client := &http.Client{Timeout: 8 * time.Second}
	if existing.Provider == "external" {
		if pw == "" {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Enter and verify your Bluesky App Password first."})
			return
		}
		pdsURL := a.resolvePDS("external", existing.DID)
		jwt, errMsg := a.pdsCreateSession(pdsURL, existing.DID, pw)
		if errMsg != "" {
			if fromDB {
				a.clearExternalAppPassword(sess.Orcid)
				errMsg = "Saved Bluesky App Password was rejected or revoked. Please enter a new App Password."
			}
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": errMsg})
			return
		}
		if !fromDB {
			a.saveExternalAppPassword(sess.Orcid, pw)
		}

		var cocoonCount int
		_ = a.db.QueryRow(`SELECT COUNT(*) FROM actors WHERE lower(handle) = lower($1)`, newHandle).Scan(&cocoonCount)
		if cocoonCount > 0 {
			writeJSON(w, http.StatusConflict, map[string]string{"error": "That handle is already in use on Cocoon."})
			return
		}
		zoneID := a.zoneIDForDomain(targetDomain)
		if a.cfToken == "" || zoneID == "" {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "DNS handle linking is not configured for " + targetDomain + "."})
			return
		}

		// Create/update new _atproto.<newHandle> TXT record first
		newTxt := "_atproto." + newHandle
		var existingRecID string
		listReq, _ := http.NewRequest("GET", fmt.Sprintf("https://api.cloudflare.com/client/v4/zones/%s/dns_records?type=TXT&name=%s", zoneID, url.QueryEscape(newTxt)), nil)
		listReq.Header.Set("Authorization", "Bearer "+a.cfToken)
		if lResp, lErr := client.Do(listReq); lErr == nil {
			var cf struct {
				Result []struct {
					ID string `json:"id"`
				} `json:"result"`
			}
			_ = json.NewDecoder(lResp.Body).Decode(&cf)
			_ = lResp.Body.Close()
			if len(cf.Result) > 0 {
				existingRecID = cf.Result[0].ID
			}
		}

		dnsPayload, _ := json.Marshal(map[string]any{
			"type":    "TXT",
			"name":    newTxt,
			"content": fmt.Sprintf(`"did=%s"`, existing.DID),
			"ttl":     1,
		})
		method := "POST"
		cfURL := fmt.Sprintf("https://api.cloudflare.com/client/v4/zones/%s/dns_records", zoneID)
		if existingRecID != "" {
			method = "PUT"
			cfURL = cfURL + "/" + existingRecID
		}
		dReq, _ := http.NewRequest(method, cfURL, bytes.NewReader(dnsPayload))
		dReq.Header.Set("Authorization", "Bearer "+a.cfToken)
		dReq.Header.Set("Content-Type", "application/json")
		dResp, err := client.Do(dReq)
		if err != nil || dResp.StatusCode >= 300 {
			writeJSON(w, http.StatusBadGateway, map[string]string{"error": "Could not update DNS handle record."})
			return
		}
		_ = dResp.Body.Close()

		if uErr := a.pdsUpdateHandleWithRetry(pdsURL, jwt, newHandle, existing.DID); uErr != "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": uErr})
			return
		}

		_, _ = a.db.Exec(
			`UPDATE openscience_orcid_links SET handle = $1, updated_at = NOW() WHERE orcid = $2`,
			newHandle, sess.Orcid,
		)

		// Remove old TXT record after new one is saved (only if handle changed)
		if !strings.EqualFold(newHandle, existing.Handle) {
			oldZoneID := a.zoneIDForDomain(a.domainOfHandle(existing.Handle))
			oldTxt := "_atproto." + existing.Handle
			if oldZoneID != "" {
				oldReq, _ := http.NewRequest("GET", fmt.Sprintf("https://api.cloudflare.com/client/v4/zones/%s/dns_records?type=TXT&name=%s", oldZoneID, url.QueryEscape(oldTxt)), nil)
				oldReq.Header.Set("Authorization", "Bearer "+a.cfToken)
				if oResp, oErr := client.Do(oldReq); oErr == nil {
					var cf struct {
						Result []struct {
							ID string `json:"id"`
						} `json:"result"`
					}
					_ = json.NewDecoder(oResp.Body).Decode(&cf)
					_ = oResp.Body.Close()
					for _, rec := range cf.Result {
						delReq, _ := http.NewRequest("DELETE", fmt.Sprintf("https://api.cloudflare.com/client/v4/zones/%s/dns_records/%s", oldZoneID, rec.ID), nil)
						delReq.Header.Set("Authorization", "Bearer "+a.cfToken)
						if delResp, dErr := client.Do(delReq); dErr == nil {
							_ = delResp.Body.Close()
						}
					}
				}
			}
		}

		writeJSON(w, http.StatusOK, map[string]string{"handle": newHandle})
		return
	}

	// Cocoon account: authenticate and call com.atproto.identity.updateHandle
	if pw == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Enter your password to rename your handle."})
		return
	}
	jwt, errMsg := a.pdsCreateSession(cocoonInternalURL, existing.DID, pw)
	if errMsg != "" {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": errMsg})
		return
	}
	sData := struct{ AccessJwt string }{AccessJwt: jwt}

	uBody, _ := json.Marshal(map[string]string{"handle": newHandle})
	uReq, _ := http.NewRequest("POST", cocoonInternalURL+"/xrpc/com.atproto.identity.updateHandle", bytes.NewReader(uBody))
	uReq.Header.Set("Content-Type", "application/json")
	uReq.Header.Set("Authorization", "Bearer "+sData.AccessJwt)
	uResp, err := client.Do(uReq)
	if err != nil || uResp.StatusCode != 200 {
		if uResp != nil {
			_ = uResp.Body.Close()
		}
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Could not update handle. It may already be taken."})
		return
	}
	_ = uResp.Body.Close()

	if sess.Orcid != "" {
		_, _ = a.db.Exec(
			`UPDATE openscience_orcid_links SET handle = $1, updated_at = NOW() WHERE orcid = $2`,
			newHandle, sess.Orcid,
		)
	}
	writeJSON(w, http.StatusOK, map[string]string{"handle": newHandle})
}

func (a *app) handleSyncProfileAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	sess := a.readSession(r)
	if sess == nil {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Please sign in first."})
		return
	}
	existing := a.resolveAccount(sess)
	if existing == nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "No linked account found."})
		return
	}
	var req struct {
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Password == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Enter your password (or Bluesky App Password) to sync."})
		return
	}

	pdsURL := a.resolvePDS(existing.Provider, existing.DID)
	client := &http.Client{Timeout: 10 * time.Second}
	sBody, _ := json.Marshal(map[string]string{"identifier": existing.DID, "password": req.Password})
	sResp, err := client.Post(pdsURL+"/xrpc/com.atproto.server.createSession", "application/json", bytes.NewReader(sBody))
	if err != nil || sResp.StatusCode != 200 {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Incorrect password or App Password."})
		return
	}
	var sData struct {
		AccessJwt string `json:"accessJwt"`
	}
	_ = json.NewDecoder(sResp.Body).Decode(&sData)
	_ = sResp.Body.Close()

	if err := a.syncProfileOnPDS(client, pdsURL, existing.DID, sData.AccessJwt, sess); err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "Could not sync profile right now."})
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (a *app) fetchAndUploadFavicon(client *http.Client, pdsURL, accessJwt, rawURL string) map[string]any {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Hostname() == "" {
		return nil
	}
	host := u.Hostname()
	candidates := []string{
		"https://www.google.com/s2/favicons?domain=" + url.QueryEscape(host) + "&sz=64",
		"https://icons.duckduckgo.com/ip3/" + url.PathEscape(host) + ".ico",
		"https://" + host + "/favicon.png",
		"https://" + host + "/favicon.ico",
	}
	fClient := &http.Client{Timeout: 4 * time.Second}
	var data []byte
	var ct string
	for _, favURL := range candidates {
		fReq, _ := http.NewRequest("GET", favURL, nil)
		fReq.Header.Set("User-Agent", "openscience-bluesky-bot")
		fResp, fErr := fClient.Do(fReq)
		if fErr != nil || fResp.StatusCode != 200 {
			if fResp != nil {
				_ = fResp.Body.Close()
			}
			continue
		}
		buf, _ := io.ReadAll(io.LimitReader(fResp.Body, 55*1024))
		cType := strings.ToLower(strings.TrimSpace(strings.Split(fResp.Header.Get("Content-Type"), ";")[0]))
		_ = fResp.Body.Close()
		if len(buf) == 0 || len(buf) > 50*1024 {
			continue
		}
		if !strings.HasPrefix(cType, "image/") {
			cType = strings.ToLower(http.DetectContentType(buf))
		}
		if strings.HasPrefix(cType, "image/") {
			data = buf
			ct = cType
			break
		}
	}
	if len(data) == 0 {
		return nil
	}
	uReq, _ := http.NewRequest("POST", pdsURL+"/xrpc/com.atproto.repo.uploadBlob", bytes.NewReader(data))
	uReq.Header.Set("Content-Type", ct)
	uReq.Header.Set("Authorization", "Bearer "+accessJwt)
	uReq.Header.Set("User-Agent", "openscience-bluesky-bot")
	uResp, err := client.Do(uReq)
	if err != nil || uResp.StatusCode != 200 {
		if uResp != nil {
			_ = uResp.Body.Close()
		}
		return nil
	}
	var br struct {
		Blob map[string]any `json:"blob"`
	}
	_ = json.NewDecoder(uResp.Body).Decode(&br)
	_ = uResp.Body.Close()
	return br.Blob
}

func (a *app) handleUpdateProfileAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	sess := a.readSession(r)
	if sess == nil {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Please sign in first."})
		return
	}
	existing := a.resolveAccount(sess)
	if existing == nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "No linked account found."})
		return
	}
	var displayName, description, password, linksJSON string
	var avatarBytes, bannerBytes []byte
	var avatarContentType, bannerContentType string
	var removeBanner bool

	ct := r.Header.Get("Content-Type")
	if strings.HasPrefix(ct, "multipart/form-data") {
		if err := r.ParseMultipartForm(8 << 20); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Image too large (max 8 MB total)."})
			return
		}
		displayName = r.FormValue("displayName")
		description = r.FormValue("description")
		password = r.FormValue("password")
		linksJSON = r.FormValue("links")
		removeBanner = r.FormValue("removeBanner") == "1"
		if f, fh, err := r.FormFile("avatar"); err == nil {
			defer f.Close()
			if fh.Size > 2<<20 {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Avatar image must be under 2 MB."})
				return
			}
			avatarBytes, _ = io.ReadAll(f)
			avatarContentType = fh.Header.Get("Content-Type")
			if avatarContentType == "" {
				avatarContentType = http.DetectContentType(avatarBytes)
			}
		}
		if f, fh, err := r.FormFile("banner"); err == nil {
			defer f.Close()
			if fh.Size > 2<<20 {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Banner image must be under 2 MB."})
				return
			}
			bannerBytes, _ = io.ReadAll(f)
			bannerContentType = fh.Header.Get("Content-Type")
			if bannerContentType == "" {
				bannerContentType = http.DetectContentType(bannerBytes)
			}
		}
	} else {
		var req struct {
			DisplayName string `json:"displayName"`
			Description string `json:"description"`
			Password    string `json:"password"`
			Links       string `json:"links"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid request."})
			return
		}
		displayName, description, password, linksJSON = req.DisplayName, req.Description, req.Password, req.Links
	}
	resolvedPW, fromDB := a.resolveWritePassword(existing, password)
	if resolvedPW == "" {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Enter your password (or Bluesky App Password) to save."})
		return
	}

	pdsURL := a.resolvePDS(existing.Provider, existing.DID)
	client := &http.Client{Timeout: 10 * time.Second}
	jwt, errMsg := a.pdsCreateSession(pdsURL, existing.DID, resolvedPW)
	if errMsg != "" {
		if fromDB {
			a.clearExternalAppPassword(sess.Orcid)
			errMsg = "Saved Bluesky App Password was rejected or revoked. Please enter a new App Password."
		}
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": errMsg})
		return
	}
	if existing.Provider == "external" && !fromDB {
		a.saveExternalAppPassword(sess.Orcid, resolvedPW)
	}
	sData := struct{ AccessJwt string }{AccessJwt: jwt}

	var prof map[string]any
	gReq, _ := http.NewRequest("GET", fmt.Sprintf("%s/xrpc/com.atproto.repo.getRecord?repo=%s&collection=app.bsky.actor.profile&rkey=self", pdsURL, url.QueryEscape(existing.DID)), nil)
	gReq.Header.Set("Authorization", "Bearer "+sData.AccessJwt)
	gResp, gErr := client.Do(gReq)
	if gErr == nil {
		if gResp.StatusCode == 200 {
			var gr struct {
				Value map[string]any `json:"value"`
			}
			_ = json.NewDecoder(gResp.Body).Decode(&gr)
			prof = gr.Value
		}
		_ = gResp.Body.Close()
	}
	if prof == nil {
		prof = map[string]any{}
	}

	if len(avatarBytes) > 0 {
		bReq, _ := http.NewRequest("POST", pdsURL+"/xrpc/com.atproto.repo.uploadBlob", bytes.NewReader(avatarBytes))
		bReq.Header.Set("Content-Type", avatarContentType)
		bReq.Header.Set("Authorization", "Bearer "+sData.AccessJwt)
		bResp, bErr := client.Do(bReq)
		if bErr == nil && bResp.StatusCode == 200 {
			var br struct {
				Blob map[string]any `json:"blob"`
			}
			_ = json.NewDecoder(bResp.Body).Decode(&br)
			_ = bResp.Body.Close()
			if br.Blob != nil {
				prof["avatar"] = br.Blob
			}
		} else if bResp != nil {
			_ = bResp.Body.Close()
		}
	}
	if len(bannerBytes) > 0 {
		bReq, _ := http.NewRequest("POST", pdsURL+"/xrpc/com.atproto.repo.uploadBlob", bytes.NewReader(bannerBytes))
		bReq.Header.Set("Content-Type", bannerContentType)
		bReq.Header.Set("Authorization", "Bearer "+sData.AccessJwt)
		bResp, bErr := client.Do(bReq)
		if bErr == nil && bResp.StatusCode == 200 {
			var br struct {
				Blob map[string]any `json:"blob"`
			}
			_ = json.NewDecoder(bResp.Body).Decode(&br)
			_ = bResp.Body.Close()
			if br.Blob != nil {
				prof["banner"] = br.Blob
			}
		} else if bResp != nil {
			_ = bResp.Body.Close()
		}
	} else if removeBanner {
		delete(prof, "banner")
	}

	prof["$type"] = "app.bsky.actor.profile"
	dn := strings.TrimSpace(displayName)
	if len(dn) > 64 {
		dn = dn[:64]
	}
	prof["displayName"] = dn
	desc := strings.TrimSpace(description)
	if len(desc) > 256 {
		desc = desc[:256]
	}
	prof["description"] = desc

	var oldLinkURIs []string
	if rawLinks, ok := prof["links"].([]any); ok {
		for _, item := range rawLinks {
			if m, ok := item.(map[string]any); ok {
				if u, _ := m["uri"].(string); u != "" {
					oldLinkURIs = append(oldLinkURIs, u)
				}
			}
		}
	}

	keptURIs := map[string]bool{}
	if linksJSON != "" {
		existingByKey := map[string]map[string]string{}
		if lResp, lErr := client.Get(fmt.Sprintf("%s/xrpc/com.atproto.repo.listRecords?repo=%s&collection=app.bsky.actor.link&limit=100", pdsURL, url.QueryEscape(existing.DID))); lErr == nil {
			if lResp.StatusCode == 200 {
				var lr struct {
					Records []struct {
						URI   string          `json:"uri"`
						CID   string          `json:"cid"`
						Value profileLinkItem `json:"value"`
					} `json:"records"`
				}
				_ = json.NewDecoder(lResp.Body).Decode(&lr)
				for _, rec := range lr.Records {
					k := strings.TrimSpace(rec.Value.Title) + "\x00" + strings.TrimSpace(rec.Value.URL)
					existingByKey[k] = map[string]string{"uri": rec.URI, "cid": rec.CID}
				}
			}
			_ = lResp.Body.Close()
		}

		var parsedLinks []profileLinkItem
		if err := json.Unmarshal([]byte(linksJSON), &parsedLinks); err == nil {
			var newRefs []map[string]string
			for _, item := range parsedLinks {
				u := strings.TrimSpace(item.URL)
				t := strings.TrimSpace(item.Title)
				if u == "" || t == "" {
					continue
				}
				k := t + "\x00" + u
				if ref, ok := existingByKey[k]; ok {
					newRefs = append(newRefs, ref)
					keptURIs[ref["uri"]] = true
					continue
				}
				linkRec := map[string]any{
					"$type":     "app.bsky.actor.link",
					"url":       u,
					"title":     t,
					"createdAt": time.Now().UTC().Format(time.RFC3339),
				}
				if iconBlob := a.fetchAndUploadFavicon(client, pdsURL, jwt, u); iconBlob != nil {
					linkRec["icon"] = iconBlob
				}
				recBody, _ := json.Marshal(map[string]any{
					"repo":       existing.DID,
					"collection": "app.bsky.actor.link",
					"validate":   true,
					"record":     linkRec,
				})
				lReq, _ := http.NewRequest("POST", pdsURL+"/xrpc/com.atproto.repo.createRecord", bytes.NewReader(recBody))
				lReq.Header.Set("Content-Type", "application/json")
				lReq.Header.Set("Authorization", "Bearer "+jwt)
				if lResp, lErr := client.Do(lReq); lErr == nil {
					if lResp.StatusCode == 200 {
						var lr struct {
							URI string `json:"uri"`
							CID string `json:"cid"`
						}
						_ = json.NewDecoder(lResp.Body).Decode(&lr)
						if lr.URI != "" {
							newRefs = append(newRefs, map[string]string{"uri": lr.URI, "cid": lr.CID})
							keptURIs[lr.URI] = true
						}
					}
					_ = lResp.Body.Close()
				}
			}
			if len(newRefs) > 0 {
				prof["links"] = newRefs
			} else {
				delete(prof, "links")
			}
		}
	}

	putBody, _ := json.Marshal(map[string]any{
		"repo":       existing.DID,
		"collection": "app.bsky.actor.profile",
		"rkey":       "self",
		"validate":   true,
		"record":     prof,
	})
	pReq, _ := http.NewRequest("POST", pdsURL+"/xrpc/com.atproto.repo.putRecord", bytes.NewReader(putBody))
	pReq.Header.Set("Content-Type", "application/json")
	pReq.Header.Set("Authorization", "Bearer "+jwt)
	pResp, err := client.Do(pReq)
	if err != nil || pResp.StatusCode != 200 {
		if pResp != nil {
			_ = pResp.Body.Close()
		}
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "Could not update profile right now."})
		return
	}
	_ = pResp.Body.Close()
	if linksJSON != "" {
		for _, oldURI := range oldLinkURIs {
			if keptURIs[oldURI] {
				continue
			}
			parts := strings.Split(strings.TrimPrefix(oldURI, "at://"), "/")
			if len(parts) == 3 && parts[1] == "app.bsky.actor.link" {
				delBody, _ := json.Marshal(map[string]string{
					"repo":       existing.DID,
					"collection": "app.bsky.actor.link",
					"rkey":       parts[2],
				})
				dReq, _ := http.NewRequest("POST", pdsURL+"/xrpc/com.atproto.repo.deleteRecord", bytes.NewReader(delBody))
				dReq.Header.Set("Content-Type", "application/json")
				dReq.Header.Set("Authorization", "Bearer "+jwt)
				if dResp, dErr := client.Do(dReq); dErr == nil {
					_ = dResp.Body.Close()
				}
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (a *app) handleUpdateEmailAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	sess := a.readSession(r)
	if sess == nil {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Please sign in first."})
		return
	}
	existing := a.resolveAccount(sess)
	if existing == nil || existing.Provider != "cocoon" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Email updates are for Cocoon accounts."})
		return
	}
	var req struct {
		Email    string `json:"email"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Password == "" || strings.TrimSpace(req.Email) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Email and password are required."})
		return
	}

	client := &http.Client{Timeout: 8 * time.Second}
	jwt, errMsg := a.pdsCreateSession(cocoonInternalURL, existing.DID, req.Password)
	if errMsg != "" {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": errMsg})
		return
	}
	sData := struct{ AccessJwt string }{AccessJwt: jwt}

	eBody, _ := json.Marshal(map[string]string{"email": strings.ToLower(strings.TrimSpace(req.Email))})
	eReq, _ := http.NewRequest("POST", cocoonInternalURL+"/xrpc/com.atproto.server.updateEmail", bytes.NewReader(eBody))
	eReq.Header.Set("Content-Type", "application/json")
	eReq.Header.Set("Authorization", "Bearer "+sData.AccessJwt)
	eResp, err := client.Do(eReq)
	if err != nil || eResp.StatusCode >= 300 {
		if eResp != nil {
			_ = eResp.Body.Close()
		}
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Could not update email. It may already be in use."})
		return
	}
	_ = eResp.Body.Close()
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (a *app) handleVerifyEmailAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	sess := a.readSession(r)
	if sess == nil {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Please sign in first."})
		return
	}
	existing := a.resolveAccount(sess)
	if existing == nil || existing.Provider != "cocoon" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Email verification is for Cocoon accounts."})
		return
	}
	var req struct {
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.Password) == "" {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Unlock editing with your password first."})
		return
	}
	jwt, errMsg := a.pdsCreateSession(cocoonInternalURL, existing.DID, req.Password)
	if errMsg != "" {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": errMsg})
		return
	}
	client := &http.Client{Timeout: 8 * time.Second}
	vReq, _ := http.NewRequest("POST", cocoonInternalURL+"/xrpc/com.atproto.server.requestEmailConfirmation", bytes.NewBufferString(`{}`))
	vReq.Header.Set("Content-Type", "application/json")
	vReq.Header.Set("Authorization", "Bearer "+jwt)
	vResp, err := client.Do(vReq)
	if err != nil || vResp.StatusCode >= 300 {
		if vResp != nil {
			_ = vResp.Body.Close()
		}
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "Could not send verification email right now."})
		return
	}
	_ = vResp.Body.Close()
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (a *app) handleListAppPasswordsAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	sess := a.readSession(r)
	if sess == nil {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Please sign in first."})
		return
	}
	existing := a.resolveAccount(sess)
	if existing == nil || existing.Provider != "cocoon" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "App passwords are for Cocoon accounts."})
		return
	}
	var req struct {
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.Password) == "" {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Unlock editing with your password first."})
		return
	}
	jwt, errMsg := a.pdsCreateSession(cocoonInternalURL, existing.DID, req.Password)
	if errMsg != "" {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": errMsg})
		return
	}
	client := &http.Client{Timeout: 8 * time.Second}
	lReq, _ := http.NewRequest("GET", cocoonInternalURL+"/xrpc/com.atproto.server.listAppPasswords", nil)
	lReq.Header.Set("Authorization", "Bearer "+jwt)
	lResp, err := client.Do(lReq)
	if err != nil || lResp.StatusCode != 200 {
		if lResp != nil {
			_ = lResp.Body.Close()
		}
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "Could not load app passwords."})
		return
	}
	defer lResp.Body.Close()
	var data map[string]any
	_ = json.NewDecoder(lResp.Body).Decode(&data)
	writeJSON(w, http.StatusOK, data)
}

func (a *app) handleCreateAppPasswordAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	sess := a.readSession(r)
	if sess == nil {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Please sign in first."})
		return
	}
	existing := a.resolveAccount(sess)
	if existing == nil || existing.Provider != "cocoon" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "App passwords are for Cocoon accounts."})
		return
	}
	var req struct {
		Name     string `json:"name"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.Name) == "" || strings.TrimSpace(req.Password) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "App password name and account password are required."})
		return
	}
	jwt, errMsg := a.pdsCreateSession(cocoonInternalURL, existing.DID, req.Password)
	if errMsg != "" {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": errMsg})
		return
	}
	client := &http.Client{Timeout: 8 * time.Second}
	cBody, _ := json.Marshal(map[string]any{"name": strings.TrimSpace(req.Name), "privileged": false})
	cReq, _ := http.NewRequest("POST", cocoonInternalURL+"/xrpc/com.atproto.server.createAppPassword", bytes.NewReader(cBody))
	cReq.Header.Set("Content-Type", "application/json")
	cReq.Header.Set("Authorization", "Bearer "+jwt)
	cResp, err := client.Do(cReq)
	if err != nil || cResp.StatusCode != 200 {
		if cResp != nil {
			_ = cResp.Body.Close()
		}
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Could not create app password (name may already exist)."})
		return
	}
	defer cResp.Body.Close()
	var data map[string]any
	_ = json.NewDecoder(cResp.Body).Decode(&data)
	writeJSON(w, http.StatusOK, data)
}

func (a *app) handleRevokeAppPasswordAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	sess := a.readSession(r)
	if sess == nil {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Please sign in first."})
		return
	}
	existing := a.resolveAccount(sess)
	if existing == nil || existing.Provider != "cocoon" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "App passwords are for Cocoon accounts."})
		return
	}
	var req struct {
		Name     string `json:"name"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.Name) == "" || strings.TrimSpace(req.Password) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Name and account password are required."})
		return
	}
	jwt, errMsg := a.pdsCreateSession(cocoonInternalURL, existing.DID, req.Password)
	if errMsg != "" {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": errMsg})
		return
	}
	client := &http.Client{Timeout: 8 * time.Second}
	rBody, _ := json.Marshal(map[string]string{"name": strings.TrimSpace(req.Name)})
	rReq, _ := http.NewRequest("POST", cocoonInternalURL+"/xrpc/com.atproto.server.revokeAppPassword", bytes.NewReader(rBody))
	rReq.Header.Set("Content-Type", "application/json")
	rReq.Header.Set("Authorization", "Bearer "+jwt)
	rResp, err := client.Do(rReq)
	if err != nil || rResp.StatusCode >= 300 {
		if rResp != nil {
			_ = rResp.Body.Close()
		}
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "Could not revoke app password."})
		return
	}
	_ = rResp.Body.Close()
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (a *app) handleResetPasswordAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	sess := a.readSession(r)
	if sess == nil {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Please sign in first."})
		return
	}
	existing := a.resolveAccount(sess)
	if existing == nil || existing.Provider != "cocoon" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Password reset is for Cocoon accounts."})
		return
	}
	var email string
	_ = a.db.QueryRow(`SELECT COALESCE(email, '') FROM repos WHERE did = $1 LIMIT 1`, existing.DID).Scan(&email)
	if email == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "No email found on this account."})
		return
	}
	client := &http.Client{Timeout: 8 * time.Second}
	rBody, _ := json.Marshal(map[string]string{"email": email})
	resp, err := client.Post(cocoonInternalURL+"/xrpc/com.atproto.server.requestPasswordReset", "application/json", bytes.NewReader(rBody))
	if err != nil || resp.StatusCode >= 300 {
		if resp != nil {
			_ = resp.Body.Close()
		}
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "Could not send reset email right now."})
		return
	}
	_ = resp.Body.Close()
	writeJSON(w, http.StatusOK, map[string]string{"email": email})
}

func (a *app) handleConfirmResetAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		Token    string `json:"token"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.Token) == "" || len(req.Password) < 8 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Enter the reset code and a new password (min 8 chars)."})
		return
	}
	client := &http.Client{Timeout: 8 * time.Second}
	rBody, _ := json.Marshal(map[string]string{"token": strings.TrimSpace(req.Token), "password": req.Password})
	resp, err := client.Post(cocoonInternalURL+"/xrpc/com.atproto.server.resetPassword", "application/json", bytes.NewReader(rBody))
	if err != nil || resp.StatusCode >= 300 {
		if resp != nil {
			_ = resp.Body.Close()
		}
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid or expired reset code."})
		return
	}
	_ = resp.Body.Close()
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (a *app) handleDeactivateAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	sess := a.readSession(r)
	if sess == nil {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Please sign in first."})
		return
	}
	existing := a.resolveAccount(sess)
	if existing == nil || existing.Provider != "cocoon" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "No Cocoon account found."})
		return
	}
	var req struct {
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Password == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Enter your password to deactivate this account."})
		return
	}

	client := &http.Client{Timeout: 8 * time.Second}
	jwt, errMsg := a.pdsCreateSession(cocoonInternalURL, existing.DID, req.Password)
	if errMsg != "" {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": errMsg})
		return
	}
	sData := struct{ AccessJwt string }{AccessJwt: jwt}

	dReq, _ := http.NewRequest("POST", cocoonInternalURL+"/xrpc/com.atproto.server.deactivateAccount", bytes.NewBufferString(`{}`))
	dReq.Header.Set("Content-Type", "application/json")
	dReq.Header.Set("Authorization", "Bearer "+sData.AccessJwt)
	dResp, err := client.Do(dReq)
	if err != nil || dResp.StatusCode >= 300 {
		if dResp != nil {
			_ = dResp.Body.Close()
		}
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "Could not deactivate account right now."})
		return
	}
	_ = dResp.Body.Close()

	if sess.Orcid != "" {
		_, _ = a.db.Exec(`DELETE FROM openscience_orcid_links WHERE orcid = $1`, sess.Orcid)
	}
	a.clearSessionCookie(w)
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (a *app) handleDisconnectAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	sess := a.readSession(r)
	if sess == nil {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Please sign in with ORCID first."})
		return
	}

	existing := a.getLink(sess.Orcid)
	if existing != nil && existing.Provider == "external" && a.cfToken != "" {
		if zoneID := a.zoneIDForDomain(a.domainOfHandle(existing.Handle)); zoneID != "" {
			client := &http.Client{Timeout: 6 * time.Second}
			txtName := "_atproto." + existing.Handle
			req, _ := http.NewRequest("GET", fmt.Sprintf("https://api.cloudflare.com/client/v4/zones/%s/dns_records?type=TXT&name=%s", zoneID, url.QueryEscape(txtName)), nil)
			req.Header.Set("Authorization", "Bearer "+a.cfToken)
			if resp, err := client.Do(req); err == nil {
				var cf struct {
					Result []struct {
						ID string `json:"id"`
					} `json:"result"`
				}
				_ = json.NewDecoder(resp.Body).Decode(&cf)
				_ = resp.Body.Close()
				for _, rec := range cf.Result {
					delReq, _ := http.NewRequest("DELETE", fmt.Sprintf("https://api.cloudflare.com/client/v4/zones/%s/dns_records/%s", zoneID, rec.ID), nil)
					delReq.Header.Set("Authorization", "Bearer "+a.cfToken)
					if dResp, dErr := client.Do(delReq); dErr == nil {
						_ = dResp.Body.Close()
					}
				}
			}
		}
	}

	if sess.Orcid != "" {
		_, _ = a.db.Exec(`DELETE FROM openscience_orcid_links WHERE orcid = $1`, sess.Orcid)
	}
	a.clearSessionCookie(w)
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (a *app) handleClaimAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	sess := a.readSession(r)
	if sess == nil {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Please sign in with ORCID first."})
		return
	}

	var req struct {
		Handle   string `json:"handle"`
		Domain   string `json:"domain"`
		Email    string `json:"email"`
		Password string `json:"password"`
		Consent  bool   `json:"consent"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid request."})
		return
	}
	if !req.Consent {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Please check the consent box to continue."})
		return
	}
	if len(req.Password) < 8 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Password must be at least 8 characters."})
		return
	}

	email := strings.ToLower(strings.TrimSpace(req.Email))
	if email == "" {
		email = sess.Email
	}
	if email == "" || strings.HasSuffix(email, "@orcid.org") {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Please enter a valid email address."})
		return
	}

	if existing := a.getLink(sess.Orcid); existing != nil {
		writeJSON(w, http.StatusOK, map[string]string{"handle": existing.Handle})
		return
	}

	client := &http.Client{Timeout: 8 * time.Second}
	invReq, _ := http.NewRequest("POST", cocoonInternalURL+"/xrpc/com.atproto.server.createInviteCode", bytes.NewBufferString(`{"useCount":1}`))
	invReq.Header.Set("Content-Type", "application/json")
	invReq.SetBasicAuth("admin", a.adminPass)
	invResp, err := client.Do(invReq)
	if err != nil || invResp.StatusCode != 200 {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "Could not prepare your account right now."})
		return
	}
	var invData struct {
		Code string `json:"code"`
	}
	_ = json.NewDecoder(invResp.Body).Decode(&invData)
	_ = invResp.Body.Close()

	base := sanitizeLabel(strings.TrimSuffix(req.Handle, "."+a.baseDomain))
	targetDomain := a.baseDomain
	var did, handle, accessJwt, lastErr string
	for i := 0; i < 10; i++ {
		cand := base
		if i > 0 {
			suf := fmt.Sprintf("%d", i+1)
			head := base
			if len(head) > maxHandleLen-len(suf) {
				head = head[:maxHandleLen-len(suf)]
			}
			cand = strings.TrimRight(head, "-") + suf
		}
		if len(cand) < minHandleLen || reservedHandles[cand] {
			continue
		}
		fullHandle := cand + "." + targetDomain
		if !a.isHandleFree(fullHandle) {
			continue
		}
		payload, _ := json.Marshal(map[string]string{
			"handle":     fullHandle,
			"email":      email,
			"password":   req.Password,
			"inviteCode": invData.Code,
		})
		cResp, err := client.Post(cocoonInternalURL+"/xrpc/com.atproto.server.createAccount", "application/json", bytes.NewReader(payload))
		if err != nil {
			lastErr = err.Error()
			continue
		}
		bodyBytes, _ := io.ReadAll(cResp.Body)
		_ = cResp.Body.Close()
		if cResp.StatusCode == 200 {
			var created struct {
				DID       string `json:"did"`
				Handle    string `json:"handle"`
				AccessJwt string `json:"accessJwt"`
			}
			_ = json.Unmarshal(bodyBytes, &created)
			did, handle, accessJwt = created.DID, created.Handle, created.AccessJwt
			break
		}
		lastErr = string(bodyBytes)
		if !strings.Contains(strings.ToLower(lastErr), "handle") && !strings.Contains(strings.ToLower(lastErr), "reserved") {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": friendlyCocoonError(lastErr)})
			return
		}
	}
	if did == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": friendlyCocoonError(lastErr)})
		return
	}

	_, _ = a.db.Exec(
		`INSERT INTO openscience_orcid_links (orcid, did, handle, provider, status)
		 VALUES ($1, $2, $3, 'cocoon', 'profile_synced')
		 ON CONFLICT (orcid) DO UPDATE SET did = EXCLUDED.did, handle = EXCLUDED.handle, updated_at = NOW()`,
		sess.Orcid, did, handle,
	)
	_ = a.syncProfileOnPDS(client, cocoonInternalURL, did, accessJwt, sess)
	writeJSON(w, http.StatusOK, map[string]string{"handle": handle})
}

func (a *app) syncProfileOnPDS(client *http.Client, pdsURL, did, accessJwt string, sess *sessionPayload) error {
	orcidURL := "https://orcid.org/" + sess.Orcid
	linkItems := []struct{ url, title string }{{orcidURL, "ORCID"}}
	if ppURL := a.getPubPubProfileURL(sess.Orcid); ppURL != "" {
		linkItems = append(linkItems, struct{ url, title string }{ppURL, "OpenScience Journals"})
	}
	var links []map[string]string
	for _, item := range linkItems {
		linkRec := map[string]any{
			"$type":     "app.bsky.actor.link",
			"url":       item.url,
			"title":     item.title,
			"createdAt": time.Now().UTC().Format(time.RFC3339),
		}
		if iconBlob := a.fetchAndUploadFavicon(client, pdsURL, accessJwt, item.url); iconBlob != nil {
			linkRec["icon"] = iconBlob
		}
		recBody, _ := json.Marshal(map[string]any{
			"repo":       did,
			"collection": "app.bsky.actor.link",
			"validate":   true,
			"record":     linkRec,
		})
		lReq, _ := http.NewRequest("POST", pdsURL+"/xrpc/com.atproto.repo.createRecord", bytes.NewReader(recBody))
		lReq.Header.Set("Content-Type", "application/json")
		lReq.Header.Set("Authorization", "Bearer "+accessJwt)
		lResp, err := client.Do(lReq)
		if err == nil && lResp.StatusCode == 200 {
			var lr struct {
				URI string `json:"uri"`
				CID string `json:"cid"`
			}
			_ = json.NewDecoder(lResp.Body).Decode(&lr)
			_ = lResp.Body.Close()
			if lr.URI != "" {
				links = append(links, map[string]string{"uri": lr.URI, "cid": lr.CID})
			}
		}
	}

	var prof map[string]any
	gReq, _ := http.NewRequest("GET", fmt.Sprintf("%s/xrpc/com.atproto.repo.getRecord?repo=%s&collection=app.bsky.actor.profile&rkey=self", pdsURL, url.QueryEscape(did)), nil)
	gReq.Header.Set("Authorization", "Bearer "+accessJwt)
	gResp, gErr := client.Do(gReq)
	if gErr == nil {
		if gResp.StatusCode == 200 {
			var gr struct {
				Value map[string]any `json:"value"`
			}
			_ = json.NewDecoder(gResp.Body).Decode(&gr)
			prof = gr.Value
		}
		_ = gResp.Body.Close()
	}
	if prof == nil {
		prof = map[string]any{}
	}

	displayName := strings.TrimSpace(sess.Name)
	if displayName == "" {
		displayName = "Researcher"
	}
	if len(displayName) > 64 {
		displayName = displayName[:64]
	}

	prof["$type"] = "app.bsky.actor.profile"
	if prof["displayName"] == nil || prof["displayName"] == "" {
		prof["displayName"] = displayName
	}
	if (prof["description"] == nil || prof["description"] == "") && sess.Affiliation != "" {
		desc := sess.Affiliation
		if len(desc) > 256 {
			desc = desc[:256]
		}
		prof["description"] = desc
	}
	if len(links) > 0 {
		prof["links"] = links
	}

	putBody, _ := json.Marshal(map[string]any{
		"repo":       did,
		"collection": "app.bsky.actor.profile",
		"rkey":       "self",
		"validate":   true,
		"record":     prof,
	})
	pReq, _ := http.NewRequest("POST", pdsURL+"/xrpc/com.atproto.repo.putRecord", bytes.NewReader(putBody))
	pReq.Header.Set("Content-Type", "application/json")
	pReq.Header.Set("Authorization", "Bearer "+accessJwt)
	pResp, err := client.Do(pReq)
	if err != nil {
		return err
	}
	_ = pResp.Body.Close()
	if pResp.StatusCode != 200 {
		return fmt.Errorf("putRecord status %d", pResp.StatusCode)
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func (a *app) resolveLivePLCHandle(did string) string {
	client := &http.Client{Timeout: 4 * time.Second}
	resp, err := client.Get("https://plc.directory/" + url.PathEscape(did))
	if err != nil || resp.StatusCode != 200 {
		if resp != nil {
			_ = resp.Body.Close()
		}
		return ""
	}
	defer resp.Body.Close()
	var doc struct {
		AlsoKnownAs []string `json:"alsoKnownAs"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&doc); err == nil {
		for _, aka := range doc.AlsoKnownAs {
			if strings.HasPrefix(aka, "at://") {
				return strings.TrimPrefix(aka, "at://")
			}
		}
	}
	return ""
}

func (a *app) handleHome(w http.ResponseWriter, r *http.Request) {
	sess := a.readSession(r)
	var link *orcidLinkRow
	var suggestedLabel string
	var needsEmail bool
	var externalPending bool
	var liveHandle string
	var cocoonEmail string
	var cocoonEmailVerified bool
	var profileDisplayName string
	var profileBio string
	var profileAvatar string
	var profileBanner string
	var profileLinks []profileLinkItem
	var pubpubProfileURL string

	if sess != nil && r.URL.Query().Get("account") == "1" {
		a.clearSessionCookie(w)
		sess = nil
	}
	if sess == nil {
		if _, err := r.Cookie("os_pds_session"); err == nil {
			a.clearSessionCookie(w)
		}
	}
	if sess != nil {
		pubpubProfileURL = a.getPubPubProfileURL(sess.Orcid)
		link = a.resolveAccount(sess)
		if link == nil {
			fields := strings.Fields(sess.Name)
			firstName := ""
			if len(fields) > 0 {
				firstName = fields[0]
			}
			suggestedLabel = a.resolveAvailableLabel(firstName)
			needsEmail = sess.Email == ""
		} else {
			pdsURL := a.resolvePDS(link.Provider, link.DID)
			if link.Provider == "external" {
				liveHandle = a.resolveLivePLCHandle(link.DID)
				externalPending = liveHandle != "" && !strings.EqualFold(liveHandle, link.Handle)
			} else {
				_ = a.db.QueryRow(`SELECT COALESCE(email, ''), (email_confirmed_at IS NOT NULL) FROM repos WHERE did = $1 LIMIT 1`, link.DID).Scan(&cocoonEmail, &cocoonEmailVerified)
			}
			client := &http.Client{Timeout: 4 * time.Second}
			if avResp, avErr := client.Get("https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=" + url.QueryEscape(link.DID)); avErr == nil {
				if avResp.StatusCode == 200 {
					var gp struct {
						DisplayName string            `json:"displayName"`
						Description string            `json:"description"`
						Avatar      string            `json:"avatar"`
						Banner      string            `json:"banner"`
						Links       []profileLinkItem `json:"links"`
					}
					_ = json.NewDecoder(avResp.Body).Decode(&gp)
					profileDisplayName = gp.DisplayName
					profileBio = gp.Description
					profileAvatar = gp.Avatar
					profileBanner = gp.Banner
					profileLinks = gp.Links
				}
				_ = avResp.Body.Close()
			}
			if gResp, gErr := client.Get(fmt.Sprintf("%s/xrpc/com.atproto.repo.getRecord?repo=%s&collection=app.bsky.actor.profile&rkey=self", pdsURL, url.QueryEscape(link.DID))); gErr == nil {
				if gResp.StatusCode == 200 {
					var gr struct {
						Value struct {
							DisplayName string `json:"displayName"`
							Description string `json:"description"`
							Links       []struct {
								URI string `json:"uri"`
							} `json:"links"`
						} `json:"value"`
					}
					_ = json.NewDecoder(gResp.Body).Decode(&gr)
					if gr.Value.DisplayName != "" {
						profileDisplayName = gr.Value.DisplayName
					}
					if gr.Value.Description != "" {
						profileBio = gr.Value.Description
					}
					if len(gr.Value.Links) > 0 {
						profileLinks = nil
						byURI := map[string]profileLinkItem{}
						if lResp, lErr := client.Get(fmt.Sprintf("%s/xrpc/com.atproto.repo.listRecords?repo=%s&collection=app.bsky.actor.link&limit=50", pdsURL, url.QueryEscape(link.DID))); lErr == nil {
							if lResp.StatusCode == 200 {
								var lr struct {
									Records []struct {
										URI   string          `json:"uri"`
										Value profileLinkItem `json:"value"`
									} `json:"records"`
								}
								_ = json.NewDecoder(lResp.Body).Decode(&lr)
								for _, rec := range lr.Records {
									byURI[rec.URI] = rec.Value
								}
							}
							_ = lResp.Body.Close()
						}
						for _, ref := range gr.Value.Links {
							if item, ok := byURI[ref.URI]; ok && item.URL != "" {
								profileLinks = append(profileLinks, item)
							}
						}
					}
				}
				_ = gResp.Body.Close()
			}
			if profileDisplayName == "" {
				profileDisplayName = sess.Name
			}
			if profileDisplayName == "" {
				profileDisplayName = link.Handle
			}
			if profileBio == "" {
				profileBio = sess.Affiliation
			}
		}
	}

	var extraDomains []string
	isPrimaryDomain := true
	isRootDomain := false
	hasSavedAuth := false
	if sess != nil {
		allAllowed := a.allowedDomainsForUser(sess.Orcid)
		if len(allAllowed) > 1 {
			extraDomains = allAllowed[1:]
		}
		if link != nil {
			isPrimaryDomain = strings.EqualFold(a.domainOfHandle(link.Handle), a.baseDomain)
			isRootDomain = strings.Count(link.Handle, ".") == 1
			hasSavedAuth = link.Provider == "external" && link.AppPasswordEnc != ""
		}
	}
	if profileLinks == nil {
		profileLinks = []profileLinkItem{}
	}

	data := struct {
		Session            *sessionPayload
		Link               *orcidLinkRow
		SuggestedLabel     string
		NeedsEmail         bool
		ExternalPending    bool
		LiveHandle         string
		CocoonEmail         string
		CocoonEmailVerified bool
		ProfileDisplayName  string
		ProfileBio          string
		ProfileAvatar       string
		ProfileBanner       string
		ProfileLinks        []profileLinkItem
		HasSavedAuth       bool
		PubPubProfileURL   string
		Notice             string
		BaseDomain         string
		ExtraDomains       []string
		IsPrimaryDomain    bool
		IsRootDomain       bool
		Error              string
	}{
		Session:            sess,
		Link:               link,
		SuggestedLabel:     suggestedLabel,
		NeedsEmail:         needsEmail,
		ExternalPending:    externalPending,
		LiveHandle:         liveHandle,
		CocoonEmail:         cocoonEmail,
		CocoonEmailVerified: cocoonEmailVerified,
		ProfileDisplayName:  profileDisplayName,
		ProfileBio:          profileBio,
		ProfileAvatar:       profileAvatar,
		ProfileBanner:       profileBanner,
		ProfileLinks:        profileLinks,
		HasSavedAuth:       hasSavedAuth,
		PubPubProfileURL:   pubpubProfileURL,
		Notice:             r.URL.Query().Get("notice"),
		BaseDomain:         a.baseDomain,
		ExtraDomains:       extraDomains,
		IsPrimaryDomain:    isPrimaryDomain,
		IsRootDomain:       isRootDomain,
		Error:              r.URL.Query().Get("error"),
	}

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_ = homeTmpl.Execute(w, data)
}

var homeTmpl = template.Must(template.New("home").Parse(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Bluesky - OpenScience.ph</title>
  <link rel="icon" type="image/png" href="https://openscience.ph/logos/openscience_navbar_logo.png" />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Plus+Jakarta+Sans:wght@600;700;800&display=swap" rel="stylesheet" />
  <style>
    :root {
      --navy: #0a192f;
      --slate-50: #f8fafc;
      --slate-200: #e2e8f0;
      --slate-500: #64748b;
      --slate-600: #475569;
      --slate-900: #0f172a;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: 'Inter', system-ui, sans-serif; background: var(--slate-50); color: var(--slate-900); min-height: 100vh; display: flex; flex-direction: column; }
    .os-navbar { background: #0a192f; border-bottom: 1px solid rgba(255, 255, 255, 0.12); box-shadow: 0 4px 20px rgba(0, 0, 0, 0.35); height: 56px; display: flex; align-items: center; }
    .os-navbar-inner { max-width: 1240px; width: 100%; margin: 0 auto; padding: 0 15px; display: flex; align-items: center; justify-content: space-between; }
    .os-nav-brand { display: inline-flex; align-items: center; gap: 8px; text-decoration: none; }
    .os-nav-brand img { width: 28px; height: 28px; object-fit: contain; }
    .os-nav-brand-text { font-family: 'Plus Jakarta Sans', 'Inter', sans-serif; font-size: 18px; font-weight: 700; color: #ffffff; letter-spacing: -0.02em; }
    .os-nav-beta { background: #d97706; color: #ffffff; font-size: 10.5px; font-weight: 700; padding: 2px 7px; border-radius: 4px; margin-left: 6px; letter-spacing: 0.04em; line-height: 1.2; }
    .os-nav-links { list-style: none; margin: 0; padding: 0; display: flex; align-items: center; gap: 0; }
    .os-nav-links a { display: inline-flex; align-items: center; height: 56px; padding: 0 15px; color: #cbd5e1; font-size: 14px; font-weight: 500; text-decoration: none; transition: all 0.15s ease; }
    .os-nav-links a:hover { color: #ffffff; background: rgba(255, 255, 255, 0.08); }
    .wrap { width: 100%; max-width: {{if and .Session .Link}}660px{{else}}440px{{end}}; margin: 0 auto; flex: 1 0 auto; padding: 36px 16px 48px; }
    .os-site-footer { background: #0a192f; border-top: 1px solid rgba(255, 255, 255, 0.08); padding: 48px 0 24px; color: #f8fafc; font-family: 'Inter', system-ui, sans-serif; }
    .os-site-footer-inner { max-width: 1240px; width: 100%; margin: 0 auto; padding: 0 15px; }
    .os-site-footer-grid { display: flex; flex-wrap: wrap; gap: 32px; margin-bottom: 32px; }
    .os-site-footer h4 { font-family: 'Plus Jakarta Sans', 'Inter', sans-serif; color: #ffffff; margin: 0 0 12px 0; }
    .os-site-footer ul { list-style: none; padding: 0; margin: 0; font-size: 13px; color: #cbd5e1; }
    .os-site-footer ul li { margin-bottom: 10px; }
    .os-site-footer ul a { color: #cbd5e1; text-decoration: none; }
    .os-site-footer ul a:hover { color: #ffffff; text-decoration: underline; }
    .os-site-footer-cta { display: inline-flex; align-items: center; gap: 6px; background: #d97706; color: #ffffff; padding: 8px 18px; border-radius: 6px; font-size: 13px; font-weight: 600; text-decoration: none; }
    .os-site-footer-cta:hover { background: #f59e0b; }
    .os-site-footer-bottom { border-top: 1px solid rgba(255, 255, 255, 0.08); padding-top: 18px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px; font-size: 12.5px; color: #64748b; }
    @media (max-width: 640px) { .os-nav-links { display: none; } }
    .card { background: #fff; border: 1px solid var(--slate-200); border-radius: 12px; padding: 24px; box-shadow: 0 2px 12px rgba(10, 25, 47, 0.04); margin-bottom: 16px; }
    .topbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; padding-bottom: 16px; border-bottom: 1px solid var(--slate-200); margin-bottom: 20px; }
    .topbar-actions { display: flex; align-items: center; gap: 10px; font-size: 13px; }
    .topbar-actions a:not(.btn-sm):not(.btn-outline) { color: var(--slate-600); text-decoration: none; }
    .topbar-actions a:not(.btn-sm):not(.btn-outline):hover { text-decoration: underline; }
    .btn-sm { height: 38px; padding: 0 14px; border-radius: 8px; background: var(--navy); color: #fff !important; font-weight: 600; font-size: 13px; text-decoration: none !important; display: inline-flex; align-items: center; justify-content: center; border: 0; cursor: pointer; }
    .btn-sm:disabled { opacity: 0.6; cursor: wait; }
    .btn-outline { height: 38px; padding: 0 14px; border-radius: 8px; background: #fff; color: var(--slate-900) !important; border: 1px solid #cbd5e1; font-size: 13px; font-weight: 600; text-decoration: none !important; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; }
    .btn-outline:hover { background: var(--slate-50); }
    .btn-danger-ghost { height: 32px; padding: 0 10px; border-radius: 6px; background: transparent; color: #b91c1c; border: 0; font-size: 13px; font-weight: 500; cursor: pointer; display: inline-flex; align-items: center; flex-shrink: 0; }
    .btn-danger-ghost:hover { background: #fef2f2; }
    .auth-bar { background: #f1f5f9; border: 1px solid var(--slate-200); border-radius: 10px; padding: 14px 18px; margin-bottom: 16px; display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
    .danger-zone { margin-top: 24px; padding-top: 18px; border-top: 1px solid var(--slate-200); display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
    .tabs { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; background: #f1f5f9; padding: 4px; border-radius: 10px; margin-bottom: 18px; }
    .tab-btn { border: 0; background: transparent; padding: 8px 10px; border-radius: 7px; font-size: 13px; font-weight: 600; color: var(--slate-600); cursor: pointer; font-family: inherit; }
    .tab-btn.active { background: #fff; color: var(--navy); box-shadow: 0 1px 3px rgba(10, 25, 47, 0.08); }
    .hint { font-weight: 400; color: var(--slate-500); font-size: 12px; }
    .page-header { margin-bottom: 18px; }
    .page-title { font-family: 'Plus Jakarta Sans', sans-serif; font-size: 20px; font-weight: 700; color: var(--navy); margin: 0 0 4px; }
    .section-desc { font-size: 13px; color: var(--slate-600); line-height: 1.5; margin: 0 0 14px; }
    .auth-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .auth-row input { height: 38px; padding: 0 12px; }
    .auth-unlocked-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
    .section-title { font-family: 'Plus Jakarta Sans', sans-serif; font-size: 15px; font-weight: 700; color: var(--navy); margin: 0 0 6px; }
    .brand-row { display: flex; align-items: center; gap: 10px; margin-bottom: 16px; }
    .avatar-row { display: flex; align-items: center; gap: 16px; margin-bottom: 16px; }
    .avatar-img { width: 64px; height: 64px; border-radius: 50%; object-fit: cover; border: 1px solid var(--slate-200); background: var(--slate-50); flex-shrink: 0; }
    .avatar-placeholder { width: 64px; height: 64px; border-radius: 50%; background: var(--navy); color: #fff; display: flex; align-items: center; justify-content: center; font-family: 'Plus Jakarta Sans', sans-serif; font-weight: 700; font-size: 20px; flex-shrink: 0; }
    .banner-box { width: 100%; aspect-ratio: 3 / 1; max-height: 150px; border-radius: 10px; border: 1px solid var(--slate-200); background: linear-gradient(135deg, #f1f5f9 0%, #e2e8f0 100%); overflow: hidden; margin-bottom: 10px; position: relative; }
    .banner-img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .banner-actions { display: flex; align-items: center; gap: 10px; margin-bottom: 18px; flex-wrap: wrap; }
    .badge-verified { display: inline-flex; align-items: center; font-size: 11px; font-weight: 600; color: #065f46; background: #ecfdf5; border: 1px solid #a7f3d0; padding: 2px 8px; border-radius: 999px; margin-left: 6px; vertical-align: middle; }
    .ap-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 10px; border: 1px solid var(--slate-200); border-radius: 8px; background: #fff; margin-top: 8px; font-size: 13px; }
    textarea { resize: none; }
    .actions-end { display: flex; justify-content: flex-end; align-items: center; gap: 10px; margin-top: 16px; }
    .link-row { display: grid; grid-template-columns: 1fr 1.6fr auto; gap: 8px; margin-top: 8px; align-items: center; }
    .link-row input { margin-top: 0 !important; font-size: 14px !important; padding: 8px 10px !important; }
    .pill-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
    .pill-btn { background: var(--slate-50); border: 1px solid var(--slate-200); color: var(--slate-600); border-radius: 999px; padding: 4px 10px; font-size: 12px; font-weight: 600; cursor: pointer; }
    .pill-btn:hover { color: var(--navy); border-color: var(--slate-500); }
    .danger-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
    .brand-row img { width: 26px; height: 26px; border-radius: 6px; }
    .brand-name { font-family: 'Plus Jakarta Sans', sans-serif; font-size: 16px; font-weight: 800; color: var(--navy); letter-spacing: -0.02em; }
    h1 { font-family: 'Plus Jakarta Sans', sans-serif; font-size: 21px; font-weight: 700; margin: 0 0 8px; color: var(--navy); }
    .sub { color: var(--slate-600); font-size: 14px; line-height: 1.55; margin: 0 0 22px; }
    .btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; width: 100%; padding: 12px 16px; border-radius: 8px; font-weight: 600; font-size: 15px; text-decoration: none; border: 0; cursor: pointer; }
    .btn-orcid { background: #a6ce39; color: #0f172a; }
    .btn-primary { background: var(--navy); color: #fff; }
    label { display: block; margin-top: 16px; font-size: 13px; font-weight: 600; color: var(--slate-900); }
    input[type="text"], input[type="email"], input[type="password"], textarea { width: 100%; margin-top: 6px; padding: 10px 12px; border: 1px solid var(--slate-200); border-radius: 8px; font-size: 15px; font-family: inherit; }
    .handle-row { display: flex; align-items: center; margin-top: 6px; }
    .handle-row input { margin-top: 0; border-top-right-radius: 0; border-bottom-right-radius: 0; }
    .handle-suffix { background: var(--slate-50); border: 1px solid var(--slate-200); border-left: 0; padding: 10px 12px; border-top-right-radius: 8px; border-bottom-right-radius: 8px; font-size: 14px; color: var(--slate-600); }
    .handle-suffix-select { background: var(--slate-50); border: 1px solid var(--slate-200); border-left: 0; padding: 10px 10px; border-top-right-radius: 8px; border-bottom-right-radius: 8px; font-size: 14px; color: var(--slate-900); font-family: inherit; cursor: pointer; }
    .domain-toggle { display: inline-block; margin-top: 6px; font-size: 12px; color: var(--slate-500); cursor: pointer; text-decoration: none; background: none; border: 0; padding: 0; font-family: inherit; }
    .domain-toggle:hover { color: var(--navy); text-decoration: underline; }
    .consent { display: flex; gap: 10px; align-items: flex-start; margin-top: 18px; font-size: 13px; color: var(--slate-600); font-weight: 400; }
    .consent input { margin-top: 3px; }
    .profile-box { background: var(--slate-50); border: 1px solid var(--slate-200); border-radius: 10px; padding: 16px; margin-bottom: 20px; display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    .handle-badge { font-family: 'Plus Jakarta Sans', sans-serif; font-size: 16px; font-weight: 700; color: var(--navy); word-break: break-all; }
    .meta { font-size: 13px; color: var(--slate-600); margin-top: 4px; }
    .copy-btn { height: 32px; background: #fff; border: 1px solid #cbd5e1; color: var(--slate-900); border-radius: 6px; padding: 0 12px; font-size: 12px; font-weight: 600; cursor: pointer; flex-shrink: 0; }
    .err { color: #b91c1c; font-size: 13px; margin-top: 12px; }
    .err:empty { display: none; }
    .ok-banner { background: #ecfdf5; border: 1px solid #a7f3d0; color: #065f46; font-size: 13px; padding: 10px 12px; border-radius: 8px; margin-bottom: 16px; }
    details.app-info { margin-top: 14px; font-size: 13px; color: var(--slate-600); }
    details.app-info summary { cursor: pointer; font-weight: 500; }
    details.app-info .app-box { margin-top: 8px; padding: 10px 12px; background: var(--slate-50); border: 1px solid var(--slate-200); border-radius: 8px; line-height: 1.5; }
    .footer { margin-top: 22px; padding-top: 16px; border-top: 1px solid var(--slate-200); display: flex; justify-content: space-between; font-size: 13px; color: var(--slate-500); }
    .footer a, .toggle-link { color: var(--slate-600); text-decoration: none; cursor: pointer; }
    .footer a:hover, .toggle-link:hover { text-decoration: underline; }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <header class="os-navbar">
    <div class="os-navbar-inner">
      <a class="os-nav-brand" href="https://openscience.ph">
        <img src="https://openscience.ph/logos/openscience_navbar_logo.png" alt="OpenScience.ph" />
        <span class="os-nav-brand-text">OpenScience.ph</span>
        <span class="os-nav-beta">BETA</span>
      </a>
      <ul class="os-nav-links">
        <li><a href="https://journals.openscience.ph">Journals</a></li>
        <li><a href="https://journals.openscience.ph/orgs">Institutions</a></li>
        <li><a href="https://openscience.ph/dataverse/root">Repositories</a></li>
        <li><a href="https://openscience.ph/guide.xhtml">Guide</a></li>
      </ul>
    </div>
  </header>
  <main class="wrap">
    {{if not .Session}}
    <div class="card">
      <h1>Bluesky for Researchers</h1>
      <p class="sub">Sign in with ORCID to get your <strong>@name.{{.BaseDomain}}</strong> account.</p>
      {{if .Error}}<p class="err">Sign-in could not be completed. Please try again.</p>{{end}}
      <a class="btn btn-orcid" href="/auth/orcid">
        <svg width="18" height="18" viewBox="0 0 256 256" aria-hidden="true"><circle cx="128" cy="128" r="128" fill="#0f172a"/><path d="M86.3 186.2H70.9V79.1h15.4v107.1zM108.9 79.1h41.6c39.6 0 57 28.3 57 53.6 0 27.5-21.5 53.6-56.8 53.6h-41.8V79.1zm15.4 93.3h24.5c34.9 0 42.9-26.5 42.9-39.7C191.7 111.2 178 93 148 93h-23.7v79.4zM88.7 56.8c0 5.5-4.5 10.1-10.1 10.1s-10.1-4.6-10.1-10.1c0-5.6 4.5-10.1 10.1-10.1s10.1 4.6 10.1 10.1z" fill="#a6ce39"/></svg>
        Continue with ORCID
      </a>
      <div style="margin-top:16px; text-align:center;">
        <button type="button" class="domain-toggle" id="toggleInstLogin" style="font-size:13px;">Sign in with an institutional account</button>
      </div>
      <form id="instLoginForm" class="hidden" style="margin-top:14px; padding-top:14px; border-top:1px solid var(--slate-200);">
        <label style="margin-top:0;">Handle or email
          <input type="text" name="identifier" required placeholder="openscience.ph or admin@openscience.ph" autocomplete="username" />
        </label>
        <label>Password
          <input type="password" name="password" required placeholder="Enter password" autocomplete="current-password" />
        </label>
        <button type="submit" class="btn btn-primary" style="margin-top:16px;">Sign in</button>
        <div id="instErr" class="err"></div>
        <div style="margin-top:10px; text-align:right;">
          <button type="button" class="domain-toggle" id="togglePubReset">Forgot password?</button>
        </div>
      </form>
      <div id="pubResetBox" class="hidden" style="margin-top:12px; padding-top:12px; border-top:1px solid var(--slate-200);">
        <form id="pubReqResetForm">
          <label style="margin-top:0;">Account email
            <input type="email" name="email" required placeholder="admin@openscience.ph" />
          </label>
          <button type="submit" class="btn-outline" style="width:100%; margin-top:10px;">Send reset code</button>
        </form>
        <form id="pubConfirmResetForm" style="margin-top:12px;">
          <label style="margin-top:0;">Reset code
            <input type="text" name="token" required placeholder="Paste code from email" />
          </label>
          <label>New password
            <input type="password" name="password" required minlength="8" placeholder="At least 8 characters" />
          </label>
          <button type="submit" class="btn btn-primary" style="margin-top:12px;">Update password</button>
        </form>
        <div id="pubResetMsg" class="err"></div>
      </div>
      <div class="footer">
        <a href="https://openscience.ph">Back to OpenScience.ph</a>
      </div>
      <script>
        (function () {
          try {
            var toggleInst = document.getElementById('toggleInstLogin');
            var instForm = document.getElementById('instLoginForm');
            var toggleReset = document.getElementById('togglePubReset');
            var resetBox = document.getElementById('pubResetBox');
            var params = new URLSearchParams(window.location.search);
            if (params.get('account') === '1' && instForm) {
              instForm.classList.remove('hidden');
            }
            if (toggleInst && instForm) {
              toggleInst.addEventListener('click', function () {
                instForm.classList.toggle('hidden');
              });
            }
            if (toggleReset && resetBox) {
              toggleReset.addEventListener('click', function () {
                resetBox.classList.toggle('hidden');
              });
            }
            if (instForm) {
              instForm.addEventListener('submit', async function (e) {
                e.preventDefault();
                var err = document.getElementById('instErr');
                var btn = instForm.querySelector('button[type="submit"]');
                err.textContent = '';
                btn.disabled = true;
                try {
                  var payload = Object.fromEntries(new FormData(instForm).entries());
                  var res = await fetch('/auth/cocoon', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                  });
                  var data = await res.json();
                  if (!res.ok) throw new Error(data.error || 'Sign-in failed');
                  sessionStorage.setItem('os_bsky_pw', payload.password || '');
                  sessionStorage.setItem('os_bsky_pw_ok', '1');
                  window.location.href = '/';
                } catch (ex) {
                  err.textContent = ex.message;
                  btn.disabled = false;
                }
              });
            }
            var pubReqForm = document.getElementById('pubReqResetForm');
            var pubConfirmForm = document.getElementById('pubConfirmResetForm');
            var pubResetMsg = document.getElementById('pubResetMsg');
            if (pubReqForm) {
              pubReqForm.addEventListener('submit', async function (e) {
                e.preventDefault();
                pubResetMsg.style.color = '#b91c1c';
                pubResetMsg.textContent = '';
                var res = await fetch('/api/public-reset-password', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(Object.fromEntries(new FormData(pubReqForm).entries())),
                });
                var data = await res.json();
                if (!res.ok) { pubResetMsg.textContent = data.error || 'Could not send reset code'; return; }
                pubResetMsg.style.color = '#065f46';
                pubResetMsg.textContent = 'Reset code sent to ' + data.email;
              });
            }
            if (pubConfirmForm) {
              pubConfirmForm.addEventListener('submit', async function (e) {
                e.preventDefault();
                pubResetMsg.style.color = '#b91c1c';
                pubResetMsg.textContent = '';
                var res = await fetch('/api/confirm-reset', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(Object.fromEntries(new FormData(pubConfirmForm).entries())),
                });
                var data = await res.json();
                if (!res.ok) { pubResetMsg.textContent = data.error || 'Could not update password'; return; }
                pubResetMsg.style.color = '#065f46';
                pubResetMsg.textContent = 'Password updated. You can now sign in above.';
              });
            }
            var getCookie = function (n) {
              var m = document.cookie.match(new RegExp('(?:^|; )' + n + '=([^;]*)'));
              return m ? decodeURIComponent(m[1]) : '';
            };
            sessionStorage.removeItem('os_pubpub_sync_attempted');
            var orcidBtn = document.querySelector('a.btn-orcid');
            if (orcidBtn) {
              orcidBtn.addEventListener('click', function () {
                sessionStorage.removeItem('os_pubpub_sync_attempted');
                sessionStorage.removeItem('os_cocoon_sync_nonce');
              });
            }
            if (params.get('error') || params.get('account') === '1') return;
            var orcidNonce = getCookie('os_orcid');
            var hasPubPub = getCookie('pp-lic').length > 0 && orcidNonce.length > 0;
            if (hasPubPub && !getCookie('os_sso_pause') && sessionStorage.getItem('os_cocoon_sync_nonce') !== orcidNonce) {
              sessionStorage.setItem('os_cocoon_sync_nonce', orcidNonce);
              window.location.replace('/auth/orcid');
            }
          } catch (e) {}
        })();
      </script>
    </div>
    {{else if .Link}}
      <div class="topbar">
        <div>
          <div class="handle-badge">{{if .Session.Orcid}}{{if .Session.Name}}{{.Session.Name}}{{else}}{{.Session.Orcid}}{{end}}{{else}}@{{.Link.Handle}}{{end}}</div>
          <div class="meta">{{if .Session.Orcid}}{{.Session.Orcid}} · @{{.Link.Handle}}{{else}}{{if .CocoonEmail}}{{.CocoonEmail}}{{end}}{{end}}</div>
        </div>
        <div class="topbar-actions">
          <a class="btn-sm" href="https://bsky.app/profile/{{.Link.DID}}" target="_blank" rel="noopener">View on Bluesky</a>
          <a class="btn-outline" href="/?account=1">Switch account</a>
          <a class="btn-outline" href="/logout">Sign out</a>
        </div>
      </div>
      <div class="page-header">
        <h1 class="page-title">Bluesky Settings</h1>
        <p class="section-desc" style="margin-bottom:0;">{{if .IsPrimaryDomain}}Manage your OpenScience.ph handle and Bluesky profile.{{else}}Manage your Bluesky handle and profile.{{end}}</p>
      </div>
      {{if .Notice}}<div class="ok-banner">{{.Notice}}</div>{{end}}

      <div class="card" style="background: #f8fafc;">
        <h2 class="section-title">{{if eq .Link.Provider "external"}}Authorize Bluesky edits{{else}}Unlock editing{{end}}</h2>
        <p class="section-desc">{{if eq .Link.Provider "external"}}Your account lives on bsky.social. Enter a Bluesky App Password to save profile or handle changes here. <a href="https://bsky.app/settings/app-passwords" target="_blank" rel="noopener" style="color:var(--navy); font-weight:600;">Get App Password</a>{{else}}Enter your account password to update your profile, handle, or account email.{{end}}</p>
        <div id="authInputWrap" class="auth-row">
          <input type="password" id="sharedPass" placeholder="{{if eq .Link.Provider "external"}}xxxx-xxxx-xxxx-xxxx{{else}}Enter password{{end}}" style="flex:1; min-width:200px; margin-top:0; background:#fff;" />
          <button type="button" class="btn-sm" id="verifyPassBtn">Unlock</button>
        </div>
        <div id="authUnlocked" class="auth-unlocked-row hidden">
          <span style="font-size:13px; font-weight:600; color:#065f46; background:#ecfdf5; border:1px solid #a7f3d0; padding:6px 12px; border-radius:8px;">{{if eq .Link.Provider "external"}}Connected, ready to save changes{{else}}Unlocked, ready to save changes{{end}}</span>
          <button type="button" class="btn-outline" id="clearPassBtn" style="height:32px; padding:0 12px; font-size:12px;">Lock</button>
        </div>
        <div id="authErr" class="err" style="margin-top:8px;"></div>
      </div>

      <div class="card">
        <h2 class="section-title">Profile</h2>
        <p class="section-desc">Changes here update your public Bluesky profile.</p>
        <form id="profileForm">
          <div class="banner-box">
            <img src="{{.ProfileBanner}}" alt="Cover banner" class="banner-img{{if not .ProfileBanner}} hidden{{end}}" id="bannerPreview" />
          </div>
          <div class="banner-actions">
            <label for="bannerInput" class="btn-outline" style="margin-top:0;">Change banner</label>
            <input type="file" id="bannerInput" name="banner" accept="image/png,image/jpeg,image/webp" class="hidden" />
            <button type="button" class="btn-danger-ghost{{if not .ProfileBanner}} hidden{{end}}" id="removeBannerBtn">Remove banner</button>
            <span class="meta" style="margin-top:0;">3:1 PNG, JPG, or WebP up to 2 MB</span>
          </div>
          <div class="avatar-row">
            {{if .ProfileAvatar}}
              <img src="{{.ProfileAvatar}}" alt="Avatar" class="avatar-img" id="avatarPreview" />
            {{else}}
              <div class="avatar-placeholder" id="avatarFallback">{{if .ProfileDisplayName}}{{printf "%.1s" .ProfileDisplayName}}{{else if .Session.Name}}{{printf "%.1s" .Session.Name}}{{else}}O{{end}}</div>
              <img src="" alt="Avatar" class="avatar-img hidden" id="avatarPreview" />
            {{end}}
            <div>
              <label for="avatarInput" class="btn-outline" style="margin-top:0;">Change photo</label>
              <input type="file" id="avatarInput" name="avatar" accept="image/png,image/jpeg,image/webp" class="hidden" />
              <div class="meta">PNG, JPG, or WebP up to 2 MB</div>
            </div>
          </div>
          <label style="margin-top:0;">Display name
            <input type="text" name="displayName" value="{{.ProfileDisplayName}}" maxlength="64" required />
          </label>
          <label>Bio
            <textarea name="description" rows="3" maxlength="256">{{.ProfileBio}}</textarea>
          </label>
          <label>Links</label>
          <div id="linksContainer"></div>
          <div class="pill-row">
            <button type="button" class="pill-btn" id="addLinkBtn">+ Add link</button>
            {{if .Session.Orcid}}<button type="button" class="pill-btn" id="addOrcidBtn">+ ORCID</button>{{end}}
            {{if .PubPubProfileURL}}<button type="button" class="pill-btn" id="addJournalsBtn">+ OpenScience Journals</button>{{end}}
          </div>
          <div class="actions-end">
            <div id="profErr" class="err" style="margin-top:0; margin-right:auto;"></div>
            <button type="submit" class="btn-sm">Save profile</button>
          </div>
        </form>
      </div>

      <div class="card">
        <h2 class="section-title">Handle</h2>
        <p class="section-desc">{{if .IsRootDomain}}This account uses a root domain handle verified by DNS.{{else if .IsPrimaryDomain}}Your OpenScience.ph handle on Bluesky. Saving a new name updates it here and on Bluesky when unlocked.{{else}}Your verified handle on Bluesky. Saving a new name updates it here and on Bluesky when unlocked.{{end}}</p>
        <div class="profile-box" style="margin-bottom:14px;">
          <div class="handle-badge" id="handleText">@{{.Link.Handle}}</div>
          <button type="button" class="copy-btn" id="copyBtn">Copy</button>
        </div>
        {{if .ExternalPending}}
          <div class="err" style="margin-top:0; margin-bottom:12px;">Bluesky currently shows <strong>@{{.LiveHandle}}</strong>. Unlock and save below to sync <strong>@{{.Link.Handle}}</strong>.</div>
        {{end}}
        {{if .IsRootDomain}}<details class="app-info"><summary>Change handle</summary><div style="margin-top:12px;">{{end}}
        <form id="editHandleForm">
          <label style="margin-top:0;">New handle</label>
          <div class="handle-row">
            <input type="text" name="handle" value="" required minlength="3" maxlength="18" pattern="[a-z0-9-]+" placeholder="yourname" />
            <span class="handle-suffix">.{{.BaseDomain}}</span>
            {{if and .ExtraDomains (eq .Link.Provider "external")}}
              <select name="domain" class="handle-suffix-select hidden" disabled>
                <option value="{{.BaseDomain}}">.{{.BaseDomain}}</option>
                {{range .ExtraDomains}}<option value="{{.}}">.{{.}}</option>{{end}}
              </select>
            {{end}}
          </div>
          {{if and .ExtraDomains (eq .Link.Provider "external")}}<button type="button" class="domain-toggle">Use another domain</button>{{end}}
          <div class="actions-end">
            <div id="editErr" class="err" style="margin-top:0; margin-right:auto;"></div>
            <button type="submit" class="btn-sm">Save</button>
          </div>
        </form>
        {{if .IsRootDomain}}</div></details>{{end}}
      </div>

      {{if eq .Link.Provider "cocoon"}}
      <div class="card">
        <h2 class="section-title">Account</h2>
        <p class="sub" style="margin-bottom:14px;">Server: <strong>bluesky.{{.BaseDomain}}</strong></p>
        <form id="emailForm">
          <label style="margin-top:0;">Email {{if .CocoonEmailVerified}}<span class="badge-verified">Verified</span>{{end}}
            <input type="email" name="email" value="{{.CocoonEmail}}" required />
          </label>
          <div class="actions-end">
            <div id="emailErr" class="err" style="margin-top:0; margin-right:auto;"></div>
            {{if and .CocoonEmail (not .CocoonEmailVerified)}}<button type="button" class="btn-outline" id="sendVerifyEmailBtn">Send verification email</button>{{end}}
            <button type="submit" class="btn-sm">Update email</button>
          </div>
        </form>
        <form id="resetForm" style="margin-top:18px; padding-top:16px; border-top:1px solid var(--slate-200);">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; margin-bottom:10px;">
            <span class="meta" style="margin-top:0;">Reset password via <strong>{{.CocoonEmail}}</strong></span>
            <button type="button" class="btn-outline" id="sendResetBtn">Send reset code</button>
          </div>
          <div class="link-row" style="grid-template-columns: 1fr 1.4fr auto;">
            <input type="text" name="token" required placeholder="Reset code" />
            <input type="password" name="password" required minlength="8" placeholder="New password" />
            <button type="submit" class="btn-sm">Update</button>
          </div>
          <div id="resetErr" class="err"></div>
        </form>
        <details class="app-info" id="appPasswordsDetails" style="margin-top:18px; padding-top:16px; border-top:1px solid var(--slate-200);">
          <summary>App passwords</summary>
          <div style="margin-top:10px;">
            <p class="section-desc" style="margin-bottom:10px;">Create revocable passwords for third-party Bluesky tools or automated feeds without sharing your main password.</p>
            <div class="link-row" style="grid-template-columns: 1fr auto;">
              <input type="text" id="newAppPassName" placeholder="Label (e.g. Postiz or Mobile)" maxlength="40" />
              <button type="button" class="btn-sm" id="createAppPassBtn">Create</button>
            </div>
            <div id="newAppPassResult" class="ok-banner hidden" style="margin-top:10px; margin-bottom:0; word-break:break-all;"></div>
            <div id="appPassErr" class="err" style="margin-top:8px;"></div>
            <div id="appPassList" style="margin-top:10px;"></div>
          </div>
        </details>
      </div>
      {{end}}

      <div class="danger-zone">
        <div style="flex:1; min-width:220px;">
          <div style="font-size:13px; font-weight:600; color:var(--slate-900);">{{if eq .Link.Provider "cocoon"}}Deactivate account{{else}}Unlink handle{{end}}</div>
          <div class="meta" style="margin-top:2px;">{{if eq .Link.Provider "cocoon"}}Deactivate your OpenScience.ph Bluesky account.{{else}}Remove @{{.Link.Handle}} from this ORCID.{{end}}</div>
        </div>
        {{if eq .Link.Provider "cocoon"}}
          <button type="button" class="btn-danger-ghost" id="deactBtn">Deactivate</button>
        {{else}}
          <button type="button" class="btn-danger-ghost" id="disconnectBtn">Unlink</button>
        {{end}}
      </div>
      <div id="dangerErr" class="err"></div>

      <script>
        const sharedPassEl = document.getElementById('sharedPass');
        const authInputWrap = document.getElementById('authInputWrap');
        const authUnlocked = document.getElementById('authUnlocked');
        const authErr = document.getElementById('authErr');
        const verifyPassBtn = document.getElementById('verifyPassBtn');
        const clearPassBtn = document.getElementById('clearPassBtn');
        const missingPassMsg = '{{if eq .Link.Provider "external"}}Enter and verify your Bluesky App Password first.{{else}}Enter your password first.{{end}}';
        let hasSavedAuth = {{.HasSavedAuth}};

        const setUnlockedUI = (unlocked) => {
          authInputWrap.classList.toggle('hidden', unlocked);
          authUnlocked.classList.toggle('hidden', !unlocked);
          if (unlocked) authErr.textContent = '';
        };

        sharedPassEl.value = sessionStorage.getItem('os_bsky_pw') || '';
        setUnlockedUI(hasSavedAuth || Boolean(sharedPassEl.value && sessionStorage.getItem('os_bsky_pw_ok') === '1'));

        sharedPassEl.addEventListener('input', () => {
          sessionStorage.setItem('os_bsky_pw', sharedPassEl.value);
          sessionStorage.removeItem('os_bsky_pw_ok');
        });
        verifyPassBtn.addEventListener('click', async () => {
          authErr.textContent = '';
          const pw = sharedPassEl.value.trim();
          if (!pw) { authErr.textContent = missingPassMsg; sharedPassEl.focus(); return; }
          verifyPassBtn.disabled = true;
          try {
            const res = await fetch('/api/verify-password', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ password: pw }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Could not verify password');
            sharedPassEl.value = pw;
            sessionStorage.setItem('os_bsky_pw', pw);
            sessionStorage.setItem('os_bsky_pw_ok', '1');
            hasSavedAuth = true;
            setUnlockedUI(true);
          } catch (ex) {
            authErr.textContent = ex.message;
          } finally {
            verifyPassBtn.disabled = false;
          }
        });
        clearPassBtn.addEventListener('click', async () => {
          await fetch('/api/clear-password', { method: 'POST' }).catch(() => {});
          hasSavedAuth = false;
          sharedPassEl.value = '';
          sessionStorage.removeItem('os_bsky_pw');
          sessionStorage.removeItem('os_bsky_pw_ok');
          setUnlockedUI(false);
          sharedPassEl.focus();
        });
        const getPass = () => sharedPassEl.value.trim();
        const isUnlocked = () => Boolean(getPass() || hasSavedAuth);

        document.getElementById('copyBtn').addEventListener('click', async () => {
          const btn = document.getElementById('copyBtn');
          await navigator.clipboard.writeText(document.getElementById('handleText').textContent.trim());
          btn.textContent = 'Copied';
          setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
        });

        const avatarInput = document.getElementById('avatarInput');
        const avatarPreview = document.getElementById('avatarPreview');
        const avatarFallback = document.getElementById('avatarFallback');
        avatarInput.addEventListener('change', () => {
          const file = avatarInput.files && avatarInput.files[0];
          if (!file) return;
          avatarPreview.src = URL.createObjectURL(file);
          avatarPreview.classList.remove('hidden');
          if (avatarFallback) avatarFallback.classList.add('hidden');
        });

        let removeBannerFlag = false;
        const bannerInput = document.getElementById('bannerInput');
        const bannerPreview = document.getElementById('bannerPreview');
        const removeBannerBtn = document.getElementById('removeBannerBtn');
        if (bannerInput && bannerPreview) {
          bannerInput.addEventListener('change', () => {
            const file = bannerInput.files && bannerInput.files[0];
            if (!file) return;
            removeBannerFlag = false;
            bannerPreview.src = URL.createObjectURL(file);
            bannerPreview.classList.remove('hidden');
            if (removeBannerBtn) removeBannerBtn.classList.remove('hidden');
          });
        }
        if (removeBannerBtn && bannerPreview) {
          removeBannerBtn.addEventListener('click', () => {
            removeBannerFlag = true;
            if (bannerInput) bannerInput.value = '';
            bannerPreview.src = '';
            bannerPreview.classList.add('hidden');
            removeBannerBtn.classList.add('hidden');
          });
        }

        const linksContainer = document.getElementById('linksContainer');
        let currentLinks = {{.ProfileLinks}} || [];
        if (!Array.isArray(currentLinks)) currentLinks = [];
        const orcidURL = 'https://orcid.org/{{.Session.Orcid}}';
        const journalsURL = '{{.PubPubProfileURL}}';
        const addOrcidBtn = document.getElementById('addOrcidBtn');
        const addJournalsBtn = document.getElementById('addJournalsBtn');
        const refreshPills = () => {
          if (addOrcidBtn) addOrcidBtn.classList.toggle('hidden', currentLinks.some(l => l.url === orcidURL));
          if (addJournalsBtn) addJournalsBtn.classList.toggle('hidden', !journalsURL || currentLinks.some(l => l.url === journalsURL));
        };
        const renderLinks = () => {
          linksContainer.innerHTML = '';
          if (currentLinks.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'meta';
            empty.style.marginTop = '6px';
            empty.textContent = 'No links added yet.';
            linksContainer.appendChild(empty);
          }
          currentLinks.forEach((item, idx) => {
            const row = document.createElement('div');
            row.className = 'link-row';
            const t = document.createElement('input');
            t.type = 'text'; t.placeholder = 'Title'; t.value = item.title || '';
            t.addEventListener('input', () => { currentLinks[idx].title = t.value; });
            const u = document.createElement('input');
            u.type = 'url'; u.placeholder = 'https://...'; u.value = item.url || '';
            u.addEventListener('input', () => { currentLinks[idx].url = u.value; refreshPills(); });
            const rm = document.createElement('button');
            rm.type = 'button'; rm.className = 'btn-danger-ghost'; rm.textContent = 'Remove';
            rm.addEventListener('click', () => { currentLinks.splice(idx, 1); renderLinks(); });
            row.append(t, u, rm);
            linksContainer.appendChild(row);
          });
          refreshPills();
        };
        renderLinks();

        document.getElementById('addLinkBtn').addEventListener('click', () => {
          currentLinks.push({ title: '', url: '' });
          renderLinks();
        });
        if (addOrcidBtn) {
          addOrcidBtn.addEventListener('click', () => {
            if (!currentLinks.some(l => l.url === orcidURL)) {
              currentLinks.push({ title: 'ORCID', url: orcidURL });
              renderLinks();
            }
          });
        }
        if (addJournalsBtn && journalsURL) {
          addJournalsBtn.addEventListener('click', () => {
            if (!currentLinks.some(l => l.url === journalsURL)) {
              currentLinks.push({ title: 'OpenScience Journals', url: journalsURL });
              renderLinks();
            }
          });
        }

        document.getElementById('editHandleForm').addEventListener('submit', async (e) => {
          e.preventDefault();
          const btn = e.target.querySelector('button[type="submit"]');
          const err = document.getElementById('editErr');
          err.textContent = '';
          if (!isUnlocked()) { err.textContent = missingPassMsg; setUnlockedUI(false); sharedPassEl.focus(); return; }
          btn.disabled = true;
          try {
            const payload = Object.fromEntries(new FormData(e.target).entries());
            payload.password = getPass();
            const res = await fetch('/api/update-handle', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            });
            const data = await res.json();
            if (res.status === 401) { hasSavedAuth = false; setUnlockedUI(false); }
            if (!res.ok) throw new Error(data.error || 'Could not update handle');
            window.location.href = '/?notice=' + encodeURIComponent('Handle updated.');
          } catch (ex) {
            err.textContent = ex.message;
            btn.disabled = false;
          }
        });

        document.getElementById('profileForm').addEventListener('submit', async (e) => {
          e.preventDefault();
          const btn = e.target.querySelector('button[type="submit"]');
          const err = document.getElementById('profErr');
          err.textContent = '';
          if (!isUnlocked()) { err.textContent = missingPassMsg; setUnlockedUI(false); sharedPassEl.focus(); return; }
          btn.disabled = true;
          try {
            const fd = new FormData(e.target);
            fd.set('password', getPass());
            fd.set('links', JSON.stringify(currentLinks.filter(l => l.title && l.url)));
            if (removeBannerFlag) fd.set('removeBanner', '1');
            const res = await fetch('/api/update-profile', { method: 'POST', body: fd });
            const data = await res.json();
            if (res.status === 401) { hasSavedAuth = false; setUnlockedUI(false); }
            if (!res.ok) throw new Error(data.error || 'Could not save profile');
            window.location.href = '/?notice=' + encodeURIComponent('Profile saved.');
          } catch (ex) {
            err.textContent = ex.message;
            btn.disabled = false;
          }
        });

        const sendVerifyEmailBtn = document.getElementById('sendVerifyEmailBtn');
        if (sendVerifyEmailBtn) {
          sendVerifyEmailBtn.addEventListener('click', async () => {
            const err = document.getElementById('emailErr');
            err.style.color = '#b91c1c';
            err.textContent = '';
            if (!getPass()) { err.textContent = missingPassMsg; setUnlockedUI(false); sharedPassEl.focus(); return; }
            sendVerifyEmailBtn.disabled = true;
            try {
              const res = await fetch('/api/verify-email', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password: getPass() }),
              });
              const data = await res.json();
              if (!res.ok) throw new Error(data.error || 'Could not send verification email');
              err.style.color = '#065f46';
              err.textContent = 'Verification email sent.';
            } catch (ex) {
              err.textContent = ex.message;
            } finally {
              sendVerifyEmailBtn.disabled = false;
            }
          });
        }

        const appPasswordsDetails = document.getElementById('appPasswordsDetails');
        const appPassList = document.getElementById('appPassList');
        const appPassErr = document.getElementById('appPassErr');
        const newAppPassName = document.getElementById('newAppPassName');
        const createAppPassBtn = document.getElementById('createAppPassBtn');
        const newAppPassResult = document.getElementById('newAppPassResult');
        const loadAppPasswords = async () => {
          if (!appPassList) return;
          appPassErr.textContent = '';
          if (!getPass()) { appPassList.innerHTML = '<div class="meta">Unlock editing above to view or manage app passwords.</div>'; return; }
          const res = await fetch('/api/app-passwords/list', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: getPass() }),
          });
          const data = await res.json();
          if (!res.ok) { appPassErr.textContent = data.error || 'Could not load app passwords'; return; }
          const list = Array.isArray(data.passwords) ? data.passwords : [];
          appPassList.innerHTML = '';
          if (list.length === 0) {
            appPassList.innerHTML = '<div class="meta">No app passwords created yet.</div>';
            return;
          }
          list.forEach((item) => {
            const row = document.createElement('div');
            row.className = 'ap-row';
            const left = document.createElement('span');
            left.textContent = item.name || 'Unnamed';
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn-danger-ghost';
            btn.textContent = 'Revoke';
            btn.addEventListener('click', async () => {
              btn.disabled = true;
              const r = await fetch('/api/app-passwords/revoke', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: item.name, password: getPass() }),
              });
              if (r.ok) loadAppPasswords();
              else btn.disabled = false;
            });
            row.append(left, btn);
            appPassList.appendChild(row);
          });
        };
        if (appPasswordsDetails) {
          appPasswordsDetails.addEventListener('toggle', () => {
            if (appPasswordsDetails.open) loadAppPasswords();
          });
        }
        if (createAppPassBtn) {
          createAppPassBtn.addEventListener('click', async () => {
            appPassErr.textContent = '';
            newAppPassResult.classList.add('hidden');
            if (!getPass()) { appPassErr.textContent = missingPassMsg; setUnlockedUI(false); sharedPassEl.focus(); return; }
            const name = (newAppPassName.value || '').trim();
            if (!name) { appPassErr.textContent = 'Enter a label first.'; newAppPassName.focus(); return; }
            createAppPassBtn.disabled = true;
            try {
              const res = await fetch('/api/app-passwords/create', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name, password: getPass() }),
              });
              const data = await res.json();
              if (!res.ok) throw new Error(data.error || 'Could not create app password');
              newAppPassName.value = '';
              newAppPassResult.textContent = 'New app password for ' + (data.name || name) + ': ' + (data.password || '') + ' (copy now, shown once)';
              newAppPassResult.classList.remove('hidden');
              loadAppPasswords();
            } catch (ex) {
              appPassErr.textContent = ex.message;
            } finally {
              createAppPassBtn.disabled = false;
            }
          });
        }

        const emailForm = document.getElementById('emailForm');
        if (emailForm) {
          emailForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const btn = e.target.querySelector('button[type="submit"]');
            const err = document.getElementById('emailErr');
            err.textContent = '';
            if (!getPass()) { err.textContent = missingPassMsg; setUnlockedUI(false); sharedPassEl.focus(); return; }
            btn.disabled = true;
            try {
              const payload = Object.fromEntries(new FormData(e.target).entries());
              payload.password = getPass();
              const res = await fetch('/api/update-email', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
              });
              const data = await res.json();
              if (!res.ok) throw new Error(data.error || 'Could not update email');
              window.location.href = '/?notice=' + encodeURIComponent('Email updated.');
            } catch (ex) {
              err.textContent = ex.message;
              btn.disabled = false;
            }
          });
        }

        const resetForm = document.getElementById('resetForm');
        if (resetForm) {
          document.getElementById('sendResetBtn').addEventListener('click', async () => {
            const err = document.getElementById('resetErr');
            err.textContent = '';
            const res = await fetch('/api/reset-password', { method: 'POST' });
            const data = await res.json();
            if (!res.ok) { err.textContent = data.error || 'Failed to send code'; return; }
            err.style.color = '#065f46';
            err.textContent = 'Reset code sent to ' + data.email;
          });
          resetForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const btn = e.target.querySelector('button[type="submit"]');
            const err = document.getElementById('resetErr');
            err.style.color = '#b91c1c';
            err.textContent = '';
            btn.disabled = true;
            try {
              const res = await fetch('/api/confirm-reset', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(Object.fromEntries(new FormData(e.target).entries())),
              });
              const data = await res.json();
              if (!res.ok) throw new Error(data.error || 'Could not reset password');
              window.location.href = '/?notice=' + encodeURIComponent('Password updated.');
            } catch (ex) {
              err.textContent = ex.message;
              btn.disabled = false;
            }
          });
        }

        const deactBtn = document.getElementById('deactBtn');
        if (deactBtn) {
          deactBtn.addEventListener('click', async () => {
            const err = document.getElementById('dangerErr');
            err.textContent = '';
            if (!getPass()) { err.textContent = missingPassMsg; setUnlockedUI(false); sharedPassEl.focus(); return; }
            deactBtn.disabled = true;
            const res = await fetch('/api/deactivate', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ password: getPass() }),
            });
            const data = await res.json();
            if (!res.ok) { err.textContent = data.error || 'Could not deactivate account'; deactBtn.disabled = false; return; }
            window.location.reload();
          });
        }

        const disconnectBtn = document.getElementById('disconnectBtn');
        if (disconnectBtn) {
          disconnectBtn.addEventListener('click', async () => {
            const res = await fetch('/api/disconnect', { method: 'POST' });
            if (res.ok) window.location.reload();
          });
        }
      </script>
    {{else}}
    <div class="card">
      <h1>Get your OpenScience.ph handle</h1>
      <p class="sub">Signed in as <strong>{{if .Session.Name}}{{.Session.Name}}{{else}}{{.Session.Orcid}}{{end}}</strong>.</p>
      <div class="tabs" role="tablist">
        <button type="button" class="tab-btn active" id="tabCreate">Create new account</button>
        <button type="button" class="tab-btn" id="tabLink">Use existing Bluesky</button>
      </div>
      <form id="claimForm">
        <label>Handle</label>
        <div class="handle-row">
          <input type="text" name="handle" value="{{.SuggestedLabel}}" required minlength="3" maxlength="18" pattern="[a-z0-9-]+" />
          <span class="handle-suffix">.{{.BaseDomain}}</span>
        </div>
        {{if .NeedsEmail}}
          <label>Email
            <input type="email" name="email" required placeholder="you@univ.edu.ph" />
          </label>
        {{end}}
        <label>Password
          <input type="password" name="password" required minlength="8" placeholder="At least 8 characters" />
        </label>
        <label class="consent">
          <input type="checkbox" name="consent" value="true" required />
          <span>Show my name, affiliation, and ORCID on my Bluesky profile, and agree to the OpenScience.ph <a href="https://journals.openscience.ph/legal/terms" target="_blank" rel="noopener" style="color:var(--navy); font-weight:600;">Terms of Service</a> and <a href="https://journals.openscience.ph/legal/privacy" target="_blank" rel="noopener" style="color:var(--navy); font-weight:600;">Privacy Policy</a>.</span>
        </label>
        <button type="submit" class="btn btn-primary" style="margin-top: 20px;">Create account</button>
        <div id="err" class="err"></div>
      </form>
      <form id="linkForm" class="hidden" style="margin-top: 8px;">
        <label>Your current Bluesky handle
          <input type="text" name="existingHandle" required placeholder="name.bsky.social" />
        </label>
        <label>Desired OpenScience.ph handle</label>
        <div class="handle-row">
          <input type="text" name="desiredHandle" value="{{.SuggestedLabel}}" required minlength="3" maxlength="18" pattern="[a-z0-9-]+" />
          <span class="handle-suffix">.{{.BaseDomain}}</span>
          {{if .ExtraDomains}}
            <select name="domain" class="handle-suffix-select hidden" disabled>
              <option value="{{.BaseDomain}}">.{{.BaseDomain}}</option>
              {{range .ExtraDomains}}<option value="{{.}}">.{{.}}</option>{{end}}
            </select>
          {{end}}
        </div>
        {{if .ExtraDomains}}<button type="button" class="domain-toggle">Use another domain</button>{{end}}
        <label>Bluesky App Password <span class="hint">(optional, <a href="https://bsky.app/settings/app-passwords" target="_blank" rel="noopener" style="color:var(--navy);">Get App Password</a>)</span>
          <input type="password" name="password" placeholder="Switches your handle automatically" />
        </label>
        <button type="submit" class="btn btn-primary" style="margin-top: 18px;">Use this handle</button>
        <div id="linkErr" class="err"></div>
      </form>
      <div class="footer">
        <a href="https://openscience.ph">Back to OpenScience.ph</a>
        <a href="/logout">Sign out</a>
      </div>
      <script>
        const claimForm = document.getElementById('claimForm');
        const linkForm = document.getElementById('linkForm');
        const tabCreate = document.getElementById('tabCreate');
        const tabLink = document.getElementById('tabLink');
        const setTab = (mode) => {
          const isLink = mode === 'link';
          claimForm.classList.toggle('hidden', isLink);
          linkForm.classList.toggle('hidden', !isLink);
          tabCreate.classList.toggle('active', !isLink);
          tabLink.classList.toggle('active', isLink);
        };
        tabCreate.addEventListener('click', () => setTab('create'));
        tabLink.addEventListener('click', () => setTab('link'));
        linkForm.addEventListener('submit', async (e) => {
          e.preventDefault();
          const btn = e.target.querySelector('button');
          const err = document.getElementById('linkErr');
          err.textContent = '';
          btn.disabled = true;
          try {
            const res = await fetch('/api/link-existing', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(Object.fromEntries(new FormData(e.target).entries())),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Could not link account');
            if (data.warning) {
              window.location.href = '/?notice=' + encodeURIComponent(data.warning);
            } else {
              window.location.reload();
            }
          } catch (ex) {
            err.textContent = ex.message;
            btn.disabled = false;
          }
        });
        claimForm.addEventListener('submit', async (e) => {
          e.preventDefault();
          const btn = e.target.querySelector('button');
          const err = document.getElementById('err');
          err.textContent = '';
          btn.disabled = true;
          const fd = new FormData(e.target);
          const payload = Object.fromEntries(fd.entries());
          payload.consent = Boolean(fd.get('consent'));
          try {
            const res = await fetch('/api/claim', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Could not complete request');
            window.location.reload();
          } catch (ex) {
            err.textContent = ex.message;
            btn.disabled = false;
          }
        });
      </script>
    </div>
    {{end}}
    {{if .Session}}
    <script>
      document.querySelectorAll('.domain-toggle').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var row = btn.previousElementSibling;
          var span = row && row.querySelector('.handle-suffix');
          var sel = row && row.querySelector('.handle-suffix-select');
          if (!span || !sel) return;
          var usingExtra = sel.classList.contains('hidden');
          span.classList.toggle('hidden', usingExtra);
          sel.classList.toggle('hidden', !usingExtra);
          sel.disabled = !usingExtra;
          if (!usingExtra) sel.value = '{{.BaseDomain}}';
          btn.textContent = usingExtra ? 'Use .{{.BaseDomain}}' : 'Use another domain';
        });
      });
    </script>
    {{end}}
    {{if and .Session .Link}}
    <script>
      (function () {
        try {
          var getCookie = function (n) {
            var m = document.cookie.match(new RegExp('(?:^|; )' + n + '=([^;]*)'));
            return m ? decodeURIComponent(m[1]) : '';
          };
          var logoutLink = document.querySelector('a[href="/logout"]');
          if (logoutLink) {
            logoutLink.addEventListener('click', function () {
              sessionStorage.removeItem('os_cocoon_sync_nonce');
              sessionStorage.removeItem('os_bsky_pw');
              sessionStorage.removeItem('os_bsky_pw_ok');
              sessionStorage.setItem('os_pubpub_sync_attempted', '1');
            });
          }
          {{if .Session.Orcid}}
          if (getCookie('os_sso_pause')) return;
          var hasPubPub = getCookie('pp-lic').length > 0 && getCookie('os_orcid').length > 0;
          if (!hasPubPub && !sessionStorage.getItem('os_pubpub_sync_attempted')) {
            sessionStorage.setItem('os_pubpub_sync_attempted', '1');
            window.location.replace('https://journals.{{.BaseDomain}}/auth/orcid?returnTo=' + encodeURIComponent(window.location.href));
          }
          {{end}}
        } catch (e) {}
      })();
    </script>
    {{end}}
  </main>
  <footer class="os-site-footer">
    <div class="os-site-footer-inner">
      <div class="os-site-footer-grid">
        <div style="flex: 4 1 280px;">
          <h4 style="font-size: 18px; font-weight: 700;">OpenScience.ph</h4>
          <p style="color: #cbd5e1; font-size: 13.5px; line-height: 1.6; margin: 0 0 10px 0;">
            An open scholarship repository and digital preservation commons for Philippine higher education institutions.
          </p>
          <p style="color: #94a3b8; font-size: 13px; line-height: 1.6; margin: 0;">
            Advancing institutional research discoverability, sovereign preservation, and permanent academic access.
          </p>
        </div>
        <div style="flex: 2 1 150px;">
          <h4 style="font-size: 15px; font-weight: 600;">Platform</h4>
          <ul>
            <li><a href="https://journals.openscience.ph/about">About</a></li>
            <li><a href="https://journals.openscience.ph/orgs">Institutions</a></li>
            <li><a href="https://journals.openscience.ph/orgs/pricing">Partnerships</a></li>
            <li><a href="https://openscience.ph/guide.xhtml">Guide</a></li>
            <li><a href="https://journals.openscience.ph/legal/terms">Terms</a> &middot; <a href="https://journals.openscience.ph/legal/privacy">Privacy</a></li>
          </ul>
        </div>
        <div style="flex: 3 1 210px;">
          <h4 style="font-size: 15px; font-weight: 600;">More Information</h4>
          <ul>
            <li><a href="https://bluesky.openscience.ph">Get your own Bluesky Handle</a></li>
            <li><a href="https://bsky.app/profile/openscience.ph" target="_blank" rel="noopener">Follow us on Bluesky</a></li>
            <li><a href="https://obraa.org" target="_blank" rel="noopener">Asset Authenticity</a></li>
            <li><a href="https://journals.openscience.ph/org/obra">OBRA Incorporated</a></li>
            <li><a href="https://press.openscience.ph">OBRA Incorporated Press</a></li>
          </ul>
        </div>
        <div style="flex: 3 1 220px;">
          <h4 style="font-size: 15px; font-weight: 600;">Institutional Inquiries</h4>
          <p style="color: #cbd5e1; font-size: 13px; line-height: 1.5; margin: 0 0 14px 0;">
            For university partnerships, library onboarding, or collection inquiries:
          </p>
          <a href="https://openscience.ph/contact.xhtml" class="os-site-footer-cta">Contact Us &rarr;</a>
        </div>
      </div>
      <div class="os-site-footer-bottom">
        <div>&copy; 2026 OpenScience.ph. Published works are stewarded under individual author licenses.</div>
        <div>Powered by AT Protocol PDS</div>
      </div>
    </div>
  </footer>
</body>
</html>`))

package main

import (
	"bytes"
	"context"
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
	"syscall"
	"time"
	"unicode"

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
	"test": true, "info": true,
}

type sessionPayload struct {
	Orcid       string `json:"orcid"`
	Name        string `json:"name"`
	Email       string `json:"email"`
	Affiliation string `json:"affiliation"`
	Exp         int64  `json:"exp"`
}

type orcidLinkRow struct {
	Orcid  string
	DID    string
	Handle string
	Status string
}

type app struct {
	db            *sql.DB
	proxy         *httputil.ReverseProxy
	sessionSecret []byte
	orcidID       string
	orcidSecret   string
	adminPass     string
	hostname      string
	baseDomain    string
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
			status TEXT NOT NULL DEFAULT 'pending',
			created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
			updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
		);
	`); err != nil {
		log.Fatalf("schema init: %v", err)
	}

	// Start upstream cocoon on internal loopback port 8081
	cocoonCmd := exec.Command("/cocoon", "run")
	cocoonEnv := append(os.Environ(), "COCOON_ADDR="+cocoonInternalAddr)
	cocoonCmd.Env = cocoonEnv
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
	baseDomain := strings.TrimPrefix(strings.TrimSpace(os.Getenv("COCOON_HANDLE_DOMAINS")), ".")
	if baseDomain == "" {
		baseDomain = "openscience.ph"
	}

	a := &app{
		db:            db,
		proxy:         proxy,
		sessionSecret: []byte(os.Getenv("COCOON_SESSION_SECRET")),
		orcidID:       os.Getenv("ORCID_CLIENT_ID"),
		orcidSecret:   os.Getenv("ORCID_CLIENT_SECRET"),
		adminPass:     os.Getenv("COCOON_ADMIN_PASSWORD"),
		hostname:      hostname,
		baseDomain:    baseDomain,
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
		case "/api/claim":
			a.handleClaimAPI(w, r)
			return
		case "/logout":
			a.clearSessionCookie(w)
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

func (a *app) handleOrcidStart(w http.ResponseWriter, r *http.Request) {
	if a.orcidID == "" {
		http.Error(w, "ORCID is not configured", http.StatusInternalServerError)
		return
	}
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
	fallback := "Researcher on OpenScience.ph"
	req, _ := http.NewRequest("GET", fmt.Sprintf("https://pub.orcid.org/v3.0/%s/employments", url.PathEscape(orcid)), nil)
	req.Header.Set("Accept", "application/json")
	client := &http.Client{Timeout: 4 * time.Second}
	resp, err := client.Do(req)
	if err != nil || resp.StatusCode != 200 {
		return fallback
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
		return fallback
	}
	for _, g := range data.AffiliationGroup {
		for _, s := range g.Summaries {
			if s.EmploymentSummary != nil && s.EmploymentSummary.EndDate == nil && s.EmploymentSummary.Organization.Name != "" {
				org := strings.TrimSpace(s.EmploymentSummary.Organization.Name)
				role := strings.TrimSpace(s.EmploymentSummary.RoleTitle)
				if role != "" {
					return fmt.Sprintf("%s, %s", role, org)
				}
				return fmt.Sprintf("Researcher, %s", org)
			}
		}
	}
	return fallback
}

func (a *app) getLink(orcid string) *orcidLinkRow {
	var row orcidLinkRow
	err := a.db.QueryRow(
		`SELECT orcid, did, handle, status FROM openscience_orcid_links WHERE orcid = $1 LIMIT 1`,
		orcid,
	).Scan(&row.Orcid, &row.DID, &row.Handle, &row.Status)
	if err != nil {
		return nil
	}
	return &row
}

var nonLabelRe = regexp.MustCompile(`[^a-z0-9-]+`)

func sanitizeLabel(raw string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(raw) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) || r == '-' {
			b.WriteRune(r)
		}
	}
	label := nonLabelRe.ReplaceAllString(b.String(), "")
	label = strings.Trim(label, "-")
	if len(label) > maxHandleLen {
		label = label[:maxHandleLen]
	}
	if len(label) < minHandleLen || reservedHandles[label] {
		rnd := make([]byte, 3)
		_, _ = rand.Read(rnd)
		label = "os" + hex.EncodeToString(rnd)
	}
	return label
}

func (a *app) resolveAvailableLabel(firstName string) string {
	base := sanitizeLabel(firstName)
	client := &http.Client{Timeout: 3 * time.Second}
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
		full := cand + "." + a.baseDomain
		resp, err := client.Get(fmt.Sprintf("%s/xrpc/com.atproto.identity.resolveHandle?handle=%s", cocoonInternalURL, url.QueryEscape(full)))
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == 400 || resp.StatusCode == 404 {
				return cand
			}
		}
	}
	return base
}

func (a *app) handleClaimAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	sess := a.readSession(r)
	if sess == nil {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "ORCID sign-in required."})
		return
	}

	var req struct {
		Handle   string `json:"handle"`
		Email    string `json:"email"`
		Password string `json:"password"`
		Consent  bool   `json:"consent"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid request."})
		return
	}
	if !req.Consent {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Please confirm public profile consent."})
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
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Please enter a valid email address for account recovery."})
		return
	}

	existing := a.getLink(sess.Orcid)
	if existing != nil && existing.Status == "profile_synced" {
		writeJSON(w, http.StatusOK, map[string]string{"handle": existing.Handle})
		return
	}

	var did, handle, accessJwt string
	client := &http.Client{Timeout: 8 * time.Second}

	if existing == nil {
		if _, err := a.db.Exec(
			`INSERT INTO openscience_orcid_links (orcid, did, handle, status) VALUES ($1, $2, $3, 'pending')`,
			sess.Orcid, "pending:"+sess.Orcid, "pending:"+sess.Orcid,
		); err != nil {
			writeJSON(w, http.StatusConflict, map[string]string{"error": "Account creation is already in progress. Please refresh."})
			return
		}

		cleanupPending := true
		defer func() {
			if cleanupPending {
				_, _ = a.db.Exec(`DELETE FROM openscience_orcid_links WHERE orcid = $1 AND status = 'pending'`, sess.Orcid)
			}
		}()

		invReq, _ := http.NewRequest("POST", cocoonInternalURL+"/xrpc/com.atproto.server.createInviteCode", bytes.NewBufferString(`{"useCount":1}`))
		invReq.Header.Set("Content-Type", "application/json")
		invReq.SetBasicAuth("admin", a.adminPass)
		invResp, err := client.Do(invReq)
		if err != nil || invResp.StatusCode != 200 {
			writeJSON(w, http.StatusBadGateway, map[string]string{"error": "Could not prepare account invite."})
			return
		}
		var invData struct {
			Code string `json:"code"`
		}
		_ = json.NewDecoder(invResp.Body).Decode(&invData)
		_ = invResp.Body.Close()

		base := sanitizeLabel(strings.TrimSuffix(req.Handle, "."+a.baseDomain))
		var lastErr string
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
			fullHandle := cand + "." + a.baseDomain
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
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Account creation failed: " + lastErr})
				return
			}
		}
		if did == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Handle unavailable: " + lastErr})
			return
		}

		cleanupPending = false
		_, _ = a.db.Exec(
			`UPDATE openscience_orcid_links SET did = $1, handle = $2, status = 'account_created', updated_at = NOW() WHERE orcid = $3`,
			did, handle, sess.Orcid,
		)
	} else {
		did, handle = existing.DID, existing.Handle
		sBody, _ := json.Marshal(map[string]string{"identifier": handle, "password": req.Password})
		sResp, err := client.Post(cocoonInternalURL+"/xrpc/com.atproto.server.createSession", "application/json", bytes.NewReader(sBody))
		if err != nil || sResp.StatusCode != 200 {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Incorrect password for retrying profile sync."})
			return
		}
		var sData struct {
			AccessJwt string `json:"accessJwt"`
		}
		_ = json.NewDecoder(sResp.Body).Decode(&sData)
		_ = sResp.Body.Close()
		accessJwt = sData.AccessJwt
	}

	if err := a.syncProfile(client, did, accessJwt, sess); err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "Account created, but profile sync failed. Please retry."})
		return
	}

	_, _ = a.db.Exec(
		`UPDATE openscience_orcid_links SET status = 'profile_synced', updated_at = NOW() WHERE orcid = $1`,
		sess.Orcid,
	)
	writeJSON(w, http.StatusOK, map[string]string{"handle": handle})
}

func (a *app) syncProfile(client *http.Client, did, accessJwt string, sess *sessionPayload) error {
	orcidURL := "https://orcid.org/" + sess.Orcid
	var links []map[string]string

	for _, item := range []struct{ url, title string }{
		{orcidURL, "ORCID"},
		{"https://openscience.ph", "OpenScience.ph"},
	} {
		recBody, _ := json.Marshal(map[string]any{
			"repo":       did,
			"collection": "app.bsky.actor.link",
			"validate":   true,
			"record": map[string]string{
				"$type":     "app.bsky.actor.link",
				"url":       item.url,
				"title":     item.title,
				"createdAt": time.Now().UTC().Format(time.RFC3339),
			},
		})
		lReq, _ := http.NewRequest("POST", cocoonInternalURL+"/xrpc/com.atproto.repo.createRecord", bytes.NewReader(recBody))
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

	displayName := sess.Name
	if displayName == "" {
		displayName = "OpenScience.ph Researcher"
	}
	if len(displayName) > 64 {
		displayName = displayName[:64]
	}

	desc := fmt.Sprintf("%s\nORCID: %s\nOpenScience.ph", sess.Affiliation, orcidURL)
	if len(desc) > 256 {
		desc = desc[:256]
	}

	prof := map[string]any{
		"$type":       "app.bsky.actor.profile",
		"displayName": displayName,
		"description": desc,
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
	pReq, _ := http.NewRequest("POST", cocoonInternalURL+"/xrpc/com.atproto.repo.putRecord", bytes.NewReader(putBody))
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

func (a *app) handleHome(w http.ResponseWriter, r *http.Request) {
	sess := a.readSession(r)
	var link *orcidLinkRow
	var suggestedLabel string
	var needsEmail bool

	if sess != nil {
		link = a.getLink(sess.Orcid)
		if link == nil {
			firstName := strings.Fields(sess.Name)[0]
			if firstName == "" {
				firstName = "researcher"
			}
			suggestedLabel = a.resolveAvailableLabel(firstName)
			needsEmail = sess.Email == ""
		}
	}

	data := struct {
		Session        *sessionPayload
		Link           *orcidLinkRow
		SuggestedLabel string
		NeedsEmail     bool
		BaseDomain     string
		Error          string
	}{
		Session:        sess,
		Link:           link,
		SuggestedLabel: suggestedLabel,
		NeedsEmail:     needsEmail,
		BaseDomain:     a.baseDomain,
		Error:          r.URL.Query().Get("error"),
	}

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_ = homeTmpl.Execute(w, data)
}

var homeTmpl = template.Must(template.New("home").Parse(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>OpenScience.ph — Researcher Bluesky Identity</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Plus+Jakarta+Sans:wght@600;700;800&display=swap" rel="stylesheet" />
  <style>
    :root {
      --os-navy-900: #0a192f;
      --os-navy-800: #0f2744;
      --os-slate-50: #f8fafc;
      --os-slate-200: #e2e8f0;
      --os-slate-600: #475569;
      --os-slate-900: #0f172a;
      --os-amber-600: #d97706;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: 'Inter', system-ui, sans-serif; background: var(--os-slate-50); color: var(--os-slate-900); }
    .nav { background: var(--os-navy-900); color: #fff; padding: 14px 24px; display: flex; align-items: center; justify-content: space-between; }
    .brand { font-family: 'Plus Jakarta Sans', sans-serif; font-weight: 800; font-size: 18px; color: #fff; text-decoration: none; letter-spacing: -0.02em; }
    .nav-links { display: flex; gap: 20px; align-items: center; font-size: 14px; }
    .nav-links a { color: #cbd5e1; text-decoration: none; font-weight: 500; }
    .nav-links a:hover { color: #fff; }
    .wrap { max-width: 560px; margin: 48px auto; padding: 0 16px; }
    .card { background: #fff; border: 1px solid var(--os-slate-200); border-radius: 12px; padding: 32px; box-shadow: 0 4px 20px rgba(10, 25, 47, 0.06); }
    h1 { font-family: 'Plus Jakarta Sans', sans-serif; font-size: 24px; margin: 0 0 8px; color: var(--os-navy-900); }
    .sub { color: var(--os-slate-600); font-size: 15px; line-height: 1.55; margin: 0 0 24px; }
    .btn { display: inline-flex; align-items: center; justify-content: center; gap: 10px; width: 100%; padding: 12px 18px; border-radius: 8px; font-weight: 600; font-size: 15px; text-decoration: none; border: 0; cursor: pointer; }
    .btn-orcid { background: #a6ce39; color: #0f172a; }
    .btn-primary { background: var(--os-navy-900); color: #fff; }
    .btn-secondary { background: var(--os-slate-50); color: var(--os-navy-900); border: 1px solid var(--os-slate-200); margin-top: 10px; }
    label { display: block; margin-top: 16px; font-size: 13px; font-weight: 600; color: var(--os-slate-900); }
    .hint { font-weight: 400; color: var(--os-slate-600); }
    input[type="text"], input[type="email"], input[type="password"] { width: 100%; margin-top: 6px; padding: 10px 12px; border: 1px solid var(--os-slate-200); border-radius: 8px; font-size: 15px; font-family: inherit; }
    .handle-row { display: flex; align-items: center; margin-top: 6px; }
    .handle-row input { margin-top: 0; border-top-right-radius: 0; border-bottom-right-radius: 0; }
    .handle-suffix { background: var(--os-slate-50); border: 1px solid var(--os-slate-200); border-left: 0; padding: 10px 12px; border-top-right-radius: 8px; border-bottom-right-radius: 8px; font-size: 14px; color: var(--os-slate-600); }
    .consent { display: flex; gap: 10px; align-items: flex-start; margin-top: 18px; font-size: 13px; color: var(--os-slate-600); font-weight: 400; }
    .consent input { margin-top: 3px; }
    .profile-box { background: var(--os-slate-50); border: 1px solid var(--os-slate-200); border-radius: 10px; padding: 18px; margin-bottom: 20px; }
    .handle-badge { font-family: 'Plus Jakarta Sans', sans-serif; font-size: 18px; font-weight: 700; color: var(--os-navy-900); }
    .meta { font-size: 13px; color: var(--os-slate-600); margin-top: 6px; }
    .err { color: #b91c1c; font-size: 13px; margin-top: 12px; }
  </style>
</head>
<body>
  <nav class="nav">
    <a class="brand" href="https://openscience.ph">OpenScience.ph</a>
    <div class="nav-links">
      <a href="https://openscience.ph">Data Repository</a>
      <a href="https://journals.openscience.ph">Journals</a>
      {{if .Session}}<a href="/logout">Sign out</a>{{end}}
    </div>
  </nav>
  <main class="wrap">
    <div class="card">
      {{if not .Session}}
        <h1>Claim Your OpenScience.ph Bluesky Handle</h1>
        <p class="sub">Sign in with your ORCID iD to create your verified <strong>@name.{{.BaseDomain}}</strong> researcher identity on Bluesky.</p>
        {{if .Error}}<p class="err">ORCID sign-in could not be completed. Please try again.</p>{{end}}
        <a class="btn btn-orcid" href="/auth/orcid">Continue with ORCID</a>
      {{else if and .Link (eq .Link.Status "profile_synced")}}
        <h1>Your OpenScience.ph Bluesky Identity</h1>
        <p class="sub">Signed in as <strong>{{.Session.Name}}</strong> (ORCID: {{.Session.Orcid}}).</p>
        <div class="profile-box">
          <div class="handle-badge">@{{.Link.Handle}}</div>
          <div class="meta">{{.Session.Affiliation}}</div>
        </div>
        <a class="btn btn-primary" href="https://bsky.app/profile/{{.Link.Handle}}" target="_blank" rel="noopener">Open My Profile on Bluesky</a>
        <a class="btn btn-secondary" href="https://openscience.ph">Return to OpenScience.ph</a>
      {{else}}
        <h1>{{if .Link}}Complete Profile Sync{{else}}Set Up Your Bluesky Handle{{end}}</h1>
        <p class="sub">Signed in as <strong>{{.Session.Name}}</strong> (ORCID: {{.Session.Orcid}}). Your profile will display your ORCID iD and affiliation.</p>
        <form id="claimForm">
          {{if not .Link}}
            <label>Choose your handle <span class="hint">(3–18 letters, numbers, or hyphens)</span></label>
            <div class="handle-row">
              <input type="text" name="handle" value="{{.SuggestedLabel}}" required minlength="3" maxlength="18" pattern="[a-z0-9-]+" />
              <span class="handle-suffix">.{{.BaseDomain}}</span>
            </div>
            {{if .NeedsEmail}}
              <label>Email address <span class="hint">(for account recovery)</span>
                <input type="email" name="email" required placeholder="you@university.edu" />
              </label>
            {{end}}
          {{end}}
          <label>{{if .Link}}Confirm your password{{else}}Create a password{{end}} <span class="hint">(min 8 characters)</span>
            <input type="password" name="password" required minlength="8" />
          </label>
          <label class="consent">
            <input type="checkbox" name="consent" value="true" required />
            <span>I agree to publish my name, ORCID iD, and affiliation on OpenScience.ph's public Bluesky server.</span>
          </label>
          <button type="submit" class="btn btn-primary" style="margin-top: 20px;">{{if .Link}}Complete Sync{{else}}Create My Bluesky Account{{end}}</button>
          <div id="err" class="err"></div>
        </form>
        <script>
          document.getElementById('claimForm').addEventListener('submit', async (e) => {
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
      {{end}}
    </div>
  </main>
</body>
</html>`))

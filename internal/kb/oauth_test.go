package kb

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestValidRedirectURI(t *testing.T) {
	for uri, want := range map[string]bool{
		"https://gemini.google.com/callback":   true,
		"http://localhost:3000/cb":             true,
		"http://127.0.0.1/cb":                  true,
		"http://example.com/cb":                false,
		"https://example.com/cb#frag":          false,
		"javascript:alert(1)":                  false,
		"https://user@example.com/cb":          false,
		"":                                     false,
		"custom-scheme://callback":             false,
		"https://example.com/cb?keep=query&x=": true,
	} {
		if got := validRedirectURI(uri); got != want {
			t.Errorf("validRedirectURI(%q)=%v, want %v", uri, got, want)
		}
	}
}

func TestPKCE(t *testing.T) {
	verifier := strings.Repeat("a", 43)
	sum := sha256.Sum256([]byte(verifier))
	challenge := base64.RawURLEncoding.EncodeToString(sum[:])
	if !pkceMatches(verifier, challenge) {
		t.Fatal("valid verifier rejected")
	}
	if pkceMatches(strings.Repeat("b", 43), challenge) || pkceMatches("short", challenge) {
		t.Fatal("invalid verifier accepted")
	}
}

func TestOAuthMCPFlow(t *testing.T) {
	s := testStore(t)
	ts := httptest.NewUnstartedServer(nil)
	ts.Start()
	defer ts.Close()
	app, err := NewApp(s, Config{PublicURL: ts.URL})
	if err != nil {
		t.Fatal(err)
	}
	ts.Config.Handler = app.Handler()
	base, origin := ts.URL, app.Config.PublicURL
	noRedirect := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	getJSON := func(path string) (int, map[string]any, http.Header) {
		r, err := http.Get(base + path)
		if err != nil {
			t.Fatal(err)
		}
		defer r.Body.Close()
		var out map[string]any
		json.NewDecoder(r.Body).Decode(&out)
		return r.StatusCode, out, r.Header
	}

	// Discovery: 401 challenge → protected resource metadata → AS metadata.
	r, err := http.Post(base+"/mcp", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	r.Body.Close()
	challenge := r.Header.Get("WWW-Authenticate")
	if r.StatusCode != 401 || !strings.Contains(challenge, `resource_metadata="`+origin+`/.well-known/oauth-protected-resource/mcp"`) {
		t.Fatalf("challenge: %d %q", r.StatusCode, challenge)
	}
	status, prm, hdr := getJSON("/.well-known/oauth-protected-resource/mcp")
	if status != 200 || prm["resource"] != origin+"/mcp" || hdr.Get("Access-Control-Allow-Origin") != "*" {
		t.Fatalf("protected resource metadata: %d %v", status, prm)
	}
	status, asm, _ := getJSON("/.well-known/oauth-authorization-server")
	if status != 200 || asm["issuer"] != origin || asm["registration_endpoint"] != origin+"/oauth/register" {
		t.Fatalf("authorization server metadata: %d %v", status, asm)
	}

	// Dynamic client registration.
	const redirect = "https://client.example/callback"
	register := func(body string) (int, map[string]any) {
		r, err := http.Post(base+"/oauth/register", "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		defer r.Body.Close()
		var out map[string]any
		json.NewDecoder(r.Body).Decode(&out)
		return r.StatusCode, out
	}
	if status, _ := register(`{"redirect_uris":["http://evil.example/cb"]}`); status != 400 {
		t.Fatalf("non-https redirect registered: %d", status)
	}
	status, reg := register(`{"redirect_uris":["` + redirect + `"],"client_name":"Gemini","token_endpoint_auth_method":"none"}`)
	if status != 201 || reg["client_id"] == nil || reg["client_secret"] != nil {
		t.Fatalf("register: %d %v", status, reg)
	}
	clientID := reg["client_id"].(string)

	// Authorize hands off to the consent page; unknown redirect never redirects back.
	verifier := strings.Repeat("v", 50)
	sum := sha256.Sum256([]byte(verifier))
	authQuery := url.Values{"response_type": {"code"}, "client_id": {clientID}, "redirect_uri": {redirect}, "state": {"xyz"},
		"code_challenge": {base64.RawURLEncoding.EncodeToString(sum[:])}, "code_challenge_method": {"S256"}, "resource": {origin + "/mcp"}}
	r, err = noRedirect.Get(base + "/oauth/authorize?" + authQuery.Encode())
	if err != nil {
		t.Fatal(err)
	}
	r.Body.Close()
	if r.StatusCode != 302 || !strings.HasPrefix(r.Header.Get("Location"), "/oauth.html?") {
		t.Fatalf("authorize: %d %s", r.StatusCode, r.Header.Get("Location"))
	}
	bad := url.Values{}
	for k, v := range authQuery {
		bad[k] = v
	}
	bad.Set("redirect_uri", "https://attacker.example/cb")
	r, _ = noRedirect.Get(base + "/oauth/authorize?" + bad.Encode())
	r.Body.Close()
	if loc := r.Header.Get("Location"); !strings.HasPrefix(loc, "/oauth.html?error=invalid_client") {
		t.Fatalf("unregistered redirect followed: %s", loc)
	}
	r, _ = http.Get(base + "/oauth.html")
	r.Body.Close()
	if r.StatusCode != 200 {
		t.Fatalf("consent page: %d", r.StatusCode)
	}

	// Consent with the web session.
	session, err := s.Login(context.Background(), "admin@example.com", testPassword)
	if err != nil {
		t.Fatal(err)
	}
	var csrf string
	webCall := func(method, path string, body any) (int, map[string]any) {
		var rd io.Reader
		if body != nil {
			raw, _ := json.Marshal(body)
			rd = strings.NewReader(string(raw))
		}
		req, _ := http.NewRequest(method, base+path, rd)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Origin", origin)
		req.Header.Set("X-CSRF-Token", csrf)
		req.AddCookie(&http.Cookie{Name: "kb_session", Value: session})
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer r.Body.Close()
		var out map[string]any
		json.NewDecoder(r.Body).Decode(&out)
		return r.StatusCode, out
	}
	_, me := webCall("GET", "/api/me", nil)
	csrf = me["data"].(map[string]any)["csrf_token"].(string)
	approval := map[string]any{}
	for k := range authQuery {
		approval[k] = authQuery.Get(k)
	}
	status, info := webCall("POST", "/api/oauth/authorization", approval)
	if status != 200 || info["data"].(map[string]any)["client_name"] != "Gemini" {
		t.Fatalf("consent info: %d %v", status, info)
	}
	approval["decide"], approval["approve"] = true, false
	_, denied := webCall("POST", "/api/oauth/authorization", approval)
	if u := denied["data"].(map[string]any)["redirect_to"].(string); !strings.Contains(u, "error=access_denied") || !strings.Contains(u, "state=xyz") {
		t.Fatalf("deny: %s", u)
	}
	approval["approve"], approval["access"] = true, "read_only"
	_, approved := webCall("POST", "/api/oauth/authorization", approval)
	back, _ := url.Parse(approved["data"].(map[string]any)["redirect_to"].(string))
	code := back.Query().Get("code")
	if !strings.HasPrefix(back.String(), redirect+"?") || code == "" || back.Query().Get("state") != "xyz" || back.Query().Get("iss") != origin {
		t.Fatalf("approve redirect: %s", back)
	}

	// Token exchange.
	tokenCall := func(form url.Values) (int, map[string]any) {
		r, err := http.PostForm(base+"/oauth/token", form)
		if err != nil {
			t.Fatal(err)
		}
		defer r.Body.Close()
		raw, _ := io.ReadAll(r.Body)
		var out map[string]any
		json.Unmarshal(raw, &out)
		return r.StatusCode, out
	}
	exchange := url.Values{"grant_type": {"authorization_code"}, "code": {code}, "redirect_uri": {redirect}, "client_id": {clientID}, "code_verifier": {strings.Repeat("w", 50)}}
	if status, out := tokenCall(exchange); status != 400 || out["error"] != "invalid_grant" {
		t.Fatalf("wrong verifier: %d %v", status, out)
	}
	exchange.Set("code_verifier", verifier)
	status, tok := tokenCall(exchange)
	if status != 200 || tok["token_type"] != "Bearer" || tok["refresh_token"] == nil {
		t.Fatalf("token: %d %v", status, tok)
	}
	if status, out := tokenCall(exchange); status != 400 || out["error"] != "invalid_grant" {
		t.Fatalf("code reused: %d %v", status, out)
	}

	// The access token works over MCP with the approved access level.
	callMCP := func(access string) (*mcp.ClientSession, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		t.Cleanup(cancel)
		c := mcp.NewClient(&mcp.Implementation{Name: "oauth-test", Version: "1"}, nil)
		return c.Connect(ctx, &mcp.StreamableClientTransport{Endpoint: base + "/mcp", HTTPClient: &http.Client{Transport: bearerTransport{access}}, MaxRetries: -1}, nil)
	}
	ctx := context.Background()
	sess, err := callMCP(tok["access_token"].(string))
	if err != nil {
		t.Fatal(err)
	}
	if res, err := sess.CallTool(ctx, &mcp.CallToolParams{Name: "whoami", Arguments: map[string]any{}}); err != nil || res.IsError {
		t.Fatalf("whoami over OAuth: %v %v", res, err)
	}
	if res, err := sess.CallTool(ctx, &mcp.CallToolParams{Name: "create_project", Arguments: map[string]any{"name": "x", "slug": "x-oauth"}}); err != nil || !res.IsError {
		t.Fatalf("read-only OAuth grant can write: %v %v", res, err)
	}
	sess.Close()

	// Refresh rotates both tokens; the old ones stop working.
	status, tok2 := tokenCall(url.Values{"grant_type": {"refresh_token"}, "refresh_token": {tok["refresh_token"].(string)}, "client_id": {clientID}})
	if status != 200 || tok2["access_token"] == tok["access_token"] {
		t.Fatalf("refresh: %d %v", status, tok2)
	}
	if status, _ := tokenCall(url.Values{"grant_type": {"refresh_token"}, "refresh_token": {tok["refresh_token"].(string)}, "client_id": {clientID}}); status != 400 {
		t.Fatal("old refresh token still valid")
	}
	if _, err := callMCP(tok["access_token"].(string)); err == nil {
		t.Fatal("old access token still valid")
	}
	if sess, err := callMCP(tok2["access_token"].(string)); err != nil {
		t.Fatalf("refreshed token rejected: %v", err)
	} else {
		sess.Close()
	}

	// The connection appears as an MCP key; revoking it ends the connection.
	_, keys := webCall("GET", "/api/keys", nil)
	var keyID string
	for _, k := range keys["data"].([]any) {
		if m := k.(map[string]any); m["oauth"] == true {
			keyID = m["id"].(string)
		}
	}
	if keyID == "" {
		t.Fatalf("OAuth connection missing from key list: %v", keys)
	}
	if status, _ := webCall("POST", "/api/keys/revoke", map[string]any{"id": keyID}); status != 200 {
		t.Fatal("revoke failed")
	}
	if status, _ := tokenCall(url.Values{"grant_type": {"refresh_token"}, "refresh_token": {tok2["refresh_token"].(string)}, "client_id": {clientID}}); status != 400 {
		t.Fatal("refresh works after the key was revoked")
	}

	// Manually created confidential client (client ID + secret in the app).
	status, created := webCall("POST", "/api/oauth/clients", map[string]any{"name": "Gemini manual", "redirect_uri": redirect})
	if status != 200 {
		t.Fatalf("create client: %d %v", status, created)
	}
	cd := created["data"].(map[string]any)
	manualID, secret := cd["client"].(map[string]any)["client_id"].(string), cd["client_secret"].(string)
	approval["client_id"], approval["access"] = manualID, "read_write"
	_, approved = webCall("POST", "/api/oauth/authorization", approval)
	back, _ = url.Parse(approved["data"].(map[string]any)["redirect_to"].(string))
	form := url.Values{"grant_type": {"authorization_code"}, "code": {back.Query().Get("code")}, "redirect_uri": {redirect}, "code_verifier": {verifier}}
	req, _ := http.NewRequest("POST", base+"/oauth/token", strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.SetBasicAuth(manualID, "kbs_wrong")
	r, _ = http.DefaultClient.Do(req)
	r.Body.Close()
	if r.StatusCode != 401 {
		t.Fatalf("wrong client secret accepted: %d", r.StatusCode)
	}
	req, _ = http.NewRequest("POST", base+"/oauth/token", strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.SetBasicAuth(manualID, secret)
	r, _ = http.DefaultClient.Do(req)
	var manualTok map[string]any
	json.NewDecoder(r.Body).Decode(&manualTok)
	r.Body.Close()
	if r.StatusCode != 200 || manualTok["access"] != "read_write" {
		t.Fatalf("manual client token: %d %v", r.StatusCode, manualTok)
	}
	if status, _ := webCall("POST", "/api/oauth/clients/revoke", map[string]any{"client_id": manualID}); status != 200 {
		t.Fatal("client revoke failed")
	}
	if _, err := callMCP(manualTok["access_token"].(string)); err == nil {
		t.Fatal("token of a revoked client still valid")
	}
}

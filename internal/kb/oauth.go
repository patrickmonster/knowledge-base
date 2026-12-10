package kb

// MCP authorization (OAuth 2.1) for clients that accept only standard OAuth,
// such as Gemini custom connectors. Static MCP keys keep working unchanged.
//
//   - Protected resource metadata (RFC 9728) and authorization server
//     metadata (RFC 8414) tell a client where to authorize.
//   - Clients register themselves (RFC 7591) or a user creates one in the
//     web console and pastes its ID and secret into the client.
//   - Authorization code with PKCE S256 only; the user approves in the web
//     console with their normal sign-in (password and MFA).
//   - An access token is an MCP key row (api_keys): one row per connection,
//     rotated on every refresh, so every existing permission check, audit
//     and revocation path applies to OAuth connections as well.

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
)

const (
	oauthAccessTTL  = time.Hour
	oauthRefreshTTL = 30 * 24 * time.Hour
	oauthCodeTTL    = 5 * time.Minute
	oauthScope      = "mcp"
)

// OAuthClient is a registered OAuth client as the console and consent page see it.
type OAuthClient struct {
	ID           string   `json:"client_id"`
	Name         string   `json:"client_name"`
	RedirectURIs []string `json:"redirect_uris"`
	Confidential bool     `json:"confidential"`
	Manual       bool     `json:"manual"`
	CreatedAt    string   `json:"created_at,omitempty"`
}

// oauthError is an RFC 6749 error response.
type oauthError struct{ Code, Description string }

func (e *oauthError) Error() string { return e.Code + ": " + e.Description }
func oauthErr(code, description string) error {
	return &oauthError{code, description}
}

func (a *App) mcpResource() string { return a.Config.PublicURL + "/mcp" }
func (a *App) resourceMetadataURL() string {
	return a.Config.PublicURL + "/.well-known/oauth-protected-resource/mcp"
}

func (a *App) oauthRoutes(mux *http.ServeMux) {
	resource := func(w http.ResponseWriter, r *http.Request) {
		a.oauthJSON(w, 200, map[string]any{
			"resource":                 a.mcpResource(),
			"authorization_servers":    []string{a.Config.PublicURL},
			"bearer_methods_supported": []string{"header"},
			"scopes_supported":         []string{oauthScope},
			"resource_name":            "Knowledge Base MCP",
		})
	}
	mux.HandleFunc("GET /.well-known/oauth-protected-resource", resource)
	mux.HandleFunc("GET /.well-known/oauth-protected-resource/mcp", resource)
	mux.HandleFunc("GET /.well-known/oauth-authorization-server", func(w http.ResponseWriter, r *http.Request) {
		base := a.Config.PublicURL
		a.oauthJSON(w, 200, map[string]any{
			"issuer":                                         base,
			"authorization_endpoint":                         base + "/oauth/authorize",
			"token_endpoint":                                 base + "/oauth/token",
			"registration_endpoint":                          base + "/oauth/register",
			"revocation_endpoint":                            base + "/oauth/revoke",
			"response_types_supported":                       []string{"code"},
			"response_modes_supported":                       []string{"query"},
			"grant_types_supported":                          []string{"authorization_code", "refresh_token"},
			"code_challenge_methods_supported":               []string{"S256"},
			"token_endpoint_auth_methods_supported":          []string{"none", "client_secret_post", "client_secret_basic"},
			"revocation_endpoint_auth_methods_supported":     []string{"none", "client_secret_post", "client_secret_basic"},
			"scopes_supported":                               []string{oauthScope},
			"authorization_response_iss_parameter_supported": true,
		})
	})
	for _, p := range []string{"/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server", "/oauth/register", "/oauth/token", "/oauth/revoke"} {
		mux.HandleFunc("OPTIONS "+p, func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })
	}
	mux.HandleFunc("POST /oauth/register", a.oauthRegister)
	mux.HandleFunc("GET /oauth/authorize", a.oauthAuthorize)
	mux.HandleFunc("POST /oauth/token", a.oauthToken)
	mux.HandleFunc("POST /oauth/revoke", a.oauthRevoke)

	// Consent page API: same-origin calls from /oauth.html with the web session.
	a.sessionRoute(mux, "POST /api/oauth/authorization", func(r *http.Request, id Identity) (any, error) {
		var in OAuthApproval
		if err := decode(r, &in); err != nil {
			return nil, err
		}
		return a.Store.OAuthAuthorization(r.Context(), id, a.Config.PublicURL, in)
	})
	a.sessionRoute(mux, "GET /api/oauth/clients", func(r *http.Request, id Identity) (any, error) {
		return a.Store.ListOAuthClients(r.Context(), id)
	})
	a.sessionRoute(mux, "POST /api/oauth/clients", func(r *http.Request, id Identity) (any, error) {
		var in struct {
			Name        string `json:"name"`
			RedirectURI string `json:"redirect_uri"`
		}
		if err := decode(r, &in); err != nil {
			return nil, err
		}
		return a.Store.CreateOAuthClient(r.Context(), id, in.Name, in.RedirectURI)
	})
	a.sessionRoute(mux, "POST /api/oauth/clients/revoke", func(r *http.Request, id Identity) (any, error) {
		var in struct {
			ClientID string `json:"client_id"`
		}
		if err := decode(r, &in); err != nil {
			return nil, err
		}
		return a.Store.RevokeOAuthClient(r.Context(), id, in.ClientID)
	})
}

// isOAuthPublicPath reports the endpoints that other origins may call (CORS).
func isOAuthPublicPath(p string) bool {
	return strings.HasPrefix(p, "/.well-known/oauth-") || p == "/oauth/register" || p == "/oauth/token" || p == "/oauth/revoke"
}

func (a *App) oauthJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Pragma", "no-cache")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}
func (a *App) oauthFail(w http.ResponseWriter, err error) {
	var oe *oauthError
	if !errors.As(err, &oe) {
		switch errorCode(err) {
		case "RATE_LIMITED":
			w.Header().Set("Retry-After", "60")
			a.oauthJSON(w, 429, map[string]string{"error": "slow_down", "error_description": "Too many requests."})
			return
		case "INVALID_INPUT":
			oe = &oauthError{"invalid_request", PublicError(err)}
		default:
			a.oauthJSON(w, 500, map[string]string{"error": "server_error", "error_description": "The request could not be processed."})
			return
		}
	}
	status := 400
	if oe.Code == "invalid_client" {
		status = 401
		w.Header().Set("WWW-Authenticate", `Basic realm="knowledge-base"`)
	}
	a.oauthJSON(w, status, map[string]string{"error": oe.Code, "error_description": oe.Description})
}

// validRedirectURI accepts https URIs and http loopback URIs (native apps), without fragments.
func validRedirectURI(raw string) bool {
	if raw == "" || len(raw) > 2000 {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil || u.Fragment != "" || u.User != nil || u.Host == "" {
		return false
	}
	switch u.Scheme {
	case "https":
		return true
	case "http":
		h := u.Hostname()
		return h == "localhost" || h == "127.0.0.1" || h == "::1"
	}
	return false
}

func cleanClientName(name string) string {
	name = strings.TrimSpace(strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, name))
	if utf8.RuneCountInString(name) > 100 {
		name = string([]rune(name)[:100])
	}
	return name
}

func (a *App) oauthRegister(w http.ResponseWriter, r *http.Request) {
	if err := a.Store.RateLimit(r.Context(), "oauth-register-ip:"+a.clientIP(r), 20, 3600); err != nil {
		a.oauthFail(w, err)
		return
	}
	var in struct {
		RedirectURIs            []string `json:"redirect_uris"`
		ClientName              string   `json:"client_name"`
		TokenEndpointAuthMethod string   `json:"token_endpoint_auth_method"`
		GrantTypes              []string `json:"grant_types"`
		ResponseTypes           []string `json:"response_types"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		a.oauthJSON(w, 400, map[string]string{"error": "invalid_client_metadata", "error_description": "Send client metadata as a JSON object."})
		return
	}
	if len(in.RedirectURIs) == 0 || len(in.RedirectURIs) > 10 {
		a.oauthJSON(w, 400, map[string]string{"error": "invalid_redirect_uri", "error_description": "Register 1 to 10 redirect_uris."})
		return
	}
	for _, u := range in.RedirectURIs {
		if !validRedirectURI(u) {
			a.oauthJSON(w, 400, map[string]string{"error": "invalid_redirect_uri", "error_description": "Redirect URIs must use https (or http on a loopback address) and have no fragment."})
			return
		}
	}
	for _, g := range in.GrantTypes {
		if g != "authorization_code" && g != "refresh_token" {
			a.oauthJSON(w, 400, map[string]string{"error": "invalid_client_metadata", "error_description": "Supported grant_types: authorization_code, refresh_token."})
			return
		}
	}
	for _, t := range in.ResponseTypes {
		if t != "code" {
			a.oauthJSON(w, 400, map[string]string{"error": "invalid_client_metadata", "error_description": "Supported response_types: code."})
			return
		}
	}
	method := in.TokenEndpointAuthMethod
	if method == "" {
		method = "client_secret_basic" // RFC 7591 default
	}
	if method != "none" && method != "client_secret_post" && method != "client_secret_basic" {
		a.oauthJSON(w, 400, map[string]string{"error": "invalid_client_metadata", "error_description": "Supported token_endpoint_auth_method: none, client_secret_post, client_secret_basic."})
		return
	}
	name := cleanClientName(in.ClientName)
	if name == "" {
		name = "MCP client"
	}
	client, secret, err := a.Store.registerOAuthClient(r.Context(), name, in.RedirectURIs, method != "none")
	if err != nil {
		a.oauthFail(w, err)
		return
	}
	out := map[string]any{"client_id": client.ID, "client_id_issued_at": time.Now().Unix(), "client_name": name,
		"redirect_uris": in.RedirectURIs, "grant_types": []string{"authorization_code", "refresh_token"},
		"response_types": []string{"code"}, "token_endpoint_auth_method": method, "scope": oauthScope}
	if secret != "" {
		out["client_secret"] = secret
		out["client_secret_expires_at"] = 0
	}
	a.oauthJSON(w, 201, out)
}

func insertOAuthClient(ctx context.Context, tx *sql.Tx, name string, redirects []string, confidential bool, userID string) (OAuthClient, string, error) {
	id := "kbc_" + token()[:32]
	secret := ""
	var secretHash any
	if confidential {
		secret = "kbs_" + token()
		secretHash = digest(secret)
	}
	_, err := tx.ExecContext(ctx, `INSERT INTO oauth_clients(id,secret_hash,name,redirect_uris,registered_by) VALUES($1,$2,$3,$4,NULLIF($5,'')::uuid)`,
		id, secretHash, name, pqArray(redirects), userID)
	return OAuthClient{ID: id, Name: name, RedirectURIs: redirects, Confidential: confidential, Manual: userID != ""}, secret, err
}

// registerOAuthClient stores a dynamically registered client (RFC 7591).
func (s *Store) registerOAuthClient(ctx context.Context, name string, redirects []string, confidential bool) (client OAuthClient, secret string, err error) {
	err = transaction(ctx, s.DB, func(tx *sql.Tx) error {
		if client, secret, err = insertOAuthClient(ctx, tx, name, redirects, confidential, ""); err != nil {
			return err
		}
		return audit(ctx, tx, Event{Action: "oauth_register_client", Outcome: "success", RequestID: uuid.NewString(),
			Details: map[string]any{"client_id": client.ID, "confidential": confidential}})
	})
	return client, secret, err
}

// pqArray renders a text[] literal without depending on a driver array type.
func pqArray(items []string) string {
	parts := make([]string, len(items))
	for i, v := range items {
		parts[i] = `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(v) + `"`
	}
	return "{" + strings.Join(parts, ",") + "}"
}

func (s *Store) oauthClient(ctx context.Context, q Querier, id string) (OAuthClient, string, error) {
	var c OAuthClient
	var secret sql.NullString
	var manual bool
	var redirects string
	if len(id) == 0 || len(id) > 100 {
		return c, "", oauthErr("invalid_client", "Unknown client.")
	}
	err := q.QueryRowContext(ctx, `SELECT id,name,array_to_json(redirect_uris)::text,secret_hash,registered_by IS NOT NULL FROM oauth_clients
		WHERE id=$1 AND revoked_at IS NULL`, id).Scan(&c.ID, &c.Name, &redirects, &secret, &manual)
	if errors.Is(err, sql.ErrNoRows) {
		return c, "", oauthErr("invalid_client", "Unknown or revoked client.")
	}
	if err != nil {
		return c, "", err
	}
	if err := json.Unmarshal([]byte(redirects), &c.RedirectURIs); err != nil {
		return c, "", err
	}
	c.Confidential, c.Manual = secret.Valid, manual
	return c, secret.String, nil
}

func hasString(items []string, v string) bool {
	for _, x := range items {
		if x == v {
			return true
		}
	}
	return false
}

// oauthAuthorize checks the client and redirect URI, then hands the request
// to the consent page. The session cookie is SameSite=Strict, so the cross-site
// navigation from the client cannot read it; the consent page's own
// same-origin calls can.
func (a *App) oauthAuthorize(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	client, _, err := a.Store.oauthClient(r.Context(), a.Store.DB, q.Get("client_id"))
	if err != nil || !hasString(client.RedirectURIs, q.Get("redirect_uri")) {
		// Never redirect to an unverified URI.
		http.Redirect(w, r, "/oauth.html?error=invalid_client", http.StatusFound)
		return
	}
	back := func(code, description string) {
		u, _ := url.Parse(q.Get("redirect_uri"))
		v := u.Query()
		v.Set("error", code)
		v.Set("error_description", description)
		if s := q.Get("state"); s != "" {
			v.Set("state", s)
		}
		v.Set("iss", a.Config.PublicURL)
		u.RawQuery = v.Encode()
		http.Redirect(w, r, u.String(), http.StatusFound)
	}
	if q.Get("response_type") != "code" {
		back("unsupported_response_type", "Only response_type=code is supported.")
		return
	}
	if q.Get("code_challenge") == "" || q.Get("code_challenge_method") != "S256" {
		back("invalid_request", "PKCE with code_challenge_method=S256 is required.")
		return
	}
	if res := q.Get("resource"); res != "" && !a.validResource(res) {
		back("invalid_target", "Unknown resource.")
		return
	}
	http.Redirect(w, r, "/oauth.html?"+r.URL.RawQuery, http.StatusFound)
}

func (a *App) validResource(res string) bool {
	res = strings.TrimSuffix(res, "/")
	return res == a.mcpResource() || res == a.Config.PublicURL
}

// OAuthApproval is what the consent page sends: the authorization request
// parameters, plus the user's decision when Decide is set.
type OAuthApproval struct {
	ClientID            string `json:"client_id"`
	RedirectURI         string `json:"redirect_uri"`
	ResponseType        string `json:"response_type"`
	State               string `json:"state,omitempty"`
	Scope               string `json:"scope,omitempty"`
	Resource            string `json:"resource,omitempty"`
	CodeChallenge       string `json:"code_challenge"`
	CodeChallengeMethod string `json:"code_challenge_method"`
	Decide              bool   `json:"decide,omitempty"`
	Approve             bool   `json:"approve,omitempty"`
	Access              string `json:"access,omitempty"`
}

// OAuthAuthorization validates a request for the consent page and, once the
// signed-in user decides, returns the URL to send the browser back to.
func (s *Store) OAuthAuthorization(ctx context.Context, actor Identity, issuer string, in OAuthApproval) (any, error) {
	if actor.KeyID != "" {
		return nil, problem("FORBIDDEN", "Sign in to approve connections.")
	}
	client, _, err := s.oauthClient(ctx, s.DB, in.ClientID)
	if err != nil || !hasString(client.RedirectURIs, in.RedirectURI) {
		return nil, problem("INVALID_INPUT", "Unknown client or redirect URI.")
	}
	if in.ResponseType != "code" || in.CodeChallengeMethod != "S256" || len(in.CodeChallenge) < 43 || len(in.CodeChallenge) > 128 {
		return nil, problem("INVALID_INPUT", "PKCE S256 authorization code request required.")
	}
	if len(in.State) > 2000 || len(in.Scope) > 500 || len(in.Resource) > 2000 {
		return nil, problem("INVALID_INPUT", "Authorization request is too long.")
	}
	redirect, _ := url.Parse(in.RedirectURI)
	finish := func(params url.Values) map[string]any {
		v := redirect.Query()
		for k, vals := range params {
			v[k] = vals
		}
		if in.State != "" {
			v.Set("state", in.State)
		}
		v.Set("iss", issuer)
		u := *redirect
		u.RawQuery = v.Encode()
		return map[string]any{"redirect_to": u.String()}
	}
	host := redirect.Host
	if !in.Decide {
		return map[string]any{"client_name": client.Name, "client_id": client.ID, "redirect_host": host, "manual": client.Manual,
			"user": map[string]string{"name": actor.User.Name, "email": actor.User.Email}}, nil
	}
	if !in.Approve {
		return finish(url.Values{"error": {"access_denied"}, "error_description": {"The user denied the request."}}), nil
	}
	if in.Access == "" {
		in.Access = "read_write"
	}
	if in.Access != "read_only" && in.Access != "read_write" {
		return nil, problem("INVALID_INPUT", "Choose read_only or read_write.")
	}
	code := token()
	ctx = auditInput(ctx, map[string]any{"access": in.Access})
	_, err = s.Perform(ctx, actor, "oauth_authorize", "", true, false, func(tx *sql.Tx) (any, error) {
		_, err := tx.ExecContext(ctx, `INSERT INTO oauth_codes(code_hash,client_id,user_id,redirect_uri,code_challenge,access,expires_at)
			VALUES($1,$2,$3,$4,$5,$6,now()+make_interval(secs=>$7))`, digest(code), client.ID, actor.User.ID, in.RedirectURI, in.CodeChallenge, in.Access, oauthCodeTTL.Seconds())
		return nil, err
	})
	if err != nil {
		return nil, err
	}
	return finish(url.Values{"code": {code}}), nil
}

// clientCredentials reads client_id/client_secret from HTTP Basic or the form body.
func clientCredentials(r *http.Request) (id, secret string) {
	if u, p, ok := r.BasicAuth(); ok {
		uid, err1 := url.QueryUnescape(u)
		pw, err2 := url.QueryUnescape(p)
		if err1 == nil && err2 == nil {
			return uid, pw
		}
		return u, p
	}
	return r.PostForm.Get("client_id"), r.PostForm.Get("client_secret")
}

func (s *Store) authenticateClient(ctx context.Context, q Querier, r *http.Request) (OAuthClient, error) {
	id, secret := clientCredentials(r)
	client, hash, err := s.oauthClient(ctx, q, id)
	if err != nil {
		return client, err
	}
	if client.Confidential && subtle.ConstantTimeCompare([]byte(digest(secret)), []byte(hash)) != 1 {
		return client, oauthErr("invalid_client", "Client authentication failed.")
	}
	return client, nil
}

func (a *App) oauthToken(w http.ResponseWriter, r *http.Request) {
	if err := a.Store.RateLimit(r.Context(), "oauth-token-ip:"+a.clientIP(r), 120, 60); err != nil {
		a.oauthFail(w, err)
		return
	}
	if err := r.ParseForm(); err != nil || strings.Split(r.Header.Get("Content-Type"), ";")[0] != "application/x-www-form-urlencoded" {
		a.oauthFail(w, oauthErr("invalid_request", "Send an application/x-www-form-urlencoded body."))
		return
	}
	if res := r.PostForm.Get("resource"); res != "" && !a.validResource(res) {
		a.oauthFail(w, oauthErr("invalid_target", "Unknown resource."))
		return
	}
	var out map[string]any
	var err error
	switch r.PostForm.Get("grant_type") {
	case "authorization_code":
		out, err = a.Store.exchangeOAuthCode(r.Context(), r)
	case "refresh_token":
		out, err = a.Store.refreshOAuthToken(r.Context(), r)
	default:
		err = oauthErr("unsupported_grant_type", "Use authorization_code or refresh_token.")
	}
	if err != nil {
		a.oauthFail(w, err)
		return
	}
	a.oauthJSON(w, 200, out)
}

func pkceMatches(verifier, challenge string) bool {
	if len(verifier) < 43 || len(verifier) > 128 {
		return false
	}
	sum := sha256.Sum256([]byte(verifier))
	return subtle.ConstantTimeCompare([]byte(base64.RawURLEncoding.EncodeToString(sum[:])), []byte(challenge)) == 1
}

func tokenResponse(access, refresh, accessMode string) map[string]any {
	return map[string]any{"access_token": access, "token_type": "Bearer", "expires_in": int(oauthAccessTTL.Seconds()),
		"refresh_token": refresh, "scope": oauthScope, "access": accessMode}
}

func (s *Store) exchangeOAuthCode(ctx context.Context, r *http.Request) (map[string]any, error) {
	var out map[string]any
	err := transaction(ctx, s.DB, func(tx *sql.Tx) error {
		client, err := s.authenticateClient(ctx, tx, r)
		if err != nil {
			return err
		}
		var userID, redirect, challenge, access string
		var used bool
		err = tx.QueryRowContext(ctx, `SELECT user_id::text,redirect_uri,code_challenge,access,used_at IS NOT NULL FROM oauth_codes
			WHERE code_hash=$1 AND client_id=$2 AND expires_at>now() FOR UPDATE`, digest(r.PostForm.Get("code")), client.ID).Scan(&userID, &redirect, &challenge, &access, &used)
		if errors.Is(err, sql.ErrNoRows) || used {
			return oauthErr("invalid_grant", "The authorization code is invalid, expired, or already used.")
		}
		if err != nil {
			return err
		}
		if r.PostForm.Get("redirect_uri") != "" && r.PostForm.Get("redirect_uri") != redirect {
			return oauthErr("invalid_grant", "redirect_uri does not match the authorization request.")
		}
		if !pkceMatches(r.PostForm.Get("code_verifier"), challenge) {
			return oauthErr("invalid_grant", "PKCE verification failed.")
		}
		if _, err := tx.ExecContext(ctx, `UPDATE oauth_codes SET used_at=now() WHERE code_hash=$1`, digest(r.PostForm.Get("code"))); err != nil {
			return err
		}
		var disabled bool
		if err := tx.QueryRowContext(ctx, `SELECT disabled FROM users WHERE id=$1 FOR SHARE`, userID).Scan(&disabled); err != nil {
			return err
		}
		if disabled {
			return oauthErr("invalid_grant", "The account is disabled.")
		}
		raw, refresh, keyID := "kb_"+token(), "kbr_"+token(), uuid.NewString()
		if _, err := tx.ExecContext(ctx, `INSERT INTO api_keys(id,user_id,token_hash,name,prefix,access,expires_at)
			VALUES($1,$2,$3,$4,$5,$6,now()+make_interval(secs=>$7))`, keyID, userID, digest(raw), "OAuth · "+client.Name, raw[:10], access, oauthAccessTTL.Seconds()); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO oauth_grants(id,client_id,user_id,api_key_id,refresh_hash,refresh_expires_at)
			VALUES($1,$2,$3,$4,$5,now()+make_interval(secs=>$6))`, uuid.NewString(), client.ID, userID, keyID, digest(refresh), oauthRefreshTTL.Seconds()); err != nil {
			return err
		}
		out = tokenResponse(raw, refresh, access)
		return audit(ctx, tx, Event{ActorID: userID, Action: "oauth_token_issued", TargetID: keyID, Outcome: "success", RequestID: uuid.NewString(),
			Details: map[string]any{"client_id": client.ID, "access": access}})
	})
	return out, err
}

func (s *Store) refreshOAuthToken(ctx context.Context, r *http.Request) (map[string]any, error) {
	var out map[string]any
	err := transaction(ctx, s.DB, func(tx *sql.Tx) error {
		client, err := s.authenticateClient(ctx, tx, r)
		if err != nil {
			return err
		}
		var grantID, keyID, access string
		err = tx.QueryRowContext(ctx, `SELECT g.id::text,k.id::text,k.access FROM oauth_grants g
			JOIN api_keys k ON k.id=g.api_key_id JOIN users u ON u.id=g.user_id
			WHERE g.refresh_hash=$1 AND g.client_id=$2 AND g.refresh_expires_at>now() AND k.revoked_at IS NULL AND NOT u.disabled
			FOR UPDATE OF g, k`, digest(r.PostForm.Get("refresh_token")), client.ID).Scan(&grantID, &keyID, &access)
		if errors.Is(err, sql.ErrNoRows) {
			return oauthErr("invalid_grant", "The refresh token is invalid, expired, or revoked.")
		}
		if err != nil {
			return err
		}
		raw, refresh := "kb_"+token(), "kbr_"+token()
		if _, err := tx.ExecContext(ctx, `UPDATE api_keys SET token_hash=$2,prefix=$3,expires_at=now()+make_interval(secs=>$4) WHERE id=$1`,
			keyID, digest(raw), raw[:10], oauthAccessTTL.Seconds()); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE oauth_grants SET refresh_hash=$2,refresh_expires_at=now()+make_interval(secs=>$3) WHERE id=$1`,
			grantID, digest(refresh), oauthRefreshTTL.Seconds()); err != nil {
			return err
		}
		out = tokenResponse(raw, refresh, access)
		return nil
	})
	return out, err
}

// oauthRevoke implements RFC 7009: revoking either token ends the connection.
// Unknown tokens succeed silently, as the RFC requires.
func (a *App) oauthRevoke(w http.ResponseWriter, r *http.Request) {
	if err := a.Store.RateLimit(r.Context(), "oauth-token-ip:"+a.clientIP(r), 120, 60); err != nil {
		a.oauthFail(w, err)
		return
	}
	if err := r.ParseForm(); err != nil {
		a.oauthFail(w, oauthErr("invalid_request", "Send an application/x-www-form-urlencoded body."))
		return
	}
	err := transaction(r.Context(), a.Store.DB, func(tx *sql.Tx) error {
		client, err := a.Store.authenticateClient(r.Context(), tx, r)
		if err != nil {
			return err
		}
		h := digest(r.PostForm.Get("token"))
		_, err = tx.ExecContext(r.Context(), `UPDATE api_keys k SET revoked_at=now() FROM oauth_grants g
			WHERE g.api_key_id=k.id AND g.client_id=$2 AND (g.refresh_hash=$1 OR k.token_hash=$1) AND k.revoked_at IS NULL`, h, client.ID)
		return err
	})
	if err != nil {
		a.oauthFail(w, err)
		return
	}
	w.WriteHeader(200)
}

// CreateOAuthClient makes a confidential client for clients that ask for a
// client ID and secret instead of registering themselves.
func (s *Store) CreateOAuthClient(ctx context.Context, actor Identity, name, redirectURI string) (any, error) {
	if actor.KeyID != "" {
		return nil, problem("FORBIDDEN", "Sign in to manage OAuth clients.")
	}
	name = cleanClientName(name)
	if name == "" {
		return nil, problem("INVALID_INPUT", "Enter a client name.")
	}
	redirectURI = strings.TrimSpace(redirectURI)
	if !validRedirectURI(redirectURI) {
		return nil, problem("INVALID_INPUT", "The redirect URI must use https (or http on localhost) and have no fragment.")
	}
	ctx = auditInput(ctx, map[string]any{"kind": "oauth_client"})
	return s.Perform(ctx, actor, "create_oauth_client", "", true, false, func(tx *sql.Tx) (any, error) {
		var count int
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM oauth_clients WHERE registered_by=$1 AND revoked_at IS NULL`, actor.User.ID).Scan(&count); err != nil {
			return nil, err
		}
		if count >= 20 {
			return nil, problem("INVALID_INPUT", "Revoke an unused OAuth client first (limit 20).")
		}
		client, secret, err := insertOAuthClient(ctx, tx, name, []string{redirectURI}, true, actor.User.ID)
		if err != nil {
			return nil, err
		}
		return map[string]any{"client": client, "client_secret": secret}, nil
	})
}

func (s *Store) ListOAuthClients(ctx context.Context, actor Identity) (any, error) {
	return s.Perform(ctx, actor, "list_oauth_clients", "", false, false, func(tx *sql.Tx) (any, error) {
		return many[map[string]any](ctx, tx, `SELECT jsonb_build_object('client_id',c.id,'client_name',c.name,'redirect_uris',c.redirect_uris,
			'created_at',c.created_at,'connections',(SELECT count(*) FROM oauth_grants g JOIN api_keys k ON k.id=g.api_key_id
			WHERE g.client_id=c.id AND k.revoked_at IS NULL AND g.refresh_expires_at>now()))
			FROM oauth_clients c WHERE c.registered_by=$1 AND c.revoked_at IS NULL ORDER BY c.created_at DESC LIMIT 50`, actor.User.ID)
	})
}

func (s *Store) RevokeOAuthClient(ctx context.Context, actor Identity, clientID string) (any, error) {
	ctx = auditInput(ctx, map[string]any{"id": clientID})
	return s.Perform(ctx, actor, "revoke_oauth_client", "", true, false, func(tx *sql.Tx) (any, error) {
		if actor.KeyID != "" {
			return nil, problem("FORBIDDEN", "Sign in to manage OAuth clients.")
		}
		res, err := tx.ExecContext(ctx, `UPDATE oauth_clients SET revoked_at=now() WHERE id=$1 AND registered_by=$2 AND revoked_at IS NULL`, clientID, actor.User.ID)
		if err != nil {
			return nil, err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return nil, problem("NOT_FOUND", "OAuth client not found.")
		}
		if _, err := tx.ExecContext(ctx, `UPDATE api_keys k SET revoked_at=now() FROM oauth_grants g WHERE g.api_key_id=k.id AND g.client_id=$1 AND k.revoked_at IS NULL`, clientID); err != nil {
			return nil, err
		}
		return map[string]any{"client_id": clientID, "revoked": true}, nil
	})
}

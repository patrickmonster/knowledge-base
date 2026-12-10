-- MCP OAuth 2.1 (Gemini 등 표준 OAuth만 지원하는 MCP 클라이언트용).
-- 클라이언트: 동적 등록(RFC 7591, registered_by NULL) 또는 웹에서 사용자가 만든 클라이언트.
-- 토큰은 기존 MCP 키(api_keys) 행으로 발급한다. 연결 하나가 키 한 행이고,
-- 갱신할 때마다 같은 행의 token_hash와 expires_at을 바꾼다. 키를 폐기하면 연결도 끊긴다.
CREATE TABLE oauth_clients (
  id text PRIMARY KEY,
  secret_hash text,
  name text NOT NULL,
  redirect_uris text[] NOT NULL,
  registered_by uuid REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE INDEX oauth_clients_registered_by ON oauth_clients(registered_by) WHERE registered_by IS NOT NULL;

CREATE TABLE oauth_codes (
  code_hash text PRIMARY KEY,
  client_id text NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  access text NOT NULL CHECK (access IN ('read_only','read_write')),
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);

CREATE TABLE oauth_grants (
  id uuid PRIMARY KEY,
  client_id text NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  api_key_id uuid NOT NULL UNIQUE REFERENCES api_keys(id) ON DELETE CASCADE,
  refresh_hash text NOT NULL UNIQUE,
  refresh_expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

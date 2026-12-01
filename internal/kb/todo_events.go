package kb

import (
	"context"
	"database/sql/driver"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/stdlib"
)

// 할 일 보드 실시간 갱신.
//
// Every change the board shows fires a PostgreSQL trigger (migration 053) that
// notifies channel kb_todo_events with the project ID when the transaction
// commits — whether the change came from the web console, an MCP key, a GitHub
// webhook or the deployment checker. RunTodoEvents LISTENs on one dedicated
// connection and fans each notice out through TodoEvents to the browsers that
// have that project's board open, over a Server-Sent Events stream
// (GET /api/projects/{id}/todos/events). A notice carries no to-do data: the
// page reloads the board with list_todos under its own permissions.

const (
	todoEventsChannel = "kb_todo_events"
	// maxTodoStreamsPerUser bounds one person's open boards (tabs, devices).
	maxTodoStreamsPerUser = 8
	// maxTodoStreams bounds the server's open streams.
	maxTodoStreams = 2000
)

// Stream timing; variables so tests can shorten them.
var (
	// todoStreamHeartbeat keeps proxies from closing an idle stream and
	// rechecks the session and project membership.
	todoStreamHeartbeat = 25 * time.Second
	// todoStreamLifetime ends a stream so the browser reconnects (and reloads)
	// from time to time; a long-lived response should not outlast deployments
	// of proxies in front of the server.
	todoStreamLifetime = 30 * time.Minute
	// todoStreamRetry is the browser's reconnect delay after a dropped stream.
	todoStreamRetry = 3 * time.Second
)

// TodoEvents fans to-do change notices out to open board streams.
type TodoEvents struct {
	mu      sync.Mutex
	subs    map[string]map[*todoSubscription]struct{}
	perUser map[string]int
	total   int
	done    chan struct{}
	closed  bool
}

type todoSubscription struct {
	project, user string
	// changed holds at most one pending notice; more notices before the
	// stream writes it fold into it (the page reloads everything anyway).
	changed chan struct{}
}

func NewTodoEvents() *TodoEvents {
	return &TodoEvents{subs: map[string]map[*todoSubscription]struct{}{}, perUser: map[string]int{}, done: make(chan struct{})}
}

// Subscribe registers a stream for one project's board.
func (e *TodoEvents) Subscribe(projectID, userID string) (*todoSubscription, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.closed {
		return nil, problem("SERVER_UNAVAILABLE", "The server is shutting down. Try again shortly.")
	}
	if e.perUser[userID] >= maxTodoStreamsPerUser || e.total >= maxTodoStreams {
		return nil, problem("RATE_LIMITED", "Too many live boards are open. Close some tabs and try again.")
	}
	sub := &todoSubscription{project: projectID, user: userID, changed: make(chan struct{}, 1)}
	if e.subs[projectID] == nil {
		e.subs[projectID] = map[*todoSubscription]struct{}{}
	}
	e.subs[projectID][sub] = struct{}{}
	e.perUser[userID]++
	e.total++
	return sub, nil
}

func (e *TodoEvents) Unsubscribe(sub *todoSubscription) {
	e.mu.Lock()
	defer e.mu.Unlock()
	set := e.subs[sub.project]
	if _, ok := set[sub]; !ok {
		return
	}
	delete(set, sub)
	if len(set) == 0 {
		delete(e.subs, sub.project)
	}
	if e.perUser[sub.user]--; e.perUser[sub.user] <= 0 {
		delete(e.perUser, sub.user)
	}
	e.total--
}

// Publish tells every stream of the project that its board changed.
func (e *TodoEvents) Publish(projectID string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	for sub := range e.subs[projectID] {
		sub.signal()
	}
}

// PublishAll tells every stream to reload, after notices may have been
// missed (the listener reconnected).
func (e *TodoEvents) PublishAll() {
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, set := range e.subs {
		for sub := range set {
			sub.signal()
		}
	}
}

// Count reports the open streams (for tests and diagnostics).
func (e *TodoEvents) Count() int {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.total
}

// Close ends every stream; the server calls it on shutdown so open streams
// do not hold up a graceful stop.
func (e *TodoEvents) Close() {
	e.mu.Lock()
	defer e.mu.Unlock()
	if !e.closed {
		e.closed = true
		close(e.done)
	}
}

func (s *todoSubscription) signal() {
	select {
	case s.changed <- struct{}{}:
	default:
	}
}

// RunTodoEvents listens for to-do change notices until ctx ends, reconnecting
// with backoff when the connection drops. After a reconnect every open board
// reloads, because notices sent while disconnected are lost.
func (s *Store) RunTodoEvents(ctx context.Context) {
	backoff := time.Second
	for first := true; ctx.Err() == nil; first = false {
		started := time.Now()
		err := s.listenTodoEvents(ctx, !first)
		if ctx.Err() != nil {
			return
		}
		slog.Warn("to-do event listener stopped; reconnecting", "error", err)
		if time.Since(started) > time.Minute {
			backoff = time.Second
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		backoff = min(backoff*2, time.Minute)
	}
}

func (s *Store) listenTodoEvents(ctx context.Context, resync bool) error {
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	err = conn.Raw(func(driverConn any) error {
		c, ok := driverConn.(*stdlib.Conn)
		if !ok {
			return fmt.Errorf("unexpected driver connection %T", driverConn)
		}
		pg := c.Conn()
		if _, err := pg.Exec(ctx, "LISTEN "+todoEventsChannel); err != nil {
			return err
		}
		if resync {
			s.Events.PublishAll()
		}
		for {
			n, err := pg.WaitForNotification(ctx)
			if err != nil {
				return err
			}
			if n.Channel == todoEventsChannel && validID(n.Payload) == nil {
				s.Events.Publish(n.Payload)
			}
		}
	})
	// Never hand a LISTENing connection back to the pool: it would keep
	// collecting notices nobody reads. ErrBadConn makes database/sql close it.
	if err == nil {
		err = errors.New("listener ended")
	}
	_ = conn.Raw(func(any) error { return driver.ErrBadConn })
	return err
}

// todoEvents streams change notices for one project's board as Server-Sent
// Events. The browser's EventSource sends the session cookie; the stream is
// read-only, so it needs no CSRF token. Membership is rechecked on every
// heartbeat, so a revoked session or a removed member stops receiving notices.
func (a *App) todoEvents(w http.ResponseWriter, r *http.Request) {
	cookie, err := r.Cookie("kb_session")
	if err != nil {
		a.fail(w, problem("UNAUTHORIZED", "Please sign in."))
		return
	}
	ctx := r.Context()
	projectID := r.PathValue("id")
	check := func(ctx context.Context) (Identity, error) {
		c, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		id, err := a.Store.Session(c, cookie.Value)
		if err != nil {
			return id, err
		}
		_, err = projectAccess(c, a.Store.DB, id.User.ID, projectID, false)
		return id, err
	}
	id, err := check(ctx)
	if err != nil {
		a.fail(w, err)
		return
	}
	if err := a.Store.RateLimit(ctx, "web:"+id.User.ID, 240, 60); err != nil {
		a.fail(w, err)
		return
	}
	sub, err := a.Store.Events.Subscribe(projectID, id.User.ID)
	if err != nil {
		a.fail(w, err)
		return
	}
	defer a.Store.Events.Unsubscribe(sub)

	rc := http.NewResponseController(w)
	// Likewise the ReadTimeout: once it passes, the server would cancel the
	// request context of a stream that is still in use.
	_ = rc.SetReadDeadline(time.Time{})
	send := func(chunk string) bool {
		// The server's WriteTimeout would cut a long stream; each write gets
		// its own deadline instead.
		_ = rc.SetWriteDeadline(time.Now().Add(todoStreamHeartbeat + 30*time.Second))
		if _, err := w.Write([]byte(chunk)); err != nil {
			return false
		}
		return rc.Flush() == nil
	}
	h := w.Header()
	h.Set("Content-Type", "text/event-stream; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	// ready: sent on every (re)connection, so the page reloads whatever it
	// missed while the stream was down.
	if !send(fmt.Sprintf("retry: %d\nevent: ready\ndata: {}\n\n", todoStreamRetry.Milliseconds())) {
		return
	}
	heartbeat := time.NewTicker(todoStreamHeartbeat)
	defer heartbeat.Stop()
	lifetime := time.NewTimer(todoStreamLifetime)
	defer lifetime.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-a.Store.Events.done:
			return
		case <-lifetime.C:
			return
		case <-sub.changed:
			if !send("event: change\ndata: {}\n\n") {
				return
			}
		case <-heartbeat.C:
			if _, err := check(ctx); err != nil {
				if code := errorCode(err); code == "UNAUTHORIZED" || code == "NOT_FOUND" || code == "FORBIDDEN" {
					// denied: the page stops reconnecting (signed out or removed).
					send("event: denied\ndata: {}\n\n")
				}
				// Anything else (a database hiccup) ends the stream; the
				// browser reconnects and reloads.
				return
			}
			if !send(": ping\n\n") {
				return
			}
		}
	}
}

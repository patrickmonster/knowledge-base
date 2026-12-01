package kb

import (
	"bufio"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestTodoEventsHub(t *testing.T) {
	e := NewTodoEvents()
	a, err := e.Subscribe("p1", "u1")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := e.Subscribe("p2", "u1")
	// Notices fold: three changes before the stream writes are one signal.
	e.Publish("p1")
	e.Publish("p1")
	e.Publish("p1")
	if len(a.changed) != 1 || len(b.changed) != 0 {
		t.Fatalf("publish: a=%d b=%d", len(a.changed), len(b.changed))
	}
	<-a.changed
	e.PublishAll()
	if len(a.changed) != 1 || len(b.changed) != 1 {
		t.Fatal("PublishAll must reach every stream")
	}
	for i := 2; i < maxTodoStreamsPerUser; i++ {
		if _, err := e.Subscribe("p1", "u1"); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := e.Subscribe("p1", "u1"); errorCode(err) != "RATE_LIMITED" {
		t.Fatalf("per-user cap: %v", err)
	}
	e.Unsubscribe(a)
	e.Unsubscribe(a) // twice is harmless
	if e.Count() != maxTodoStreamsPerUser-1 {
		t.Fatalf("count %d", e.Count())
	}
	if _, err := e.Subscribe("p1", "u1"); err != nil {
		t.Fatal(err)
	}
	e.Close()
	e.Close()
	if _, err := e.Subscribe("p1", "u2"); errorCode(err) != "SERVER_UNAVAILABLE" {
		t.Fatalf("closed hub: %v", err)
	}
}

// sseReader reads named events from a text/event-stream body.
type sseReader struct {
	t      *testing.T
	events chan string
}

func readSSE(t *testing.T, resp *http.Response) *sseReader {
	r := &sseReader{t: t, events: make(chan string, 32)}
	go func() {
		defer close(r.events)
		sc := bufio.NewScanner(resp.Body)
		for sc.Scan() {
			if name, ok := strings.CutPrefix(sc.Text(), "event: "); ok {
				r.events <- name
			}
		}
	}()
	return r
}

func (r *sseReader) next(want string) {
	r.t.Helper()
	select {
	case got, ok := <-r.events:
		if !ok {
			r.t.Fatalf("stream ended, want %q", want)
		}
		if got != want {
			r.t.Fatalf("event %q, want %q", got, want)
		}
	case <-time.After(10 * time.Second):
		r.t.Fatalf("no %q event", want)
	}
}

func (r *sseReader) quiet(d time.Duration) {
	r.t.Helper()
	select {
	case got, ok := <-r.events:
		if ok {
			r.t.Fatalf("unexpected event %q", got)
		}
	case <-time.After(d):
	}
}

func TestTodoEventsStream(t *testing.T) {
	s := testStore(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	tools := NewTools(s)
	admin := loginAs(t, s, "admin@example.com")
	owner := inviteAs(t, s, admin, "owner@example.com")
	viewer := inviteAs(t, s, admin, "viewer@example.com")
	outsider := inviteAs(t, s, admin, "outsider@example.com")
	p := mustCall(t, tools, owner, "create_project", CreateProjectInput{Slug: "live-board", Name: "Live"}).(Project)
	other := mustCall(t, tools, owner, "create_project", CreateProjectInput{Slug: "live-other", Name: "Other"}).(Project)
	mustCall(t, tools, owner, "set_project_member", MemberInput{ProjectID: p.ID, UserID: viewer.User.ID, Role: "viewer"})

	app, err := NewApp(s, Config{PublicURL: "http://localhost:8080"})
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(app.Handler())
	defer srv.Close()
	defer s.Events.Close() // end open streams before srv.Close waits for them
	listening := make(chan struct{})
	go func() { defer close(listening); s.RunTodoEvents(ctx) }()
	defer func() { cancel(); <-listening }()

	open := func(email, projectID string) *http.Response {
		t.Helper()
		req, _ := http.NewRequestWithContext(ctx, "GET", srv.URL+"/api/projects/"+projectID+"/todos/events", nil)
		if email != "" {
			cookie, err := s.Login(ctx, email, testPassword)
			if err != nil {
				t.Fatal(err)
			}
			req.AddCookie(&http.Cookie{Name: "kb_session", Value: cookie})
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}
	for _, c := range []struct {
		email, project string
		status         int
	}{{"", p.ID, 401}, {"outsider@example.com", p.ID, 404}, {"viewer@example.com", "not-a-uuid", 400}} {
		resp := open(c.email, c.project)
		resp.Body.Close()
		if resp.StatusCode != c.status {
			t.Fatalf("%q on %s: status %d, want %d", c.email, c.project, resp.StatusCode, c.status)
		}
	}
	_ = outsider

	resp := open("viewer@example.com", p.ID)
	defer resp.Body.Close()
	if resp.StatusCode != 200 || !strings.HasPrefix(resp.Header.Get("Content-Type"), "text/event-stream") {
		t.Fatalf("stream: %d %q", resp.StatusCode, resp.Header.Get("Content-Type"))
	}
	events := readSSE(t, resp)
	events.next("ready")
	// The listener may still be connecting; wait until a notice gets through.
	deadline := time.Now().Add(10 * time.Second)
	for {
		if _, err := s.DB.ExecContext(ctx, `SELECT pg_notify($1,$2)`, todoEventsChannel, p.ID); err != nil {
			t.Fatal(err)
		}
		select {
		case name := <-events.events:
			if name != "change" {
				t.Fatalf("event %q", name)
			}
		case <-time.After(200 * time.Millisecond):
			if time.Now().Before(deadline) {
				continue
			}
			t.Fatal("listener never delivered a notice")
		}
		break
	}
	events.quiet(300 * time.Millisecond)

	// Every path that changes the board notifies through the database.
	todo := mustCall(t, tools, owner, "save_todo", SaveTodoInput{ProjectID: p.ID, Title: "실시간 확인"}).(Todo)
	events.next("change")
	mustCall(t, tools, owner, "move_todo", MoveTodoInput{ProjectID: p.ID, TodoID: todo.ID, Status: "in_progress", Priority: "high"})
	events.next("change")
	mustCall(t, tools, owner, "create_issue", CreateIssueInput{ProjectID: p.ID, Title: "질문", Body: "본문", TodoID: todo.ID})
	events.next("change")
	// An issue not on the board and another project's to-do stay silent.
	mustCall(t, tools, owner, "create_issue", CreateIssueInput{ProjectID: p.ID, Title: "보드 밖 질문", Body: "본문"})
	mustCall(t, tools, owner, "save_todo", SaveTodoInput{ProjectID: other.ID, Title: "다른 프로젝트"})
	events.quiet(500 * time.Millisecond)
	mustCall(t, tools, owner, "delete_todo", TodoRef{ProjectID: p.ID, TodoID: todo.ID})
	events.next("change")

	// Removed from the project: the next heartbeat ends the stream as denied.
	old := todoStreamHeartbeat
	todoStreamHeartbeat = 100 * time.Millisecond
	defer func() { todoStreamHeartbeat = old }()
	resp2 := open("viewer@example.com", p.ID)
	defer resp2.Body.Close()
	second := readSSE(t, resp2)
	second.next("ready")
	if _, err := s.DB.ExecContext(ctx, `DELETE FROM project_members WHERE project_id=$1 AND user_id=$2`, p.ID, viewer.User.ID); err != nil {
		t.Fatal(err)
	}
	second.next("denied")
	if _, ok := <-second.events; ok {
		t.Fatal("stream must end after denied")
	}
}

package kb

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
)

func TestCopyRulesToAnotherProject(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	tools := NewTools(s)
	owner := loginAs(t, s, "admin@example.com")
	member := inviteAs(t, s, owner, "copy-member@example.com")
	outsider := inviteAs(t, s, owner, "copy-outsider@example.com")

	src := mustCall(t, tools, owner, "create_project", CreateProjectInput{Slug: "copy-src", Name: "source", Rules: []RuleText{
		{Category: "commit", Title: "Conventional commits", Body: "Use feat:/fix: prefixes."},
		{Title: "Tests first", Body: "Run go test before finishing."},
		{Category: "other", Title: "Switched off", Body: "Not in use."},
	}}).(Project)
	dst := mustCall(t, tools, owner, "create_project", CreateProjectInput{Slug: "copy-dst", Name: "target", Rules: []RuleText{
		{Title: "Tests first", Body: "Run go test before finishing."},
	}}).(Project)
	// member edits the source and only reads the target.
	mustCall(t, tools, owner, "set_project_member", MemberInput{ProjectID: src.ID, UserID: member.User.ID, Role: "editor"})
	mustCall(t, tools, owner, "set_project_member", MemberInput{ProjectID: dst.ID, UserID: member.User.ID, Role: "viewer"})

	srcRules := mustCall(t, tools, owner, "list_rules", ListRulesInput{ProjectID: src.ID}).(RuleSet).ProjectRules
	off := srcRules[2]
	mustCall(t, tools, owner, "set_rule_enabled", SetRuleEnabledInput{ProjectID: src.ID, RuleID: off.ID, Enabled: false})

	keyFor := func(id Identity, projectID string) Identity {
		t.Helper()
		out, err := s.CreateKey(ctx, id, KeyInput{Name: "copy agent " + projectID, Access: "read_write", ProjectID: projectID})
		if err != nil {
			t.Fatal(err)
		}
		key, err := s.APIKey(ctx, out.(map[string]any)["token"].(string))
		if err != nil {
			t.Fatal(err)
		}
		return key
	}
	ownerKey := keyFor(owner, "")

	// Project rules: only the target's owner or admin, and only from the web console.
	in := CopyRulesInput{SourceProjectID: src.ID, TargetProjectID: dst.ID, Scope: "project"}
	for _, who := range []Identity{member, ownerKey} {
		_, err := call(t, tools, who, "copy_rules", in)
		denied(t, err, "FORBIDDEN")
	}
	_, err := call(t, tools, outsider, "copy_rules", in)
	denied(t, err, "NOT_FOUND")
	// Membership of the source is required too.
	lone := mustCall(t, tools, outsider, "create_project", CreateProjectInput{Slug: "copy-lone", Name: "lone"}).(Project)
	_, err = call(t, tools, outsider, "copy_rules", CopyRulesInput{SourceProjectID: src.ID, TargetProjectID: lone.ID, Scope: "project"})
	denied(t, err, "NOT_FOUND")
	for _, bad := range []CopyRulesInput{
		{SourceProjectID: src.ID, TargetProjectID: src.ID, Scope: "project"},
		{SourceProjectID: src.ID, TargetProjectID: dst.ID, Scope: "everyone"},
		{SourceProjectID: src.ID, TargetProjectID: dst.ID, Scope: "project", RuleIDs: []string{"nope"}},
	} {
		_, err = call(t, tools, owner, "copy_rules", bad)
		denied(t, err, "INVALID_INPUT")
	}
	// A rule ID from another project, or of the other scope, is not found.
	_, err = call(t, tools, owner, "copy_rules", CopyRulesInput{SourceProjectID: src.ID, TargetProjectID: dst.ID, Scope: "personal", RuleIDs: []string{off.ID}})
	denied(t, err, "NOT_FOUND")
	if n := len(mustCall(t, tools, owner, "list_rules", ListRulesInput{ProjectID: dst.ID, IncludeDisabled: true}).(RuleSet).ProjectRules); n != 1 {
		t.Fatalf("refused copies must add nothing: %d", n)
	}

	// Everything is copied except the rule the target already has; 미사용 stays off.
	res := mustCall(t, tools, owner, "copy_rules", in).(CopyRulesResult)
	if len(res.Copied) != 2 || res.SkippedDuplicates != 1 || res.TargetProjectID != dst.ID {
		t.Fatalf("copy all: %+v", res)
	}
	for _, r := range res.Copied {
		if r.ProjectID != dst.ID || r.Scope != "project" || r.UserID != "" || r.Revision != 1 || r.CreatedBy != owner.User.ID {
			t.Fatalf("copied rule: %+v", r)
		}
	}
	if c := res.Copied[0]; c.Category != "commit" || c.Title != "Conventional commits" || !c.Enabled {
		t.Fatalf("first copy: %+v", c)
	}
	if c := res.Copied[1]; c.Title != "Switched off" || c.Enabled || c.ID == off.ID {
		t.Fatalf("switched-off copy: %+v", c)
	}
	// The AI context of the target gets the active copies only.
	if got := mustCall(t, tools, member, "list_rules", ListRulesInput{ProjectID: dst.ID}).(RuleSet).ProjectRules; len(got) != 2 {
		t.Fatalf("target active rules: %+v", got)
	}
	// Copying again adds nothing, and the source is untouched.
	again := mustCall(t, tools, owner, "copy_rules", in).(CopyRulesResult)
	if len(again.Copied) != 0 || again.SkippedDuplicates != 3 {
		t.Fatalf("copy twice: %+v", again)
	}
	if got := mustCall(t, tools, owner, "list_rules", ListRulesInput{ProjectID: src.ID, IncludeDisabled: true}).(RuleSet).ProjectRules; len(got) != 3 || got[2].Revision != off.Revision+1 {
		t.Fatalf("source changed: %+v", got)
	}
	// A copy is independent: changing it leaves the source as it was.
	copyOfCommit := res.Copied[0]
	mustCall(t, tools, owner, "save_rule", SaveRuleInput{ProjectID: dst.ID, Scope: "project", RuleID: copyOfCommit.ID, ExpectedRevision: 1, Category: "commit", Title: "Changed", Body: "Changed."})
	if got := mustCall(t, tools, owner, "list_rules", ListRulesInput{ProjectID: src.ID}).(RuleSet).ProjectRules[0]; got.Title != "Conventional commits" {
		t.Fatalf("source followed the copy: %+v", got)
	}

	// Personal rules: any member, also with a writable key, and only the caller's own.
	mine := mustCall(t, tools, member, "save_rule", SaveRuleInput{ProjectID: src.ID, Scope: "personal", Title: "Short answers", Body: "Keep answers short."}).(Rule)
	other := mustCall(t, tools, member, "save_rule", SaveRuleInput{ProjectID: src.ID, Scope: "personal", Category: "commit", Title: "Sign off", Body: "Add a sign-off line."}).(Rule)
	mustCall(t, tools, owner, "save_rule", SaveRuleInput{ProjectID: src.ID, Scope: "personal", Title: "Owner only", Body: "Not the member's."})
	memberKey := keyFor(member, "")
	picked := mustCall(t, tools, memberKey, "copy_rules", CopyRulesInput{SourceProjectID: src.ID, TargetProjectID: dst.ID, Scope: "personal", RuleIDs: []string{mine.ID}}).(CopyRulesResult)
	if len(picked.Copied) != 1 || picked.Copied[0].UserID != member.User.ID || picked.Copied[0].Title != "Short answers" || picked.Copied[0].Scope != "personal" {
		t.Fatalf("copy one personal rule: %+v", picked)
	}
	rest := mustCall(t, tools, member, "copy_rules", CopyRulesInput{SourceProjectID: src.ID, TargetProjectID: dst.ID, Scope: "personal"}).(CopyRulesResult)
	if len(rest.Copied) != 1 || rest.Copied[0].Title != other.Title || rest.SkippedDuplicates != 1 {
		t.Fatalf("copy remaining personal rules: %+v", rest)
	}
	// Nobody else sees them, and another member's personal rule cannot be picked.
	if got := mustCall(t, tools, owner, "list_rules", ListRulesInput{ProjectID: dst.ID}).(RuleSet).PersonalRules; len(got) != 0 {
		t.Fatalf("owner sees the member's copies: %+v", got)
	}
	_, err = call(t, tools, owner, "copy_rules", CopyRulesInput{SourceProjectID: src.ID, TargetProjectID: dst.ID, Scope: "personal", RuleIDs: []string{mine.ID}})
	denied(t, err, "NOT_FOUND")

	// A key restricted to one project reaches neither side of another project.
	_, err = call(t, tools, keyFor(member, dst.ID), "copy_rules", CopyRulesInput{SourceProjectID: src.ID, TargetProjectID: dst.ID, Scope: "personal"})
	denied(t, err, "FORBIDDEN")
	_, err = call(t, tools, keyFor(member, src.ID), "copy_rules", CopyRulesInput{SourceProjectID: src.ID, TargetProjectID: dst.ID, Scope: "personal"})
	denied(t, err, "FORBIDDEN")

	// The target's limit still holds, and a copy over it adds nothing.
	full := mustCall(t, tools, owner, "create_project", CreateProjectInput{Slug: "copy-full", Name: "full"}).(Project)
	for i := 0; i < maxProjectRules-1; i++ {
		mustCall(t, tools, owner, "save_rule", SaveRuleInput{ProjectID: full.ID, Scope: "project", Title: fmt.Sprintf("rule %d", i), Body: "b"})
	}
	_, err = call(t, tools, owner, "copy_rules", CopyRulesInput{SourceProjectID: src.ID, TargetProjectID: full.ID, Scope: "project"})
	denied(t, err, "INVALID_INPUT")
	if n := len(mustCall(t, tools, owner, "list_rules", ListRulesInput{ProjectID: full.ID, IncludeDisabled: true}).(RuleSet).ProjectRules); n != maxProjectRules-1 {
		t.Fatalf("over-limit copy left rules behind: %d", n)
	}

	// The audit entry names both projects and never the rule text.
	var details string
	if err := s.DB.QueryRowContext(ctx, `SELECT details::text FROM audit_events WHERE action='copy_rules' AND outcome='success' AND project_id=$1 ORDER BY created_at LIMIT 1`, dst.ID).Scan(&details); err != nil {
		t.Fatal(err)
	}
	var audited map[string]any
	if err := json.Unmarshal([]byte(details), &audited); err != nil {
		t.Fatal(err)
	}
	if audited["source_project_id"] != src.ID || audited["scope"] != "project" || len(audited) != 2 {
		t.Fatalf("audit details: %s", details)
	}
}

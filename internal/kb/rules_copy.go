package kb

import (
	"context"
	"database/sql"
)

// Copying rules to another project.
//
// A copy is a new rule in the target project (revision 1) with the source's
// category, title, body and 사용/미사용 state; the two rules are not linked
// afterwards. The caller must be a member of both projects, and the write to
// the target follows the same permissions as save_rule: project rules need
// the target's owner or an admin in the web console, personal rules are the
// caller's own on both sides. A rule whose category, title and body already
// exist in the target scope is skipped, so copying twice adds nothing.

type CopyRulesInput struct {
	SourceProjectID string   `json:"source_project_id" jsonschema:"Project to copy the rules from; you must be a member"`
	TargetProjectID string   `json:"target_project_id" jsonschema:"Project that receives the copies; you must be a member"`
	Scope           string   `json:"scope" jsonschema:"personal (your own rules, copied into your own rules of the target) or project (owner/admin of the target; web console only)"`
	RuleIDs         []string `json:"rule_ids,omitempty" jsonschema:"Source rules to copy, at most 50. Omit to copy every rule of the scope, switched-off ones included"`
}

type CopyRulesResult struct {
	SourceProjectID string `json:"source_project_id"`
	TargetProjectID string `json:"target_project_id"`
	Scope           string `json:"scope"`
	// Copied are the new rules in the target project.
	Copied []Rule `json:"copied"`
	// SkippedDuplicates counts source rules whose category, title and body the
	// target already had.
	SkippedDuplicates int `json:"skipped_duplicates"`
}

type ruleKey struct{ category, title, body string }

func copyRules(ctx context.Context, tx *sql.Tx, a Identity, in CopyRulesInput) (any, error) {
	if in.Scope != "project" && in.Scope != "personal" {
		return nil, problem("INVALID_INPUT", "scope must be personal or project.")
	}
	if err := validID(in.SourceProjectID); err != nil {
		return nil, err
	}
	if in.SourceProjectID == in.TargetProjectID {
		return nil, problem("INVALID_INPUT", "Choose a different project to copy the rules to.")
	}
	// Perform checks a project-scoped key against the target only.
	if a.ProjectID != "" && in.SourceProjectID != a.ProjectID {
		return nil, problem("FORBIDDEN", "This key is restricted to another project.")
	}
	if len(in.RuleIDs) > maxProjectRules {
		return nil, problem("INVALID_INPUT", "Copy at most 50 rules at once.")
	}
	wanted := map[string]bool{}
	for _, id := range in.RuleIDs {
		if err := validID(id); err != nil {
			return nil, err
		}
		wanted[id] = true
	}
	src, err := projectAccess(ctx, tx, a.User.ID, in.SourceProjectID, false)
	if err != nil {
		return nil, err
	}
	dst, err := projectAccess(ctx, tx, a.User.ID, in.TargetProjectID, false)
	if err != nil {
		return nil, err
	}
	owner := a.User.ID
	if in.Scope == "project" {
		if err := projectRuleWriter(a, dst.Role); err != nil {
			return nil, err
		}
		owner = ""
	}
	const visible = `SELECT to_jsonb(r) FROM project_rules r WHERE r.project_id=$1 AND r.scope=$2 AND ($2='project' OR r.user_id=$3::uuid)
		ORDER BY CASE r.category WHEN 'commit' THEN 0 WHEN 'work' THEN 1 ELSE 2 END, r.created_at, r.id`
	source, err := many[Rule](ctx, tx, visible, src.ID, in.Scope, a.User.ID)
	if err != nil {
		return nil, err
	}
	if len(wanted) > 0 {
		picked := source[:0]
		for _, r := range source {
			if wanted[r.ID] {
				picked = append(picked, r)
			}
		}
		// Also covers another member's personal rule and a rule of the other scope.
		if len(picked) != len(wanted) {
			return nil, problem("NOT_FOUND", "A rule to copy was not found in the source project for this scope.")
		}
		source = picked
	}
	// Same lock as insertRules, taken before reading the target so two copies
	// running together cannot both add the same rule.
	if _, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock(hashtext('project_rules:'||$1))`, dst.ID); err != nil {
		return nil, err
	}
	existing, err := many[Rule](ctx, tx, visible, dst.ID, in.Scope, a.User.ID)
	if err != nil {
		return nil, err
	}
	seen := map[ruleKey]bool{}
	for _, r := range existing {
		seen[ruleKey{r.Category, r.Title, r.Body}] = true
	}
	out := CopyRulesResult{SourceProjectID: src.ID, TargetProjectID: dst.ID, Scope: in.Scope, Copied: []Rule{}}
	var texts []RuleText
	var enabled []bool
	for _, r := range source {
		k := ruleKey{r.Category, r.Title, r.Body}
		if seen[k] {
			out.SkippedDuplicates++
			continue
		}
		seen[k] = true
		texts = append(texts, RuleText{Category: r.Category, Title: r.Title, Body: r.Body})
		enabled = append(enabled, r.Enabled)
	}
	if len(texts) == 0 {
		return out, nil
	}
	copied, err := insertRules(ctx, tx, dst.ID, in.Scope, owner, a.User.ID, texts)
	if err != nil {
		return nil, err
	}
	for i := range copied {
		if enabled[i] {
			continue
		}
		// A switched-off rule stays off; the copy is still revision 1.
		if copied[i], err = one[Rule](ctx, tx, `WITH r AS (UPDATE project_rules SET enabled=false WHERE id=$1 RETURNING *) SELECT to_jsonb(r) FROM r`, copied[i].ID); err != nil {
			return nil, err
		}
	}
	out.Copied = copied
	return out, nil
}

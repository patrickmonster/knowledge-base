-- 할 일 보드 실시간 갱신.
-- 보드에 보이는 내용(할 일, 선행 관계, 연결된 AI 작업·질의·PR 상태)이 바뀌면
-- 트랜잭션이 커밋될 때 'kb_todo_events' 채널로 프로젝트 ID만 알린다.
-- 내용은 싣지 않는다: 웹 화면은 알림을 받으면 자기 권한으로 list_todos를 다시 읽는다.
-- 같은 트랜잭션 안의 같은 알림은 PostgreSQL이 하나로 합친다.
-- 웹·MCP·GitHub 웹훅·배포 확인 등 어느 경로로 바뀌어도 같은 트리거를 지난다.
CREATE FUNCTION kb_notify_todo_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    pid uuid;
BEGIN
    IF TG_TABLE_NAME = 'todos' THEN
        pid := CASE WHEN TG_OP = 'DELETE' THEN OLD.project_id ELSE NEW.project_id END;
    ELSIF TG_TABLE_NAME = 'todo_dependencies' THEN
        SELECT project_id INTO pid FROM todos
         WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.todo_id ELSE NEW.todo_id END;
    ELSIF TG_TABLE_NAME IN ('task_runs', 'issues') THEN
        -- Only rows linked to a to-do (before or after the change) show on the board.
        IF TG_OP = 'INSERT' THEN
            IF NEW.todo_id IS NULL THEN RETURN NULL; END IF;
            pid := NEW.project_id;
        ELSIF TG_OP = 'DELETE' THEN
            IF OLD.todo_id IS NULL THEN RETURN NULL; END IF;
            pid := OLD.project_id;
        ELSE
            IF OLD.todo_id IS NULL AND NEW.todo_id IS NULL THEN RETURN NULL; END IF;
            pid := NEW.project_id;
        END IF;
    ELSIF TG_TABLE_NAME = 'task_pull_requests' THEN
        IF TG_OP = 'UPDATE' AND OLD.state IS NOT DISTINCT FROM NEW.state THEN RETURN NULL; END IF;
        SELECT r.project_id INTO pid FROM task_runs r
         WHERE r.id = CASE WHEN TG_OP = 'DELETE' THEN OLD.task_id ELSE NEW.task_id END
           AND r.todo_id IS NOT NULL;
    END IF;
    IF pid IS NOT NULL THEN
        PERFORM pg_notify('kb_todo_events', pid::text);
    END IF;
    RETURN NULL;
END
$$;

CREATE TRIGGER todos_notify AFTER INSERT OR UPDATE OR DELETE ON todos
    FOR EACH ROW EXECUTE FUNCTION kb_notify_todo_change();
CREATE TRIGGER todo_dependencies_notify AFTER INSERT OR DELETE ON todo_dependencies
    FOR EACH ROW EXECUTE FUNCTION kb_notify_todo_change();
CREATE TRIGGER task_runs_todo_notify AFTER INSERT OR UPDATE OF todo_id, status OR DELETE ON task_runs
    FOR EACH ROW EXECUTE FUNCTION kb_notify_todo_change();
CREATE TRIGGER issues_todo_notify AFTER INSERT OR UPDATE OF todo_id, status, blocking OR DELETE ON issues
    FOR EACH ROW EXECUTE FUNCTION kb_notify_todo_change();
CREATE TRIGGER task_pull_requests_notify AFTER INSERT OR UPDATE OF state OR DELETE ON task_pull_requests
    FOR EACH ROW EXECUTE FUNCTION kb_notify_todo_change();

'use strict';
// Smoke tests for the web console (internal/kb/web): every page is opened
// against a mock API (web-fixtures.js) and its buttons are clicked, and the
// test fails on any uncaught error, console error or error notice.
// Run: npm ci --prefix scripts && node --test scripts/
const test=require('node:test');
const assert=require('node:assert');
const {openConsole}=require('./web-harness.js');
const {mockAPI,PROJECT}=require('./web-fixtures.js');

const pages=['projects','search','rules','prompts','documents','wiki','todos','todosDone','tasks','reviews','issues','attachments','vectors','usage','rechecks','keys','account','overview','users','audit'];

async function open(t,variant){
  const c=await openConsole(mockAPI(variant));
  t.after(()=>c.close());
  assert.deepStrictEqual(c.problems,[],'sign-in');
  assert.strictEqual(c.document.querySelector('#app-view').hidden,false,'console is shown after sign-in');
  return c;
}
async function show(c,page){
  for(const d of c.document.querySelectorAll('dialog[open]'))d.close();
  await c.call('render',page);
  await c.settle();
}
// Things a user can press on the page or in a dialog opened from it.
const clickable=c=>[...c.document.querySelectorAll('#page button, #page summary, #page a:not([href]), #page [role="button"], #page [tabindex="0"], dialog[open] button, dialog[open] summary')].filter(n=>!n.disabled&&!n.closest('[hidden]'));
// The to-do page opens as a list; board tests pick the board first.
async function showBoard(c){
  c.window.localStorage.setItem('kb.todo.view','board');
  await show(c,'todos');
}
const check=(c,where)=>assert.deepStrictEqual([...c.problems,...c.faults()],[],where);
const press=(c,n)=>n.dispatchEvent(new c.window.MouseEvent('click',{bubbles:true,cancelable:true}));
const label=n=>(n.textContent.trim()||n.getAttribute('aria-label')||n.title||n.className||n.tagName).slice(0,40);

test('the page list matches the console',async t=>{
  const c=await open(t,'empty');
  assert.deepStrictEqual(Object.keys(c.get('titles')).sort(),[...pages].sort());
});

for(const variant of ['full','empty']){
  test(`every page opens (${variant} data)`,async t=>{
    const c=await open(t,variant);
    for(const page of pages){
      await show(c,page);
      check(c,page);
      assert.ok(c.document.querySelector('#page').children.length>0,page+' rendered nothing');
    }
  });

  test(`every button can be pressed (${variant} data)`,async t=>{
    const c=await open(t,variant);
    let presses=0;
    for(const page of pages){
      await show(c,page);
      const count=clickable(c).length;
      for(let i=0;i<count;i++){
        await show(c,page);
        const target=clickable(c)[i];
        if(!target)continue;
        const name=`${page} › ${label(target)}`;
        press(c,target);presses++;
        await c.settle();
        check(c,name);
        // One level deeper: whatever the press opened (dialog, inline form, sub-page).
        const opened=clickable(c).filter(n=>n.isConnected);
        for(let j=0;j<opened.length;j++){
          await show(c,page);
          const first=clickable(c)[i];
          if(!first)break;
          press(c,first);
          await c.settle();
          const second=clickable(c)[j];
          if(!second||second===first)continue;
          const deeper=`${name} › ${label(second)}`;
          press(c,second);presses++;
          await c.settle();
          check(c,deeper);
        }
      }
    }
    const endpoints=new Set(c.requests.map(r=>r.method+' '+r.path));
    t.diagnostic(`${presses} presses reached ${endpoints.size} API endpoints`);
    if(process.env.SMOKE_DEBUG)console.error(variant,[...endpoints].sort().join('\n'),'\nNOTICES',[...new Set(c.notices)].join(' | '));
  });
}

test('an API failure is reported, not thrown',async t=>{
  const respond=mockAPI('full');
  let failing=false;
  const c=await openConsole(request=>{
    if(failing&&request.path.startsWith('/api/tools/'))throw Object.assign(Error('서버 오류'),{status:500});
    return respond(request);
  });
  t.after(()=>c.close());
  failing=true;
  for(const page of ['documents','todos','tasks','issues']){
    await assert.rejects(c.call('render',page),/서버 오류/,page);
    await c.settle();
    assert.deepStrictEqual(c.problems,[],page);
  }
});

test('a task links to its questions and history document',async t=>{
  const c=await open(t,'full');
  const cards=async()=>{await show(c,'tasks');return[...c.document.querySelectorAll('#page .task-card')];};
  // A card may read its question again for images, so compare distinct IDs.
  const asked=()=>[...new Set(c.requests.filter(r=>r.path==='/api/tools/get_issue').map(r=>r.body.issue_id))];

  // All questions of the open task: the issue page shows only those, then the full list again.
  let [running]=await cards();
  c.requests.length=0;
  press(c,running.querySelector('button.task-issues'));await c.settle();check(c,'task › questions');
  assert.strictEqual(c.get('pageName'),'issues');
  assert.deepStrictEqual(asked().sort(),['issue-1','issue-2','issue-3']);
  assert.match(c.document.querySelector('.issues-summary').textContent,/작업 “작업 run-1”의 질의·이슈 3건/);
  assert.ok(!c.requests.some(r=>r.path==='/api/tools/list_issues'),'focused view does not list every question');
  press(c,c.document.querySelector('.issues-focus-clear'));await c.settle();check(c,'issues › full list');
  assert.ok(c.requests.some(r=>r.path==='/api/tools/list_issues'),'full list loads after clearing the focus');

  // Unresolved questions get their own shortcut; resolved ones do not.
  [running]=await cards();
  const shortcuts=[...running.querySelectorAll('button.task-issue')];
  assert.deepStrictEqual(shortcuts.map(b=>b.textContent),['이슈 · 질의 issue-2 (답변 대기 · 보류)','질의 · 질의 issue-1 (답변됨)']);
  c.requests.length=0;
  press(c,shortcuts[0]);await c.settle();check(c,'task › one question');
  assert.deepStrictEqual(asked(),['issue-2']);

  // The completed task's history opens in the document page.
  await show(c,'tasks');
  const status=c.document.querySelector('#page select[name="status"]');
  status.value='completed';status.dispatchEvent(new c.window.Event('change'));await c.settle();
  const done=[...c.document.querySelectorAll('#page .task-card')].find(n=>n.querySelector('button.task-doc'));
  c.requests.length=0;
  press(c,done.querySelector('button.task-doc'));await c.settle();check(c,'task › history');
  assert.strictEqual(c.get('pageName'),'documents');
  assert.ok(c.requests.some(r=>r.path==='/api/tools/get_document'&&r.body.document_id==='doc-4'),'history document is read');
  assert.ok(c.document.querySelector('dialog.document-dialog[open]'),'history document dialog is open');

  // Opening the page again from the menu shows the plain list.
  c.requests.length=0;
  await show(c,'documents');
  assert.ok(!c.requests.some(r=>r.path==='/api/tools/get_document'),'the focus is used once');
  assert.strictEqual(c.document.querySelector('dialog.document-dialog[open]'),null);
});

test('to-do cards show sub-items and predecessors; the dialog saves only changed relations',async t=>{
  const c=await open(t,'full');
  await showBoard(c);
  const parent=c.document.querySelector('.todo-card[data-id="todo-1"]'),child=c.document.querySelector('.todo-card[data-id="todo-2"]');
  assert.match(parent.textContent,/하위 0\/2/);
  assert.match(child.querySelector('.todo-parent').textContent,/할 일 todo-1/);
  assert.match(child.textContent,/선행 대기 1/);
  press(c,child);await c.settle();
  const dialog=c.document.querySelector('dialog.todo-dialog[open]');
  assert.strictEqual(dialog.querySelector('select[name="parent_id"]').value,'todo-1');
  const checked=[...dialog.querySelectorAll('.todo-blocker-list input:checked')].length;
  assert.strictEqual(checked,2);
  c.requests.length=0;
  dialog.querySelector('form').dispatchEvent(new c.window.Event('submit',{bubbles:true,cancelable:true}));
  await c.settle();
  let saved=c.requests.find(r=>r.path==='/api/tools/save_todo').body;
  assert.ok(!('parent_id' in saved)&&!('blocked_by' in saved),'unchanged relations are not sent');
  await showBoard(c);
  press(c,c.document.querySelector('.todo-card[data-id="todo-2"]'));await c.settle();
  const again=c.document.querySelector('dialog.todo-dialog[open]');
  again.querySelector('select[name="parent_id"]').value='';
  const first=again.querySelector('.todo-blocker-list input:checked');first.checked=false;first.dispatchEvent(new c.window.Event('change'));
  c.requests.length=0;
  again.querySelector('form').dispatchEvent(new c.window.Event('submit',{bubbles:true,cancelable:true}));
  await c.settle();
  saved=c.requests.find(r=>r.path==='/api/tools/save_todo').body;
  assert.strictEqual(saved.parent_id,'');
  assert.strictEqual(saved.blocked_by.length,1);
  check(c,'todo relations');
});

test('task start sources list upstream and related projects apart, by project',async t=>{
  const c=await open(t,'full');
  await show(c,'tasks');
  const card=c.document.querySelector('#page .task-card');
  const start=[...card.querySelectorAll('button')].find(b=>b.textContent==='시작 자료 보기');
  press(c,start);await c.settle();check(c,'task › start sources');
  const dialog=c.document.querySelector('dialog.review-dialog[open]');
  const heads=[...dialog.querySelectorAll('h3')].map(n=>n.textContent);
  assert.ok(heads.includes('상위 프로젝트 자료 1건'),heads.join(' | '));
  assert.ok(heads.includes('관련 프로젝트 자료 2건'),heads.join(' | '));
  const groups=[...dialog.querySelectorAll('.task-project-sources > li')].map(li=>li.textContent);
  assert.deepStrictEqual(groups,['디자인 시스템버튼 규격 (버전 2)','결제 서비스결제 재시도 (버전 2)환불 정책 (버전 5)','빈 프로젝트 · 맞는 자료 없음']);
  assert.match(dialog.textContent,/열람 권한이 없는 프로젝트의 자료 1건은 표시하지 않습니다/);
  assert.match(dialog.textContent,/관련 임베딩 대기 중/);
});

test('completed to-dos live on their own page; only in-progress, in-review and pending-release cards can be ticked',async t=>{
  const c=await open(t,'full');
  await showBoard(c);
  const heads=[...c.document.querySelectorAll('.todo-col-head .todo-status')].map(n=>n.textContent);
  assert.deepStrictEqual(heads,['시작 전','진행 중','검토대기','반영 대기','아이디어']);
  assert.strictEqual(c.document.querySelector('.todo-card[data-id="todo-3"]'),null,'completed card is not on the board');
  const ticked=[...c.document.querySelectorAll('.todo-card')].filter(n=>n.querySelector('.todo-done')).map(n=>n.dataset.id).sort();
  assert.deepStrictEqual(ticked,['todo-1','todo-11','todo-12','todo-5','todo-6','todo-7']);
  assert.match(c.document.querySelector('.todo-done-link').textContent,/완료된 할 일 4건/);
  await show(c,'todosDone');
  const titles=[...c.document.querySelectorAll('#page .todo-list-text')].map(n=>n.textContent).sort();
  assert.deepStrictEqual(titles,['할 일 todo-10','할 일 todo-3','할 일 todo-8','할 일 todo-9']);
  check(c,'todosDone');
});

test('the to-do page opens as a list grouped by status and remembers the board choice',async t=>{
  const c=await open(t,'full');
  await show(c,'todos');
  const switchBtn=v=>c.document.querySelector(`.todo-view-switch button[data-view="${v}"]`);
  assert.strictEqual(switchBtn('list').getAttribute('aria-pressed'),'true','the list is the default');
  assert.strictEqual(c.document.querySelector('.todo-card'),null,'no board cards in the list view');
  const groups=[...c.document.querySelectorAll('.todo-list-group .todo-list-label')].map(n=>n.textContent);
  assert.deepStrictEqual(groups,['진행 중','검토대기','반영 대기','시작 전','아이디어','완료']);
  // Within a group: high priority first.
  const pending=[...c.document.querySelectorAll('.todo-list-group')][2];
  assert.deepStrictEqual([...pending.querySelectorAll('.todo-list-row')].map(r=>r.dataset.id),['todo-6','todo-11','todo-7']);
  // Completed starts folded and opens on click.
  const done=[...c.document.querySelectorAll('.todo-list-group')][5];
  assert.strictEqual(done.querySelector('.todo-list-row'),null);
  press(c,done.querySelector('.todo-list-toggle'));await c.settle();
  assert.strictEqual([...c.document.querySelectorAll('.todo-list-group')][5].querySelectorAll('.todo-list-row').length,4);
  const row=c.document.querySelector('.todo-list-row[data-id="todo-1"]');
  assert.ok(row.querySelector('.todo-pri-high'));
  assert.ok(row.querySelector('.todo-st-in_progress'));
  assert.match(row.querySelector('.todo-list-chips').textContent,/Work/);
  assert.match(row.querySelector('.todo-list-chips').textContent,/#\d+ PR 열림/);
  assert.match(row.querySelector('.todo-avatar').title,/^담당 /);
  assert.match(row.querySelector('.todo-list-date').textContent,/마감 11월 30일/);
  press(c,row);await c.settle();
  assert.ok(c.document.querySelector('dialog.todo-dialog[open]'),'a row opens the edit dialog');
  for(const d of c.document.querySelectorAll('dialog[open]'))d.close();
  press(c,switchBtn('board'));await c.settle();
  assert.ok(c.document.querySelector('.todo-card'),'the board shows cards');
  await show(c,'todos');
  assert.strictEqual(switchBtn('board').getAttribute('aria-pressed'),'true','the board choice is remembered');
  check(c,'todo list view');
});

test('the list nests sub-items under their parent in the same group and folds them',async t=>{
  const c=await open(t,'full');
  await show(c,'todos');
  const group=()=>[...c.document.querySelectorAll('.todo-list-group')][0];
  const rows=()=>[...group().querySelectorAll('.todo-list-row')];
  // todo-12 (low) is a sub-item of todo-1 (high), both in progress.
  assert.deepStrictEqual(rows().map(r=>r.dataset.id),['todo-1','todo-12']);
  const sub=rows()[1];
  assert.ok(sub.classList.contains('todo-list-sub'),'the sub-item is nested');
  assert.ok(sub.querySelector('.todo-tree'),'a tree line joins it to the parent');
  assert.strictEqual(sub.querySelector('.todo-list-parent'),null,'no parent prefix when nested');
  // A sub-item whose parent is in another group keeps the prefix.
  const other=c.document.querySelector('.todo-list-row[data-id="todo-2"]');
  assert.ok(!other.classList.contains('todo-list-sub'));
  assert.match(other.querySelector('.todo-list-parent').textContent,/할 일 todo-1 ›/);
  const fold=rows()[0].querySelector('.todo-sub-toggle');
  assert.strictEqual(fold.getAttribute('aria-expanded'),'true');
  press(c,fold);await c.settle();
  assert.strictEqual(c.document.querySelector('dialog.todo-dialog[open]'),null,'folding does not open the dialog');
  assert.deepStrictEqual(rows().map(r=>r.dataset.id),['todo-1'],'folded');
  await show(c,'todos');
  assert.deepStrictEqual(rows().map(r=>r.dataset.id),['todo-1'],'the fold is remembered');
  press(c,rows()[0].querySelector('.todo-sub-toggle'));await c.settle();
  assert.deepStrictEqual(rows().map(r=>r.dataset.id),['todo-1','todo-12'],'unfolded');
  check(c,'nested sub-items');
});

test('a search shows matching sub-items under a folded parent and clearing it restores the fold',async t=>{
  const c=await open(t,'full');
  await show(c,'todos');
  const group=()=>[...c.document.querySelectorAll('.todo-list-group')][0];
  const rows=()=>[...group().querySelectorAll('.todo-list-row')].map(r=>r.dataset.id);
  const type=async q=>{const box=c.document.querySelector('#page .todo-search');box.value=q;box.dispatchEvent(new c.window.Event('input',{bubbles:true}));await c.settle();};
  press(c,group().querySelector('.todo-list-row[data-id="todo-1"] .todo-sub-toggle'));await c.settle();
  assert.deepStrictEqual(rows(),['todo-1'],'folded');
  // Parent and sub-item both match: the sub-item is shown under its parent.
  await type('todo-1');
  assert.deepStrictEqual(rows(),['todo-1','todo-12'],'a matching sub-item is shown while searching');
  const fold=group().querySelector('.todo-list-row[data-id="todo-1"] .todo-sub-toggle');
  assert.ok(fold.disabled,'the fold button is off while searching');
  assert.strictEqual(fold.getAttribute('aria-expanded'),'true');
  // Only the sub-item matches: it stands alone.
  await type('todo-12');
  assert.deepStrictEqual(rows(),['todo-12']);
  // Clearing the search brings the saved fold back.
  await type('');
  assert.deepStrictEqual(rows(),['todo-1'],'the saved fold is back');
  assert.deepStrictEqual(JSON.parse(c.window.localStorage.getItem('kb.todo.list.subcollapsed')),['todo-1'],'searching does not change the saved fold');
  check(c,'search over folded sub-items');
});

test('board cards nest sub-items under a parent in the same cell, fold with the list and unfold while searching',async t=>{
  const c=await open(t,'full');
  await showBoard(c);
  const cell=()=>c.document.querySelector('.todo-card[data-id="todo-1"]').closest('.todo-cell');
  const ids=()=>[...cell().querySelectorAll('.todo-card')].map(n=>n.dataset.id);
  // todo-12 shares todo-1's cell (in progress, high).
  assert.deepStrictEqual(ids(),['todo-1','todo-12']);
  const sub=cell().querySelector('.todo-card[data-id="todo-12"]');
  assert.ok(sub.classList.contains('todo-card-sub'),'the sub-item card is nested');
  assert.strictEqual(sub.querySelector('.todo-parent'),null,'no parent line when nested');
  // A sub-item in another cell keeps its parent line.
  const other=c.document.querySelector('.todo-card[data-id="todo-2"]');
  assert.ok(!other.classList.contains('todo-card-sub'));
  assert.match(other.querySelector('.todo-parent').textContent,/할 일 todo-1/);
  const fold=()=>cell().querySelector('.todo-card[data-id="todo-1"] .todo-card-fold');
  assert.match(fold().textContent,/하위 1/);
  press(c,fold());await c.settle();
  assert.strictEqual(c.document.querySelector('dialog.todo-dialog[open]'),null,'folding does not open the dialog');
  assert.deepStrictEqual(ids(),['todo-1'],'folded');
  assert.deepStrictEqual(JSON.parse(c.window.localStorage.getItem('kb.todo.list.subcollapsed')),['todo-1'],'the fold is shared with the list');
  const box=c.document.querySelector('#page .todo-search');
  const type=async q=>{box.value=q;box.dispatchEvent(new c.window.Event('input',{bubbles:true}));await c.settle();};
  await type('todo-1');
  assert.deepStrictEqual(ids(),['todo-1','todo-12'],'a matching sub-item is shown while searching');
  assert.ok(fold().disabled);
  await type('');
  assert.deepStrictEqual(ids(),['todo-1'],'the saved fold is back');
  press(c,fold());await c.settle();
  assert.deepStrictEqual(ids(),['todo-1','todo-12'],'unfolded');
  check(c,'board nested sub-items');
});

test('a list row dropped on another status group moves the to-do there and keeps its priority',async t=>{
  const c=await open(t,'full');
  await show(c,'todos');
  const group=s=>c.document.querySelector(`.todo-list-group[data-status="${s}"]`);
  assert.strictEqual(c.document.querySelector('.todo-list-group:not([data-status]) .todo-list-label').textContent,'완료','completed is not a drop target');
  const drag=async(id,target)=>{
    const data=new Map(),dt={setData:(k,v)=>data.set(k,v),getData:k=>data.get(k)||'',effectAllowed:'',dropEffect:''};
    const fire=(n,type)=>{const e=new c.window.Event(type,{bubbles:true,cancelable:true});Object.defineProperty(e,'dataTransfer',{value:dt});n.dispatchEvent(e);};
    const row=c.document.querySelector(`.todo-list-row[data-id="${id}"]`);
    assert.strictEqual(row.draggable,true);
    fire(row,'dragstart');
    assert.ok(c.document.querySelector('.todo-board').classList.contains('drag-active'));
    fire(target,'dragover');fire(target,'drop');fire(row,'dragend');
    await c.settle();
  };
  c.requests.length=0;
  await drag('todo-4',group('in_progress'));
  const moved=c.requests.find(r=>r.path==='/api/tools/move_todo');
  assert.ok(moved,'move_todo is called');
  assert.deepStrictEqual({id:moved.body.todo_id,status:moved.body.status,priority:moved.body.priority},{id:'todo-4',status:'in_progress',priority:'low'});
  // Let go on its own group: nothing to save.
  c.requests.length=0;
  await drag('todo-5',group('in_review'));
  assert.strictEqual(c.requests.find(r=>r.path==='/api/tools/move_todo'),undefined);
  assert.strictEqual(c.document.querySelector('.todo-list-row[data-id="todo-3"]')?.draggable??false,false,'completed rows do not drag');
  check(c,'todo list drag');
});

test('a completed to-do with an unmerged pull request is flagged on the board and the completed page',async t=>{
  const c=await open(t,'full');
  await showBoard(c);
  // todo-8's latest PR is deployed, an older one is still open: every PR counts.
  const link=c.document.querySelector('.todo-done-link');
  assert.match(link.textContent,/완료된 할 일 4건 · ⚠ 미병합 PR 2/);
  assert.ok(link.classList.contains('todo-done-mismatch'));
  assert.strictEqual(c.document.querySelector('.todo-card .pr-mismatch'),null,'cards still on the board are not flagged');
  await show(c,'todosDone');
  const row=title=>[...c.document.querySelectorAll('#page .todo-list-row')].find(r=>r.querySelector('.todo-list-text')?.textContent===title);
  const warn=row('할 일 todo-8').querySelector('.pr-mismatch');
  assert.strictEqual(warn.textContent,'⚠ 미병합 PR 1');
  assert.match(warn.title,/#13 PR 열림/);
  assert.doesNotMatch(warn.title,/#14/);
  assert.strictEqual(row('할 일 todo-3').querySelector('.pr-mismatch'),null,'a deployed PR is not flagged');
  const filter=c.document.querySelector('.todo-mismatch-filter');
  assert.strictEqual(filter.hidden,false);
  assert.match(filter.textContent,/미병합 PR 있는 것만 \(2\)/);
  const box=filter.querySelector('input');box.checked=true;box.dispatchEvent(new c.window.Event('change'));await c.settle();
  assert.deepStrictEqual([...c.document.querySelectorAll('#page .todo-list-text')].map(n=>n.textContent).sort(),['할 일 todo-8','할 일 todo-9']);
  check(c,'todosDone › unmerged PR');
});

test('completed to-dos go back to 반영 대기 while a PR may land, or are dropped when every PR closed',async t=>{
  const c=await open(t,'full');
  await show(c,'todosDone');
  const row=title=>[...c.document.querySelectorAll('#page .todo-list-row')].find(r=>r.querySelector('.todo-list-text')?.textContent===title);
  const labels=r=>[...r.querySelectorAll('.todo-done-actions button')].map(b=>b.textContent);
  assert.deepStrictEqual(labels(row('할 일 todo-8')),['반영 대기로 되돌리기','진행 중으로'],'an open PR waits for the merge');
  assert.deepStrictEqual(labels(row('할 일 todo-9')),['폐기로 표시','진행 중으로'],'every PR closed: drop it');
  assert.deepStrictEqual(labels(row('할 일 todo-3')),['진행 중으로 되돌리기']);
  const dropped=row('할 일 todo-10');
  assert.ok(dropped.classList.contains('dropped'),'a dropped row is struck through like on the board');
  assert.strictEqual(dropped.querySelector('.pr-mismatch'),null,'a dropped to-do is not flagged');
  assert.match(dropped.querySelector('.todo-resolution-dropped').title,/범위 제외/);
  // Only dropped ones.
  const which=c.document.querySelector('select[aria-label="종료 사유"]');
  which.value='dropped';which.dispatchEvent(new c.window.Event('change'));await c.settle();
  assert.deepStrictEqual([...c.document.querySelectorAll('#page .todo-list-text')].map(n=>n.textContent),['할 일 todo-10']);
  which.value='';which.dispatchEvent(new c.window.Event('change'));await c.settle();
  // Back to 반영 대기, one at a time and all at once.
  row('할 일 todo-8').querySelector('.todo-done-actions button').click();await c.settle();
  const lastMove=()=>c.requests.filter(r=>r.path==='/api/tools/move_todo').at(-1).body;
  assert.strictEqual(lastMove().status,'pending_release');
  const bulk=c.document.querySelector('.todo-bulk-release');
  assert.strictEqual(bulk.hidden,false);
  assert.match(bulk.textContent,/병합 전 1건 모두 반영 대기로/);
  // Drop with a reason.
  c.window.prompt=()=>' 불필요 ';
  row('할 일 todo-9').querySelector('.todo-done-actions button').click();await c.settle();
  const args=lastMove();
  assert.strictEqual(args.resolution,'dropped');
  assert.strictEqual(args.resolution_note,'불필요');
  assert.strictEqual(args.status,'completed');
  check(c,'todosDone › release or drop');
});

test('a 반영 대기 card shows auto completion, or the way out when every PR closed',async t=>{
  const c=await open(t,'full');
  await showBoard(c);
  const cardOf=id=>c.document.querySelector(`.todo-card[data-id="${id}"]`);
  assert.match(cardOf('todo-6').querySelector('.todo-release-note').textContent,/PR 병합 시 자동 완료/);
  assert.strictEqual(cardOf('todo-6').querySelector('.todo-closed-prs'),null);
  const closed=cardOf('todo-11').querySelector('.todo-closed-prs');
  assert.match(closed.textContent,/PR 모두 닫힘/);
  assert.deepStrictEqual([...closed.querySelectorAll('button')].map(b=>b.textContent),['폐기로 완료','진행 중으로']);
  c.window.prompt=()=>null;
  closed.querySelector('button').click();await c.settle();
  assert.strictEqual(c.document.querySelector('.todo-dialog'),null,'the card button does not open the dialog');
  // The dialog offers 폐기 too.
  cardOf('todo-1').click();await c.settle();
  assert.ok([...c.document.querySelectorAll('.todo-dialog button')].some(b=>b.textContent==='폐기'));
  check(c,'todos › release state');
});

test('pending-release cards show their work branch and the dialog edits it',async t=>{
  const c=await open(t,'full');
  await showBoard(c);
  const branch=id=>c.document.querySelector(`.todo-card[data-id="${id}"] .todo-branch`);
  assert.strictEqual(branch('todo-6').querySelector('code').textContent,'feat/todo-pending-release');
  assert.match(branch('todo-7').textContent,/브랜치 미입력/);
  assert.strictEqual(branch('todo-1'),null,'cards without a branch outside 반영 대기 show nothing');
  c.document.querySelector('.todo-card[data-id="todo-6"]').click();await c.settle();
  const input=c.document.querySelector('.todo-dialog input[name="branch"]');
  assert.strictEqual(input.value,'feat/todo-pending-release');
  check(c,'todos › pending release');
});

test('a closed task can drop its to-do link, an open one changes it',async t=>{
  const c=await open(t,'full');
  await show(c,'tasks');
  const status=c.document.querySelector('#page select[name="status"]');
  status.value='';status.dispatchEvent(new c.window.Event('change'));await c.settle();
  const buttons=[...c.document.querySelectorAll('.task-card .actions button')].map(b=>b.textContent);
  assert.ok(buttons.includes('할 일 변경'),buttons.join(' | '));
  assert.ok(buttons.includes('할 일 연결 해제'),buttons.join(' | '));
  check(c,'tasks › unlink');
});

test('to-dos idle for a while carry a badge and can be shown alone',async t=>{
  const c=await open(t,'full');
  await showBoard(c);
  const badges=[...c.document.querySelectorAll('.todo-card .todo-stale')].map(n=>[n.closest('.todo-card').dataset.id,n.textContent]);
  assert.deepStrictEqual(badges,[['todo-2','21일 정체']]);
  const label=c.document.querySelector('.todo-stale-filter');
  assert.ok(!label.hidden,'filter shows when some to-dos are stale');
  assert.match(label.textContent,/14일 넘게 멈춘 것만 \(1\)/);
  const box=label.querySelector('input');
  box.checked=true;box.dispatchEvent(new c.window.Event('change'));await c.settle();
  assert.deepStrictEqual([...c.document.querySelectorAll('.todo-card')].map(n=>n.dataset.id),['todo-2']);
  check(c,'todos › stale only');
});

test('the stale filter stays hidden when nothing is stale',async t=>{
  const c=await open(t,'empty');
  await showBoard(c);
  assert.ok(c.document.querySelector('.todo-stale-filter').hidden);
  assert.strictEqual(c.document.querySelector('.todo-stale'),null);
});

test('upstream page picks the upstream from a table of the caller\'s other projects',async t=>{
  const base=mockAPI('full');
  const mine=[PROJECT,{...PROJECT,id:'project-2',slug:'design',name:'디자인 시안',role:'viewer'},{...PROJECT,id:'project-3',slug:'app',name:'서비스 앱',role:'editor'},{...PROJECT,id:'project-4',slug:'spec',name:'공통 명세',description:'API 규격',role:'admin'}];
  const c=await openConsole(r=>r.path==='/api/tools/list_projects'?(r.body.offset?[]:mine):base(r));
  t.after(()=>c.close());
  await c.call('upstreams',PROJECT);await c.settle();check(c,'upstreams');
  const rows=()=>[...c.document.querySelectorAll('.upstream-candidates tbody tr')];
  assert.deepStrictEqual(rows().map(r=>r.cells[1].textContent),['spec'],'self, linked upstream and downstream are left out');
  assert.strictEqual(rows()[0].cells[2].textContent,'관리자');
  c.window.confirm=()=>true;
  press(c,rows()[0].querySelector('button'));await c.settle();check(c,'upstreams › request');
  const sent=c.requests.filter(r=>r.path==='/api/tools/request_project_upstream').map(r=>r.body);
  assert.deepStrictEqual(sent,[{project_id:PROJECT.id,upstream_project_id:'project-4'}]);
  assert.ok(c.document.querySelector('.upstream-by-id input[name="upstream_project_id"]'),'ID fallback stays available');
});

test('rules are copied to another project the caller may write them in',async t=>{
  const base=mockAPI('full');
  const mine=[PROJECT,{...PROJECT,id:'project-2',slug:'design',name:'디자인 시안',role:'viewer'},{...PROJECT,id:'project-4',slug:'spec',name:'공통 명세',role:'admin'}];
  const c=await openConsole(r=>r.path==='/api/tools/list_projects'?(r.body.offset?[]:mine):base(r));
  t.after(()=>c.close());
  const openCopy=async tab=>{
    await show(c,'rules');
    press(c,[...c.document.querySelectorAll('#page .rules-tab')].find(b=>b.textContent.startsWith(tab)));
    press(c,[...c.document.querySelectorAll('#page .rules-add-slot button')].find(b=>b.textContent==='다른 프로젝트로 복사'));
    await c.settle();check(c,'rules › copy › '+tab);
    return c.document.querySelector('dialog.rule-copy-dialog');
  };
  const submit=async d=>{d.querySelector('form').dispatchEvent(new c.window.Event('submit',{bubbles:true,cancelable:true}));await c.settle();};
  const sent=()=>c.requests.filter(r=>r.path==='/api/tools/copy_rules').map(r=>r.body);

  // Project rules go only to projects the caller owns or administers.
  let d=await openCopy('소유자 규칙');
  assert.deepStrictEqual([...d.querySelectorAll('select[name="target_project_id"] option')].map(o=>o.textContent),['공통 명세']);
  const boxes=[...d.querySelectorAll('.rule-copy-list input')];
  assert.deepStrictEqual(boxes.map(b=>b.checked),[true,true]);
  assert.match(d.querySelector('.rule-copy-list').textContent,/\(미사용\)/);
  boxes[1].checked=false;
  await submit(d);check(c,'rules › copy › submit');
  assert.deepStrictEqual(sent(),[{source_project_id:PROJECT.id,target_project_id:'project-4',scope:'project',rule_ids:['rule-1']}]);
  assert.strictEqual(c.document.querySelector('dialog.rule-copy-dialog'),null,'the dialog closes after copying');
  assert.match(c.document.querySelector('#notice').textContent,/공통 명세.*1개를 복사.*1개는 건너뛰었습니다/);

  // Personal rules can go to any other project; nothing chosen sends nothing.
  d=await openCopy('개별 규칙');
  assert.deepStrictEqual([...d.querySelectorAll('select[name="target_project_id"] option')].map(o=>o.textContent),['디자인 시안','공통 명세']);
  d.querySelector('.rule-copy-list input').checked=false;
  await submit(d);
  assert.strictEqual(sent().length,1);
  assert.match(c.notices.at(-1),/하나 이상 선택/);
});

test('search results mark documents that need a recheck',async t=>{
  const c=await open(t,'full');
  await show(c,'search');
  c.document.querySelector('#page form').dispatchEvent(new c.window.Event('submit',{bubbles:true,cancelable:true}));
  await c.settle();check(c,'search');
  const hits=[...c.document.querySelectorAll('#page .search-hit')];
  assert.strictEqual(hits.filter(n=>n.classList.contains('stale')).length,1,'only the stale hit is marked');
  assert.ok(hits[0].classList.contains('stale'),'the stale hit keeps its rank');
  assert.match(hits[0].querySelector('.pill.stale').title,/120일 동안 갱신되지 않았습니다 \(기준 90일\)/);
  assert.match(c.document.querySelector('#page [role="status"]').textContent,/재확인 필요 1건/);
  // The hit's modal repeats the warning as a sentence.
  press(c,hits[0]);await c.settle();check(c,'search › hit');
  assert.match(c.document.querySelector('dialog.search-dialog[open] .vector-warning').textContent,/재확인 필요 — 120일/);
});

test('the board search box keeps only cards holding every word',async t=>{
  const c=await open(t,'full');
  await showBoard(c);
  const ids=()=>[...c.document.querySelectorAll('.todo-card')].map(n=>n.dataset.id).sort();
  const before=ids();
  assert.ok(before.length>1,'the board starts with several cards');
  const box=c.document.querySelector('#page .todo-search');
  const type=async value=>{box.value=value;box.dispatchEvent(new c.window.Event('input',{bubbles:true}));await c.settle();};
  c.requests.length=0;
  await type('todo-2');
  assert.deepStrictEqual(ids(),['todo-2'],'only the matching card stays');
  assert.ok(!c.requests.some(r=>r.path==='/api/tools/list_todos'),'filtering reuses the cards already loaded');
  await type('todo-2 없는말');
  assert.deepStrictEqual(ids(),[],'every word must match');
  assert.match(c.document.querySelector('#page .todo-board').textContent,/조건에 맞는 할 일이 없습니다/);
  await type('');
  assert.deepStrictEqual(ids(),before,'clearing the box brings the board back');
  check(c,'todos › search');
});

test('an administrator can change the question score floor from 운영 현황',async t=>{
  const c=await open(t,'full');
  await show(c,'overview');
  const panel=c.document.querySelector('#page .search-settings-card');
  assert.ok(panel,'the search settings card is shown');
  assert.match(panel.textContent,/질의·이슈 결과 점수 하한/);
  assert.match(panel.textContent,/0\.55 · 관리자 설정/);
  const input=panel.querySelector('input[name="issue_score_floor"]');
  assert.strictEqual(input.value,'0.55');
  input.value='0.7';
  c.requests.length=0;
  panel.querySelector('form').dispatchEvent(new c.window.Event('submit',{bubbles:true,cancelable:true}));
  await c.settle();
  const sent=c.requests.filter(r=>r.path==='/api/admin/search-settings'&&r.body);
  assert.deepStrictEqual(sent.map(r=>r.body),[{issue_score_floor:0.7}]);
  check(c,'overview › search settings');
});

test('usage statistics show to-do flow, lead time and backlog per priority',async t=>{
  const c=await open(t,'full');
  await show(c,'usage');check(c,'usage');
  const box=c.document.querySelector('#page .usage-todos');
  assert.ok(box,'the to-do card is shown');
  const kpis=[...box.querySelectorAll('.usage-kpi')].map(n=>n.textContent);
  assert.match(kpis[0],/완료4기간 중 추가 6건/);
  assert.match(kpis[1],/평균 소요2.5일중앙값 2일/);
  const tables=box.querySelectorAll('table');
  assert.strictEqual(tables[0].querySelectorAll('tbody tr').length,2,'one row per week');
  const rows=[...tables[1].querySelectorAll('tbody tr')].map(r=>[...r.cells].map(x=>x.textContent));
  assert.deepStrictEqual(rows.map(r=>r[0]),['높음','보통','낮음']);
  assert.deepStrictEqual(rows[0].slice(-2),['2','12일']);

  // With nothing on the board the lead time is a dash and empty priorities show no age.
  const e=await open(t,'empty');
  await show(e,'usage');check(e,'usage empty');
  const empty=e.document.querySelector('#page .usage-todos');
  assert.match(empty.querySelectorAll('.usage-kpi')[1].textContent,/평균 소요—/);
  assert.deepStrictEqual([...empty.querySelectorAll('table')[1].querySelectorAll('tbody tr')].map(r=>r.cells[6].textContent),['—','—','—']);
});

test('owner transfer asks about the owner\'s work areas and hands them over when staying as viewer',async t=>{
  const c=await open(t,'full');
  const {PROJECT}=require('./web-fixtures.js');
  const submit=async(role,areas)=>{
    await c.call('members',PROJECT);
    await c.settle();
    const form=[...c.document.querySelectorAll('#page form')].find(f=>f.querySelector('select[name="work_areas"]'));
    assert.ok(form,'the transfer form offers the work area choice');
    assert.match(form.textContent,/조회자면 담당 영역은 자동으로 새 소유자에게/);
    form.querySelector('select[name="previous_owner_role"]').value=role;
    form.querySelector('select[name="work_areas"]').value=areas;
    form.querySelector('input[name="confirm_slug"]').value=PROJECT.slug;
    c.requests.length=0;
    form.dispatchEvent(new c.window.Event('submit',{bubbles:true,cancelable:true}));
    await c.settle();
    return c.requests.filter(r=>r.path==='/api/tools/transfer_project_owner').map(r=>r.body.work_areas);
  };
  assert.deepStrictEqual(await submit('editor','keep'),['keep']);
  assert.deepStrictEqual(await submit('editor','transfer'),['transfer']);
  assert.deepStrictEqual(await submit('viewer','keep'),['transfer'],'a viewer cannot keep work areas');
  check(c,'members › owner transfer');
});

test('wiki segments split at headings outside fenced code',async t=>{
  const c=await open(t,'empty');
  const md='도입 문단\n\n## 개요\n본문\n### 세부\n```\n# 코드 안 제목\n```\n## 다음\n끝\n';
  const plain=v=>JSON.parse(JSON.stringify(v));
  const segments=plain(c.call('wikiSegments',md));
  assert.deepStrictEqual(segments.map(s=>[s.level,s.title]),[[0,''],[2,'개요'],[3,'세부'],[2,'다음']]);
  assert.strictEqual(segments.map(s=>md.slice(s.start,s.end)).join(''),md,'segments cover the whole body');
  const range=c.call('wikiSectionRange',segments,1);
  assert.strictEqual(md.slice(range.start,range.end),'## 개요\n본문\n### 세부\n```\n# 코드 안 제목\n```\n','a section keeps its subsections');
  assert.deepStrictEqual(plain(c.call('wikiSegments','## 하나\n')).map(s=>s.title),['하나'],'no empty lead');
});

const {mockAPI:baseAPI}=require('./web-fixtures.js');
function wikiAPI(content){
  const base=baseAPI('full');
  const wikiDoc={id:'wiki-1',project_id:PROJECT.id,title:'로그인',kind:'wiki',content,tags:[],status:'active',source_url:null,area_id:'area-1',revision:3,created_by:'user-1',updated_by:'user-1',created_at:'2026-11-15T06:08:01Z',updated_at:'2026-11-15T06:08:01Z',links:{supersedes:[],superseded_by:[],implements:[],implemented_by:[],related:[],cites:[],cited_by:[]}};
  return req=>{
    if(req.path==='/api/tools/list_documents')return req.body.offset?[]:[{...wikiDoc,content:undefined},{...wikiDoc,id:'wiki-2',title:'용어',area_id:null,content:undefined}];
    if(req.path==='/api/tools/get_document'&&!req.body.revision)return wikiDoc;
    if(req.path==='/api/tools/get_document_history')return [];
    return base(req);
  };
}

test('the wiki index groups articles by work area',async t=>{
  const {openConsole}=require('./web-harness.js');
  const c=await openConsole(wikiAPI('본문'));
  t.after(()=>c.close());
  await show(c,'wiki');check(c,'wiki');
  const groups=[...c.document.querySelectorAll('#page .wiki-area')].map(g=>[g.querySelector('h3').textContent,[...g.querySelectorAll('.wiki-article-list li > button')].map(b=>b.textContent)]);
  assert.deepStrictEqual(groups,[['배포',['로그인']],['문서',[]],['영역 없음',['용어']]]);
  assert.match(c.document.querySelector('#page .wiki-area').textContent,/담당 김철수/);
  // Writing from an area preselects it.
  press(c,[...c.document.querySelectorAll('#page .wiki-area button')].find(b=>b.textContent==='이 영역에 글 쓰기'));
  await c.settle();
  assert.strictEqual(c.document.querySelector('#page select[name="area_id"]').value,'area-1');
  check(c,'wiki › write in area');
});

test('a wiki section is edited in place and saved as a partial edit',async t=>{
  const {openConsole}=require('./web-harness.js');
  const content='도입\n\n## 흐름\n로그인한다\n### 예외\n잠금\n## 기타\n끝\n';
  const c=await openConsole(wikiAPI(content));
  t.after(()=>c.close());
  await c.call('openPage','wiki',{document_id:'wiki-1'});
  await c.settle();check(c,'wiki article');
  assert.match(c.document.querySelector('#page').textContent,/배포 · active · 버전 3/);
  const edits=[...c.document.querySelectorAll('#page .wiki-section-edit')];
  assert.deepStrictEqual(edits.map(b=>b.getAttribute('aria-label')),["'도입부' 섹션 편집","'흐름' 섹션 편집","'예외' 섹션 편집","'기타' 섹션 편집"]);
  assert.deepStrictEqual([...c.document.querySelectorAll('#page .wiki-contents li')].map(n=>n.textContent),['흐름','예외','기타'],'the contents leave out the edit buttons');
  press(c,edits[1]);await c.settle();
  const form=c.document.querySelector('#page .wiki-section-form');
  const text=form.querySelector('textarea');
  assert.strictEqual(text.value,'## 흐름\n로그인한다\n### 예외\n잠금','the section brings its subsection');
  assert.strictEqual([...c.document.querySelectorAll('#page .wiki-section')].filter(n=>n.hidden).length,2,'the edited blocks are hidden');
  text.value='## 흐름\nMFA로 로그인한다';
  c.requests.length=0;
  form.dispatchEvent(new c.window.Event('submit',{bubbles:true,cancelable:true}));
  await c.settle();check(c,'wiki › section save');
  const sent=c.requests.filter(r=>r.path==='/api/tools/update_document').map(r=>r.body);
  assert.deepStrictEqual(sent,[{project_id:PROJECT.id,document_id:'wiki-1',expected_revision:3,reason:"섹션 '흐름' 수정",
    edits:[{old_str:'## 흐름\n로그인한다\n### 예외\n잠금\n',new_str:'## 흐름\nMFA로 로그인한다\n'}]}]);
});

test('a wiki section edit reports a revision conflict and offers a reload',async t=>{
  const {openConsole}=require('./web-harness.js');
  const api=wikiAPI('## 하나\n가\n');
  const c=await openConsole(req=>{
    if(req.path==='/api/tools/update_document')throw Object.assign(Error('REVISION_CONFLICT: Current revision is 4.'),{status:409,code:'REVISION_CONFLICT'});
    return api(req);
  });
  t.after(()=>c.close());
  await c.call('openPage','wiki',{document_id:'wiki-1'});
  await c.settle();
  press(c,c.document.querySelector('#page .wiki-section-edit'));await c.settle();
  const form=c.document.querySelector('#page .wiki-section-form');
  form.querySelector('textarea').value='## 하나\n나';
  form.dispatchEvent(new c.window.Event('submit',{bubbles:true,cancelable:true}));
  await c.settle();
  assert.match(c.notices.join(' '),/다른 사람이 먼저 이 글을 고쳤습니다/);
  assert.ok(form.isConnected&&form.querySelector('.wiki-reload'),'the editor stays open with a reload button');
});

test('the to-do page reloads when the live stream reports a change',async t=>{
  const c=await open(t,'full');
  // jsdom has no EventSource; a fake one lets the test send server events.
  const streams=[];
  c.window.EventSource=class{
    static CLOSED=2;
    constructor(url){this.url=url;this.readyState=1;this.listeners={};this.closed=false;streams.push(this);}
    addEventListener(name,fn){(this.listeners[name]||=[]).push(fn);}
    emit(name){for(const fn of this.listeners[name]||[])fn({data:'{}'});}
    close(){this.closed=true;this.readyState=2;}
  };
  const wait=ms=>new Promise(r=>setTimeout(r,ms));
  const loads=()=>c.requests.filter(r=>r.path==='/api/tools/list_todos').length;
  await show(c,'todos');
  assert.strictEqual(streams.length,1,'one stream for the board');
  assert.strictEqual(streams[0].url,`/api/projects/${PROJECT.id}/todos/events`);
  const live=c.document.querySelector('#page .todo-live');
  streams[0].emit('ready');
  assert.strictEqual(live.dataset.state,'live');assert.strictEqual(live.hidden,false);
  let before=loads();
  await wait(400);await c.settle();
  assert.strictEqual(loads(),before,'the first ready does not reload a board just loaded');
  // Several notices in a row make one reload.
  streams[0].emit('change');streams[0].emit('change');streams[0].emit('change');
  await wait(400);await c.settle();
  assert.strictEqual(loads(),before+1,'one reload for a burst of changes');
  // A reconnection reloads what was missed.
  before=loads();
  streams[0].emit('ready');
  await wait(400);await c.settle();
  assert.strictEqual(loads(),before+1,'ready after a drop reloads');
  check(c,'todos › live');
  // denied stops listening.
  streams[0].emit('denied');
  assert.ok(streams[0].closed,'denied closes the stream');
  assert.strictEqual(live.dataset.state,'off');
  // Leaving the page closes the stream of the next board.
  await show(c,'todosDone');
  assert.strictEqual(streams.length,2,'the completed page listens too');
  await show(c,'search');
  await wait(2200);
  assert.ok(streams[1].closed,'leaving the page closes its stream');
});

test('the completed page lists to-dos like the board list, grouped by month',async t=>{
  const c=await open(t,'full');
  await show(c,'todosDone');
  assert.strictEqual(c.document.querySelector('#page table'),null,'no table any more');
  const groups=[...c.document.querySelectorAll('#page .todo-list-group')];
  assert.strictEqual(groups.length,1,'every fixture was completed in the same month');
  assert.match(groups[0].querySelector('.todo-list-label').textContent,/^\d{4}년 \d{1,2}월$/);
  assert.strictEqual(groups[0].querySelector('.todo-count').textContent,'4');
  const row=c.document.querySelector('#page .todo-list-row[data-id="todo-8"]');
  for(const part of ['.todo-pri-icon','.todo-st-completed','.todo-list-title','.todo-list-chips','.todo-avatar','.todo-list-date'])assert.ok(row.querySelector(part),part);
  assert.ok(row.querySelector('.todo-list-text').classList.contains('todo-done-mismatch'),'unmerged PR marks the title');
  assert.strictEqual(row.draggable,false,'completed rows do not drag');
  // A revert button acts alone; the row itself opens the dialog.
  row.querySelector('.todo-done-actions button').click();await c.settle();
  assert.strictEqual(c.document.querySelector('dialog[open]'),null,'the button does not open the dialog');
  c.document.querySelector('#page .todo-list-row[data-id="todo-3"] .todo-list-title').click();await c.settle();
  assert.ok(c.document.querySelector('dialog[open]'),'the row opens the dialog');
  c.document.querySelector('dialog[open]').close();
  // Folding the month hides its rows.
  groups[0].querySelector('.todo-list-toggle').click();await c.settle();
  assert.strictEqual(c.document.querySelectorAll('#page .todo-list-row').length,0);
  assert.strictEqual(c.document.querySelector('#page .todo-list-toggle').getAttribute('aria-expanded'),'false');
  check(c,'todosDone › list');
});

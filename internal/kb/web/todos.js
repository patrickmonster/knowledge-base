'use strict';

// 할 일 보드: project to-dos in status columns × priority rows. Cards drag
// between cells (move_todo) with the mouse or, after a long press, a finger,
// and open an edit dialog (save_todo/delete_todo). Completed to-dos are not
// on the board; they have their own page (todosDonePage).
const todoStatuses=[['not_started','시작 전'],['in_progress','진행 중'],['in_review','검토대기'],['pending_release','반영 대기'],['completed','완료'],['idea','아이디어']];
const todoBoardStatuses=todoStatuses.filter(([s])=>s!=='completed');
// Only work under way can be ticked off from its card.
const todoCheckable=new Set(['in_progress','in_review','pending_release']);
// 반영 대기 cards wait for their work branch to be merged or deployed; moving
// one there asks for the branch (left empty, the server takes the branch of
// the latest linked AI task).
function askTodoBranch(t){
  const v=prompt(`“${t.title}”의 작업 브랜치를 입력하세요. 비워 두면 연결된 AI 작업의 브랜치를 씁니다.`,t.branch||'');
  return v==null?null:v.trim();
}
// 폐기: close a to-do as out of scope or no longer needed (move_todo
// resolution dropped). It counts as finished but is not flagged for unmerged
// pull requests. Returns false when the person cancels.
async function dropTodo(project,t){
  const note=prompt(`“${t.title}”을(를) 폐기(범위 제외·불필요)로 닫습니다. 사유를 입력하세요 (선택, 500자 이하).`,t.resolution_note||'');
  if(note==null)return false;
  await tool('move_todo',{project_id:project.id,todo_id:t.id,status:'completed',priority:t.priority,resolution:'dropped',resolution_note:note.trim().slice(0,500)});
  notify(`“${t.title}”을(를) 폐기로 닫았습니다. “완료된 할 일”에서 볼 수 있습니다.`);
  return true;
}
const todoPriorities=[['high','높음'],['medium','보통'],['low','낮음']];
const todoStatusLabel=Object.fromEntries(todoStatuses), todoPriorityLabel=Object.fromEntries(todoPriorities);
// Live filter over the cards already loaded: every word must appear in the
// title, body or category, like list_todos' query on the server.
const todoWords=value=>value.trim().toLowerCase().split(/\s+/).filter(Boolean);
const todoMatches=(t,words)=>{const text=`${t.title} ${t.body||''} ${t.category||''}`.toLowerCase();return words.every(w=>text.includes(w));};
function todoSearchBox(onInput){
  const box=el('input','',undefined);box.type='search';box.className='todo-search';
  box.placeholder='제목·본문 검색';box.setAttribute('aria-label','할 일 검색');box.maxLength=200;
  box.addEventListener('input',onInput);
  return box;
}
const todoCollapseKey='kb.todo.collapsed';

function todoCollapsed(){try{return new Set(JSON.parse(localStorage.getItem(todoCollapseKey)||'[]'));}catch{return new Set();}}
function saveTodoCollapsed(set){try{localStorage.setItem(todoCollapseKey,JSON.stringify([...set]));}catch{}}

// Hidden columns (statuses) and rows (priorities), kept per browser like the
// collapsed rows. Only the display changes; the to-dos themselves stay put.
const todoHiddenKeys={status:'kb.todo.hidden.status',priority:'kb.todo.hidden.priority'};
function todoHidden(kind,known){
  try{const v=JSON.parse(localStorage.getItem(todoHiddenKeys[kind])||'[]');return new Set(Array.isArray(v)?v.filter(x=>known.includes(x)):[]);}catch{return new Set();}
}
function saveTodoHidden(kind,set){try{localStorage.setItem(todoHiddenKeys[kind],JSON.stringify([...set]));}catch{}}

// 목록 / 보드: the same to-dos as one list grouped by status (work under way
// first, completed last and folded) or as the status × priority board. The
// choice and the folded groups are kept per browser.
const todoViewKey='kb.todo.view',todoListCollapseKey='kb.todo.list.collapsed';
const todoListStatuses=['in_progress','in_review','pending_release','not_started','idea','completed'].map(s=>[s,todoStatusLabel[s]]);
const todoListDoneLimit=50;
function todoView(){try{return localStorage.getItem(todoViewKey)==='board'?'board':'list';}catch{return 'list';}}
function saveTodoView(v){try{localStorage.setItem(todoViewKey,v);}catch{}}
function todoListCollapsed(){
  try{const v=localStorage.getItem(todoListCollapseKey);const a=v==null?['completed']:JSON.parse(v);return new Set(Array.isArray(a)?a:[]);}catch{return new Set(['completed']);}
}
function saveTodoListCollapsed(set){try{localStorage.setItem(todoListCollapseKey,JSON.stringify([...set]));}catch{}}
// Parents whose sub-items are folded in the list view (to-do IDs).
const todoSubCollapseKey='kb.todo.list.subcollapsed';
function todoSubCollapsed(){try{return new Set(JSON.parse(localStorage.getItem(todoSubCollapseKey)||'[]'));}catch{return new Set();}}
function saveTodoSubCollapsed(set){try{localStorage.setItem(todoSubCollapseKey,JSON.stringify([...set].slice(-500)));}catch{}}
// todoNest orders one list group as a tree: each sub-item whose parent is in
// the same group follows its parent (in the group's order) and is marked
// nested; a sub-item whose parent is elsewhere stays a top-level row.
function todoNest(rows){
  const here=new Set(rows.map(t=>t.id)),kids=new Map(),out=[];
  for(const t of rows)if(t.parent_id&&here.has(t.parent_id)){
    if(!kids.has(t.parent_id))kids.set(t.parent_id,[]);
    kids.get(t.parent_id).push(t);
  }
  for(const t of rows){
    if(t.parent_id&&here.has(t.parent_id))continue;
    const sub=kids.get(t.id)||[];
    out.push({t,nested:false,kids:sub});
    sub.forEach((k,i)=>out.push({t:k,nested:true,kids:[],parent:t.id,more:i<sub.length-1}));
  }
  return out;
}
function todoStatusIcon(s){const i=el('span',undefined,'todo-st-icon todo-st-'+s);i.setAttribute('aria-hidden','true');return i;}
function todoPriorityIcon(p){
  const i=el('span',undefined,'todo-pri-icon todo-pri-'+p);i.title='우선순위 '+(todoPriorityLabel[p]||p);
  i.setAttribute('role','img');i.setAttribute('aria-label',i.title);
  for(let n=0;n<3;n++)i.append(el('span'));
  return i;
}
// 완료된 할 일 groups: "YYYY-MM" of a timestamp in local time ('' when unknown).
function todoMonthKey(v){
  const d=v?new Date(v):null;
  return d&&!isNaN(d)?`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`:'';
}
function todoMonthLabel(key){
  if(!key)return '완료일 없음';
  const [y,m]=key.split('-');
  return `${y}년 ${Number(m)}월`;
}
function todoShortDate(v){
  if(!v)return '';
  const d=new Date(/^\d{4}-\d{2}-\d{2}$/.test(v)?v+'T00:00:00':v);
  return isNaN(d)?'':`${d.getMonth()+1}월 ${d.getDate()}일`;
}

// 실시간: the page listens to GET /api/projects/{id}/todos/events (Server-Sent
// Events). The server sends a bare 'change' notice whenever anything the
// board shows changes — from this or another browser, an MCP key, a GitHub
// webhook — and the page reloads with list_todos. Reloads wait while a card
// is being dragged or the tab is hidden, and several notices in a row make
// one reload. 'ready' arrives on every (re)connection; after a drop it
// reloads what was missed. 'denied' (signed out, removed from the project)
// stops listening. The stream closes when the page leaves the screen.
function todoLive(project,root,reload,badge,busy=()=>false){
  if(typeof EventSource!=='function'){badge.hidden=true;return;}
  let source=null,timer=0,pending=false,stopped=false,connected=false;
  const show=(state,text,title)=>{badge.hidden=false;badge.dataset.state=state;badge.textContent=text;badge.title=title;};
  function run(){
    timer=0;
    if(stopped)return;
    if(document.hidden){pending=true;return;}
    if(busy()){timer=setTimeout(run,1000);return;}
    pending=false;
    Promise.resolve().then(reload).catch(()=>{});
  }
  const schedule=()=>{if(!timer&&!stopped)timer=setTimeout(run,250);};
  const visible=()=>{if(!root.isConnected){stop();return;}if(!document.hidden&&pending)schedule();};
  function connect(){
    if(stopped)return;
    source=new EventSource(`/api/projects/${encodeURIComponent(project.id)}/todos/events`);
    source.addEventListener('ready',()=>{
      show('live','실시간','다른 사람이나 AI가 바꾼 할 일이 바로 반영됩니다.');
      if(connected)schedule();
      connected=true;
    });
    source.addEventListener('change',schedule);
    source.addEventListener('denied',()=>{show('off','실시간 꺼짐','이 프로젝트의 실시간 갱신 권한이 없습니다. 페이지를 새로 고쳐 주세요.');stop();});
    source.onerror=()=>{
      if(stopped)return;
      if(source.readyState===EventSource.CLOSED){
        // Refused (e.g. too many tabs) or the server is down: try again later.
        source=null;show('off','실시간 끊김','실시간 연결이 끊겼습니다. 잠시 뒤 다시 연결합니다.');
        setTimeout(connect,15000);
      }else show('wait','다시 연결 중…','실시간 연결이 끊겨 다시 연결하는 중입니다.');
    };
  }
  const watch=setInterval(()=>{if(!root.isConnected)stop();},2000);
  function stop(){
    stopped=true;clearInterval(watch);clearTimeout(timer);
    document.removeEventListener('visibilitychange',visible);
    if(source){source.close();source=null;}
  }
  document.addEventListener('visibilitychange',visible);
  connect();
}

// One row of the to-do list (목록 보기), shared by the board's list and the
// completed page: priority and status icons, (parent ›) title, chips,
// assignee initial and date. open runs on click or Enter; stale is the
// list_stale_todos entry, if any.
// nested puts the row under its parent (tree line, no "parent ›" prefix;
// more when another sub-item follows);
// kids is the number of sub-items shown under it, with expanded and
// onToggle for their fold button; searching turns that button off (every
// matching sub-item is shown while a search is typed).
function todoListRow(t,{open,stale,nested,more,kids=0,expanded=true,onToggle,searching}={}){
  const r=el('li',undefined,'todo-list-row'+(t.resolution==='dropped'?' dropped':'')+(nested?' todo-list-sub':'')+(more?' todo-sub-more':''));r.tabIndex=0;r.dataset.id=t.id;
  r.setAttribute('aria-label',`${t.title}, ${todoStatusLabel[t.status]}${t.resolution==='dropped'?' (폐기)':''}, 우선순위 ${todoPriorityLabel[t.priority]||t.priority}`);
  const title=el('span',undefined,'todo-list-title');
  if(t.parent_id&&!nested)title.append(el('span',(t.parent_title||'상위 할 일')+' ›','todo-list-parent'));
  title.append(el('span',t.title,'todo-list-text'));
  const chips=el('span',undefined,'todo-list-chips');
  if(t.category)chips.append(el('span',t.category,'todo-category'));
  if(stale){const b=el('span',`${stale.idle_days}일 정체`,'todo-stale');b.title=`${stale.idle_days}일 동안 변경이 없었습니다.`;chips.append(b);}
  if(t.resolution==='dropped'){const b=el('span','폐기','todo-resolution-dropped');b.title=t.resolution_note?'폐기 사유: '+t.resolution_note:'폐기(범위 제외·불필요)';chips.append(b);}
  if(t.progress!=null&&t.status!=='completed')chips.append(el('span',t.progress+'%','todo-link-pill'));
  for(const pills of [todoLinkPills(t),todoRelationPills(t)])if(pills)chips.append(...pills.children);
  const who=el('span',t.assignee_name?[...t.assignee_name.trim()][0]||'?':'','todo-avatar'+(t.assignee_name?'':' none'));
  who.title=t.assignee_name?'담당 '+t.assignee_name:'담당자 없음';
  const date=el('span','','todo-list-date');
  if(t.due_date&&t.status!=='completed'){
    date.textContent='마감 '+todoShortDate(t.due_date);date.title='마감일 '+t.due_date;
    if(t.due_date<todayISO())date.classList.add('overdue');
  }else{
    const at=t.status==='completed'?(t.completed_at||t.updated_at):t.updated_at;
    date.textContent=todoShortDate(at);date.title=(t.status==='completed'?'완료 ':'수정 ')+(at||'');
  }
  r.dataset.priority=t.priority;
  const lead=[];
  if(nested){const line=el('span',undefined,'todo-tree');line.setAttribute('aria-hidden','true');lead.push(line);}
  else if(kids&&onToggle){
    const fold=el('button',expanded?'▾':'▸','todo-sub-toggle');fold.type='button';
    fold.setAttribute('aria-expanded',String(expanded));
    fold.title=searching?`검색 중에는 일치한 하위 항목 ${kids}개를 모두 보여 줍니다`:`하위 항목 ${kids}개 ${expanded?'접기':'펼치기'}`;fold.setAttribute('aria-label',fold.title);
    fold.disabled=!!searching;
    fold.addEventListener('click',e=>{e.stopPropagation();onToggle();});
    fold.addEventListener('keydown',e=>e.stopPropagation());
    fold.addEventListener('mousedown',e=>e.stopPropagation());
    lead.push(fold);
  }else if(onToggle)lead.push(el('span',undefined,'todo-sub-spacer'));
  r.append(...lead,todoPriorityIcon(t.priority),todoStatusIcon(t.status),title,chips,who,date);
  if(open){
    r.addEventListener('click',open);
    r.addEventListener('keydown',e=>{if(e.key==='Enter'&&e.target===r){e.preventDefault();open();}});
  }
  return r;
}

async function todosPage(){
  const root=el('div',undefined,'todo-page');
  const project=projectList.find(p=>p.id===currentProjectID);
  if(!project){const c=card('할 일 보드');c.append(el('p','먼저 프로젝트에 참여하고 사이드바에서 현재 프로젝트를 선택해 주세요.','empty'));root.append(c);return root;}
  const canWrite=['owner','admin','editor'].includes(project.role);
  const bar=el('div',undefined,'todo-toolbar');
  const filters=el('div',undefined,'todo-filters');
  const category=el('select');category.setAttribute('aria-label','분류');
  const mineLabel=el('label',undefined,'inline-check'),mine=el('input');mine.type='checkbox';
  mineLabel.append(mine,document.createTextNode('내게 배정된 것만'));
  // Waiting cards with no activity for a while (list_stale_todos) get a badge
  // and can be shown alone to tidy the board.
  const staleLabel=el('label',undefined,'inline-check todo-stale-filter'),staleOnly=el('input'),staleText=el('span','오래 묵은 것만');staleOnly.type='checkbox';
  staleLabel.append(staleOnly,staleText);staleLabel.hidden=true;
  const summary=el('span','','small muted');summary.setAttribute('role','status');
  const hideWrap=el('div',undefined,'todo-hide'),hideBtn=el('button',undefined,'secondary todo-hide-btn'),hideMenu=el('div',undefined,'todo-hide-menu');
  hideBtn.type='button';hideBtn.setAttribute('aria-haspopup','true');hideBtn.setAttribute('aria-expanded','false');
  hideMenu.hidden=true;hideMenu.setAttribute('role','group');hideMenu.setAttribute('aria-label','열·행 숨기기');
  hideWrap.append(hideBtn,hideMenu);
  const search=todoSearchBox(()=>draw());
  let view=todoView();
  const viewSwitch=el('div',undefined,'todo-view-switch');viewSwitch.setAttribute('role','group');viewSwitch.setAttribute('aria-label','보기 방식');
  for(const [v,label] of [['list','목록'],['board','보드']]){
    const b=el('button',label);b.type='button';b.dataset.view=v;
    b.addEventListener('click',()=>{if(view===v)return;view=v;saveTodoView(v);draw();});
    viewSwitch.append(b);
  }
  const live=el('span','','todo-live');live.hidden=true;live.setAttribute('role','status');
  filters.append(viewSwitch,category,search,mineLabel,staleLabel,hideWrap,summary,live);
  bar.append(filters);
  const barActions=el('div',undefined,'todo-bar-actions');
  const doneLink=btn('완료된 할 일',()=>render('todosDone'),'secondary todo-done-link');
  barActions.append(doneLink);
  if(canWrite)barActions.append(btn('+ 새 할 일',()=>todoDialog(root,project,ctx,{status:'not_started',priority:'medium'}),'primary'));
  bar.append(barActions);
  const board=el('div',undefined,'todo-board');
  const issuePanel=el('section',undefined,'todo-issues');
  root.append(bar,board,issuePanel);
  // complete: ctx.todos holds every to-do, so the dialog can pick relations.
  const ctx={todos:[],members:[],stale:new Map(),staleDays:14,reload:refresh,complete:true};
  let generation=0;
  const collapsed=todoCollapsed(),listCollapsed=todoListCollapsed(),subCollapsed=todoSubCollapsed();
  const hidden={status:todoHidden('status',todoBoardStatuses.map(x=>x[0])),priority:todoHidden('priority',todoPriorities.map(x=>x[0]))};
  const hiddenCount=()=>hidden.status.size+hidden.priority.size;
  const shownStatuses=()=>todoBoardStatuses.filter(([s])=>!hidden.status.has(s));
  const shownPriorities=()=>todoPriorities.filter(([p])=>!hidden.priority.has(p));
  function setHidden(kind,value,off){
    off?hidden[kind].add(value):hidden[kind].delete(value);
    saveTodoHidden(kind,hidden[kind]);draw();
  }
  function drawHideMenu(){
    const n=hiddenCount();
    hideBtn.textContent=n?`숨김 ${n}`:'숨기기';
    hideBtn.classList.toggle('active',n>0);
    hideBtn.setAttribute('aria-label',n?`숨긴 열·행 ${n}개, 설정 열기`:'열·행 숨기기');
    const parts=[];
    for(const [kind,title,list,shown] of [['status','상태 열',todoBoardStatuses,shownStatuses()],['priority','우선순위 행',todoPriorities,shownPriorities()]]){
      const group=el('fieldset',undefined,'todo-hide-group');group.append(el('legend',title));
      for(const [v,label] of list){
        const row=el('label',undefined,'inline-check'),box=el('input');box.type='checkbox';box.checked=!hidden[kind].has(v);
        // At least one column and one row stay visible so the board is never blank.
        box.disabled=box.checked&&shown.length<=1;
        box.addEventListener('change',()=>setHidden(kind,v,!box.checked));
        row.append(box,el('span',label,kind==='status'?'todo-status todo-s-'+v:'todo-priority todo-p-'+v));
        group.append(row);
      }
      parts.push(group);
    }
    const all=btn('모두 보이기',()=>{hidden.status.clear();hidden.priority.clear();saveTodoHidden('status',hidden.status);saveTodoHidden('priority',hidden.priority);draw();},'secondary');
    all.disabled=!n;
    parts.push(all);
    hideMenu.replaceChildren(...parts);
  }
  function toggleHideMenu(open){
    hideMenu.hidden=!open;hideBtn.setAttribute('aria-expanded',String(open));
  }
  hideBtn.addEventListener('click',()=>toggleHideMenu(hideMenu.hidden));
  document.addEventListener('click',function away(e){
    if(!root.isConnected){document.removeEventListener('click',away);return;}
    if(!hideMenu.hidden&&!hideWrap.contains(e.target))toggleHideMenu(false);
  });
  hideWrap.addEventListener('keydown',e=>{if(e.key==='Escape'&&!hideMenu.hidden){toggleHideMenu(false);hideBtn.focus();}});

  async function refresh(){
    const ticket=++generation;
    const [todos,members,stale]=await Promise.all([
      tool('list_todos',{project_id:project.id}),
      ctx.members.length?ctx.members:tool('list_project_members',{project_id:project.id}).catch(()=>[]),
      tool('list_stale_todos',{project_id:project.id}).catch(()=>null),
    ]);
    if(ticket!==generation)return;
    ctx.todos=todos;ctx.members=members;
    ctx.stale=new Map((stale?.todos||[]).map(x=>[x.id,x]));
    if(stale?.older_than_days)ctx.staleDays=stale.older_than_days;
    staleLabel.hidden=!ctx.stale.size&&!staleOnly.checked;
    staleText.textContent=`${ctx.staleDays}일 넘게 멈춘 것만 (${stale?.total??ctx.stale.size})`;
    drawIssuePanel(project,issuePanel,todos);
    const done=todos.filter(t=>t.status==='completed').length;
    const mismatched=todos.filter(t=>todoUnmergedPRs(t).length).length;
    doneLink.textContent=`완료된 할 일 ${done}건`+(mismatched?` · ⚠ 미병합 PR ${mismatched}`:'');
    doneLink.classList.toggle('todo-done-mismatch',mismatched>0);
    doneLink.title=mismatched?`완료로 표시됐지만 병합되지 않은 PR이 연결된 할 일 ${mismatched}건`:'';
    const cats=[...new Set(todos.map(t=>t.category).filter(Boolean))].sort((a,b)=>a.localeCompare(b));
    const chosen=category.value;
    category.replaceChildren(new Option('모든 분류',''),...cats.map(c=>new Option(c,c)));
    category.value=cats.includes(chosen)?chosen:'';
    draw();
  }
  function visible(){
    const words=todoWords(search.value);
    return ctx.todos.filter(t=>t.status!=='completed'&&(!category.value||t.category===category.value)&&(!mine.checked||t.assignee_id===me.id)&&(!staleOnly.checked||ctx.stale.has(t.id))&&todoMatches(t,words));
  }
  function draw(){
    if(touchDrag)endTouchDrag(false);
    const items=visible();
    const statuses=shownStatuses(),priorities=shownPriorities();
    const onBoard=items.filter(t=>!hidden.status.has(t.status)&&!hidden.priority.has(t.priority)).length;
    summary.textContent=`${onBoard}건`+(onBoard<items.length?` · 숨김 ${items.length-onBoard}건`:'')+(ctx.todos.length>=500?' · 최대 500건까지 표시':'');
    drawHideMenu();
    for(const b of viewSwitch.children){const on=b.dataset.view===view;b.classList.toggle('active',on);b.setAttribute('aria-pressed',String(on));}
    board.classList.toggle('todo-board-list',view==='list');
    if(view==='list'){drawList(items,onBoard);return;}
    const searching=todoWords(search.value).length>0;
    const inner=el('div',undefined,'todo-board-inner');
    inner.style.setProperty('--todo-cols',String(statuses.length));
    const head=el('div',undefined,'todo-row todo-columns');
    head.append(el('div'));
    for(const [s,label] of statuses){
      const h=el('div',undefined,'todo-col-head');
      h.append(el('span',label,'todo-status todo-s-'+s),el('span',String(items.filter(t=>t.status===s).length),'todo-count'));
      head.append(h);
    }
    inner.append(head);
    for(const [pr,plabel] of priorities){
      const lane=el('section',undefined,'todo-lane'),inLane=items.filter(t=>t.priority===pr);
      const toggle=el('button',undefined,'todo-lane-toggle');toggle.type='button';
      const open=!collapsed.has(pr);toggle.setAttribute('aria-expanded',String(open));
      toggle.append(el('span',open?'▾':'▸','todo-caret'),el('span',plabel,'todo-priority todo-p-'+pr),el('span',String(inLane.length),'todo-count'));
      toggle.addEventListener('click',()=>{collapsed.has(pr)?collapsed.delete(pr):collapsed.add(pr);saveTodoCollapsed(collapsed);draw();});
      lane.append(toggle);
      if(open){
        const row=el('div',undefined,'todo-row');
        row.append(el('div'));
        for(const [s,slabel] of statuses){
          const cell=el('div',undefined,'todo-cell todo-c-'+s);
          cell.dataset.status=s;cell.dataset.priority=pr;
          cell.setAttribute('aria-label',`${plabel} · ${slabel}`);
          // Sub-items in the same cell follow their parent card, as in the
          // list; folds are shared with the list and ignored while searching.
          for(const n of todoNest(inLane.filter(t=>t.status===s))){
            if(n.nested&&!searching&&subCollapsed.has(n.parent))continue;
            cell.append(todoCard(n.t,{...n,searching}));
          }
          if(canWrite){
            const add=el('button','+ 새로 만들기','todo-add');add.type='button';
            add.addEventListener('click',()=>todoDialog(root,project,ctx,{status:s,priority:pr}));
            cell.append(add);
            dropZone(cell);
          }
          row.append(cell);
        }
        lane.append(row);
      }
      inner.append(lane);
    }
    board.replaceChildren(inner);
    if(items.length&&!onBoard)board.append(el('p','조건에 맞는 할 일이 모두 숨겨진 열·행에 있습니다. 숨김 설정에서 보이게 할 수 있습니다.','empty'));
    if(!items.length&&ctx.todos.length)board.append(el('p','조건에 맞는 할 일이 없습니다.','empty'));
    if(!ctx.todos.length)board.append(el('p',canWrite?'아직 할 일이 없습니다. 칸의 “새로 만들기”나 오른쪽 위 버튼으로 추가하세요.':'아직 할 일이 없습니다.','empty'));
  }
  function drawList(items,onBoard){
    const words=todoWords(search.value),rank={high:0,medium:1,low:2};
    // Completed to-dos are not on the board but close the list, newest first.
    const done=staleOnly.checked?[]:ctx.todos.filter(t=>t.status==='completed'&&(!category.value||t.category===category.value)&&(!mine.checked||t.assignee_id===me.id)&&todoMatches(t,words))
      .sort((a,b)=>(b.completed_at||b.updated_at||'').localeCompare(a.completed_at||a.updated_at||''));
    const list=el('div',undefined,'todo-list');
    for(const [s,label] of todoListStatuses){
      if(s!=='completed'&&hidden.status.has(s))continue;
      // Within a group: priority first, then the board order list_todos returns.
      const rows=s==='completed'?done:items.filter(t=>t.status===s&&!hidden.priority.has(t.priority)).sort((a,b)=>rank[a.priority]-rank[b.priority]);
      // Empty groups stay in the page, hidden, so a dragged row can still
      // land on them (CSS shows them while a drag is under way).
      const droppable=canWrite&&s!=='completed';
      if(!rows.length&&!droppable)continue;
      const group=el('section',undefined,'todo-list-group'+(rows.length?'':' empty'));
      if(droppable)group.dataset.status=s;
      const head=el('div',undefined,'todo-list-head');
      const toggle=el('button',undefined,'todo-list-toggle');toggle.type='button';
      const open=!listCollapsed.has(s);toggle.setAttribute('aria-expanded',String(open));
      toggle.append(el('span',open?'▾':'▸','todo-caret'),todoStatusIcon(s),el('span',label,'todo-list-label'),el('span',String(rows.length),'todo-count'));
      toggle.addEventListener('click',()=>{listCollapsed.has(s)?listCollapsed.delete(s):listCollapsed.add(s);saveTodoListCollapsed(listCollapsed);draw();});
      head.append(toggle);
      if(canWrite&&s!=='completed'){
        const add=el('button','+','todo-list-add');add.type='button';add.title=`${label}에 새 할 일`;add.setAttribute('aria-label',add.title);
        add.addEventListener('click',()=>todoDialog(root,project,ctx,{status:s,priority:'medium'}));
        head.append(add);
      }
      group.append(head);
      if(open){
        const ul=el('ul',undefined,'todo-list-rows');
        const shown=s==='completed'?rows.slice(0,todoListDoneLimit):rows;
        // A search shows every matching sub-item; the saved folds come back
        // when it is cleared.
        const searching=words.length>0;
        for(const n of todoNest(shown)){
          if(n.nested&&!searching&&subCollapsed.has(n.parent))continue;
          ul.append(todoRow(n.t,{...n,searching}));
        }
        group.append(ul);
        if(shown.length<rows.length){
          const more=el('p',undefined,'todo-list-more small muted');
          more.append(document.createTextNode(`최근 ${shown.length}건만 표시합니다. `),btn('완료된 할 일 전체 보기',()=>render('todosDone'),'secondary small'));
          group.append(more);
        }
      }
      // Dropping a row on a group changes its status and keeps its priority.
      // Completed is not a target: work is ticked off in the dialog or on the board.
      if(droppable)dropZone(group);
      list.append(group);
    }
    board.replaceChildren(list);
    if(items.length&&!onBoard)board.append(el('p','조건에 맞는 진행 중인 할 일이 모두 숨겨진 상태·우선순위에 있습니다. 숨김 설정에서 보이게 할 수 있습니다.','empty'));
    if(!items.length&&!done.length&&ctx.todos.length)board.append(el('p','조건에 맞는 할 일이 없습니다.','empty'));
    if(!ctx.todos.length)board.append(el('p',canWrite?'아직 할 일이 없습니다. 오른쪽 위 “새 할 일” 버튼으로 추가하세요.':'아직 할 일이 없습니다.','empty'));
  }
  function todoRow(t,n={}){
    const kids=(n.kids||[]).length,expanded=n.searching||!subCollapsed.has(t.id);
    const r=todoListRow(t,{open:()=>todoDialog(root,project,ctx,t),stale:ctx.stale.get(t.id),nested:n.nested,more:n.more,kids,expanded,searching:n.searching,
      onToggle:()=>{expanded?subCollapsed.add(t.id):subCollapsed.delete(t.id);saveTodoSubCollapsed(subCollapsed);draw();}});
    if(canWrite&&t.status!=='completed')draggable(r,t);
    return r;
  }
  // n is the cell's todoNest entry: a nested card sits indented under its
  // parent (no "↳ parent" line), a parent card gets the sub-item fold button.
  function todoCard(t,n={}){
    const c=el('article',undefined,'todo-card'+(n.nested?' todo-card-sub':'')+(n.more?' todo-sub-more':''));c.tabIndex=0;c.dataset.id=t.id;
    c.setAttribute('aria-label',`${t.title}, ${todoStatusLabel[t.status]}`);
    const kids=(n.kids||[]).length;
    if(kids){
      const expanded=n.searching||!subCollapsed.has(t.id);
      const fold=el('button',`${expanded?'▾':'▸'} 하위 ${kids}`,'todo-card-fold');fold.type='button';
      fold.setAttribute('aria-expanded',String(expanded));
      fold.title=n.searching?`검색 중에는 일치한 하위 항목 ${kids}개를 모두 보여 줍니다`:`하위 항목 ${kids}개 ${expanded?'접기':'펼치기'}`;fold.setAttribute('aria-label',fold.title);
      fold.disabled=!!n.searching;
      fold.addEventListener('click',e=>{e.stopPropagation();expanded?subCollapsed.add(t.id):subCollapsed.delete(t.id);saveTodoSubCollapsed(subCollapsed);draw();});
      fold.addEventListener('keydown',e=>e.stopPropagation());
      c.append(fold);
    }
    if(t.parent_id&&!n.nested)c.append(el('p','↳ '+(t.parent_title||'상위 할 일'),'todo-parent'));
    c.append(el('h3',t.title));
    const tags=el('div',undefined,'todo-tags');
    tags.append(el('span',todoStatusLabel[t.status],'todo-status todo-s-'+t.status));
    if(t.category)tags.append(el('span',t.category,'todo-category'));
    const idle=ctx.stale.get(t.id);
    if(idle){const b=el('span',`${idle.idle_days}일 정체`,'todo-stale');b.title=`${idle.idle_days}일 동안 수정·이동·연결 작업·질의 변경이 없었습니다. 끝났는지, 아직 필요한지 확인해 정리해 주세요.`;tags.append(b);c.classList.add('stale');}
    c.append(tags);
    if(todoCheckable.has(t.status)){
      const check=el('label',undefined,'todo-done'),box=el('input');box.type='checkbox';box.disabled=!canWrite;
      check.append(box,document.createTextNode('완료'));
      check.addEventListener('click',e=>e.stopPropagation());
      box.addEventListener('change',async()=>{
        if(!box.checked)return;
        box.disabled=true;
        try{
          await tool('move_todo',{project_id:project.id,todo_id:t.id,status:'completed',priority:t.priority});
          notify(`“${t.title}”을(를) 완료했습니다. “완료된 할 일”에서 볼 수 있습니다.`);
          await refresh();
        }
        catch(e){box.checked=false;box.disabled=!canWrite;notify(e.message,true);}
      });
      c.append(check);
    }
    if(t.progress!=null){
      const p=el('div',undefined,'todo-progress');p.setAttribute('role','progressbar');p.setAttribute('aria-valuemin','0');p.setAttribute('aria-valuemax','100');p.setAttribute('aria-valuenow',String(t.progress));
      const track=el('span',undefined,'todo-progress-track'),fill=el('span',undefined,'todo-progress-fill');fill.style.width=t.progress+'%';
      track.append(fill);p.append(track,el('span',t.progress+'%','todo-progress-label'));c.append(p);
    }
    if(t.branch){const b=el('p',undefined,'todo-branch');b.title='작업 브랜치';b.append(el('code',t.branch));c.append(b);}
    else if(t.status==='pending_release')c.append(el('p','브랜치 미입력','todo-branch missing'));
    const links=todoLinkPills(t);if(links)c.append(links);
    if(t.status==='pending_release'){
      // finish_task put it here: it completes on its own once the PRs merge.
      if(t.release_auto&&!todoPRsAllClosed(t)){const n=el('p','PR 병합 시 자동 완료','todo-release-note');n.title='AI 작업이 PR을 올린 채 끝나 반영 대기로 왔습니다. 연결 PR이 병합되면 완료로 옮겨집니다.';c.append(n);}
      // Every PR closed without a merge: nothing moves on its own, so offer the two ways out.
      if(todoPRsAllClosed(t)){
        const box=el('div',undefined,'todo-closed-prs');
        box.append(el('p','PR 모두 닫힘 (병합 없음)','todo-release-note closed'));
        if(canWrite){
          // Buttons on the card must not also open its edit dialog.
          box.addEventListener('click',e=>e.stopPropagation());
          const drop=btn('폐기로 완료',async()=>{if(await dropTodo(project,t))await refresh();},'secondary small todo-drop');
          const back=btn('진행 중으로',async()=>{await tool('move_todo',{project_id:project.id,todo_id:t.id,status:'in_progress',priority:t.priority});await refresh();},'secondary small');
          box.append(drop,back);
        }
        c.append(box);
      }
    }
    const rel=todoRelationPills(t);if(rel)c.append(rel);
    const meta=[t.assignee_name,t.due_date?`마감 ${t.due_date}`:''].filter(Boolean).join(' · ');
    if(meta){const m=el('p',meta,'todo-meta');if(t.due_date&&t.status!=='completed'&&t.due_date<todayISO())m.classList.add('overdue');c.append(m);}
    c.addEventListener('click',()=>todoDialog(root,project,ctx,t));
    c.addEventListener('keydown',e=>{if(e.key==='Enter'&&e.target===c){e.preventDefault();todoDialog(root,project,ctx,t);}});
    if(canWrite)draggable(c,t);
    return c;
  }
  // Board cards and list rows drag the same way: the mouse with HTML5 drag
  // events, a finger after a long press (touchDraggable).
  let dragging=null;
  function draggable(n,t){
    n.draggable=true;
    n.addEventListener('dragstart',e=>{
      if(touchDrag){e.preventDefault();return;}
      e.dataTransfer.setData('text/plain',t.id);e.dataTransfer.effectAllowed='move';
      n.classList.add('dragging');dragging=t;board.classList.add('drag-active');
    });
    n.addEventListener('dragend',()=>{n.classList.remove('dragging');dragging=null;board.classList.remove('drag-active');clearDropMarks();});
    touchDraggable(n,t);
  }
  // The card or row to drop in front of. In the list a group holds every
  // priority, so only rows of the dragged to-do's priority count.
  function beforeCard(cell,y,t){
    const list=cell.classList.contains('todo-list-group');
    for(const c of cell.querySelectorAll('.todo-card:not(.dragging),.todo-list-row:not(.dragging)')){
      if(list&&t&&c.dataset.priority!==t.priority)continue;
      const b=c.getBoundingClientRect();if(y<b.top+b.height/2)return c;
    }
    return null;
  }
  function dropZone(cell){
    cell.addEventListener('dragover',e=>{
      e.preventDefault();e.dataTransfer.dropEffect='move';
      board.querySelectorAll('.drop-before').forEach(n=>n.classList.remove('drop-before'));
      cell.classList.add('drop-target');
      const before=beforeCard(cell,e.clientY,dragging);
      if(before)before.classList.add('drop-before');
    });
    cell.addEventListener('dragleave',e=>{if(!cell.contains(e.relatedTarget)){cell.classList.remove('drop-target');cell.querySelectorAll('.drop-before').forEach(n=>n.classList.remove('drop-before'));}});
    cell.addEventListener('drop',async e=>{
      e.preventDefault();
      const id=e.dataTransfer.getData('text/plain'),before=beforeCard(cell,e.clientY,ctx.todos.find(x=>x.id===id));
      cell.classList.remove('drop-target');board.classList.remove('drag-active');
      await moveCard(id,cell,before);
    });
  }
  function clearDropMarks(){board.querySelectorAll('.drop-before,.drop-target').forEach(n=>n.classList.remove('drop-before','drop-target'));}
  async function moveCard(id,cell,before){
    const moving=ctx.todos.find(x=>x.id===id);
    if(!moving)return;
    // A list group has no priority of its own: the to-do keeps its priority.
    const body={project_id:project.id,todo_id:id,status:cell.dataset.status,priority:cell.dataset.priority||moving.priority};
    if(before&&before.dataset.id!==id)body.before_id=before.dataset.id;
    // Let go on its own group with no row to go before: nothing changes.
    if(!cell.dataset.priority&&body.status===moving.status&&!body.before_id){clearDropMarks();return;}
    if(body.status==='pending_release'&&moving.status!=='pending_release'){
      const branch=askTodoBranch(moving);
      if(branch==null){clearDropMarks();return;}
      body.branch=branch;
    }
    try{await tool('move_todo',body);}catch(err){notify(err.message,true);}
    await refresh().catch(err=>notify(err.message,true));
  }

  // Touch: HTML5 drag events do not fire for fingers. A long press picks the
  // card up (a short swipe still scrolls the board), a copy follows the finger
  // and lifting it drops the card into the cell underneath.
  const touchHoldMs=350,touchSlop=10,touchEdge=56,touchScrollStep=14;
  let touchDrag=null;
  function touchDraggable(c,t){
    let timer=0,press=null;
    const cancelPress=()=>{clearTimeout(timer);timer=0;press=null;};
    c.addEventListener('touchstart',e=>{
      cancelPress();
      if(touchDrag||e.touches.length!==1||e.target.closest('input,label,button,a'))return;
      const p=e.touches[0];press={x:p.clientX,y:p.clientY,id:p.identifier};
      timer=setTimeout(()=>{timer=0;if(press&&c.isConnected)beginTouchDrag(c,t,press);press=null;},touchHoldMs);
    },{passive:true});
    c.addEventListener('touchmove',e=>{
      if(touchDrag&&touchDrag.card===c){
        e.preventDefault();
        const p=[...e.touches].find(x=>x.identifier===touchDrag.touchID);
        if(p)trackTouchDrag(p.clientX,p.clientY);
        return;
      }
      if(!press)return;
      const p=e.touches[0];
      if(e.touches.length!==1||Math.hypot(p.clientX-press.x,p.clientY-press.y)>touchSlop)cancelPress();
    },{passive:false});
    const end=e=>{
      cancelPress();
      if(!touchDrag||touchDrag.card!==c)return;
      if([...e.touches].some(x=>x.identifier===touchDrag.touchID))return;
      e.preventDefault(); // no click (edit dialog) after a drag
      endTouchDrag(e.type==='touchend');
    };
    c.addEventListener('touchend',end);
    c.addEventListener('touchcancel',end);
    c.addEventListener('contextmenu',e=>{if(timer||touchDrag)e.preventDefault();});
  }
  function beginTouchDrag(c,t,press){
    const r=c.getBoundingClientRect(),ghost=c.cloneNode(true);
    ghost.classList.add('todo-ghost');ghost.removeAttribute('tabindex');ghost.setAttribute('aria-hidden','true');
    ghost.style.width=r.width+'px';
    document.body.append(ghost);
    c.classList.add('dragging');board.classList.add('drag-active');
    touchDrag={card:c,id:t.id,touchID:press.id,ghost,dx:press.x-r.left,dy:press.y-r.top,x:press.x,y:press.y,cell:null,before:null,raf:0};
    try{navigator.vibrate&&navigator.vibrate(10);}catch{}
    trackTouchDrag(press.x,press.y);
    touchDrag.raf=requestAnimationFrame(touchAutoScroll);
  }
  function trackTouchDrag(x,y){
    const d=touchDrag;if(!d)return;
    d.x=x;d.y=y;
    d.ghost.style.transform=`translate(${Math.round(x-d.dx)}px,${Math.round(y-d.dy)}px)`;
    const under=document.elementFromPoint(x,y),cell=under&&board.contains(under)?under.closest('.todo-cell,.todo-list-group[data-status]'):null;
    clearDropMarks();
    d.cell=cell;d.before=null;
    if(!cell)return;
    cell.classList.add('drop-target');
    d.before=beforeCard(cell,y,ctx.todos.find(x=>x.id===d.id));
    if(d.before)d.before.classList.add('drop-before');
  }
  // Holding the card near an edge scrolls the board sideways or the page up and down.
  function touchAutoScroll(){
    const d=touchDrag;if(!d)return;
    const b=board.getBoundingClientRect(),beforeLeft=board.scrollLeft,beforeTop=window.scrollY;
    if(d.x<b.left+touchEdge)board.scrollLeft-=touchScrollStep;
    else if(d.x>b.right-touchEdge)board.scrollLeft+=touchScrollStep;
    if(d.y<touchEdge)window.scrollBy(0,-touchScrollStep);
    else if(d.y>window.innerHeight-touchEdge)window.scrollBy(0,touchScrollStep);
    if(board.scrollLeft!==beforeLeft||window.scrollY!==beforeTop)trackTouchDrag(d.x,d.y);
    d.raf=requestAnimationFrame(touchAutoScroll);
  }
  function endTouchDrag(commit){
    const d=touchDrag;if(!d)return;
    touchDrag=null;
    cancelAnimationFrame(d.raf);
    d.ghost.remove();d.card.classList.remove('dragging');board.classList.remove('drag-active');clearDropMarks();
    if(!commit||!d.cell)return;
    // Dropped where it already was: nothing to save.
    let next=d.card.nextElementSibling;if(next&&!next.classList.contains('todo-card')&&!next.classList.contains('todo-list-row'))next=null;
    if(d.cell.contains(d.card)&&d.before===next)return;
    moveCard(d.id,d.cell,d.before);
  }
  category.addEventListener('change',draw);
  mine.addEventListener('change',draw);
  staleOnly.addEventListener('change',draw);
  await refresh();
  todoLive(project,root,refresh,live,()=>!!touchDrag||board.classList.contains('drag-active'));
  return root;
}

// 완료된 할 일: completed to-dos, newest first, off the board. A to-do can be
// opened (edit dialog) or put back into progress from here.
async function todosDonePage(){
  const root=el('div',undefined,'todo-page todo-done-page');
  const project=projectList.find(p=>p.id===currentProjectID);
  if(!project){const c=card('완료된 할 일');c.append(el('p','먼저 프로젝트에 참여하고 사이드바에서 현재 프로젝트를 선택해 주세요.','empty'));root.append(c);return root;}
  const canWrite=['owner','admin','editor'].includes(project.role);
  const bar=el('div',undefined,'todo-toolbar'),filters=el('div',undefined,'todo-filters');
  const category=el('select');category.setAttribute('aria-label','분류');
  const mineLabel=el('label',undefined,'inline-check'),mine=el('input');mine.type='checkbox';
  mineLabel.append(mine,document.createTextNode('내게 배정된 것만'));
  // Completed to-dos whose linked PRs are not all merged can be shown alone.
  const mismatchLabel=el('label',undefined,'inline-check todo-mismatch-filter'),mismatchOnly=el('input'),mismatchText=el('span','미병합 PR 있는 것만');mismatchOnly.type='checkbox';
  mismatchLabel.append(mismatchOnly,mismatchText);mismatchLabel.hidden=true;
  // 완료 vs 폐기 (resolution dropped).
  const resolution=el('select');resolution.setAttribute('aria-label','종료 사유');
  resolution.append(new Option('완료·폐기 모두',''),new Option('완료만','done'),new Option('폐기만','dropped'));
  const summary=el('span','','small muted');summary.setAttribute('role','status');
  const search=todoSearchBox(()=>draw());
  // Every to-do with an open or unchecked PR goes back to 반영 대기 at once.
  const bulk=btn('',async()=>{
    const targets=ctx.todos.filter(t=>todoAwaitingPRs(t).length);
    if(!targets.length||!confirm(`병합 전 PR이 있는 완료 할 일 ${targets.length}건을 반영 대기로 되돌릴까요?`))return;
    bulk.disabled=true;
    let moved=0;
    try{for(const t of targets){await tool('move_todo',{project_id:project.id,todo_id:t.id,status:'pending_release',priority:t.priority});moved++;}}
    catch(err){notify(err.message,true);}
    finally{bulk.disabled=false;}
    if(moved)notify(`${moved}건을 반영 대기로 되돌렸습니다.`);
    await refresh();
  },'secondary todo-bulk-release');
  bulk.hidden=true;
  const live=el('span','','todo-live');live.hidden=true;live.setAttribute('role','status');
  filters.append(category,resolution,search,mineLabel,mismatchLabel,summary,live);
  const right=el('div',undefined,'todo-bar-actions');
  if(canWrite)right.append(bulk);
  right.append(btn('← 할 일 보드',()=>render('todos'),'secondary'));
  bar.append(filters,right);
  const list=el('div',undefined,'todo-done-list');
  root.append(bar,list);
  const ctx={todos:[],members:[],reload:refresh};
  const folded=new Set();
  let generation=0;
  async function refresh(){
    const ticket=++generation;
    const [todos,members]=await Promise.all([
      tool('list_todos',{project_id:project.id,status:'completed',limit:500}),
      ctx.members.length?ctx.members:tool('list_project_members',{project_id:project.id}).catch(()=>[]),
    ]);
    if(ticket!==generation)return;
    ctx.todos=todos.filter(t=>t.status==='completed').sort((a,b)=>when(b).localeCompare(when(a)));ctx.members=members;
    const cats=[...new Set(ctx.todos.map(t=>t.category).filter(Boolean))].sort((a,b)=>a.localeCompare(b));
    const chosen=category.value;
    category.replaceChildren(new Option('모든 분류',''),...cats.map(c=>new Option(c,c)));
    category.value=cats.includes(chosen)?chosen:'';
    const mismatched=ctx.todos.filter(t=>todoUnmergedPRs(t).length).length;
    mismatchLabel.hidden=!mismatched&&!mismatchOnly.checked;
    mismatchText.textContent=`미병합 PR 있는 것만 (${mismatched})`;
    const awaiting=ctx.todos.filter(t=>todoAwaitingPRs(t).length).length;
    bulk.hidden=!awaiting;bulk.textContent=`병합 전 ${awaiting}건 모두 반영 대기로`;
    draw();
  }
  function draw(){
    const words=todoWords(search.value);
    const items=ctx.todos.filter(t=>(!category.value||t.category===category.value)&&(!mine.checked||t.assignee_id===me.id)&&(!mismatchOnly.checked||todoUnmergedPRs(t).length)&&(!resolution.value||(resolution.value==='dropped')===(t.resolution==='dropped'))&&todoMatches(t,words));
    summary.textContent=`${items.length}건`+(ctx.todos.length>=500?' · 최근 500건까지 표시':'');
    if(!items.length){list.replaceChildren(el('p',ctx.todos.length?'조건에 맞는 완료된 할 일이 없습니다.':'아직 완료된 할 일이 없습니다. 보드에서 진행 중·검토대기 카드의 “완료”를 체크하면 여기로 옵니다.','empty'));return;}
    // Like the board's list: one folding group per month of completion,
    // newest first (ctx.todos is already sorted by completion).
    const groups=new Map();
    for(const t of items){const k=todoMonthKey(when(t));if(!groups.has(k))groups.set(k,[]);groups.get(k).push(t);}
    const out=el('div',undefined,'todo-list');
    for(const [key,rows] of groups){
      const group=el('section',undefined,'todo-list-group');
      const head=el('div',undefined,'todo-list-head');
      const toggle=el('button',undefined,'todo-list-toggle');toggle.type='button';
      const open=!folded.has(key);toggle.setAttribute('aria-expanded',String(open));
      toggle.append(el('span',open?'▾':'▸','todo-caret'),todoStatusIcon('completed'),el('span',todoMonthLabel(key),'todo-list-label'),el('span',String(rows.length),'todo-count'));
      toggle.addEventListener('click',()=>{
        const focused=document.activeElement===toggle;
        const index=[...groups.keys()].indexOf(key);
        folded.has(key)?folded.delete(key):folded.add(key);draw();
        if(focused)list.querySelectorAll('.todo-list-toggle')[index]?.focus({preventScroll:true});
      });
      head.append(toggle);group.append(head);
      if(open){
        const ul=el('ul',undefined,'todo-list-rows');
        for(const t of rows)ul.append(doneRow(t));
        group.append(ul);
      }
      out.append(group);
    }
    list.replaceChildren(out);
  }
  function doneRow(t){
    const r=todoListRow(t,{open:()=>todoDialog(root,project,ctx,t)});
    if(todoUnmergedPRs(t).length)r.querySelector('.todo-list-text').classList.add('todo-done-mismatch');
    if(!canWrite)return r;
    const actions=el('span',undefined,'todo-done-actions');
    const move=(status,label)=>async()=>{
      try{
        await tool('move_todo',{project_id:project.id,todo_id:t.id,status,priority:t.priority});
        notify(`“${t.title}”을(를) ${label}(으)로 되돌렸습니다.`);await refresh();
      }catch(err){notify(err.message,true);}
    };
    // Open or unchecked PR: the work is done and waits for the merge (반영 대기).
    // Every PR closed unmerged: most likely dropped from scope (폐기).
    if(todoAwaitingPRs(t).length){
      actions.append(btn('반영 대기로 되돌리기',move('pending_release','반영 대기'),'primary small'),btn('진행 중으로',move('in_progress','진행 중'),'secondary small'));
    }else if(todoUnmergedPRs(t).length){
      actions.append(btn('폐기로 표시',async()=>{if(await dropTodo(project,t))await refresh();},'primary small'),btn('진행 중으로',move('in_progress','진행 중'),'secondary small'));
    }else actions.append(btn('진행 중으로 되돌리기',move('in_progress','진행 중'),'secondary small'));
    // The buttons act on their own; the row behind them opens the dialog.
    actions.addEventListener('click',e=>e.stopPropagation());
    actions.addEventListener('keydown',e=>e.stopPropagation());
    r.append(actions);
    return r;
  }
  function when(t){return t.completed_at||t.updated_at||'';}
  category.addEventListener('change',draw);
  mine.addEventListener('change',draw);
  mismatchOnly.addEventListener('change',draw);
  resolution.addEventListener('change',draw);
  await refresh();
  todoLive(project,root,refresh,live,()=>bulk.disabled);
  return root;
}

// Open questions and issues under the board, so they are visible next to the
// cards. Failures leave the board itself untouched.
async function drawIssuePanel(project,panel,todos){
  try{
    const issues=await tool('list_issues',{project_id:project.id,limit:30});
    const byTodo=new Map(todos.map(t=>[t.id,t]));
    const blocking=issues.filter(i=>i.blocking&&i.status==='open').length;
    const head=el('div',undefined,'todo-issues-head');
    head.append(el('h2','열린 이슈 · 질의'),el('span',`${issues.length}건${issues.length>=30?' 이상':''}`+(blocking?` · 작업 보류 ${blocking}건`:''),'small muted'));
    head.append(btn('이슈 · 질의 화면으로',()=>render('issues'),'secondary'));
    const list=el('ul',undefined,'todo-issue-list');
    if(!issues.length)list.append(el('li','열린 이슈·질의가 없습니다.','muted'));
    for(const i of issues){
      const li=el('li');
      li.append(el('span',issueKindLabels[i.kind]||i.kind,'pill'),document.createTextNode(' '),el('span',issueStatusLabels[i.status]||i.status,'pill issue-'+i.status));
      if(i.blocking&&i.status==='open')li.append(document.createTextNode(' '),el('span','작업 보류','pill error'));
      li.append(document.createTextNode(' '+i.title+' '));
      const t=i.todo||(i.todo_id&&byTodo.get(i.todo_id));
      const meta=[t&&('할 일 · '+t.title),'담당 '+(i.assignee_name||'미지정')].filter(Boolean).join(' · ');
      li.append(el('span',meta,'small muted'));
      list.append(li);
    }
    panel.replaceChildren(head,list);
  }catch(e){panel.replaceChildren(el('p','이슈·질의를 불러오지 못했습니다: '+e.message,'small muted'));}
}

// Linked AI tasks (start_task todo_id / link_task_todo) and their latest pull request.
const todoPRLabels={unknown:'확인 전',open:'PR 열림',closed:'PR 닫힘',merged:'PR 병합',deployed:'PR 배포'};
// A completed to-do whose linked pull requests are not all merged or deployed
// (open, closed without merge, or not checked yet): every PR counts, not just
// the latest one shown on the card.
// A dropped (폐기) to-do is not flagged: its PRs were closed on purpose.
function todoUnmergedPRs(t){
  if(t.status!=='completed'||t.resolution==='dropped')return [];
  return (t.pull_requests||[]).filter(pr=>pr.state!=='merged'&&pr.state!=='deployed');
}
// Of those, the PRs still open or not checked yet: the change may still land.
function todoAwaitingPRs(t){return todoUnmergedPRs(t).filter(pr=>pr.state!=='closed');}
// Linked PRs that were all closed without a merge.
function todoPRsAllClosed(t){const prs=t.pull_requests||[];return prs.length>0&&prs.every(pr=>pr.state==='closed');}
function todoLinkPills(t){
  const unmerged=todoUnmergedPRs(t);
  if(!t.task_count&&!t.open_issue_count&&!unmerged.length)return null;
  const row=el('div',undefined,'todo-links');
  if(t.task_count)row.append(el('span',`작업 ${t.task_count}`+(t.open_task_count?` · 진행 중 ${t.open_task_count}`:''),'todo-link-pill'+(t.open_task_count?' active':'')));
  const pr=(t.pull_requests||[])[0];
  if(pr)row.append(el('span',`#${pr.number} ${todoPRLabels[pr.state]||pr.state}`,'todo-link-pill pr-'+pr.state));
  if(unmerged.length){
    const warn=el('span',`⚠ 미병합 PR ${unmerged.length}`,'todo-link-pill pr-mismatch');
    warn.title='완료로 표시됐지만 병합되지 않은 PR: '+unmerged.map(x=>`#${x.number} ${todoPRLabels[x.state]||x.state}`).join(', ')+'. GitHub가 알려 주지 않은 PR(웹훅 등록 전 병합 등)은 할 일을 열어 연결된 AI 작업에서 "병합됨 확인"으로 기록할 수 있습니다.';
    row.append(warn);
  }
  if(t.open_issue_count)row.append(el('span',`질의 ${t.open_issue_count}`,'todo-link-pill issue'));
  if(t.blocking_issue_count)row.append(el('span',`보류 ${t.blocking_issue_count}`,'todo-link-pill blocking'));
  return row;
}

// Sub-items and predecessors (parent_id, blocked_by) on a card.
function todoRelationPills(t){
  const waiting=t.open_blocker_count||0;
  if(!t.subtask_count&&!(t.blocked_by||[]).length)return null;
  const row=el('div',undefined,'todo-links');
  if(t.subtask_count)row.append(el('span',`하위 ${t.subtasks_completed||0}/${t.subtask_count}`,'todo-link-pill'+(t.subtasks_completed===t.subtask_count?' pr-merged':'')));
  if(waiting){
    const names=(t.blocked_by||[]).filter(b=>b.status!=='completed').map(b=>b.title);
    const pill=el('span',`선행 대기 ${waiting}`,'todo-link-pill blocking');pill.title='먼저 끝나야 하는 할 일: '+names.join(', ');
    row.append(pill);
  }else if((t.blocked_by||[]).length)row.append(el('span','선행 완료','todo-link-pill pr-merged'));
  return row;
}

// Relation fields in the dialog. Pickers need every to-do (the board);
// elsewhere the relations are listed read-only and left unchanged on save.
function todoRelationsSection(ctx,t,canWrite){
  const box=el('section',undefined,'todo-tasks todo-relations');
  box.append(el('h3','상위 · 선행 할 일'));
  const byID=new Map(ctx.todos.map(x=>[x.id,x]));
  const label=x=>`${x.title} (${todoStatusLabel[x.status]||x.status})`;
  const startBlockers=(t.blocked_by||[]).map(b=>b.id);
  const children=t.id?ctx.todos.filter(x=>x.parent_id===t.id):[];
  const waiters=t.id?ctx.todos.filter(x=>(x.blocked_by||[]).some(b=>b.id===t.id)):[];
  const listOf=(title,items)=>{if(!items.length)return;const ul=el('ul');items.forEach(x=>ul.append(el('li',label(x))));box.append(el('p',title,'small muted'),ul);};
  if(!ctx.complete||!canWrite){
    if(t.parent_id)box.append(el('p','상위: '+(t.parent_title||t.parent_id),'small'));
    listOf('먼저 끝나야 하는 할 일',t.blocked_by||[]);
    listOf('하위 항목',children);
    listOf('이 할 일을 기다리는 할 일',waiters);
    if(box.childElementCount===1)box.append(el('p','상위·선행 관계가 없습니다.','small muted'));
    if(canWrite)box.append(el('p','관계는 할 일 보드의 수정 창에서 바꿀 수 있습니다.','small muted'));
    return {node:box,value:()=>({})};
  }
  // Parent: a top-level to-do other than this one. A to-do with sub-items stays top-level.
  const parentOptions=[['','없음 (최상위)'],...ctx.todos.filter(x=>x.id!==t.id&&!x.parent_id).map(x=>[x.id,label(x)])];
  const parent=selectField(box,'상위 할 일 (이 할 일을 하위 항목으로)','parent_id',parentOptions);
  if(t.parent_id&&!byID.has(t.parent_id))parent.append(new Option(t.parent_title||t.parent_id,t.parent_id));
  parent.value=t.parent_id||'';
  if(t.subtask_count||children.length){parent.disabled=true;box.append(el('p',`하위 항목 ${t.subtask_count||children.length}개가 있어 다른 할 일의 하위가 될 수 없습니다(한 단계만).`,'small muted'));}
  // Predecessors: a filterable checklist, chosen ones first.
  const chosen=new Set(startBlockers);
  const wrap=el('div',undefined,'todo-blockers');
  const search=el('input');search.type='search';search.placeholder='선행 할 일 찾기';search.setAttribute('aria-label','선행 할 일 찾기');
  const picks=el('div',undefined,'todo-blocker-list');picks.setAttribute('role','group');picks.setAttribute('aria-label','먼저 끝나야 하는 할 일');
  const candidates=ctx.todos.filter(x=>x.id!==t.id).sort((a,b)=>(chosen.has(b.id)-chosen.has(a.id))||((a.status==='completed')-(b.status==='completed'))||a.title.localeCompare(b.title));
  function drawPicks(){
    const q=search.value.trim().toLowerCase();
    const rows=candidates.filter(x=>chosen.has(x.id)||!q||x.title.toLowerCase().includes(q)).map(x=>{
      const l=el('label',undefined,'inline-check'),cb=el('input');cb.type='checkbox';cb.checked=chosen.has(x.id);
      cb.addEventListener('change',()=>{cb.checked?chosen.add(x.id):chosen.delete(x.id);count.textContent=`${chosen.size}개 선택`;});
      l.append(cb,document.createTextNode(label(x)));return l;
    });
    picks.replaceChildren(...(rows.length?rows:[el('p','맞는 할 일이 없습니다.','small muted')]));
  }
  const count=el('span',`${chosen.size}개 선택`,'small muted');
  search.addEventListener('input',drawPicks);
  const head=el('div',undefined,'todo-blockers-head');head.append(el('span','먼저 끝나야 하는 할 일 (최대 20개)'),count);
  wrap.append(head,search,picks);box.append(wrap);drawPicks();
  listOf('하위 항목',children);
  listOf('이 할 일을 기다리는 할 일',waiters);
  return {node:box,value(){
    const out={};
    if(parent.value!==(t.parent_id||''))out.parent_id=parent.value;
    const now=[...chosen];
    if(now.length!==startBlockers.length||now.some(id=>!startBlockers.includes(id)))out.blocked_by=now;
    return out;
  }};
}

// Questions and issues linked to a to-do, shown in its dialog.
async function todoIssuesSection(project,t){
  const box=el('section',undefined,'todo-tasks');
  box.append(el('h3','연결된 질의·이슈'));
  const list=el('ul');box.append(list);list.append(el('li','불러오는 중…','muted'));
  try{
    const issues=await tool('list_issues',{project_id:project.id,todo_id:t.id,status:'all',limit:30});
    if(!issues.length){list.replaceWith(el('p','연결된 질의·이슈가 없습니다. 이슈·질의 화면에서 “할 일 연결”로 붙이거나, 작업 중에 남긴 질의는 그 작업의 할 일에 자동으로 연결됩니다.','small muted'));return box;}
    list.replaceChildren(...issues.map(i=>{
      const li=el('li');
      li.append(el('span',issueStatusLabels[i.status]||i.status,'pill issue-'+i.status));
      if(i.blocking&&i.status==='open')li.append(document.createTextNode(' '),el('span','작업 보류','pill error'));
      li.append(document.createTextNode(` ${issueKindLabels[i.kind]||i.kind} · ${i.title} `),el('span',`담당 ${i.assignee_name||'미지정'}`,'small muted'));
      return li;
    }));
  }catch(e){list.replaceChildren(el('li',e.message,'muted'));}
  const go=btn('이슈 · 질의 화면으로',()=>{document.querySelector('.todo-dialog')?.close();render('issues');});
  box.append(go);
  return box;
}

// The tasks linked to a to-do, shown in its dialog.
async function todoTasksSection(project,t,ctx){
  const box=el('section',undefined,'todo-tasks');
  box.append(el('h3','연결된 AI 작업'));
  if(!t.task_count){box.append(el('p','아직 연결된 작업이 없습니다. AI가 start_task에 todo_id를 넘기거나, 진행 중 작업 화면에서 “할 일 연결”로 붙이면 시작 시 진행 중, 완료 시 완료로 자동 이동합니다.','small muted'));return box;}
  const list=el('ul');box.append(list);list.append(el('li','불러오는 중…','muted'));
  try{
    const runs=await tool('list_task_runs',{project_id:project.id,todo_id:t.id,limit:20});
    list.replaceChildren(...runs.map(r=>{
      const li=el('li');
      li.append(el('span',taskStatusLabels[r.status]||r.status,'pill task-'+r.status),document.createTextNode(' '+r.title+' '));
      li.append(el('span',`${r.created_by_name||''} · ${new Date(r.started_at).toLocaleDateString()}`,'small muted'));
      for(const pr of r.pull_requests||[]){const a=el('a',` #${pr.number} ${todoPRLabels[pr.state]||pr.state}`+(pr.confirmed_at?' (수동 확인)':pr.check_error?' ⚠':''),'small');a.href=pr.url;a.target='_blank';a.rel='noopener noreferrer';a.title=prStateTitle(pr);li.append(a,...prConfirmButtons(project,pr,async()=>{await ctx?.reload?.();}));}
      // The task's creator, the owner or an admin (with edit access) can drop a wrong link.
      if((r.created_by===me.id||['owner','admin'].includes(project.role))&&['owner','admin','editor'].includes(project.role)){
        li.append(document.createTextNode(' '),btn('연결 해제',async()=>{await unlinkTaskTodo(project,{...r,todo:{id:t.id,title:t.title}},async()=>{li.remove();await ctx?.reload?.();});},'secondary small todo-task-unlink'));
      }
      return li;
    }));
  }catch(e){list.replaceChildren(el('li',e.message,'muted'));}
  return box;
}

function todayISO(){const d=new Date();return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;}

// Add (no id) or edit a to-do. Viewers get a read-only dialog.
function todoDialog(parent,project,ctx,t){
  const canWrite=['owner','admin','editor'].includes(project.role), editing=!!t.id;
  const dialog=el('dialog',undefined,'review-dialog todo-dialog'),form=el('form');
  dialog.append(el('h2',editing?(canWrite?'할 일 수정':t.title):'새 할 일'));
  // Two columns: the document (title, body, relations, linked work) on the left,
  // its status values on the right. On narrow screens they stack with the status
  // values right under the body, before relations and linked work.
  const cols=el('div',undefined,'todo-form-cols'),main=el('div',undefined,'todo-form-main'),grid=el('div',undefined,'todo-form-grid'),more=el('div',undefined,'todo-form-more');
  main.append(el('h3','문서','todo-form-section'));grid.append(el('h3','상태값','todo-form-section'));
  cols.append(main,grid,more);form.append(cols);
  const title=field(main,'제목','title','text',t.title||'');title.maxLength=200;
  const bodyLabel=el('label','내용 (선택)'),body=el('textarea');body.name='body';body.rows=8;body.maxLength=10000;body.value=t.body||'';bodyLabel.append(body);main.append(bodyLabel);
  const status=selectField(grid,'상태','status',todoStatuses);status.value=t.status||'not_started';
  const priority=selectField(grid,'우선순위','priority',todoPriorities);priority.value=t.priority||'medium';
  const cat=field(grid,'분류 (선택)','category','text',t.category||'');cat.required=false;cat.maxLength=50;
  const listID='todo-categories';const dl=el('datalist');dl.id=listID;
  [...new Set(ctx.todos.map(x=>x.category).filter(Boolean))].forEach(c=>dl.append(new Option(c)));cat.setAttribute('list',listID);grid.append(dl);
  const progress=field(grid,'진행률 % (비우면 표시 안 함)','progress','number',t.progress==null?'':String(t.progress));progress.required=false;progress.min='0';progress.max='100';progress.step='1';
  const members=(ctx.members||[]).filter(m=>!m.disabled||m.user_id===t.assignee_id);
  const assignee=selectField(grid,'담당자','assignee_id',[['','없음'],...members.map(m=>[m.user_id,m.name])]);
  if(t.assignee_id&&![...assignee.options].some(o=>o.value===t.assignee_id))assignee.append(new Option(t.assignee_name||t.assignee_id,t.assignee_id));
  assignee.value=t.assignee_id||'';
  const due=field(grid,'마감일 (선택)','due_date','date',t.due_date||'');due.required=false;
  const branch=field(grid,'작업 브랜치 (반영 대기)','branch','text',t.branch||'');branch.required=false;branch.maxLength=200;
  branch.placeholder='예: feat/todo-pending-release';branch.spellcheck=false;branch.autocomplete='off';
  const relations=todoRelationsSection(ctx,t,canWrite);more.append(relations.node);
  if(editing&&t.resolution==='dropped')grid.append(el('p','폐기로 닫힌 할 일입니다'+(t.resolution_note?` — 사유: ${t.resolution_note}`:'.'),'todo-dropped-note'));
  if(editing){
    grid.append(el('p',`${t.created_by_name||''} 작성 · ${new Date(t.updated_at).toLocaleString()} 수정`,'small muted'));
    const slot=el('div');more.append(slot);
    Promise.all([todoTasksSection(project,t,ctx),todoIssuesSection(project,t)]).then(s=>slot.replaceWith(...s));
  }
  const actions=el('div',undefined,'actions review-dialog-actions');
  const close=btn('닫기',()=>dialog.close(),'secondary');
  if(!canWrite){form.querySelectorAll('input,select,textarea').forEach(n=>n.disabled=true);actions.append(close);}
  else{
    if(editing)actions.append(btn('삭제',async()=>{
      if(!confirm(`“${t.title}”을(를) 삭제할까요? 되돌릴 수 없습니다.`))return;
      await tool('delete_todo',{project_id:project.id,todo_id:t.id});
      dialog.close();notify('할 일을 삭제했습니다.');await ctx.reload();
    },'danger todo-delete'));
    // Out of scope or no longer needed: close it with a reason instead of deleting it.
    if(editing&&t.resolution!=='dropped')actions.append(btn('폐기',async()=>{
      if(await dropTodo(project,t)){dialog.close();await ctx.reload();}
    },'secondary todo-drop'));
    const save=el('button',editing?'저장':'추가');save.type='submit';
    actions.append(close,save);
    form.addEventListener('submit',async e=>{
      e.preventDefault();save.disabled=true;
      try{
        const d={project_id:project.id,title:title.value.trim(),body:body.value,status:status.value,priority:priority.value,category:cat.value.trim()};
        if(progress.value!=='')d.progress=Number(progress.value);
        if(assignee.value)d.assignee_id=assignee.value;
        if(due.value)d.due_date=due.value;
        d.branch=branch.value.trim();
        if(editing){d.todo_id=t.id;d.expected_revision=t.revision;}
        Object.assign(d,relations.value());
        await tool('save_todo',d);
        dialog.close();notify(editing?'저장했습니다.':'할 일을 추가했습니다.');await ctx.reload();
      }catch(err){notify(err.message,true);}finally{save.disabled=false;}
    });
  }
  form.append(actions);dialog.append(form);
  dialog.addEventListener('close',()=>dialog.remove(),{once:true});
  dialog.addEventListener('click',e=>{if(e.target!==dialog)return;const b=dialog.getBoundingClientRect();if(e.clientX<b.left||e.clientX>b.right||e.clientY<b.top||e.clientY>b.bottom)dialog.close();});
  parent.append(dialog);dialog.showModal();title.focus();
}

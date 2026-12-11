'use strict';

const ruleCategoryLabels={commit:'커밋',work:'작업',other:'기타'};
const ruleCategoryOptions=[['commit','커밋 규칙'],['work','작업 규칙'],['other','기타']];

// Turns "커밋: 메시지는 한국어로" style lines into project rules for project creation.
function parseRuleLines(text){
  return text.split('\n').map(line=>line.trim()).filter(Boolean).map(line=>{
    let category='work';
    const m=line.match(/^(커밋|commit|작업|work|기타|other)\s*[:：]\s*(.+)$/i);
    if(m){category={커밋:'commit',commit:'commit',작업:'work',work:'work',기타:'other',other:'other'}[m[1].toLowerCase()];line=m[2].trim();}
    const title=[...line].length>60?[...line].slice(0,60).join('')+'…':line;
    return {category,title,body:line};
  });
}

// Remembers the selected tab (project | personal) while the page re-renders.
let rulesTab='project';

async function rulesPage(){
  const root=el('div');
  const project=projectList.find(p=>p.id===currentProjectID);
  if(!project){const c=card('작업 규칙');c.append(el('p','먼저 프로젝트에 참여하고 사이드바에서 현재 프로젝트를 선택해 주세요.','empty'));root.append(c);return root;}
  // The console also shows rules switched off (미사용) so they can be turned back on.
  const data=await tool('list_rules',{project_id:project.id,include_disabled:true});
  const reload=()=>render('rules');
  // list_rules returns only the caller's own personal rules.
  const tabs={
    project:{label:'소유자 규칙',rules:data.project_rules,canEdit:data.can_manage_project_rules,
      description:data.can_manage_project_rules?'모든 참여자에게 적용됩니다. 소유자·관리자로서 이 프로젝트의 규칙을 관리할 수 있습니다.':'모든 참여자에게 적용됩니다. 소유자 또는 관리자만 바꿀 수 있으며, 변경이 필요하면 이슈·질의로 요청하세요.'},
    personal:{label:'개별 규칙',rules:data.personal_rules,canEdit:true,
      description:'내가 작성한 규칙만 표시됩니다. 나에게만 적용되며, 소유자 규칙과 충돌하면 소유자 규칙을 따릅니다.'},
  };
  const offNote=' 미사용 규칙은 삭제되지 않지만 AI 작업에는 적용되지 않습니다.';
  for(const t of Object.values(tabs))t.description+=offNote;
  if(!tabs[rulesTab])rulesTab='project';
  const c=el('section',undefined,'card rules-card'),bar=el('div',undefined,'rules-bar'),list=el('div',undefined,'rules-tabs');
  list.setAttribute('role','tablist');list.setAttribute('aria-label','규칙 종류');
  const panel=el('div');panel.setAttribute('role','tabpanel');
  const addSlot=el('div',undefined,'rules-add-slot');
  const buttons={};
  const show=scope=>{
    rulesTab=scope;const t=tabs[scope];
    for(const [k,b] of Object.entries(buttons)){const on=k===scope;b.classList.toggle('active',on);b.setAttribute('aria-selected',String(on));b.tabIndex=on?0:-1;}
    panel.replaceChildren(el('p',t.description,'small muted'));
    if(!t.rules.length)panel.append(el('p','등록된 규칙이 없습니다.','empty'));
    else panel.append(ruleTable(project,scope,t.rules,t.canEdit,c,reload));
    addSlot.replaceChildren();
    if(t.canEdit)addSlot.append(btn('규칙 추가',()=>openRuleDialog(c,t.label+' 추가','추가',{category:'work',title:'',body:''},async d=>{
      await tool('save_rule',{project_id:project.id,scope,...d});notify('규칙을 추가했습니다.');await reload();
    }),'rule-add'));
    // Copying needs rights on the target project, not on this one.
    if(t.rules.length)addSlot.append(btn('다른 프로젝트로 복사',()=>openRuleCopyDialog(c,project,scope,t.label,t.rules),'secondary rule-add'));
  };
  for(const [scope,t] of Object.entries(tabs)){
    const b=el('button',t.label+' ('+t.rules.length+')','rules-tab');b.type='button';b.setAttribute('role','tab');
    b.addEventListener('click',()=>show(scope));
    b.addEventListener('keydown',e=>{if(e.key!=='ArrowLeft'&&e.key!=='ArrowRight')return;const keys=Object.keys(tabs),next=keys[(keys.indexOf(scope)+(e.key==='ArrowRight'?1:keys.length-1))%keys.length];show(next);buttons[next].focus();});
    buttons[scope]=b;list.append(b);
  }
  bar.append(list,addSlot);c.append(bar,panel);root.append(c);
  show(rulesTab);
  return root;
}

// Lists rules as a table; the 사용 switch follows the rule text, and 수정·삭제 sit in
// the rightmost column when the caller can edit.
function ruleTable(project,scope,rules,canEdit,parent,reload){
  const wrap=el('div',undefined,'table-wrap rule-table'),tbl=el('table'),thead=el('thead'),head=el('tr'),body=el('tbody');
  for(const h of ['종류','규칙','사용','버전 · 수정일'])head.append(el('th',h));
  if(canEdit){const th=el('th','관리','rule-actions-col');head.append(th);}
  thead.append(head);
  for(const r of rules)body.append(ruleRow(project,scope,r,canEdit,parent,reload));
  tbl.append(thead,body);wrap.append(tbl);
  return wrap;
}

function ruleRow(project,scope,r,canEdit,parent,reload){
  const row=el('tr',undefined,r.enabled?'':'rule-off'),main=el('td',undefined,'rule-main');
  main.append(el('strong',r.title,'rule-title'),el('p',r.body,'rule-body'));
  const kind=el('td');kind.append(el('span',ruleCategoryLabels[r.category]||r.category,'pill'));
  const meta=el('td',undefined,'small muted rule-meta');
  meta.append(el('div','버전 '+r.revision),el('div',new Date(r.updated_at).toLocaleString()));
  const use=el('td',undefined,'rule-use');
  use.append(ruleSwitch(r,canEdit,async on=>{
    await tool('set_rule_enabled',{project_id:project.id,rule_id:r.id,enabled:on});
    notify(on?'규칙을 사용합니다.':'규칙을 사용하지 않습니다.');await reload();
  }));
  row.append(kind,main,use,meta);
  if(canEdit){
    const acts=el('td',undefined,'rule-actions');
    acts.append(btn('수정',()=>openRuleDialog(parent,'규칙 수정','저장',r,async d=>{
      await tool('save_rule',{project_id:project.id,scope,rule_id:r.id,expected_revision:r.revision,...d});notify('규칙을 저장했습니다.');await reload();
    })),btn('삭제',async()=>{
      if(!confirm('“'+r.title+'” 규칙을 삭제할까요?'))return;
      await tool('delete_rule',{project_id:project.id,rule_id:r.id});notify('규칙을 삭제했습니다.');await reload();
    },'danger-strong'));
    row.append(acts);
  }
  return row;
}

// A 사용/미사용 switch. Without edit rights it only shows the state.
function ruleSwitch(r,canEdit,onChange){
  const b=el('button',undefined,'rule-switch'+(r.enabled?' on':''));
  b.type='button';b.setAttribute('role','switch');b.setAttribute('aria-checked',String(r.enabled));
  b.setAttribute('aria-label','“'+r.title+'” 규칙 '+(r.enabled?'사용 중':'미사용'));
  b.append(el('span',undefined,'rule-switch-track'),el('span',r.enabled?'사용':'미사용','rule-switch-label'));
  if(!canEdit){b.disabled=true;return b;}
  b.addEventListener('click',async()=>{
    b.disabled=true;
    try{await onChange(!r.enabled);}catch(e){notify(e.message,true);b.disabled=false;}
  });
  return b;
}

// Opens the add/edit rule form in a modal dialog; it closes on success, Esc, 취소 or a backdrop click.
function openRuleDialog(parent,heading,submitTitle,rule,onSubmit){
  const dialog=el('dialog',undefined,'rule-dialog');
  const form=ruleForm(rule,submitTitle,async d=>{await onSubmit(d);dialog.close();},()=>dialog.close());
  dialog.append(el('h2',heading),form);
  dialog.addEventListener('close',()=>dialog.remove(),{once:true});
  dialog.addEventListener('click',e=>{if(e.target!==dialog)return;const r=dialog.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)dialog.close();});
  parent.append(dialog);dialog.showModal();form.querySelector('input[name="title"]')?.focus();
}

// Projects the caller can copy rules of this scope into: any other project for
// personal rules, and for project rules only those they own or administer.
function ruleCopyTargets(project,scope){
  return projectList.filter(p=>p.id!==project.id&&(scope==='personal'||p.role==='owner'||p.role==='admin'));
}

// Copies the chosen rules of one tab into another project (copy_rules). The
// current project is left as it is, so the page does not reload.
function openRuleCopyDialog(parent,project,scope,label,rules){
  const dialog=el('dialog',undefined,'rule-dialog rule-copy-dialog'),close=()=>dialog.close();
  dialog.append(el('h2',label+'을 다른 프로젝트로 복사'));
  const targets=ruleCopyTargets(project,scope);
  if(!targets.length){
    dialog.append(el('p',scope==='project'?'소유자 규칙은 내가 소유자이거나 관리자인 프로젝트로만 복사할 수 있습니다. 해당하는 다른 프로젝트가 없습니다.':'복사할 다른 프로젝트가 없습니다. 먼저 다른 프로젝트에 참여해 주세요.','empty'),btn('닫기',close));
  }else{
    const f=el('form',undefined,'rule-form');
    selectField(f,'복사할 프로젝트','target_project_id',targets.map(p=>[p.id,p.name]));
    const set=el('fieldset',undefined,'rule-copy-list');set.append(el('legend','복사할 규칙'));
    const boxes=rules.map(r=>{
      const l=el('label',undefined,'check'),i=el('input');i.type='checkbox';i.checked=true;i.value=r.id;
      l.append(i,el('span','['+(ruleCategoryLabels[r.category]||r.category)+'] '+r.title+(r.enabled?'':' (미사용)')));set.append(l);return i;
    });
    f.append(set,el('p','내용과 사용·미사용 상태를 그대로 복사합니다. 대상 프로젝트에 같은 종류·제목·내용의 규칙이 이미 있으면 건너뜁니다. 복사한 뒤에는 서로 따로 관리됩니다.','small muted'));
    formSubmit(f,'복사',async d=>{
      const rule_ids=boxes.filter(i=>i.checked).map(i=>i.value);
      if(!rule_ids.length)throw Error('복사할 규칙을 하나 이상 선택해 주세요.');
      const out=await tool('copy_rules',{source_project_id:project.id,target_project_id:d.target_project_id,scope,rule_ids});
      const name=targets.find(p=>p.id===d.target_project_id)?.name||'대상 프로젝트';
      notify('“'+name+'”에 규칙 '+out.copied.length+'개를 복사했습니다.'+(out.skipped_duplicates?' 이미 있는 규칙 '+out.skipped_duplicates+'개는 건너뛰었습니다.':''));
      close();
    });
    f.append(btn('취소',close));
    dialog.append(f);
  }
  dialog.addEventListener('close',()=>dialog.remove(),{once:true});
  dialog.addEventListener('click',e=>{if(e.target!==dialog)return;const r=dialog.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)dialog.close();});
  parent.append(dialog);dialog.showModal();
}

function ruleForm(r,submitTitle,onSubmit,onCancel){
  const f=el('form',undefined,'rule-form');
  const category=selectField(f,'종류','category',ruleCategoryOptions);category.value=r.category;
  const title=field(f,'제목','title','text',r.title);title.maxLength=200;
  const label=el('label','내용'),body=el('textarea');body.name='body';body.rows=4;body.required=true;body.maxLength=4000;body.value=r.body;label.append(body);f.append(label);
  formSubmit(f,submitTitle,onSubmit);
  if(onCancel)f.append(btn('취소',onCancel));
  return f;
}

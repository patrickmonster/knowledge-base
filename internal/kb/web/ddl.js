'use strict';

// DDL 스키마 page: collects table designs written in knowledge documents and
// lets people search tables and columns and read one table at a time.
//
// Sources, all read in the browser from documents the user can already read:
//   - ```sql (or postgresql/mysql/ddl…) code blocks: CREATE TABLE, ALTER TABLE
//     ADD/DROP COLUMN, CREATE INDEX, COMMENT ON TABLE/COLUMN;
//   - Markdown tables of the DDL design template: | 테이블 | …, | 테이블.컬럼 | …,
//     | 인덱스 | …, and | 컬럼 | … under a heading that names the table;
//   - tags table:<name>.
// Nothing is stored: the catalog is rebuilt from the documents each time.

const ddlSQLLanguages=new Set(['sql','ddl','postgresql','postgres','psql','pgsql','plpgsql','mysql','mariadb','sqlite','tsql','plsql','oracle']);
const ddlDocLimit=200;

// ddlUnquote removes identifier quotes: "x", `x`, [x].
function ddlUnquote(name){
  return String(name||'').split('.').map(p=>p.trim().replace(/^["`\[]|["`\]]$/g,'')).filter(Boolean).join('.');
}
// ddlKey is how tables match across documents: the last name part, lower case,
// so public.documents, "documents" and documents are the same table.
function ddlKey(name){
  const parts=ddlUnquote(name).split('.');
  return parts[parts.length-1].toLowerCase();
}

// ddlStripComments removes -- and /* */ comments outside quotes.
function ddlStripComments(sql){
  let out='', i=0;
  while(i<sql.length){
    const c=sql[i], n=sql[i+1];
    if(c==="'"||c==='"'||c==='`'){
      let j=i+1;
      while(j<sql.length){if(sql[j]===c){if(sql[j+1]===c){j+=2;continue;}break;}j++;}
      out+=sql.slice(i,j+1);i=j+1;continue;
    }
    if(c==='-'&&n==='-'){while(i<sql.length&&sql[i]!=='\n')i++;continue;}
    if(c==='#'&&(i===0||sql[i-1]==='\n')){while(i<sql.length&&sql[i]!=='\n')i++;continue;}
    if(c==='/'&&n==='*'){const end=sql.indexOf('*/',i+2);i=end<0?sql.length:end+2;out+=' ';continue;}
    out+=c;i++;
  }
  return out;
}

// ddlSplitTop splits text at sep outside quotes and parentheses.
function ddlSplitTop(text,sep){
  const parts=[];let depth=0, quote=null, start=0;
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(quote){if(c===quote){if(text[i+1]===quote){i++;continue;}quote=null;}continue;}
    if(c==="'"||c==='"'||c==='`'){quote=c;continue;}
    if(c==='(')depth++;
    else if(c===')')depth=Math.max(0,depth-1);
    else if(c===sep&&depth===0){parts.push(text.slice(start,i));start=i+1;}
  }
  parts.push(text.slice(start));
  return parts.map(p=>p.trim()).filter(Boolean);
}

// ddlMatchParen returns the index of the ) closing the ( at open.
function ddlMatchParen(text,open){
  let depth=0, quote=null;
  for(let i=open;i<text.length;i++){
    const c=text[i];
    if(quote){if(c===quote){if(text[i+1]===quote){i++;continue;}quote=null;}continue;}
    if(c==="'"||c==='"'||c==='`'){quote=c;continue;}
    if(c==='(')depth++;
    else if(c===')'){depth--;if(depth===0)return i;}
  }
  return -1;
}

const ddlName=String.raw`(?:"[^"]+"|\x60[^\x60]+\x60|\[[^\]]+\]|[\w$]+)(?:\s*\.\s*(?:"[^"]+"|\x60[^\x60]+\x60|\[[^\]]+\]|[\w$]+))*`;
const ddlColumnKeyword=/\s(?:NOT\s+NULL|NULL|DEFAULT|PRIMARY\s+KEY|REFERENCES|UNIQUE|CHECK|CONSTRAINT|GENERATED|COLLATE|AUTO_INCREMENT|AUTOINCREMENT|COMMENT|IDENTITY|ON\s+UPDATE|CHARACTER\s+SET|CHARSET|ENCODE|STORED|VIRTUAL)\b/i;
const ddlUnstring=s=>s.replace(/''/g,"'");
const ddlColumnList=s=>ddlSplitTop(s,',').map(c=>ddlUnquote(c.replace(/\s+(ASC|DESC)\b.*$/i,'').trim()));

// ddlParseColumn reads one column definition of CREATE TABLE or ADD COLUMN.
function ddlParseColumn(item){
  const m=item.match(new RegExp('^('+String.raw`"[^"]+"|\x60[^\x60]+\x60|\[[^\]]+\]|[\w$]+`+')\\s*([\\s\\S]*)$'));
  if(!m)return null;
  const rest=' '+m[2].trim(), cut=rest.search(ddlColumnKeyword);
  const type=(cut<0?rest:rest.slice(0,cut)).trim(), constraints=(cut<0?'':rest.slice(cut)).trim().replace(/\s+/g,' ');
  const comment=constraints.match(/COMMENT\s+'((?:[^']|'')*)'/i);
  const ref=constraints.match(new RegExp('REFERENCES\\s+('+ddlName+')\\s*(?:\\(([^)]*)\\))?','i'));
  return {
    name:ddlUnquote(m[1]),type:type.replace(/\s+/g,' '),
    constraints:constraints.replace(/\s*COMMENT\s+'(?:[^']|'')*'/i,'').trim(),
    comment:comment?ddlUnstring(comment[1]):'',
    pk:/PRIMARY\s+KEY/i.test(constraints),notNull:/NOT\s+NULL|PRIMARY\s+KEY/i.test(constraints),
    unique:/\bUNIQUE\b/i.test(constraints),
    references:ref?{table:ddlUnquote(ref[1]),columns:ref[2]?ddlColumnList(ref[2]):[]}:null,
  };
}

// ddlParseSQL reads DDL text into tables, indexes and changes in order.
// Statements it does not know are skipped.
function ddlParseSQL(sql){
  const out={tables:[],indexes:[],alters:[],comments:[]};
  for(const stmt of ddlSplitTop(ddlStripComments(sql),';')){
    const create=stmt.match(new RegExp('^CREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:(?:GLOBAL|LOCAL)\\s+)?(?:(?:TEMPORARY|TEMP|UNLOGGED)\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?('+ddlName+')\\s*\\(','i'));
    if(create){
      const open=create[0].length-1, close=ddlMatchParen(stmt,open);
      if(close<0)continue;
      const table={name:ddlUnquote(create[1]),columns:[],constraints:[],indexes:[],comment:'',statement:stmt.trim()+';'};
      for(const item of ddlSplitTop(stmt.slice(open+1,close),',')){
        const flat=item.replace(/\s+/g,' ');
        const key=flat.match(/^(UNIQUE\s+|FULLTEXT\s+|SPATIAL\s+)?(?:KEY|INDEX)\b\s*([^\s(]+)?\s*\(([^)]*)\)/i);
        if(key){
          table.indexes.push({name:key[2]?ddlUnquote(key[2]):'',table:table.name,columns:ddlColumnList(key[3]),unique:/^UNIQUE/i.test(key[1]||''),definition:flat});
          continue;
        }
        if(/^(CONSTRAINT|PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|EXCLUDE)\b/i.test(flat)){
          table.constraints.push(flat);continue;
        }
        const column=ddlParseColumn(item);
        if(column)table.columns.push(column);
      }
      const option=stmt.slice(close+1).match(/COMMENT\s*=?\s*'((?:[^']|'')*)'/i);
      if(option)table.comment=ddlUnstring(option[1]);
      ddlApplyTableConstraints(table);
      out.tables.push(table);
      continue;
    }
    const index=stmt.match(new RegExp('^CREATE\\s+(UNIQUE\\s+)?INDEX\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?('+ddlName+')?\\s*ON\\s+(?:ONLY\\s+)?('+ddlName+')\\s*(?:USING\\s+\\w+\\s*)?\\(','i'));
    if(index){
      const open=index[0].length-1, close=ddlMatchParen(stmt,open);
      out.indexes.push({name:index[2]?ddlUnquote(index[2]):'',table:ddlUnquote(index[3]),columns:close<0?[]:ddlColumnList(stmt.slice(open+1,close)),unique:!!index[1],definition:stmt.replace(/\s+/g,' ').trim()});
      continue;
    }
    const alter=stmt.match(new RegExp('^ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?('+ddlName+')\\s+([\\s\\S]*)$','i'));
    if(alter){
      const name=ddlUnquote(alter[1]), actions=[];
      for(const action of ddlSplitTop(alter[2],',')){
        const add=action.match(/^ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([\s\S]+)$/i);
        if(add&&!/^ADD\s+(CONSTRAINT|PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|INDEX|KEY)\b/i.test(action)){
          const column=ddlParseColumn(add[1]);
          if(column)actions.push({op:'add',column});
          continue;
        }
        const drop=action.match(/^DROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?("[^"]+"|`[^`]+`|[\w$]+)/i);
        if(drop&&!/^DROP\s+(CONSTRAINT|INDEX|KEY|PRIMARY|FOREIGN|DEFAULT)\b/i.test(action)){actions.push({op:'drop',column:ddlUnquote(drop[1])});continue;}
        const rename=action.match(/^RENAME\s+(?:COLUMN\s+)?("[^"]+"|`[^`]+`|[\w$]+)\s+TO\s+("[^"]+"|`[^`]+`|[\w$]+)/i);
        if(rename){actions.push({op:'rename',from:ddlUnquote(rename[1]),to:ddlUnquote(rename[2])});continue;}
        if(/^ADD\s/i.test(action))actions.push({op:'constraint',definition:action.replace(/^ADD\s+/i,'').replace(/\s+/g,' ')});
      }
      if(actions.length)out.alters.push({table:name,actions,statement:stmt.trim()+';'});
      continue;
    }
    const comment=stmt.match(new RegExp("^COMMENT\\s+ON\\s+(TABLE|COLUMN)\\s+("+ddlName+")\\s+IS\\s+'((?:[^']|'')*)'",'i'));
    if(comment){
      const target=ddlUnquote(comment[2]);
      if(/^table$/i.test(comment[1]))out.comments.push({table:target,text:ddlUnstring(comment[3])});
      else{const dot=target.lastIndexOf('.');if(dot>0)out.comments.push({table:target.slice(0,dot),column:target.slice(dot+1),text:ddlUnstring(comment[3])});}
    }
  }
  return out;
}

// ddlApplyTableConstraints marks columns named by table-level PRIMARY KEY,
// UNIQUE and FOREIGN KEY constraints.
function ddlApplyTableConstraints(table){
  const col=name=>table.columns.find(c=>c.name.toLowerCase()===name.toLowerCase());
  for(const c of table.constraints){
    const pk=c.match(/PRIMARY\s+KEY\s*\(([^)]*)\)/i);
    if(pk)for(const n of ddlColumnList(pk[1])){const x=col(n);if(x){x.pk=true;x.notNull=true;}}
    const uq=c.match(/^(?:CONSTRAINT\s+\S+\s+)?UNIQUE\s*(?:KEY\s+\S*\s*)?\(([^)]*)\)/i);
    if(uq){const names=ddlColumnList(uq[1]);if(names.length===1){const x=col(names[0]);if(x)x.unique=true;}}
    const fk=c.match(new RegExp('FOREIGN\\s+KEY\\s*\\(([^)]*)\\)\\s*REFERENCES\\s+('+ddlName+')\\s*(?:\\(([^)]*)\\))?','i'));
    if(fk){const from=ddlColumnList(fk[1]), to=fk[3]?ddlColumnList(fk[3]):[];from.forEach((n,i)=>{const x=col(n);if(x&&!x.references)x.references={table:ddlUnquote(fk[2]),columns:to[i]?[to[i]]:[]};});}
  }
}

// ddlCells splits one Markdown table row; \| stays in the cell.
function ddlCells(line){
  let s=line.trim();
  if(s.startsWith('|'))s=s.slice(1);
  if(s.endsWith('|')&&!s.endsWith('\\|'))s=s.slice(0,-1);
  return s.split(/(?<!\\)\|/).map(c=>c.trim().replace(/\\\|/g,'|'));
}
const ddlPlain=s=>String(s||'').replace(/\*\*|__/g,'').replace(/`/g,'').trim();
const ddlNorm=s=>ddlPlain(s).toLowerCase().replace(/\s+/g,'');
const ddlIdent=s=>{const t=ddlPlain(s);return /^[\w$."\[\]]+$/.test(t)&&/[A-Za-z_]/.test(t)?ddlUnquote(t):'';};
const ddlHeaderIs=(h,names)=>names.includes(ddlNorm(h));
const ddlTableHeaders=['테이블','table','테이블명','tablename','table_name','테이블이름'];
const ddlColumnHeaders=['컬럼','column','컬럼명','columnname','column_name','칼럼','필드','field','열'];
const ddlTableColumnHeaders=['테이블.컬럼','table.column','테이블.칼럼'];
const ddlTypeHeaders=['형식','타입','type','자료형','datatype','데이터타입','데이터형식'];
const ddlConstraintHeaders=['제약','제약조건','constraint','constraints','키','key','null','nullable'];
const ddlNoteHeaders=['이유','설명','비고','description','note','notes','comment','역할','용도','의미'];
const ddlIndexHeaders=['인덱스','index','인덱스명','indexname'];

// ddlHeadingTable finds the table a heading talks about: `name`, 테이블 name,
// or a heading that is only a name.
function ddlHeadingTable(text){
  const t=text.trim();
  const code=t.match(/`([^`]+)`/);
  if(code&&ddlIdent(code[1]))return ddlIdent(code[1]);
  const named=t.match(/(?:테이블|table)\s*[:：]?\s*([\w$."]+)/i);
  if(named&&ddlIdent(named[1]))return ddlIdent(named[1]);
  return ddlIdent(t.split(/\s+[—–(-]\s*|\s+\(/)[0]);
}

// ddlParseMarkdown reads a document body: SQL code blocks and the design
// tables. Rows that do not look like table or column names are skipped.
function ddlParseMarkdown(markdown){
  const out={sql:[],tables:[],columns:[],indexes:[]};
  const lines=String(markdown||'').split('\n');
  let fence=null, block=[], heading='';
  for(let i=0;i<lines.length;i++){
    const line=lines[i];
    if(fence){
      if(new RegExp('^ {0,3}'+fence.mark[0]+'{'+fence.mark.length+',}\\s*$').test(line)){
        const text=block.join('\n');
        if(ddlSQLLanguages.has(fence.lang)||(!fence.lang&&/\bcreate\s+table\b/i.test(text)))out.sql.push(text);
        fence=null;block=[];
      }else block.push(line);
      continue;
    }
    const open=line.match(/^ {0,3}(`{3,}|~{3,})\s*([\w+-]*)/);
    if(open){fence={mark:open[1],lang:open[2].toLowerCase()};continue;}
    const h=line.match(/^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/);
    if(h){heading=h[1];continue;}
    if(!line.trim().startsWith('|')||!/^\s*\|?\s*:?-{3,}/.test(lines[i+1]||''))continue;
    const header=ddlCells(line), rows=[];
    i+=2;
    while(i<lines.length&&lines[i].trim().startsWith('|')){rows.push(ddlCells(lines[i]));i++;}
    i--;
    const at=names=>header.findIndex(h=>ddlHeaderIs(h,names));
    const get=(row,names)=>{const k=at(names);return k<0?'':ddlPlain(row[k]);};
    const extra=(row,skip)=>header.map((h,k)=>skip.includes(k)||!ddlPlain(row[k])?null:[ddlPlain(h),ddlPlain(row[k])]).filter(Boolean);
    const tIdx=at(ddlTableHeaders), cIdx=at(ddlColumnHeaders), tcIdx=at(ddlTableColumnHeaders), iIdx=at(ddlIndexHeaders);
    if(tcIdx===0||(tIdx>=0&&cIdx>=0)){
      for(const row of rows){
        let table, column;
        if(tcIdx>=0){const v=ddlPlain(row[tcIdx]), dot=v.lastIndexOf('.');if(dot<1)continue;table=ddlIdent(v.slice(0,dot));column=ddlIdent(v.slice(dot+1));}
        else{table=ddlIdent(row[tIdx]);column=ddlIdent(row[cIdx]);}
        if(table&&column)out.columns.push({table,name:column,type:get(row,ddlTypeHeaders),constraints:get(row,ddlConstraintHeaders),note:get(row,ddlNoteHeaders)});
      }
    }else if(iIdx===0){
      for(const row of rows){
        const name=ddlPlain(row[0]), cols=cIdx>=0?ddlPlain(row[cIdx]):'';
        if(!name)continue;
        const on=cols.match(/^([\w$."]+)\s*\(([^)]*)\)/)||name.match(/\bON\s+([\w$."]+)\s*\(([^)]*)\)/i);
        const dotted=cols.match(/^([\w$"]+)\.[\w$"]+/);
        out.indexes.push({name:ddlUnquote(name.split(/\s/)[0]),table:on?ddlUnquote(on[1]):dotted?ddlUnquote(dotted[1]):'',columns:on?ddlColumnList(on[2]):cols?ddlColumnList(cols.replace(/^[\w$"]+\./,'')):[],unique:/unique|고유/i.test(row.join(' ')),definition:extra(row,[0]).map(([k,v])=>k+': '+v).join(' · ')});
      }
    }else if(tIdx===0){
      const role=header.findIndex((h,k)=>k>0&&ddlHeaderIs(h,ddlNoteHeaders));
      for(const row of rows){
        const name=ddlIdent(row[0]);
        if(name)out.tables.push({name,role:role>0?ddlPlain(row[role]):'',details:extra(row,[0,role])});
      }
    }else if(cIdx===0){
      const table=ddlHeadingTable(heading);
      if(table)for(const row of rows){
        const name=ddlIdent(row[0]);
        if(name)out.columns.push({table,name,type:get(row,ddlTypeHeaders),constraints:get(row,ddlConstraintHeaders),note:get(row,ddlNoteHeaders)});
      }
    }
  }
  return out;
}

// ddlBuildCatalog merges every document into one list of tables, in the
// order documents are given. A table keeps where each part came from.
function ddlBuildCatalog(docs){
  const tables=new Map();
  const ensure=(name,doc)=>{
    const key=ddlKey(name);
    if(!key)return null;
    let t=tables.get(key);
    if(!t){t={key,name:ddlUnquote(name),roles:[],comments:[],columns:new Map(),constraints:[],indexes:[],statements:[],dropped:[],sources:new Map()};tables.set(key,t);}
    if(doc&&!t.sources.has(doc.id))t.sources.set(doc.id,{doc,how:new Set()});
    return t;
  };
  const mark=(t,doc,how)=>{if(t&&doc)t.sources.get(doc.id).how.add(how);};
  const column=(t,c,doc,how)=>{
    const key=c.name.toLowerCase();
    let x=t.columns.get(key);
    if(!x){x={name:c.name,types:[],constraints:[],notes:[],pk:false,notNull:false,unique:false,references:null,docs:new Set(),how:new Set()};t.columns.set(key,x);}
    const add=(list,v)=>{if(v&&!list.includes(v))list.push(v);};
    add(x.types,c.type);add(x.constraints,c.constraints);add(x.notes,c.comment);add(x.notes,c.note);
    x.pk=x.pk||!!c.pk||/\bPK\b|PRIMARY/i.test(c.constraints||'');
    x.notNull=x.notNull||!!c.notNull||x.pk;
    x.unique=x.unique||!!c.unique;
    if(!x.references&&c.references)x.references=c.references;
    if(!x.references){const fk=String(c.constraints||'').match(/(?:FK|REFERENCES)\s*(?:→|->|:)?\s*([\w$"]+)(?:\.|\s*\()([\w$"]+)?/i);if(fk)x.references={table:ddlUnquote(fk[1]),columns:fk[2]?[ddlUnquote(fk[2])]:[]};}
    x.docs.add(doc.id);x.how.add(how);
    return x;
  };
  const index=(t,ix,doc)=>{if(!t.indexes.some(i=>i.name&&i.name===ix.name&&i.table===ix.table))t.indexes.push({...ix,doc});};
  for(const doc of docs){
    const parsed=ddlParseMarkdown(doc.content);
    for(const tag of doc.tags||[]){const m=String(tag).match(/^table:(.+)$/i);if(m&&ddlIdent(m[1]))mark(ensure(m[1],doc),doc,'태그');}
    for(const sql of parsed.sql){
      const p=ddlParseSQL(sql);
      for(const def of p.tables){
        const t=ensure(def.name,doc);mark(t,doc,'SQL');
        if(def.comment&&!t.comments.includes(def.comment))t.comments.push(def.comment);
        for(const c of def.columns)column(t,c,doc,'SQL');
        for(const c of def.constraints)if(!t.constraints.includes(c))t.constraints.push(c);
        for(const ix of def.indexes)index(t,ix,doc);
        t.statements.push({doc,text:def.statement});
      }
      for(const ix of p.indexes){const t=ensure(ix.table,doc);mark(t,doc,'SQL');index(t,ix,doc);t.statements.push({doc,text:ix.definition+';'});}
      for(const a of p.alters){
        const t=ensure(a.table,doc);mark(t,doc,'SQL');
        for(const act of a.actions){
          if(act.op==='add')column(t,act.column,doc,'SQL');
          else if(act.op==='drop'){t.columns.delete(act.column.toLowerCase());if(!t.dropped.includes(act.column))t.dropped.push(act.column);}
          else if(act.op==='rename'){const x=t.columns.get(act.from.toLowerCase());if(x){t.columns.delete(act.from.toLowerCase());x.notes.push('이전 이름 '+act.from);x.name=act.to;t.columns.set(act.to.toLowerCase(),x);}}
          else if(!t.constraints.includes(act.definition))t.constraints.push(act.definition);
        }
        t.statements.push({doc,text:a.statement});
      }
      for(const c of p.comments){
        const t=ensure(c.table,doc);mark(t,doc,'SQL');
        if(c.column){const x=t.columns.get(c.column.toLowerCase());if(x&&!x.notes.includes(c.text))x.notes.push(c.text);}
        else if(!t.comments.includes(c.text))t.comments.push(c.text);
      }
    }
    for(const row of parsed.tables){const t=ensure(row.name,doc);mark(t,doc,'설계표');if(row.role&&!t.roles.includes(row.role))t.roles.push(row.role);for(const [k,v]of row.details)if(!t.roles.includes(k+': '+v))t.roles.push(k+': '+v);}
    for(const c of parsed.columns){const t=ensure(c.table,doc);mark(t,doc,'설계표');column(t,c,doc,'설계표');}
    for(const ix of parsed.indexes){if(!ix.table)continue;const t=ensure(ix.table,doc);mark(t,doc,'설계표');index(t,ix,doc);}
  }
  // Foreign keys seen from the other side.
  const referencedBy=new Map();
  for(const t of tables.values())for(const c of t.columns.values())if(c.references){
    const k=ddlKey(c.references.table);
    if(!referencedBy.has(k))referencedBy.set(k,[]);
    referencedBy.get(k).push({table:t.name,column:c.name,to:c.references.columns[0]||''});
  }
  for(const t of tables.values())t.referencedBy=referencedBy.get(t.key)||[];
  return [...tables.values()].sort((a,b)=>a.name.localeCompare(b.name));
}

// ddlMatch tells whether a table matches the search and which columns did.
function ddlMatch(t,query){
  const q=query.trim().toLowerCase();
  if(!q)return {hit:true,columns:[]};
  const columns=[...t.columns.values()].filter(c=>c.name.toLowerCase().includes(q)||c.notes.some(n=>n.toLowerCase().includes(q))).map(c=>c.name);
  const own=t.name.toLowerCase().includes(q)||t.roles.some(r=>r.toLowerCase().includes(q))||t.comments.some(r=>r.toLowerCase().includes(q));
  return {hit:own||columns.length>0,columns};
}

async function ddlPage(){
  const focus=takePageFocus('schema');
  const project=projectList.find(p=>p.id===currentProjectID);
  const root=el('div',undefined,'ddl-page');
  if(!project){root.append(el('p','먼저 프로젝트에 참여해 주세요.','empty'));return root;}
  const projectID=project.id;
  const controls=card();
  const form=el('form',undefined,'actions ddl-search');
  const query=field(form,'테이블 · 컬럼 검색','query','search',focus?.query||'');
  query.required=false;query.maxLength=200;query.placeholder='예: documents, project_id';
  const status=selectField(form,'문서 상태','status',[['active','확정된 문서'],['draft','검토 대기'],['archived','보관']]);
  formSubmit(form,'검색',async()=>{if(status.value!==loadedStatus)await load();show();});
  controls.append(form,el('p','태그 DDL설계서·스키마가 붙은 문서와 본문에 CREATE TABLE이 있는 문서에서 테이블을 모읍니다. sql 코드 블록(CREATE TABLE·ALTER TABLE·CREATE INDEX·COMMENT ON), 설계서 표(테이블 / 테이블.컬럼 / 인덱스, 테이블 이름 제목 아래의 컬럼 표), table:<이름> 태그를 읽습니다.','small muted'));
  const view=el('div');
  root.append(controls,view);
  let catalog=[], docs=[], loadedStatus=null, truncated=false, ticket=0;
  query.addEventListener('input',()=>{if(loadedStatus===status.value)show();});

  async function load(){
    const mine=++ticket, st=status.value;
    view.replaceChildren(el('p','설계 문서를 불러오는 중…','muted'));
    const found=new Map();
    const take=d=>{const id=d.id||d.document_id;if(id&&!found.has(id))found.set(id,{id,title:d.title,kind:d.kind,status:d.status,tags:d.tags||[],updated_at:d.updated_at});};
    for(const tag of ['DDL설계서','스키마']){
      for(let offset=0;offset<ddlDocLimit;offset+=100){
        const batch=await tool('list_documents',{project_id:projectID,status:st,tags:[tag],limit:100,offset});
        batch.forEach(take);if(batch.length<100)break;
      }
    }
    let offset=0;
    for(let page=0;page<4&&offset!==null&&found.size<ddlDocLimit;page++){
      const r=await tool('grep_documents',{project_id:projectID,pattern:'create table',status:st,limit:50,offset,max_matches:1});
      (r.documents||[]).forEach(take);
      offset=r.has_more?(r.next_offset??offset+50):null;
    }
    const list=[...found.values()];
    truncated=list.length>ddlDocLimit;
    const wanted=list.slice(0,ddlDocLimit);
    let done=0;
    const progress=el('p','','muted');view.replaceChildren(progress);
    const read=async d=>{const full=await tool('get_document',{project_id:projectID,document_id:d.id});done++;progress.textContent=`설계 문서 읽는 중… ${done}/${wanted.length}`;return {...d,content:full.content,tags:full.tags||d.tags,revision:full.revision,title:full.title};};
    const out=[];
    for(let i=0;i<wanted.length;i+=6)out.push(...await Promise.all(wanted.slice(i,i+6).map(d=>read(d).catch(()=>null))));
    if(mine!==ticket)return;
    docs=out.filter(Boolean);
    catalog=ddlBuildCatalog(docs);
    loadedStatus=st;
  }

  function docButton(d){
    const b=btn(d.title,()=>openPage('documents',{project_id:projectID,document_id:d.id}),'secondary ddl-doc-link');
    b.title='지식 문서에서 열기';return b;
  }
  function tableName(t,matched){
    const cell=el('div',undefined,'ddl-name');
    const name=el('strong');name.append(el('code',t.name));cell.append(name);
    if(t.dropped.length)cell.append(el('span','삭제된 컬럼 '+t.dropped.length,'pill'));
    if(matched.length)cell.append(el('p','컬럼 일치: '+matched.join(', '),'small ddl-hit'));
    return cell;
  }
  function show(){
    const q=query.value;
    const rows=catalog.map(t=>({t,m:ddlMatch(t,q)})).filter(x=>x.m.hit);
    const columnCount=catalog.reduce((n,t)=>n+t.columns.size,0);
    const summary=el('p',`설계 문서 ${docs.length}건 · 테이블 ${catalog.length}개 · 컬럼 ${columnCount}개`+(q.trim()?` · 검색 결과 ${rows.length}개`:''),'muted');
    const list=card('테이블');
    if(!catalog.length)list.append(el('p','테이블을 찾지 못했습니다. 설계서에 ```sql CREATE TABLE 블록이나 | 테이블.컬럼 | 표를 넣거나 table:<이름> 태그를 달아 주세요.','empty'));
    else{
      const wrap=table(['테이블','설명','컬럼','출처 문서'],rows.map(({t,m})=>{
        const src=el('div',undefined,'ddl-sources');
        for(const s of t.sources.values())src.append(el('span',s.doc.title,'small'));
        return [tableName(t,m.columns),(t.comments[0]||t.roles[0]||'—'),String(t.columns.size||'—'),src];
      }));
      wrap.classList.add('ddl-table');
      wrap.querySelectorAll('tbody tr').forEach((tr,i)=>{
        const t=rows[i].t;
        tr.tabIndex=0;tr.setAttribute('role','button');tr.setAttribute('aria-label',t.name+' 테이블 열기');
        tr.addEventListener('click',()=>openTable(t,rows[i].m.columns));
        tr.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();openTable(t,rows[i].m.columns);}});
      });
      list.append(wrap);
    }
    const parts=[summary];
    if(truncated)parts.push(el('p',`문서가 많아 앞의 ${ddlDocLimit}건만 읽었습니다. 태그로 범위를 줄여 주세요.`,'small muted'));
    parts.push(list);
    // Work histories carry the 스키마 tag too; list them only when they define tables.
    const used=docs.filter(d=>catalog.some(t=>t.sources.has(d.id))||(d.kind!=='history'&&(d.tags||[]).some(x=>/^(DDL설계서|스키마)$/i.test(x))));
    const docCard=card('설계 문서');
    if(!used.length)docCard.append(el('p','태그 DDL설계서·스키마가 붙은 문서가 없습니다.','empty'));
    else docCard.append(table(['문서','종류','테이블','수정'],used.map(d=>[docButton(d),(typeof documentKinds==='undefined'?d.kind:documentKinds[d.kind]||d.kind),String(catalog.filter(t=>t.sources.has(d.id)).length),d.updated_at?new Date(d.updated_at).toLocaleDateString():'—'])));
    parts.push(docCard);
    const q2=q.trim().toLowerCase();
    if(q2){
      const hits=[];
      for(const d of used){
        const lines=String(d.content||'').split('\n').map((text,n)=>({text,n:n+1})).filter(l=>l.text.toLowerCase().includes(q2)).slice(0,5);
        if(lines.length)hits.push([docButton(d),(()=>{const box=el('div');for(const l of lines)box.append(el('p',l.n+': '+l.text.trim().slice(0,240),'small ddl-line'));return box;})()]);
      }
      const textCard=card('설계 문서 본문 일치');
      textCard.append(table(['문서','일치한 줄'],hits));
      parts.push(textCard);
    }
    view.replaceChildren(...parts);
  }

  function openTable(t,matched=[]){
    const dialog=el('dialog',undefined,'document-dialog ddl-dialog'), close=btn('닫기',()=>dialog.close(),'secondary');
    const head=el('div',undefined,'document-dialog-head');
    const title=el('strong');title.append(el('code',t.name));
    head.append(title,close);
    const body=el('div',undefined,'ddl-detail');
    for(const c of t.comments)body.append(el('p',c));
    const roles=t.roles.filter(r=>!t.comments.includes(r));
    if(roles.length)body.append(el('p',roles.join(' · '),'small muted'));
    const flags=c=>{const box=el('div',undefined,'ddl-flags');if(c.pk)box.append(el('span','PK','pill ddl-pk'));if(c.references)box.append(el('span','FK → '+c.references.table+(c.references.columns[0]?'.'+c.references.columns[0]:''),'pill ddl-fk'));if(c.unique&&!c.pk)box.append(el('span','UNIQUE','pill'));if(c.notNull&&!c.pk)box.append(el('span','NOT NULL','pill'));const rest=c.constraints.map(x=>x.replace(/PRIMARY\s+KEY/ig,'').replace(/NOT\s+NULL/ig,'').replace(/REFERENCES\s+[^\s(]+\s*(\([^)]*\))?/ig,'').replace(/\s+/g,' ').trim()).filter(Boolean).join(' / ');if(rest)box.append(el('span',rest,'small muted'));return box;};
    const typeCell=c=>{const box=el('div');box.append(el('code',c.types[0]||'—'));if(c.types.length>1){const p=el('span','형식 불일치','pill stale');p.title='문서마다 다른 형식: '+c.types.join(', ');box.append(p);}return box;};
    const cols=[...t.columns.values()];
    const docTitle=id=>t.sources.get(id)?.doc.title||id;
    const colWrap=table(['컬럼','형식','제약','설명','출처'],cols.map(c=>[el('code',c.name),typeCell(c),flags(c),c.notes.join(' / ')||'—',[...c.docs].map(docTitle).join(', ')]));
    colWrap.querySelectorAll('tbody tr').forEach((tr,i)=>{if(matched.includes(cols[i].name))tr.classList.add('ddl-match');});
    const colSection=el('section');colSection.append(el('h3',`컬럼 ${cols.length}개`),colWrap);
    if(t.dropped.length)colSection.append(el('p','ALTER TABLE로 삭제된 컬럼: '+t.dropped.join(', '),'small muted'));
    body.append(colSection);
    if(t.constraints.length){const s=el('section');s.append(el('h3','테이블 제약'));const ul=el('ul');t.constraints.forEach(c=>ul.append(el('li',c)));s.append(ul);body.append(s);}
    if(t.indexes.length){const s=el('section');s.append(el('h3','인덱스'),table(['인덱스','컬럼','고유','정의'],t.indexes.map(i=>[el('code',i.name||'(이름 없음)'),i.columns.join(', ')||'—',i.unique?'예':'—',i.definition||'—'])));body.append(s);}
    const refs=cols.filter(c=>c.references);
    if(refs.length||t.referencedBy.length){
      const s=el('section');s.append(el('h3','관계'));const ul=el('ul');
      for(const c of refs)ul.append(el('li',`${t.name}.${c.name} → ${c.references.table}${c.references.columns[0]?'.'+c.references.columns[0]:''}`));
      for(const r of t.referencedBy)ul.append(el('li',`${r.table}.${r.column} → ${t.name}${r.to?'.'+r.to:''}`));
      s.append(ul);body.append(s);
    }
    if(t.statements.length){
      const s=el('section');s.append(el('h3','원본 DDL'));
      for(const st of t.statements){s.append(el('p',st.doc.title,'small muted'));s.append(renderMarkdown('```sql\n'+st.text+'\n```','vector-content',{projectId:projectID}));}
      body.append(s);
    }
    const src=el('section');src.append(el('h3','출처 문서'));
    const actions=el('div',undefined,'actions');
    for(const x of t.sources.values()){const b=docButton(x.doc);b.textContent=`${x.doc.title} (${[...x.how].join('·')||'언급'})`;actions.append(b);}
    src.append(actions);body.append(src);
    dialog.append(head,body);
    dialog.addEventListener('close',()=>dialog.remove(),{once:true});
    dialog.addEventListener('click',e=>{if(e.target!==dialog)return;const r=dialog.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)dialog.close();});
    root.append(dialog);dialog.showModal();close.focus();
  }

  await load();
  show();
  if(focus?.table){const t=catalog.find(x=>x.key===ddlKey(focus.table));if(t)setTimeout(()=>{if(root.isConnected)openTable(t);},0);}
  return root;
}

if(typeof module!=='undefined')module.exports={ddlParseSQL,ddlParseMarkdown,ddlBuildCatalog,ddlMatch,ddlKey,ddlStripComments};

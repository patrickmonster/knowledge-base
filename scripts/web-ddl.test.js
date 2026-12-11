'use strict';
// Unit tests for the DDL 스키마 page's parser (internal/kb/web/ddl.js), and
// one console test that the page lists a table and opens it.
// Run: node --test scripts/
const test=require('node:test');
const assert=require('node:assert');
const {ddlParseSQL,ddlParseMarkdown,ddlBuildCatalog,ddlMatch,ddlKey}=require('../internal/kb/web/ddl.js');
const {openConsole}=require('./web-harness.js');
const {mockAPI}=require('./web-fixtures.js');

const fence=(lang,body)=>'```'+lang+'\n'+body+'\n```';

test('PostgreSQL CREATE TABLE: columns, keys, references and comments',()=>{
  const p=ddlParseSQL(`-- 문서
CREATE TABLE IF NOT EXISTS public."documents" (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title text NOT NULL CHECK (char_length(title) <= 300), /* 제목 */
  amount numeric(10, 2),
  CONSTRAINT documents_uq UNIQUE (project_id, title)
);
CREATE UNIQUE INDEX CONCURRENTLY documents_title ON documents USING btree (project_id, lower(title));
ALTER TABLE documents ADD COLUMN area_id uuid, DROP COLUMN amount;
COMMENT ON COLUMN documents.title IS 'It''s the title';`);
  assert.strictEqual(p.tables.length,1);
  const t=p.tables[0];
  assert.strictEqual(t.name,'public.documents');
  assert.deepStrictEqual(t.columns.map(c=>[c.name,c.type]),[['id','uuid'],['project_id','uuid'],['title','text'],['amount','numeric(10, 2)']]);
  assert.ok(t.columns[0].pk);
  assert.deepStrictEqual(t.columns[1].references,{table:'projects',columns:['id']});
  assert.ok(t.columns[1].notNull);
  assert.deepStrictEqual(t.constraints,['CONSTRAINT documents_uq UNIQUE (project_id, title)']);
  assert.deepStrictEqual(p.indexes[0],{name:'documents_title',table:'documents',columns:['project_id','lower(title)'],unique:true,definition:'CREATE UNIQUE INDEX CONCURRENTLY documents_title ON documents USING btree (project_id, lower(title))'});
  assert.deepStrictEqual(p.alters[0].actions.map(a=>a.op),['add','drop']);
  assert.deepStrictEqual(p.comments,[{table:'documents',column:'title',text:"It's the title"}]);
});

test('MySQL CREATE TABLE: backticks, inline comments, KEY lines and table constraints',()=>{
  const t=ddlParseSQL("CREATE TABLE `orders` (\n `id` bigint unsigned NOT NULL AUTO_INCREMENT COMMENT '주문 ID',\n `user_id` bigint NOT NULL,\n PRIMARY KEY (`id`),\n UNIQUE KEY uk_user (`user_id`),\n KEY idx_user (user_id),\n CONSTRAINT fk_user FOREIGN KEY (user_id) REFERENCES users (id)\n) ENGINE=InnoDB COMMENT='주문';").tables[0];
  assert.strictEqual(t.name,'orders');
  assert.strictEqual(t.comment,'주문');
  assert.deepStrictEqual(t.columns.map(c=>[c.name,c.type,c.comment]),[['id','bigint unsigned','주문 ID'],['user_id','bigint','']]);
  assert.ok(t.columns[0].pk,'table PRIMARY KEY marks the column');
  assert.deepStrictEqual(t.columns[1].references,{table:'users',columns:['id']});
  assert.deepStrictEqual(t.indexes.map(i=>[i.name,i.unique]),[['uk_user',true],['idx_user',false]]);
});

test('Markdown: SQL blocks and design tables, nothing from other code blocks',()=>{
  const md=['# 스키마',
    '| 테이블 | 역할 | 행 단위 |','| --- | --- | --- |','| `documents` | 지식 문서 | 문서 1건 |','| 설명 문장 | 무시 | - |','',
    '| 테이블.컬럼 | 형식 | 제약 | 이유 |','|---|---|---|---|','| documents.kind | text | CHECK | 종류 제한 |','',
    '| 인덱스 | 컬럼 | 쓰는 쿼리 |','|---|---|---|','| documents_kind | documents(project_id, kind) | 목록 |','',
    '### `users` 테이블','| 컬럼 | 타입 | 설명 |','|---|---|---|','| email | text | 로그인 |','',
    fence('sql','CREATE TABLE a (id int);'),fence('','CREATE TABLE b (id int);'),fence('','| 테이블 | 역할 |\n|---|---|\n| c | x |'),fence('js','CREATE TABLE d (id int);'),
  ].join('\n');
  const p=ddlParseMarkdown(md);
  assert.deepStrictEqual(p.sql,['CREATE TABLE a (id int);','CREATE TABLE b (id int);']);
  assert.deepStrictEqual(p.tables.map(t=>[t.name,t.role]),[['documents','지식 문서']]);
  assert.deepStrictEqual(p.columns.map(c=>[c.table,c.name,c.type,c.note]),[['documents','kind','text','종류 제한'],['users','email','text','로그인']]);
  assert.deepStrictEqual(p.indexes.map(i=>[i.name,i.table,i.columns]),[['documents_kind','documents',['project_id','kind']]]);
});

test('catalog merges documents by table name and tracks sources, drops and references',()=>{
  const a={id:'a',title:'설계 A',tags:['table:projects'],content:fence('sql','CREATE TABLE public.documents (id uuid PRIMARY KEY, project_id uuid REFERENCES projects(id), amount int);\nALTER TABLE documents DROP COLUMN amount;')};
  const b={id:'b',title:'설계 B',tags:[],content:'| 테이블.컬럼 | 형식 | 제약 | 이유 |\n|---|---|---|---|\n| documents.id | bigint | PK | 다른 형식 |\n| documents.kind | text | | 종류 |'};
  const cat=ddlBuildCatalog([a,b]);
  assert.deepStrictEqual(cat.map(t=>t.name),['projects','public.documents'],'sorted by name');
  const docs=cat.find(t=>t.key==='documents');
  assert.deepStrictEqual([...docs.sources.keys()],['a','b']);
  assert.deepStrictEqual([...docs.columns.keys()],['id','project_id','kind']);
  assert.deepStrictEqual(docs.columns.get('id').types,['uuid','bigint'],'conflicting types are kept to show');
  assert.deepStrictEqual(docs.dropped,['amount']);
  assert.deepStrictEqual(cat.find(t=>t.key==='projects').referencedBy,[{table:'public.documents',column:'project_id',to:'id'}]);
  assert.deepStrictEqual(ddlMatch(docs,'PROJECT'),{hit:true,columns:['project_id']});
  assert.deepStrictEqual(ddlMatch(docs,'종류'),{hit:true,columns:['kind']});
  assert.strictEqual(ddlMatch(docs,'zzz').hit,false);
  assert.strictEqual(ddlKey('"Public"."Documents"'),'documents');
});

test('the DDL page lists tables from design documents and opens one',async t=>{
  const c=await openConsole(mockAPI('full'));
  t.after(()=>c.close());
  await c.call('render','schema');
  await c.settle();
  assert.deepStrictEqual([...c.problems,...c.faults()],[]);
  const rows=[...c.document.querySelectorAll('.ddl-table tbody tr')];
  assert.deepStrictEqual(rows.map(r=>r.querySelector('code').textContent),['documents','projects']);
  rows[0].dispatchEvent(new c.window.MouseEvent('click',{bubbles:true}));
  await c.settle();
  const dialog=c.document.querySelector('dialog.ddl-dialog[open]');
  assert.ok(dialog,'table dialog opens');
  assert.deepStrictEqual([...dialog.querySelectorAll('section:first-of-type tbody tr td:first-child code')].map(n=>n.textContent),['id','project_id','kind']);
  assert.match(dialog.textContent,/FK → projects\.id/);
  assert.match(dialog.textContent,/documents_project/);
  const input=c.document.querySelector('.ddl-search input[name="query"]');
  input.value='kind';input.dispatchEvent(new c.window.Event('input'));
  assert.deepStrictEqual([...c.document.querySelectorAll('.ddl-table tbody tr code')].map(n=>n.textContent),['documents']);
  assert.match(c.document.querySelector('#page').textContent,/컬럼 일치: kind/);
});

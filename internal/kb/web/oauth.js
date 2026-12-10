'use strict';
// MCP OAuth consent page. The client sends the browser to /oauth/authorize,
// which forwards here with the same query. Every call below is same-origin,
// so the SameSite=Strict session cookie applies.
(()=>{
const $=s=>document.querySelector(s);
const params=new URLSearchParams(location.search);
const fields=['client_id','redirect_uri','response_type','state','scope','resource','code_challenge','code_challenge_method'];
const request={};for(const f of fields){const v=params.get(f);if(v!==null)request[f]=v;}
let csrf=null;
function status(text,error=false){const p=$('#oauth-status');p.textContent=text;p.className=error?'error':'muted';p.hidden=!text;}
async function call(path,data){const r=await fetch(path,{method:data===undefined?'GET':'POST',headers:{'Content-Type':'application/json',...(csrf?{'X-CSRF-Token':csrf}:{})},...(data===undefined?{}:{body:JSON.stringify(data)})});let body={};try{body=await r.json();}catch{}if(!r.ok){const e=Error(body.error?.message||'요청을 처리하지 못했습니다.');e.status=r.status;throw e;}return body.data;}
function show(id){for(const f of ['#login-form','#mfa-form','#consent-form'])$(f).hidden=f!==id;}
async function start(){
  if(params.get('error')==='invalid_client'||!request.client_id){show(null);status('등록되지 않은 클라이언트이거나 리디렉션 주소가 일치하지 않습니다. 연결하려는 앱에서 다시 시도하세요.',true);return;}
  try{const me=await call('/api/me');csrf=me.csrf_token;}catch(e){if(e.status===401){show('#login-form');status('');return;}status(e.message,true);return;}
  try{
    const d=await call('/api/oauth/authorization',request);
    $('#consent-title').textContent=`'${d.client_name}' 앱이 지식베이스 연결을 요청합니다`;
    $('#consent-user').textContent=`로그인 계정: ${d.user.name} (${d.user.email})`;
    $('#consent-redirect').textContent=`승인 후 이동할 주소: ${d.redirect_host}`;
    show('#consent-form');status('');
  }catch(e){show(null);status(e.message,true);}
}
async function decide(approve){
  const buttons=document.querySelectorAll('#consent-form button');buttons.forEach(b=>b.disabled=true);
  try{const d=await call('/api/oauth/authorization',{...request,decide:true,approve,access:$('#consent-form select[name=access]').value});status(approve?'승인했습니다. 앱으로 돌아갑니다…':'거부했습니다. 앱으로 돌아갑니다…');show(null);location.assign(d.redirect_to);}
  catch(e){status(e.message,true);buttons.forEach(b=>b.disabled=false);}
}
$('#consent-form').addEventListener('submit',e=>{e.preventDefault();decide(true);});
$('#deny').addEventListener('click',()=>decide(false));
$('#login-form').addEventListener('submit',async e=>{e.preventDefault();const b=e.target.querySelector('button');b.disabled=true;
  try{const r=await call('/api/login',Object.fromEntries(new FormData(e.target)));e.target.reset();if(r.mfa_required){show('#mfa-form');return;}await start();}
  catch(err){status(err.message,true);}finally{b.disabled=false;}});
$('#mfa-form').addEventListener('submit',async e=>{e.preventDefault();const b=e.target.querySelector('button');b.disabled=true;
  try{await call('/api/login/mfa',Object.fromEntries(new FormData(e.target)));e.target.reset();await start();}
  catch(err){status(err.message,true);}finally{b.disabled=false;}});
start();
})();

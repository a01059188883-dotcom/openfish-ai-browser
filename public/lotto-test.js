(()=>{
"use strict";
const $=id=>document.getElementById(id);
const LOTTO_URL="https://korea-lotto-3vx.pages.dev/";
const SESSION_KEY="openfish.lotto-test.session";
let session=sessionStorage.getItem(SESSION_KEY)||"";
if(!/^[a-zA-Z0-9_-]{8,80}$/.test(session)){session=crypto.randomUUID();sessionStorage.setItem(SESSION_KEY,session)}
let latest=null,checks=[],authenticated=false;
const say=(text,kind="")=>{const el=$("message");el.textContent=text;el.className="status "+kind};
async function api(path,body){
 const response=await fetch(path,{method:body===undefined?"GET":"POST",credentials:"same-origin",cache:"no-store",headers:{"x-openfish-session":session,...(body===undefined?{}:{"content-type":"application/json"})},body:body===undefined?undefined:JSON.stringify(body)});
 const data=await response.json().catch(()=>({}));
 if(!response.ok){if(response.status===401)throw Error("登录状态失效，请先进入管理页面登录。");if(response.status===429||data.code==="BROWSER_LIMIT"){const q=data.browserLimits||{};const info=q.maxConcurrentSessions==null?"":" 当前活动会话 "+(q.activeSessionCount??"未知")+"/"+q.maxConcurrentSessions+"；可新建额度 "+(q.allowedBrowserAcquisitions??"未知")+"；下一次可创建等待 "+(q.timeUntilNextAllowedBrowserAcquisition??"未知")+" 秒。";throw Error((data.error||"云端浏览器正在限流。")+info+" 建议 "+(data.retryAfterSeconds||60)+" 秒后重试。");}throw Error(data.error||("HTTP "+response.status))}
 return data;
}
async function checkLogin(){
 try{const r=await fetch("/api/auth/me",{credentials:"same-origin",cache:"no-store"});const d=await r.json();authenticated=!!d.authenticated;$("connection").textContent=authenticated?"已登录":"需要登录";$("connection").className="pill "+(authenticated?"good":"");$("openLotto").disabled=!authenticated;say(authenticated?"已登录，可以启动独立云端浏览器。":"请先点“账号登录 / 管理”完成一次登录。",authenticated?"good":"");}
 catch(e){authenticated=false;$("connection").textContent="连接失败";say("无法检查登录状态："+e.message,"bad")}
}
function renderSnapshot(data){
 latest=data;
 $("pageState").textContent=data.title||"页面已打开";$("pageState").className="pill good";
 const host=$("viewport");host.replaceChildren();
 if(data.screenshot){const img=document.createElement("img");img.alt="Lotto 云端网页实时截图";img.src="data:image/jpeg;base64,"+data.screenshot;host.append(img)}
 else{host.textContent="当前网页未返回截图"}
 $("refresh").disabled=false;$("close").disabled=false;$("runChecks").disabled=false;$("refreshControls").disabled=false;$("copyReport").disabled=false;
 renderControls(data.controls||[]);
}
function renderControls(items){
 const host=$("controls");host.replaceChildren();
 const safeLabel=label=>/生成|推荐|筛选|查询|搜索|打开|切换|下一组|上一组|查看|详情|历史|号码池|返回|刷新|생성|추천|조회|검색|열기|다음|이전/i.test(label)&&!/购买|投注|支付|付款|确认|提交|删除|清空|구매|구입|결제|제출|삭제|확인/i.test(label);
 const buttons=items.filter(x=>x.tag==="button"&&x.label&&!x.disabled&&safeLabel(x.label)).slice(0,30);
 if(!buttons.length){host.textContent="没有检测到可点击按钮。可使用上方网页截图点按操作。";return}
 for(const item of buttons){const b=document.createElement("button");b.textContent=item.label;b.addEventListener("click",async()=>{if(!confirm("确认在 Lotto 云端网页中点击“"+item.label+"”？"))return;await act({action:"clickText",text:item.label})});host.append(b)}
}
async function navigate(){
 if(!authenticated)throw Error("请先登录 OpenFish 管理后台。");
 say("正在启动云端浏览器并打开 Lotto…");
 $("openLotto").disabled=true;
 try{const d=await api("/api/cloud-browser/navigate",{url:LOTTO_URL});renderSnapshot(d);say("Lotto 网站已在云端浏览器打开。","good");}
 catch(e){say(e.message,"bad");if(/限流/.test(e.message)){ $("openLotto").disabled=true;setTimeout(()=>{ $("openLotto").disabled=!authenticated;say("可以重新尝试启动云端浏览器。","");},60000);}else $("openLotto").disabled=false;throw e}
}
async function view(){const d=await api("/api/cloud-browser/view");renderSnapshot(d);return d}
async function act(payload){try{say("正在执行浏览器操作…");const d=await api("/api/cloud-browser/action",payload);renderSnapshot(d);say("操作完成。","good");return d}catch(e){say(e.message,"bad");throw e}}
function addCheck(name,ok,detail){checks.push({name,ok,detail});}
async function runChecks(){
 const button=$("runChecks");button.disabled=true;checks=[];
 try{
  const d=await view();const text=String(d.text||"");const title=String(d.title||"");
  let pageHost="";try{pageHost=new URL(d.url||"").hostname}catch{}
  addCheck("网页成功加载",pageHost==="korea-lotto-3vx.pages.dev","当前地址："+(d.url||"未知"));
  addCheck("页面标题可读取",!!title,title||"未读取到标题");
  addCheck("页面有可见内容",text.trim().length>80,"读取到 "+text.trim().length+" 个可见文本字符");
  addCheck("Lotto 相关内容",/Lotto|로또|彩票|号码|开奖/i.test(title+" "+text),"检查页面文字中是否存在 Lotto 业务内容");
  addCheck("号码生成入口",/生成号码|生成|번호 생성|번호발행|추천번호/i.test(text),"按页面可见文字查找生成入口；没有匹配时请查看控件列表");
  addCheck("年金彩票入口",/연금복권|年金|720\+/i.test(text),"按页面可见文字查找 연금복권720+ 入口");
  const controls=d.controls||[];
  addCheck("检测到可交互控件",controls.length>0,"发现 "+controls.length+" 个可见按钮/输入框/选择框");
  addCheck("页面截图可用",!!d.screenshot,"截图 "+(d.screenshot?(Math.round(d.screenshot.length*3/4/1024)+" KB"):"不可用"));
  renderChecks();$("report").textContent=makeReport();
  say("页面体检完成："+checks.filter(x=>x.ok).length+"/"+checks.length+" 项通过。","good");
 }catch(e){addCheck("检查过程",false,e.message);renderChecks();$("report").textContent=makeReport();say("页面体检未完成："+e.message,"bad")}
 finally{button.disabled=false}
}
function renderChecks(){
 const host=$("checks");host.replaceChildren();
 for(const item of checks){const el=document.createElement("div");el.className="check "+(item.ok?"ok":"fail");const b=document.createElement("b");b.textContent=(item.ok?"✓ ":"✕ ")+item.name;const p=document.createElement("span");p.textContent=item.detail;el.append(b,p);host.append(el)}
}
function makeReport(){
 const lines=["OpenFish Lotto 手机测试报告","测试时间："+new Date().toLocaleString(),"目标网站："+LOTTO_URL,"当前页面："+(latest?.title||"未读取"),"当前地址："+(latest?.url||"未打开"),"检查结果："+checks.filter(x=>x.ok).length+"/"+checks.length+" 项通过",""];
 for(const x of checks)lines.push((x.ok?"[通过] ":"[未通过] ")+x.name+" — "+x.detail);
 lines.push("","页面文字摘要：",String(latest?.text||"").slice(0,1800));
 lines.push("","注意：页面体检只检查可见页面和控件，不会验证彩票开奖结果的真实性，也不会提交或购买彩票。");
 return lines.join("\n");
}
$("openLotto").addEventListener("click",()=>navigate().catch(()=>{}));
$("refresh").addEventListener("click",()=>view().then(()=>say("页面已刷新。","good")).catch(e=>say(e.message,"bad")));
$("refreshControls").addEventListener("click",()=>view().catch(e=>say(e.message,"bad")));
$("runChecks").addEventListener("click",runChecks);
$("close").addEventListener("click",async()=>{if(!confirm("确认结束当前云端浏览器会话？"))return;try{await api("/api/cloud-browser/close",{});latest=null;$("pageState").textContent="尚未打开";$("pageState").className="pill";$("viewport").textContent="云端浏览器会话已关闭";$("refresh").disabled=true;$("close").disabled=true;$("runChecks").disabled=true;$("refreshControls").disabled=true;$("copyReport").disabled=true;$("controls").textContent="尚未读取";$("checks").textContent="等待打开 Lotto 网站";$("report").textContent="等待测试…";say("云端浏览器会话已结束。","good")}catch(e){say(e.message,"bad")}});
$("copyReport").addEventListener("click",async()=>{try{await navigator.clipboard.writeText(makeReport());say("测试报告已复制。","good")}catch{say("复制失败，请长按报告文本手动复制。","bad")}});
checkLogin();
})();
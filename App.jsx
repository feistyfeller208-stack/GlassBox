import React, { useState, useEffect, useRef } from "react";

// ─────────────────────────────────────────────────────────────────────────────
// SUPABASE CLIENT
// ─────────────────────────────────────────────────────────────────────────────
import { createClient } from "@supabase/supabase-js";
import { calcTotal, calcInstallment, poolBalance, availablePool, upcomingRecipients, verifyChain, INFLOWS } from "./ledger.js";

const SUPA_URL = "https://lqxaksgskiltryejhkzx.supabase.co";
const SUPA_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImxxeGFrc2dza2lsdHJ5ZWpoa3p4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzY2OTkzNDUsImV4cCI6MjA5MjI3NTM0NX0.LomF2rKj95NRskD1AYDLCnLM0q6OLQe8SJhz_JZ7JOg";

const headers = { "Content-Type":"application/json", "apikey":SUPA_KEY, "Authorization":`Bearer ${SUPA_KEY}` };

// fetch only fails outright when the server can't be reached
const reach = (...args) => fetch(...args).catch(() => { throw Object.assign(new Error("No internet. Check your connection and try again."), { offline:true }); });

let _token = localStorage.getItem("gb_token") || null;
let _userId = localStorage.getItem("gb_uid") || null;
let _onSessionExpired = null;

// Realtime connects as the signed-in user, so row-level security lets their changes through
const supabase = createClient(SUPA_URL, SUPA_KEY, { accessToken: async () => _token || SUPA_KEY });

function setSession(session) {
  _token = session?.access_token || null;
  _userId = session?.user?.id || null;
  const store = (k,v) => v ? localStorage.setItem(k,v) : localStorage.removeItem(k);
  store("gb_token", _token); store("gb_uid", _userId); store("gb_refresh", session?.refresh_token);
}

// Access tokens last an hour. Swap the refresh token for a new session, once at a time.
// Resolves false when the session is really over, throws when the server can't be reached.
let _refreshing = null;
function refreshSession() {
  if (!_refreshing) _refreshing = (async () => {
    const refresh_token = localStorage.getItem("gb_refresh");
    if (!refresh_token) return false;
    const res = await reach(`${SUPA_URL}/auth/v1/token?grant_type=refresh_token`, { method:"POST", headers:{ "Content-Type":"application/json", "apikey":SUPA_KEY }, body:JSON.stringify({ refresh_token }) });
    if (res.ok) { setSession(await res.json()); return true; }
    if (res.status >= 500 || res.status === 429) throw new Error("Could not reach the server. Try again.");
    return false;
  })().finally(() => { _refreshing = null; });
  return _refreshing;
}

// Fetch as the signed-in user, renewing an expired session first if needed
async function authFetch(url, opts = {}) {
  const send = () => reach(url, { ...opts, headers:{ ...headers, ...opts.headers, "Authorization":`Bearer ${_token}` } });
  const expired = res => res.status === 401 || (res.status === 403 && url.includes("/auth/v1/"));
  let res = await send();
  if (expired(res) && await refreshSession()) res = await send();
  if (expired(res)) { setSession(null); if (_onSessionExpired) _onSessionExpired(); throw new Error("Session expired. Please sign in again."); }
  return res;
}

async function sbFetch(path, { auth=false, ...opts } = {}) {
  const url = `${SUPA_URL}/rest/v1/${path}`;
  const res = auth ? await authFetch(url, opts) : await reach(url, { ...opts, headers:{ ...headers, ...opts.headers } });
  if (!res.ok) { const e = await res.json().catch(()=>({})); throw new Error(e.message || res.statusText); }
  const text = await res.text(); // empty when there is nothing to return
  return text ? JSON.parse(text) : null;
}

async function sbAuth(path, body) {
  const res = await reach(`${SUPA_URL}/auth/v1/${path}`, { method:"POST", headers:{ "Content-Type":"application/json", "apikey":SUPA_KEY }, body:JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error_description || data.msg || "Auth error");
  return data;
}

const PAGE = 1000; // Supabase returns at most this many rows per request
const db = {
  select: (table, query="") => sbFetch(`${table}?${query}`, { auth:true }),
  // For ledgers that must be complete. The query needs a stable order.
  selectAll: async (table, query) => {
    const all = [];
    for (let offset=0;; offset+=PAGE) {
      const rows = await db.select(table, `${query}&limit=${PAGE}&offset=${offset}`);
      all.push(...rows);
      if (rows.length < PAGE) return all;
    }
  },
  insert: (table, data) => sbFetch(`${table}`, { auth:true, method:"POST", headers:{ "Prefer":"return=representation" }, body:JSON.stringify(data) }),
};

// Everything that moves money or changes a group is one database function (supabase/migrations),
// so it either happens completely or not at all, and the rules can't be skipped.
const rpc = (fn, args={}) => sbFetch(`rpc/${fn}`, { auth:true, method:"POST", body:JSON.stringify(args) });

const allContributions = groupId => db.selectAll("contributions", `group_id=eq.${groupId}&order=created_at.desc,id.desc`);

// Calls back once after a burst of changes to any of the given [table, filter] pairs.
// One channel per table, so a table without realtime enabled does not block the others.
let _channelSeq = 0;
function subscribe(tables, callback) {
  let timer = null;
  const changed = () => { clearTimeout(timer); timer = setTimeout(callback, 400); };
  const channels = tables.map(([table, filter]) => supabase
    .channel(`${table}-${++_channelSeq}`)
    .on("postgres_changes", { event:"*", schema:"public", table, filter }, changed)
    .subscribe());
  return () => { clearTimeout(timer); channels.forEach(c => supabase.removeChannel(c)); };
}

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────
const fmt = n => "TZS " + Number(n||0).toLocaleString();
const fmtD = iso => new Date(iso).toLocaleDateString("en-TZ",{day:"2-digit",month:"short",year:"numeric"});
const fmtT = iso => new Date(iso).toLocaleTimeString("en-TZ",{hour:"2-digit",minute:"2-digit"});
const cleanPhone = p => p.replace(/\s+/g,"").replace(/^\+/,"").replace(/^0/,"255");
const dueLabel = iso => {
  const end = new Date(iso);
  if(end.toDateString()===new Date().toDateString())return "Closes today";
  const diff = end.getTime() - Date.now();
  return diff<0?"Closing overdue":Math.ceil(diff/86400000)===1?"1 day left":Math.ceil(diff/86400000)+" days left";
};
// Adds newly fetched messages to the ones on screen, oldest first
const mergeMessages = (prev,rows) => {
  const seen = new Set(prev.map(m=>m.id));
  const fresh = rows.filter(m=>!seen.has(m.id));
  return fresh.length?[...prev,...fresh].sort((a,b)=>a.created_at<b.created_at?-1:a.created_at>b.created_at?1:0):prev;
};

const authMessage = e => {
  const m = (e.message||"").toLowerCase();
  if(m.includes("invalid login"))return "Incorrect PIN or account not found.";
  if(m.includes("already registered"))return "This number already has an account. Go back and sign in.";
  if(m.includes("not confirmed"))return "This account can't be used yet. Ask the person who runs Glass Box to turn off \"Confirm email\" in Supabase.";
  return e.message||"Something went wrong. Try again.";
};

// ─────────────────────────────────────────────────────────────────────────────
// LOOK
// One colour for things you tap, red only when something is wrong, ink and grey for the rest.
// Text is 16 for reading and 14 for the small print. Lists are ruled lines, not boxes.
// ─────────────────────────────────────────────────────────────────────────────
const C = { bg:"#ffffff", surface:"#f2f4f2", border:"#dce1dd", text:"#14201b", muted:"#5a6660", accent:"#0b5d4a", mine:"#d9eae3", red:"#b42318" };
const small = { color:C.muted, fontSize:14, lineHeight:1.45 };
const money = { fontWeight:600, fontVariantNumeric:"tabular-nums", whiteSpace:"nowrap" };

const Title=({children})=><h2 style={{margin:0,fontSize:24,fontWeight:700,lineHeight:1.2}}>{children}</h2>;
const Section=({title,action,children,first})=>(
  <section style={{marginTop:first?0:30}}>
    <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:12}}><h3 style={{margin:0,fontSize:17,fontWeight:700}}>{title}</h3>{action}</div>
    {children}
  </section>
);
// One line of a list: what it is on the left, the amount or status on the right
const Row=({title,sub,value,note,bad,onClick,children})=>(
  <div style={{borderBottom:`1px solid ${C.border}`,padding:"13px 0"}}>
    <div onClick={onClick} style={{display:"flex",gap:16,justifyContent:"space-between",cursor:onClick?"pointer":"auto"}}>
      <div style={{minWidth:0,flex:1}}><div style={{fontWeight:600}}>{title}</div>{sub&&<div style={small}>{sub}</div>}</div>
      {(value||note)&&<div style={{textAlign:"right",flexShrink:0}}>{value&&<div style={money}>{value}</div>}{note&&<div style={{...small,color:bad?C.red:C.muted}}>{note}</div>}</div>}
    </div>
    {children}
  </div>
);
const Note=({children})=><div style={{background:C.surface,borderRadius:8,padding:"12px 14px",marginBottom:16,fontSize:15}}>{children}</div>;
const Err=({children})=><div role="alert" style={{color:C.red,fontSize:15,marginBottom:12}}>{children}</div>;
const Empty=({children})=><div style={{color:C.muted,padding:"18px 0"}}>{children}</div>;
const Bar=({part,of})=><div style={{height:6,background:C.border,borderRadius:3,overflow:"hidden",margin:"10px 0 8px"}}><div style={{height:"100%",width:`${of>0?Math.round(part/of*100):0}%`,background:C.accent}}/></div>;
const Link=({children,color=C.accent,style={},...p})=><button {...p} style={{background:"none",border:"none",color,fontSize:15,fontWeight:600,cursor:"pointer",padding:"8px 0",...style}}>{children}</button>;
const Back=({onClick})=><button aria-label="Back" onClick={onClick} style={{background:"none",border:"none",color:C.text,cursor:"pointer",padding:"10px 12px 10px 0",display:"flex",flexShrink:0}}><Icon d="M15 5l-7 7 7 7"/></button>;
const Icon=({d})=><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d}/></svg>;
const Label=({children})=><div style={{fontSize:15,fontWeight:600,marginBottom:6}}>{children}</div>;
const field={width:"100%",background:C.bg,border:`1px solid #aab4ae`,borderRadius:8,padding:"12px",color:C.text,fontSize:16,minHeight:48};
const Inp=({label,error,...p})=>(
  <label style={{display:"block",marginBottom:16}}>
    {label&&<Label>{label}</Label>}
    <input {...p} style={{...field,...(error?{borderColor:C.red}:{}),...p.style}}/>
    {error&&<div style={{color:C.red,fontSize:14,marginTop:4}}>{error}</div>}
  </label>
);
const Sel=({label,children,...p})=>(
  <label style={{display:"block",marginBottom:16}}>
    {label&&<Label>{label}</Label>}
    <select {...p} style={field}>{children}</select>
  </label>
);
const Btn=({children,variant="primary",onClick,style={},disabled,full,size="md"})=>{
  // While an async action runs the button is off, so a double tap can't record money twice
  const [busy,setBusy]=useState(false); const running=useRef(false);
  async function click(e){
    if(running.current)return;
    const result=onClick?.(e);
    if(!result?.then)return;
    running.current=true;setBusy(true);
    try{await result;}catch(err){console.error(err);alert(err.message||"Something went wrong. Try again.");}
    running.current=false;setBusy(false);
  }
  const off=disabled||busy;
  const v={primary:{background:C.accent,color:"#fff",borderColor:C.accent},plain:{background:C.bg,color:C.text,borderColor:"#aab4ae"},danger:{background:C.bg,color:C.red,borderColor:C.red}};
  return <button onClick={click} disabled={off} style={{border:"1px solid",borderRadius:8,padding:size==="sm"?"0 14px":"0 20px",minHeight:size==="sm"?40:48,fontWeight:600,fontSize:size==="sm"?15:16,cursor:off?"not-allowed":"pointer",opacity:off?.45:1,width:full?"100%":"auto",...v[variant],...style}}>{children}</button>;
};
const Modal=({title,onClose,children})=>(
  <div style={{position:"fixed",inset:0,background:"rgba(20,32,27,.5)",zIndex:1000,display:"flex",alignItems:"center",justifyContent:"center",padding:16}} onClick={onClose}>
    <div role="dialog" aria-label={title} style={{background:C.bg,borderRadius:12,padding:20,width:"100%",maxWidth:460,maxHeight:"92vh",overflowY:"auto"}} onClick={e=>e.stopPropagation()}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:16}}>
        <div style={{fontWeight:700,fontSize:19}}>{title}</div>
        <button aria-label="Close" onClick={onClose} style={{background:"none",border:"none",color:C.muted,cursor:"pointer",padding:8,margin:-8,display:"flex"}}><Icon d="M6 6l12 12M18 6L6 18"/></button>
      </div>
      {children}
    </div>
  </div>
);
function PinPad({value,onChange,label}) {
  const keys=["1","2","3","4","5","6","7","8","9","","0","Delete"];
  return (
    <div style={{marginBottom:16}}>
      {label&&<div style={{fontWeight:600,marginBottom:12,textAlign:"center"}}>{label}</div>}
      <div style={{display:"flex",justifyContent:"center",gap:18,marginBottom:14}}>
        {[0,1,2,3].map(i=><div key={i} style={{width:14,height:14,borderRadius:"50%",background:i<value.length?C.text:"transparent",border:`2px solid ${i<value.length?C.text:"#aab4ae"}`}}/>)}
      </div>
      <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",maxWidth:300,margin:"0 auto"}}>
        {keys.map((k,i)=>k?<button key={i} onClick={()=>{if(k==="Delete")onChange(value.slice(0,-1));else if(value.length<4)onChange(value+k);}} style={{background:"none",border:"none",borderRadius:8,height:58,fontSize:k==="Delete"?15:26,fontWeight:500,color:C.text,cursor:"pointer"}}>{k}</button>:<span key={i}/>)}
      </div>
    </div>
  );
}

// Loading spinner
// Grey shapes where the content will be, shown until it has loaded
const Bone=({w,h=15,style})=><div className="bone" style={{width:w,maxWidth:"100%",height:h,...style}}/>;
const BoneRows=({n=3})=>Array.from({length:n},(_,i)=>(
  <div key={i} style={{display:"flex",justifyContent:"space-between",gap:16,borderBottom:`1px solid ${C.border}`,padding:"17px 0"}}>
    <div style={{flex:1}}><Bone w={[150,120,170][i%3]}/><Bone w={[105,140,90][i%3]} h={12} style={{marginTop:9}}/></div>
    <div style={{display:"flex",flexDirection:"column",alignItems:"flex-end"}}><Bone w={92}/><Bone w={58} h={12} style={{marginTop:9}}/></div>
  </div>
));
const Loading=({offline,children})=><div aria-busy="true" aria-label="Loading">{children}{offline&&<Banner>No internet. This will load when you're back online.</Banner>}</div>;
const Banner=({children})=>(
  <div role="status" style={{position:"fixed",left:16,right:16,bottom:"calc(80px + env(safe-area-inset-bottom,0px))",zIndex:300,display:"flex",justifyContent:"center",pointerEvents:"none"}}>
    <div style={{background:C.text,color:"#fff",borderRadius:8,padding:"12px 16px",fontSize:15,maxWidth:440}}>{children}</div>
  </div>
);

// While there is no internet, keeps trying, so the screen fills in by itself
function useRetry(waiting, load) {
  useEffect(()=>{
    if(!waiting)return;
    let busy=false;
    const again=async()=>{ if(busy)return; busy=true; await load(); busy=false; };
    const t=setInterval(again,4000); window.addEventListener("online",again);
    return ()=>{ clearInterval(t); window.removeEventListener("online",again); };
  },[waiting]);
}

function useAsync(fn, deps=[]) {
  const [data,setData]=useState(null);
  const [loading,setLoading]=useState(true);
  const [error,setError]=useState(null);
  useEffect(()=>{
    setLoading(true);
    fn().then(d=>{setData(d);setLoading(false);}).catch(e=>{setError(e.message);setLoading(false);});
  }, deps);
  return {data,loading,error,reload:()=>fn().then(setData)};
}

// ─────────────────────────────────────────────────────────────────────────────
// AUTH
// ─────────────────────────────────────────────────────────────────────────────
function Landing({onLogin,onRegister}) {
  return (
    <div className="screen" style={{display:"flex",flexDirection:"column",background:C.accent,color:"#fff"}}>
      <div style={{flex:1,display:"flex",flexDirection:"column",justifyContent:"flex-end",width:"100%",maxWidth:480,margin:"0 auto",padding:"24px 24px 32px"}}>
        <h1 style={{margin:"0 0 12px",fontSize:46,fontWeight:700,lineHeight:1.02,letterSpacing:"-.02em"}}>Glass Box</h1>
        <p style={{fontSize:19,lineHeight:1.4,margin:0,maxWidth:320}}>Your savings group's money, where every member can see it.</p>
      </div>
      <div style={{background:C.bg}}>
        <div style={{maxWidth:480,margin:"0 auto",padding:"24px 24px 32px",display:"flex",flexDirection:"column",gap:12}}>
          <Btn full onClick={onLogin}>Sign in</Btn>
          <Btn full variant="plain" onClick={onRegister}>Create account</Btn>
        </div>
      </div>
    </div>
  );
}

const AuthPage=({title,sub,onBack,children})=>(
  <div style={{maxWidth:420,margin:"0 auto",padding:"12px 24px 32px"}}>
    <Back onClick={onBack}/>
    <div style={{margin:"16px 0 24px"}}><Title>{title}</Title>{sub&&<div style={{color:C.muted,marginTop:4}}>{sub}</div>}</div>
    {children}
  </div>
);

function Register({onSuccess,onBack}) {
  const [step,setStep]=useState(1);
  const [form,setForm]=useState({name:"",phone:""});
  const [pin,setPin]=useState(""); const [confirm,setConfirm]=useState("");
  const [err,setErr]=useState({}); const [loading,setLoading]=useState(false);
  const made=useRef(null);

  async function register() {
    if(pin!==confirm){setErr({pin:"PINs do not match"});setConfirm("");return;}
    setLoading(true);
    try {
      const email = cleanPhone(form.phone)+"@glassbox.app", password = pin+pin;
      const data = { name:form.name.trim(), phone:cleanPhone(form.phone) };
      // Step 1: create auth user. After a failed try, carry on with the one just made
      if (made.current?.email !== email) made.current = { email, ...await sbAuth("signup", { email, password, data }) };
      const signup = made.current;
      if (!signup.user) { made.current = null; throw new Error("Signup failed. Try again."); }
      // Step 2: sign in with the PIN just chosen to get a real session
      const signIn = () => sbAuth("token?grant_type=password", { email, password });
      let session;
      try { session = await signIn(); }
      catch(e) {
        // This number signed up before but never got in. The server lets it in now but
        // keeps the first PIN and name, so replace them with the ones just entered.
        if (!signup.access_token || !(e.message||"").toLowerCase().includes("invalid login")) throw e;
        const res = await reach(SUPA_URL+"/auth/v1/user", { method:"PUT", headers:{ ...headers, "Authorization":`Bearer ${signup.access_token}` }, body:JSON.stringify({ password, data }) });
        if (!res.ok) throw new Error("Your PIN could not be saved. Try again.");
        session = await signIn();
      }
      setSession(session);
      // Step 3: create profile
      onSuccess(await rpc("ensure_profile"));
    } catch(e) {
      setErr({submit:authMessage(e)});
      setLoading(false);
    }
  }

  return (
    <AuthPage title="Create account" sub={`Step ${step} of 3`} onBack={onBack}>
      {err.submit&&<Err>{err.submit}</Err>}
      {step===1&&<>
        <Inp label="Full name" placeholder="Amina Hassan" value={form.name} error={err.name} onChange={e=>setForm(f=>({...f,name:e.target.value}))}/>
        <Inp label="Phone number" type="tel" placeholder="0712 345 678" value={form.phone} error={err.phone} onChange={e=>setForm(f=>({...f,phone:e.target.value}))}/>
        <Btn full onClick={()=>{if(!form.name.trim()||!form.phone.trim()){setErr({name:!form.name?"Required":"",phone:!form.phone?"Required":""});return;}setErr({});setStep(2);}} disabled={!form.name||!form.phone}>Continue</Btn>
      </>}
      {step===2&&<><PinPad label="Choose a 4-digit PIN" value={pin} onChange={setPin}/><Btn full onClick={()=>pin.length===4&&setStep(3)} disabled={pin.length<4}>Continue</Btn></>}
      {step===3&&<>
        <PinPad label="Enter the same PIN again" value={confirm} onChange={setConfirm}/>
        {err.pin&&<Err>{err.pin}</Err>}
        <Btn full onClick={register} disabled={confirm.length<4||loading}>{loading?"Creating...":"Create account"}</Btn>
      </>}
    </AuthPage>
  );
}

function Login({onSuccess,onBack}) {
  const [phone,setPhone]=useState(""); const [pin,setPin]=useState("");
  const [step,setStep]=useState(1); const [err,setErr]=useState(""); const [loading,setLoading]=useState(false);

  async function login() {
    setLoading(true); setErr("");
    try {
      const email = `${cleanPhone(phone)}@glassbox.app`;
      const data = await sbAuth("token?grant_type=password", { email, password:pin+pin });
      setSession(data);
      onSuccess(await rpc("ensure_profile"));
    } catch(e) { setErr(authMessage(e)); setPin(""); setLoading(false); }
  }

  return (
    <AuthPage title={step===3?"Forgot your PIN?":"Welcome back"} sub={step===2?`Enter the PIN for ${phone}`:null} onBack={step===3?()=>setStep(2):onBack}>
      {err&&<Err>{err}</Err>}
      {step===1&&<>
        <Inp label="Phone number" type="tel" placeholder="0712 345 678" value={phone} onChange={e=>setPhone(e.target.value)}/>
        <Btn full onClick={()=>{setErr("");setStep(2);}} disabled={!phone.trim()}>Continue</Btn>
      </>}
      {step===2&&<>
        <PinPad value={pin} onChange={setPin}/>
        <Btn full onClick={login} disabled={pin.length<4||loading}>{loading?"Signing in...":"Sign in"}</Btn>
        <div style={{display:"flex",justifyContent:"space-between",marginTop:10}}>
          <Link onClick={()=>{setStep(1);setPin("");setErr("");}}>Different number</Link>
          <Link onClick={()=>{setErr("");setStep(3);}}>Forgot PIN?</Link>
        </div>
      </>}
      {step===3&&<ForgotPin phone={phone} onSuccess={onSuccess}/>}
    </AuthPage>
  );
}

// ── Forgot PIN ────────────────────────────────────────────────────────────────
// How to reach whoever runs Glass Box. Everyone can see these.
// WhatsApp is the full number in digits, such as 255712345678.
const HELP = { whatsapp:"255759968552", email:"guyfei208@gmail.com" };
const HelpContacts=({phone})=>{
  const text=encodeURIComponent(`Hello, I forgot my Glass Box PIN. My number is ${phone}.`);
  const contact=(label,value,href)=>(
    <a href={href} target="_blank" rel="noreferrer" style={{display:"flex",justifyContent:"space-between",gap:12,padding:"14px 0",borderBottom:`1px solid ${C.border}`,color:C.text,textDecoration:"none"}}>
      <span>{label}</span><span style={{color:C.accent,fontWeight:600,overflowWrap:"anywhere",textAlign:"right"}}>{value}</span>
    </a>
  );
  return (
    <div style={{marginTop:32}}>
      <div>No confirmed email, or no code? Contact us and we'll help you get back in.</div>
      {contact("WhatsApp","+"+HELP.whatsapp,`https://wa.me/${HELP.whatsapp}?text=${text}`)}
      {contact("Email",HELP.email,`mailto:${HELP.email}?subject=${encodeURIComponent("Forgot my Glass Box PIN")}&body=${text}`)}
    </div>
  );
};

function ForgotPin({phone,onSuccess}) {
  const [step,setStep]=useState("send"); const [code,setCode]=useState("");
  const [pin,setPin]=useState(""); const [again,setAgain]=useState("");
  const [err,setErr]=useState(""); const [loading,setLoading]=useState(false);
  const saved=useRef(false);

  async function ask(body){
    const res=await reach(SUPA_URL+"/functions/v1/reset-pin",{method:"POST",headers,body:JSON.stringify({phone:cleanPhone(phone),...body})});
    if(!res.ok)throw new Error((await res.json().catch(()=>({}))).error||"Something went wrong. Try again.");
  }
  async function send(){
    setLoading(true);setErr("");
    try{ await ask({}); setCode(""); setStep("code"); }catch(e){setErr(e.message);}
    setLoading(false);
  }
  async function save(){
    if(pin!==again){setErr("PINs do not match");setAgain("");return;}
    setLoading(true);setErr("");
    // The code only works once, so if just the sign-in fails, only that is tried again
    try{ if(!saved.current){await ask({code,pin});saved.current=true;} }
    catch(e){ setErr(e.message);setAgain("");setLoading(false); if(!e.offline){setPin("");setStep("code");} return; }
    try{
      setSession(await sbAuth("token?grant_type=password",{email:cleanPhone(phone)+"@glassbox.app",password:pin+pin}));
      onSuccess(await rpc("ensure_profile"));
    }catch(e){setErr(authMessage(e));setLoading(false);}
  }

  return (
    <>
      {err&&<Err>{err}</Err>}
      {step==="send"&&<>
        <p style={{margin:"0 0 20px"}}>We'll send a code to the email you confirmed in Glass Box. Then you can choose a new PIN.</p>
        <Btn full onClick={send} disabled={loading}>{loading?"Sending...":"Send code"}</Btn>
      </>}
      {step==="code"&&<>
        <p style={{margin:"0 0 20px"}}>If {phone} has a confirmed email, a code is on its way to it. Check your spam folder too.</p>
        <Inp label="6-digit code" inputMode="numeric" placeholder="123456" value={code} onChange={e=>setCode(e.target.value.trim())} style={{fontSize:22}}/>
        <Btn full onClick={()=>{setErr("");setStep("pin");}} disabled={code.length<6}>Continue</Btn>
        <Link onClick={()=>{setErr("");setStep("send");}} style={{marginTop:8}}>Send a new code</Link>
      </>}
      {step==="pin"&&<><PinPad label="Choose a new 4-digit PIN" value={pin} onChange={setPin}/><Btn full onClick={()=>{setErr("");setStep("again");}} disabled={pin.length<4}>Continue</Btn></>}
      {step==="again"&&<><PinPad label="Enter the same PIN again" value={again} onChange={setAgain}/><Btn full onClick={save} disabled={again.length<4||loading}>{loading?"Saving...":"Save new PIN"}</Btn></>}
      {(step==="send"||step==="code")&&<HelpContacts phone={phone}/>}
    </>
  );
}

// ── Panel Error Boundary ─────────────────────────────────────────────────────
class PanelErrorBoundary extends React.Component {
  constructor(props){super(props);this.state={error:null};}
  static getDerivedStateFromError(e){return {error:e};}
  render(){
    if(this.state.error){
      return(
        <div>
          <Err>This section could not be shown. {this.state.error.message}</Err>
          <Btn variant="plain" onClick={()=>{this.setState({error:null});if(this.props.onBack)this.props.onBack();}}>Go back</Btn>
        </div>
      );
    }
    return this.props.children;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// NAV
// ─────────────────────────────────────────────────────────────────────────────
function Nav({view,setView}) {
  const items=[
    ["home","Home","M4 11l8-7 8 7v9h-5v-6H9v6H4z"],
    ["groups","Groups","M9 11a3.5 3.5 0 100-7 3.5 3.5 0 000 7zM2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6M16 4.5a3.3 3.3 0 010 6.300M17.500 14.300c2.400.700 4 2.800 4 5.700"],
    ["profile","Profile","M12 12a4 4 0 100-8 4 4 0 000 8zM4.500 20.500c.600-3.800 3.700-6 7.500-6s6.900 2.200 7.500 6"],
  ];
  const active=view==="create-group"?"groups":view;
  return (
    <nav style={{position:"fixed",left:0,right:0,bottom:0,zIndex:200,background:C.bg,borderTop:`1px solid ${C.border}`,paddingBottom:"env(safe-area-inset-bottom,0px)"}}>
      <div style={{display:"flex",maxWidth:480,margin:"0 auto"}}>
        {items.map(([id,label,d])=><button key={id} aria-current={active===id?"page":undefined} onClick={()=>setView(id)} style={{flex:1,background:"none",border:"none",padding:"8px 0 9px",display:"flex",flexDirection:"column",alignItems:"center",gap:2,fontSize:13,fontWeight:600,color:active===id?C.accent:C.muted,cursor:"pointer"}}><Icon d={d}/>{label}</button>)}
      </div>
    </nav>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// HOME
// ─────────────────────────────────────────────────────────────────────────────
const HOME_TOP={background:C.accent,color:"#fff",margin:"0 -20px",padding:"22px 20px 24px"};
// index.html draws the same shapes while the app itself is loading
const HomeLoading=({name,offline})=>(
  <Loading offline={offline}>
    <div className="dark" style={HOME_TOP}>
      <div style={{fontSize:17,minHeight:25}}>{name?`Good day, ${name.split(" ")[0]}`:<Bone w={150} h={18}/>}</div>
      <Bone w={110} style={{marginTop:26}}/><Bone w={230} h={34} style={{marginTop:10}}/><Bone w={160} style={{marginTop:14}}/>
    </div>
    <Bone w={100} h={18} style={{margin:"38px 0 8px"}}/>
    <BoneRows/>
  </Loading>
);
function Home({user,setView,setSelectedGroup}) {
  const [myGroups,setMyGroups]=useState([]);
  const [stats,setStats]=useState({contributed:0,received:0});
  const [state,setState]=useState("loading"); // loading, offline, error or ready

  async function loadData() {
    try {
      const mems = await db.select("members",`user_id=eq.${user.id}&status=neq.removed&select=group_id`);
      const gids = mems.map(m=>m.group_id);
      if (!gids.length) { setMyGroups([]); setState("ready"); return; }
      const groups = await db.select("groups",`id=in.(${gids.join(",")})&order=created_at.desc`);
      const cycles = await db.select("cycles",`group_id=in.(${gids.join(",")})&status=eq.open`);
      const slots = cycles.length ? await db.select("slots",`cycle_id=in.(${cycles.map(c=>c.id).join(",")})`) : [];
      const contribs = await db.selectAll("contributions",`group_id=in.(${gids.join(",")})&select=amount,type,group_id&order=id`);
      const enriched = groups.map(g=>{
        const cycle = cycles.find(c=>c.group_id===g.id);
        const gSlots = slots.filter(s=>s.cycle_id===cycle?.id);
        const pool = poolBalance(contribs, g.id);
        return {...g, cycle, slots:gSlots, paidSlots:gSlots.filter(s=>s.status==="paid"), pool };
      });
      setMyGroups(enriched);
      const myM = await db.select("members",`user_id=eq.${user.id}&select=total_contributed,total_received`);
      const contributed = myM.reduce((s,m)=>s+m.total_contributed,0);
      const received = myM.reduce((s,m)=>s+m.total_received,0);
      setStats({contributed,received});
      setState("ready");
    } catch(e) { console.error(e); setState(s=>s==="ready"?s:e.offline?"offline":"error"); } // keep what is already on screen
  }

  useEffect(()=>{ loadData(); },[user.id]);
  useRetry(state==="offline",loadData);

  // Realtime — refresh when contributions or cycles change in my groups
  const groupIds = myGroups.map(g=>g.id).sort().join(",");
  useEffect(()=>{
    if(!groupIds)return;
    const mine = `group_id=in.(${groupIds})`;
    return subscribe([["contributions",mine],["cycles",mine]], loadData);
  },[groupIds]);

  if(state==="loading"||state==="offline") return <HomeLoading name={user.name} offline={state==="offline"}/>;
  return (
    <div>
      <div style={HOME_TOP}>
        <div style={{fontSize:17}}>Good day, {user.name.split(" ")[0]}</div>
        {state==="ready"&&<>
          <div style={{marginTop:22,fontSize:15}}>You have put in</div>
          <div style={{fontSize:36,fontWeight:700,lineHeight:1.15,letterSpacing:"-.01em",fontVariantNumeric:"tabular-nums"}}>{fmt(stats.contributed)}</div>
          <div style={{marginTop:8,fontSize:15}}>and received {fmt(stats.received)}</div>
        </>}
      </div>
      <Section title="My groups" action={<Link onClick={()=>setView("create-group")}>New group</Link>}>
        {state==="error"
          ?<><Empty>Your groups could not be loaded.</Empty><Btn onClick={loadData}>Try again</Btn></>
          :myGroups.length===0
          ?<><Empty>You are not in any groups yet.</Empty><Btn onClick={()=>setView("create-group")}>Create a group</Btn></>
          :myGroups.map(g=>(
            <Row key={g.id} onClick={()=>{setSelectedGroup(g.id);setView("group-detail");}} title={g.name} value={fmt(g.pool)} note="in the pool"
              sub={g.status==="round-complete"?`Round ${g.round_number} complete`:g.cycle?`Cycle ${g.cycle.number}, ${g.paidSlots.length} of ${g.slots.length} paid`:g.payout_schedule}/>
          ))
        }
      </Section>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// GROUP BROWSER
// ─────────────────────────────────────────────────────────────────────────────
function GroupBrowser({user,setView,setSelectedGroup}) {
  const [groups,setGroups]=useState([]);
  const [myGroupIds,setMyGroupIds]=useState([]);
  const [search,setSearch]=useState("");
  const [state,setState]=useState("loading"); // loading, offline, error or ready
  const [asked,setAsked]=useState(null); // the group they tapped but are not in

  function load(){
    return Promise.all([
      rpc("browse_groups"),
      db.select("members","user_id=eq."+user.id+"&status=neq.removed&select=group_id"),
    ]).then(([rows,myMems])=>{ setGroups(rows); setMyGroupIds(myMems.map(m=>m.group_id)); setState("ready"); })
      .catch(e=>{ console.error(e); setState(e.offline?"offline":"error"); });
  }
  useEffect(()=>{ load(); },[]);
  useRetry(state==="offline",load);
  useEffect(()=>{ if(!asked)return; const t=setTimeout(()=>setAsked(null),5000); return ()=>clearTimeout(t); },[asked]);

  const filtered = groups.filter(g=>g.name.toLowerCase().includes(search.toLowerCase()));
  const mine = filtered.filter(g=>g.is_admin||myGroupIds.includes(g.id));
  const others = filtered.filter(g=>!mine.includes(g));
  const list = groups=>groups.map(g=>(
    <Row key={g.id} title={g.name} onClick={()=>{ if(mine.includes(g)){setSelectedGroup(g.id);setView("group-detail");} else setAsked({name:g.name}); }}
      value={fmt(g.contribution_amount)} note={g.payout_schedule==="weekly"?"every week":"every month"}
      sub={<>{g.member_count} member{g.member_count===1?"":"s"}, admin {g.is_admin?"is you":g.admin_name}{g.description&&<><br/>{g.description}</>}</>}/>
  ));
  return (
    <div style={{paddingTop:24}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:18}}>
        <Title>Groups</Title>
        <Btn size="sm" onClick={()=>setView("create-group")}>New group</Btn>
      </div>
      <Inp aria-label="Search groups" placeholder="Search groups..." value={search} onChange={e=>setSearch(e.target.value)}/>
      {(state==="loading"||state==="offline")&&<Loading offline={state==="offline"}><Bone w={100} h={18} style={{margin:"6px 0 8px"}}/><BoneRows n={5}/></Loading>}
      {state==="error"&&<><Empty>Groups could not be loaded.</Empty><Btn onClick={load}>Try again</Btn></>}
      {state==="ready"&&!filtered.length&&<Empty>No groups found.</Empty>}
      {mine.length>0&&<Section title="My groups" first>{list(mine)}</Section>}
      {others.length>0&&<Section title="Other groups" first={!mine.length}>{list(others)}</Section>}
      {asked&&<Banner>To join {asked.name}, ask its admin to add you.</Banner>}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// CONFIRM EMAIL
// Needed to start a group, and to get back in after forgetting the PIN.
// ─────────────────────────────────────────────────────────────────────────────
function ConfirmEmail({user,onConfirmed}) {
  const [email,setEmail]=useState(user.email||""); const [otp,setOtp]=useState("");
  const [sent,setSent]=useState(false); const [err,setErr]=useState(""); const [loading,setLoading]=useState(false);

  async function send(){
    if(!email.includes("@")){setErr("Enter a valid email address.");return;}
    setLoading(true);setErr("");
    try{
      const res=await authFetch(SUPA_URL+"/functions/v1/send-email-otp",{method:"POST",body:JSON.stringify({email:email.trim()})});
      if(!res.ok){const e=await res.json();throw new Error(e.error||"Failed to send code.");}
      setSent(true);
    }catch(e){setErr(e.message);}
    setLoading(false);
  }
  async function check(){
    setLoading(true);setErr("");
    try{
      const result=await rpc("verify_email",{p_code:otp});
      if(result==="verified"){onConfirmed(email.trim());return;}
      setErr({wrong:"Incorrect code. Try again.",expired:"Code expired. Send a new one.",locked:"Too many wrong codes. Send a new one."}[result]);
    }catch(e){setErr(e.message);}
    setLoading(false);
  }

  return (
    <>
      {err&&<Err>{err}</Err>}
      {!sent?<>
        <Inp label="Email address" type="email" placeholder="amina@example.com" value={email} onChange={e=>setEmail(e.target.value)}/>
        <Btn full onClick={send} disabled={loading||!email.trim()}>{loading?"Sending...":"Send code"}</Btn>
      </>:<>
        <Inp label={`Enter the 6-digit code sent to ${email}`} inputMode="numeric" placeholder="123456" value={otp} onChange={e=>setOtp(e.target.value)} style={{fontSize:22}}/>
        <Btn full onClick={check} disabled={loading||otp.trim().length<6}>{loading?"Checking...":"Confirm email"}</Btn>
        <Link onClick={()=>{setSent(false);setOtp("");setErr("");}} style={{marginTop:8}}>Use a different email</Link>
      </>}
    </>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// CREATE GROUP
// ─────────────────────────────────────────────────────────────────────────────
function CreateGroup({user,setView,onGroupCreated,onUserUpdate}) {
  const [form,setForm]=useState({name:"",contributionAmount:"",payoutSchedule:"monthly",payoutPercent:"25",interestRate:"10",maxLoanMultiplier:"2",description:""});
  const [loading,setLoading]=useState(false);
  const [emailStep,setEmailStep]=useState(user.email_verified!==true);
  const set=k=>e=>setForm(f=>({...f,[k]:e.target.value}));

  const top=title=><><Back onClick={()=>setView("groups")}/><div style={{margin:"10px 0 20px"}}><Title>{title}</Title></div></>;
  if(emailStep) return(
    <div style={{paddingTop:10}}>
      {top("First, confirm your email")}
      <p style={{margin:"0 0 20px"}}>Every group admin needs one, so we can reach you if something goes wrong with your group.</p>
      <ConfirmEmail user={user} onConfirmed={email=>{onUserUpdate({email_verified:true,email});setEmailStep(false);}}/>
    </div>
  );

  async function create() {
    if(!form.name||!(Number(form.contributionAmount)>0))return;
    setLoading(true);
    try {
      onGroupCreated(await rpc("create_group",{
        p_name:form.name, p_description:form.description, p_contribution_amount:Number(form.contributionAmount),
        p_payout_schedule:form.payoutSchedule, p_payout_percent:Number(form.payoutPercent),
        p_interest_rate:Number(form.interestRate), p_max_loan_multiplier:Number(form.maxLoanMultiplier),
      }));
    } catch(e) { console.error(e); alert("Error creating group: "+e.message); }
    setLoading(false);
  }

  return (
    <div style={{paddingTop:10}}>
      {top("New group")}
      <Inp label="Group name" placeholder="e.g. Mama Pima Vikoba" value={form.name} onChange={set("name")}/>
      <Inp label="Each member pays (TZS)" type="number" placeholder="50000" value={form.contributionAmount} onChange={set("contributionAmount")}/>
      <Sel label="How often" value={form.payoutSchedule} onChange={set("payoutSchedule")}><option value="weekly">Every week</option><option value="monthly">Every month</option></Sel>
      <Sel label="How a payout is released" value={form.payoutPercent} onChange={set("payoutPercent")}>
        <option value="25">25% at a time, in 4 parts</option>
        <option value="50">50% at a time, in 2 parts</option>
        <option value="100">All at once</option>
      </Sel>
      <Sel label="Interest on loans" value={form.interestRate} onChange={set("interestRate")}>
        <option value="0">No interest</option>
        <option value="5">5%</option><option value="10">10%</option><option value="15">15%</option><option value="20">20%</option>
      </Sel>
      <Sel label="Largest loan" value={form.maxLoanMultiplier} onChange={set("maxLoanMultiplier")}>
        <option value="1">1 contribution</option><option value="2">2 contributions</option>
        <option value="3">3 contributions</option><option value="5">5 contributions</option>
        <option value="0">No limit</option>
      </Sel>
      <Inp label="Description (optional)" placeholder="What the group is for" value={form.description} onChange={set("description")}/>
      <Btn full onClick={create} disabled={!form.name||!(Number(form.contributionAmount)>0)||loading}>{loading?"Creating...":"Create group"}</Btn>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// GROUP DETAIL — WhatsApp style with live data
// ─────────────────────────────────────────────────────────────────────────────
const PANEL_TITLES={details:"Group details","my-status":"My status",members:"Members",transactions:"Transactions",loans:"Loans",votes:"Votes",audit:"Audit log",settings:"Group settings"};
const ATTENTION={borderBottom:`1px solid ${C.border}`,padding:"2px 16px 2px 20px",display:"flex",alignItems:"center",justifyContent:"space-between",gap:12,flexShrink:0,fontSize:15};
const GroupLoading=({offline,onBack})=>(
  <Loading offline={offline}>
    <div className="screen" style={{display:"flex",flexDirection:"column"}}>
      <div style={{borderBottom:`1px solid ${C.border}`,padding:"8px 20px 8px 14px",display:"flex",alignItems:"center",gap:12}}>
        <Back onClick={onBack}/>
        <div style={{flex:1}}><Bone w={150} h={17}/><Bone w={100} h={12} style={{marginTop:8}}/></div>
        <div style={{display:"flex",flexDirection:"column",alignItems:"flex-end"}}><Bone w={88} h={17}/><Bone w={60} h={12} style={{marginTop:8}}/></div>
      </div>
      <div style={{flex:1,overflow:"hidden",background:C.surface,padding:"14px 16px",display:"flex",flexDirection:"column",justifyContent:"flex-end",gap:10}}>
        {[[210,42],[250,64],[170,42,1],[230,64,1],[190,42],[260,64],[200,42,1]].map(([w,h,me],i)=><Bone key={i} w={w} h={h} style={{borderRadius:10,flexShrink:0,alignSelf:me?"flex-end":"flex-start"}}/>)}
      </div>
      <div style={{borderTop:`1px solid ${C.border}`,padding:"8px 12px 8px 56px"}}><Bone w="100%" h={48} style={{borderRadius:8}}/></div>
    </div>
  </Loading>
);
function GroupDetail({user,groupId,setView}) {
  const [group,setGroup]=useState(null);
  const [members,setMembers]=useState([]);
  const [activeCycle,setActiveCycle]=useState(null);
  const [cycleSlots,setCycleSlots]=useState([]);
  const [contributions,setContribs]=useState([]);
  const [tranches,setTranches]=useState([]);
  const [loans,setLoans]=useState([]);
  const [votes,setVotes]=useState([]);
  const [messages,setMessages]=useState([]);
  const [served,setServed]=useState([]); // recipients of this round's closed cycles
  const [hasMoreMsgs,setHasMoreMsgs]=useState(false);
  const [loadingMore,setLoadingMore]=useState(false);
  const [panel,setPanel]=useState(null);
  const [actionSheet,setActionSheet]=useState(false);
  const [modal,setModal]=useState(null);
  const [repayLoan,setRepayLoan]=useState(null); // the loan the payment form opens on
  const [text,setText]=useState("");
  const [state,setState]=useState("loading"); // loading, offline, error, gone or ready
  const bottomRef=useRef(null);
  const historyReady=useRef(false);

  // The newest messages, added to whatever is already on screen
  async function refreshMessages() {
    const rows=(await db.select("messages",`group_id=eq.${groupId}&order=created_at.desc&limit=51`))||[];
    if(!historyReady.current){historyReady.current=true;setHasMoreMsgs(rows.length>50);}
    setMessages(prev=>mergeMessages(prev,rows.slice(0,50)));
  }

  async function loadServed(cycle) {
    if(!cycle||cycle.number<2)return [];
    // Cycle numbers restart each round, so this round is the last (number - 1) closed cycles
    const rows=await db.select("cycles",`group_id=eq.${groupId}&status=eq.closed&order=closed_at.desc.nullslast&limit=${cycle.number-1}`);
    return rows.map(c=>c.recipient_id);
  }

  async function loadAll() {
    let offline=false;
    try {
      const [g] = await db.select("groups",`id=eq.${groupId}`);
      if(!g){setState("gone");return;}
      setGroup(g);

      // Fetch in parallel. If one request fails, keep what is on screen rather than showing it as empty.
      const failed = e=>{console.error("load error:",e);offline=offline||!!e.offline;return null;};
      const [mems,cycles] = await Promise.all([
        db.select("members",`group_id=eq.${groupId}&order=joined_at.asc`).catch(failed),
        db.select("cycles",`group_id=eq.${groupId}&status=eq.open&limit=1`).catch(failed),
      ]);
      if(mems)setMembers(mems);
      const cycle = cycles?cycles[0]||null:activeCycle;
      setActiveCycle(cycle);

      const [sl,sv,contribs,tr,ls,vs] = await Promise.all([
        cycle ? db.select("slots",`cycle_id=eq.${cycle.id}&order=created_at.asc`).catch(failed) : [],
        loadServed(cycle).catch(failed),
        allContributions(groupId).catch(failed),
        db.select("tranches",`group_id=eq.${groupId}&order=created_at.desc`).catch(failed),
        db.select("loans",`group_id=eq.${groupId}&order=requested_at.desc`).catch(failed),
        db.select("votes",`group_id=eq.${groupId}&order=created_at.desc`).catch(failed),
        refreshMessages().catch(failed),
      ]);
      if(sl)setCycleSlots(sl); if(sv)setServed(sv); if(contribs)setContribs(contribs);
      if(tr)setTranches(tr); if(ls)setLoans(ls); if(vs)setVotes(vs);
      setState(s=>offline&&s!=="ready"?"offline":"ready"); // never show a half-loaded group as the whole picture
    } catch(e){console.error("loadAll error:",e);setState(s=>s==="ready"?s:e.offline?"offline":"error");}
  }

  useEffect(()=>{ loadAll(); },[groupId]);
  useRetry(state==="offline",loadAll);
  const newestId=messages[messages.length-1]?.id;
  useEffect(()=>{ bottomRef.current?.scrollIntoView({behavior:"smooth"}); },[newestId,state]);

  // Poll for new messages
  useEffect(()=>{
    const t=setInterval(()=>refreshMessages().catch(()=>{}),3000);
    return ()=>clearInterval(t);
  },[groupId]);

  // Realtime for payments, slots, loans, votes and the group itself
  useEffect(()=>{
    const mine="group_id=eq."+groupId;
    return subscribe([["contributions",mine],["slots",mine],["loans",mine],["votes",mine],["groups","id=eq."+groupId]], ()=>loadAll());
  },[groupId]);

  if(state==="loading"||state==="offline") return <GroupLoading offline={state==="offline"} onBack={()=>setView("groups")}/>;
  if(state!=="ready") return (
    <div style={{padding:"32px 20px"}}>
      <div style={{fontWeight:600,marginBottom:16}}>{state==="gone"?"This group is no longer here. It was deleted, or you are no longer in it.":"This group could not be loaded."}</div>
      <div style={{display:"flex",gap:10}}>{state==="error"&&<Btn onClick={loadAll}>Try again</Btn>}<Btn variant={state==="error"?"plain":"primary"} onClick={()=>setView("groups")}>Back to groups</Btn></div>
    </div>
  );

  const isAdmin = group.admin_id===user.id;
  const isMember = !!members.find(m=>m.user_id===user.id&&m.status!=="removed");
  const canChat = isMember||isAdmin;
  const activeMembers = members.filter(m=>m.status!=="removed");
  const paidSlots = cycleSlots.filter(s=>s.status==="paid");
  const pool = poolBalance(contributions,groupId);
  const heldTranches = tranches.filter(t=>t.status==="held");
  const deleteVote = votes.find(v=>v.deletes_group&&v.status==="open");

  async function loadEarlierMessages() {
    if(!hasMoreMsgs||loadingMore)return;
    setLoadingMore(true);
    try {
      // Page back from the oldest message on screen. It comes back too, and the merge drops it.
      const older = (await db.select("messages",`group_id=eq.${groupId}&created_at=lte.${encodeURIComponent(messages[0].created_at)}&order=created_at.desc&limit=51`))||[];
      setHasMoreMsgs(older.length>50);
      setMessages(prev=>mergeMessages(prev,older));
    } catch(e){console.error(e);}
    setLoadingMore(false);
  }

  async function sendMessage() {
    const body=text.trim();
    if(!body)return;
    setText(""); // clear first, so a second Enter does not send it twice
    try {
      await db.insert("messages",{group_id:groupId,user_id:user.id,user_name:user.name,text:body,system:false});
      await refreshMessages();
    } catch(e){setText(t=>t||body);alert("Message not sent: "+e.message);}
  }

  // Runs an action on the server, then shows the group as it now is, whether or not it worked
  async function act(fn,args) {
    try { return await rpc(fn,args); } finally { await loadAll(); }
  }
  const closeModal=()=>{setModal(null);setRepayLoan(null);};

  async function recordPayment({memberId,loan,amount,ref}) {
    const paid={p_amount:Number(amount),p_mpesa_ref:ref};
    await (loan?act("record_loan_payment",{p_loan_id:loan.id,...paid}):act("record_payment",{p_member_id:memberId,...paid}));
    closeModal();
  }

  // Panel view
  if(panel){
    return (
      <div style={{paddingBottom:32}}>
        <div style={{background:C.bg,borderBottom:`1px solid ${C.border}`,padding:"4px 20px",display:"flex",alignItems:"center",position:"sticky",top:0,zIndex:100}}>
          <Back onClick={()=>setPanel(null)}/>
          <div style={{fontWeight:700,fontSize:17}}>{PANEL_TITLES[panel]||group.name}</div>
        </div>
        <div style={{padding:"16px 20px"}}>
          <PanelErrorBoundary onBack={()=>setPanel(null)}>
            {panel==="menu"&&<MenuPanel isAdmin={isAdmin} alone={!activeMembers.some(m=>m.user_id!==group.admin_id)} deleteVote={deleteVote} setPanel={setPanel} groupId={groupId} setView={setView} act={act}/>}
            {panel==="details"&&<DetailsPanel group={group} activeCycle={activeCycle} cycleSlots={cycleSlots} heldTranches={heldTranches} pool={pool} isAdmin={isAdmin} activeMembers={activeMembers} onStartNewRound={queue=>act("start_round",{p_group_id:groupId,p_queue:queue.map(m=>m.id)})}/>}
            {panel==="my-status"&&<MyStatusPanel group={group} activeCycle={activeCycle} cycleSlots={cycleSlots} contributions={contributions} tranches={tranches} loans={loans} user={user} members={members} served={served}/>}
            {panel==="members"&&<MembersPanel members={members} activeMembers={activeMembers} group={group} user={user} votes={votes} isAdmin={isAdmin} act={act}/>}
            {panel==="transactions"&&<TransactionsPanel contributions={contributions}/>}
            {panel==="loans"&&<LoansPanel loans={loans} votes={votes} members={activeMembers} user={user} isAdmin={isAdmin} act={act} onRepay={loan=>{setPanel(null);setRepayLoan(loan);setModal("payment");}}/>}
            {panel==="votes"&&<VotesPanel votes={votes} members={activeMembers} user={user} isAdmin={isAdmin} act={act}/>}
            {panel==="audit"&&<AuditPanel groupId={groupId}/>}
            {panel==="settings"&&<GroupSettingsPanel group={group} contributions={contributions} act={act}/>}
          </PanelErrorBoundary>
        </div>
      </div>
    );
  }

  return (
    <div className="screen" style={{display:"flex",flexDirection:"column"}}>
      {/* Header */}
      <div style={{background:C.bg,borderBottom:`1px solid ${C.border}`,padding:"8px 8px 8px 14px",display:"flex",alignItems:"center",flexShrink:0}}>
        <Back onClick={()=>setView("groups")}/>
        <div onClick={()=>setPanel("details")} style={{flex:1,minWidth:0,cursor:"pointer"}}>
          <div style={{fontWeight:700,fontSize:17,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{group.name}</div>
          <div style={{...small,fontSize:13}}>
            {group.status==="round-complete"?`Round ${group.round_number} complete`:activeCycle?`Cycle ${activeCycle.number}${activeCycle.end_date?`, ${dueLabel(activeCycle.end_date)}`:""}`:`${activeMembers.length} members`}
          </div>
        </div>
        <div onClick={()=>setPanel("details")} style={{cursor:"pointer",textAlign:"right",flexShrink:0,marginLeft:12}}>
          <div style={{...money,fontWeight:700}}>{fmt(pool)}</div>
          <div style={{...small,fontSize:13}}>in the pool</div>
        </div>
        <button aria-label="Group menu" onClick={()=>setPanel("menu")} style={{background:"none",border:"none",color:C.text,cursor:"pointer",padding:10,display:"flex"}}><Icon d="M12 5.500v.010M12 12v.010M12 18.500v.010"/></button>
      </div>

      {/* What needs attention */}
      {deleteVote?(
        <div style={ATTENTION}><span>{isAdmin?"The group is voting on your request to delete it":`${deleteVote.created_by_name} wants to delete this group`}</span><Link onClick={()=>setPanel("votes")} style={{flexShrink:0}}>{isAdmin?"See votes":"Vote"}</Link></div>
      ):(group.status==="round-complete"||(activeCycle&&paidSlots.length<cycleSlots.length))&&(
        <div style={ATTENTION}>
          <span>{group.status==="round-complete"?"Agree on the next round here in the chat.":`${cycleSlots.length-paidSlots.length} of ${cycleSlots.length} have not paid yet`}</span>
          <Link onClick={()=>setPanel("details")}>{group.status==="round-complete"?"Details":"See who"}</Link>
        </div>
      )}

      {/* Chat */}
      <div style={{flex:1,overflowY:"auto",padding:"14px 16px",background:C.surface,display:"flex",flexDirection:"column"}}>
        {hasMoreMsgs&&<Link onClick={loadEarlierMessages} disabled={loadingMore} style={{alignSelf:"center"}}>{loadingMore?"Loading...":"Load earlier messages"}</Link>}
        {messages.length===0&&<div style={{color:C.muted,margin:"auto"}}>No messages yet. Say hello.</div>}
        {messages.map((m,i)=>{
          if(m.system)return <div key={m.id} style={{...small,textAlign:"center",padding:"8px 14px",whiteSpace:"pre-line"}}>{m.text}</div>;
          const isMe=m.user_id===user.id;
          const follows=i>0&&!messages[i-1].system&&messages[i-1].user_id===m.user_id;
          return(
            <div key={m.id} style={{alignSelf:isMe?"flex-end":"flex-start",maxWidth:"80%",marginTop:follows?3:10,background:isMe?C.mine:C.bg,borderRadius:10,padding:"8px 12px"}}>
              {!isMe&&!follows&&<div style={{fontSize:14,fontWeight:700}}>{m.user_name}</div>}
              <span style={{overflowWrap:"anywhere",whiteSpace:"pre-line"}}>{m.text}</span>
              <span style={{float:"right",color:C.muted,fontSize:12,margin:"7px 0 0 12px"}}>{fmtT(m.created_at)}</span>
            </div>
          );
        })}
        <div ref={bottomRef}/>
      </div>

      {/* Input */}
      <div style={{borderTop:`1px solid ${C.border}`,padding:"8px 12px",display:"flex",gap:8,alignItems:"center",flexShrink:0,background:C.bg}}>
        {group.status!=="round-complete"&&(isAdmin||isMember)&&<button aria-label={isAdmin?"Admin actions":"Request a loan"} title={isAdmin?"Admin actions":"Request a loan"} onClick={()=>isAdmin?setActionSheet(true):setModal("loan-request")} style={{width:44,height:48,background:"none",border:"none",color:C.accent,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}><Icon d="M12 5v14M5 12h14"/></button>}
        {canChat
          ?<><input value={text} onChange={e=>setText(e.target.value)} onKeyDown={e=>e.key==="Enter"&&sendMessage()} placeholder="Message..." style={{...field,flex:1,minWidth:0,width:"auto"}}/><Btn onClick={sendMessage} disabled={!text.trim()} style={{padding:"0 16px"}}>Send</Btn></>
          :<div style={{flex:1,color:C.muted}}>Only members can write here.</div>
        }
      </div>

      {/* Action sheet */}
      {actionSheet&&(
        <div style={{position:"fixed",inset:0,background:"rgba(20,32,27,.5)",zIndex:500,display:"flex",alignItems:"flex-end",justifyContent:"center"}} onClick={()=>setActionSheet(false)}>
          <div style={{background:C.bg,borderRadius:"12px 12px 0 0",padding:"8px 20px calc(16px + env(safe-area-inset-bottom,0px))",width:"100%",maxWidth:480}} onClick={e=>e.stopPropagation()}>
            {[["Record payment","payment"],["Add member","add-member"],["Request loan","loan-request"],["Create vote","vote"],...(activeCycle?[["Close cycle","close-cycle"]]:[])].map(([label,id],i)=>(
              <button key={id} onClick={()=>{setActionSheet(false);setModal(id);}} style={{display:"block",width:"100%",padding:"15px 0",background:"none",border:"none",borderTop:i?`1px solid ${C.border}`:"none",color:C.text,fontSize:17,fontWeight:600,cursor:"pointer",textAlign:"left"}}>{label}</button>
            ))}
          </div>
        </div>
      )}

      {/* Modals */}
      {modal==="payment"&&<PaymentModal members={activeMembers} contributions={contributions} cycleSlots={cycleSlots} loans={loans} repayLoan={repayLoan} onRecord={recordPayment} onClose={closeModal}/>}
      {modal==="add-member"&&<AddMemberModal groupId={groupId} act={act} onClose={closeModal}/>}
      {modal==="vote"&&<CreateVoteModal groupId={groupId} act={act} onClose={closeModal}/>}
      {modal==="loan-request"&&<LoanRequestModal group={group} user={user} members={activeMembers} loans={loans} pool={availablePool(pool,tranches)} act={act} onClose={closeModal}/>}
      {modal==="close-cycle"&&activeCycle&&<CloseCycleModal cycle={activeCycle} act={act} onClose={closeModal}/>}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// PANELS
// ─────────────────────────────────────────────────────────────────────────────
function MenuPanel({isAdmin,alone,deleteVote,setPanel,groupId,setView,act}) {
  const [deleteConfirm,setDeleteConfirm]=useState(false);
  // Goes at once when the admin is on their own. Otherwise everyone else is asked first.
  async function deleteGroup(){
    if(await act("delete_group",{p_group_id:groupId})==="deleted")setView("groups"); else setPanel("votes");
  }
  return (
    <div>
      {["details","my-status","members","transactions","loans","votes","audit",...(isAdmin?["settings"]:[])].map(id=>(
        <button key={id} onClick={()=>setPanel(id)} style={{display:"flex",justifyContent:"space-between",alignItems:"center",width:"100%",padding:"15px 0",background:"none",border:"none",borderBottom:`1px solid ${C.border}`,color:C.text,fontSize:17,fontWeight:500,cursor:"pointer"}}>
          {PANEL_TITLES[id]}<span style={{color:C.muted,display:"flex"}}><Icon d="M9 6l6 6-6 6"/></span>
        </button>
      ))}
      {isAdmin&&<div style={{marginTop:24}}>
        {deleteVote?<><div>You asked the group to delete it. It goes once every member has said yes.</div><Link onClick={()=>setPanel("votes")}>See votes</Link></>
        :!deleteConfirm?<Link color={C.red} onClick={()=>setDeleteConfirm(true)}>Delete group</Link>
        :<>
          <div style={{marginBottom:12}}>{alone?"This deletes the group and all its records. It cannot be undone.":"Every member has to agree first, because the records go for all of you. If one person says no, the group stays."}</div>
          <div style={{display:"flex",gap:10}}><Btn variant="danger" onClick={deleteGroup}>{alone?"Delete group for good":"Ask the group"}</Btn><Btn variant="plain" onClick={()=>setDeleteConfirm(false)}>Cancel</Btn></div>
        </>}
      </div>}
    </div>
  );
}

const SLOT_STATUS={paid:"Paid",pending:"Not paid yet",overdue:"Overdue","auto-deducted":"Deducted"};
function DetailsPanel({group,activeCycle,cycleSlots,heldTranches,pool,isAdmin,activeMembers,onStartNewRound}) {
  const [showNewRound,setShowNewRound]=useState(false);
  const isRoundComplete=group.status==="round-complete";
  const paidSlots=cycleSlots.filter(s=>s.status==="paid");
  if(isRoundComplete)return(
    <div>
      <Note>Round {group.round_number} is complete. Everyone has received their payout and nothing is held back.</Note>
      {isAdmin&&<Btn full onClick={()=>setShowNewRound(true)}>Start new round</Btn>}
      <Section title="What each member put in and received">
        {activeMembers.map(m=><Row key={m.id} title={m.name} value={`${fmt(m.total_contributed)} in`} note={`${fmt(m.total_received)} out`}/>)}
      </Section>
      {showNewRound&&<NewRoundModal group={group} members={activeMembers} onConfirm={async queue=>{await onStartNewRound(queue);setShowNewRound(false);}} onClose={()=>setShowNewRound(false)}/>}
    </div>
  );
  return (
    <div>
      <div style={{background:C.accent,color:"#fff",margin:"-16px -20px 0",padding:"20px 20px 22px"}}>
        <div style={{fontSize:15}}>In the pool</div>
        <div style={{fontSize:36,fontWeight:700,lineHeight:1.15,letterSpacing:"-.01em",fontVariantNumeric:"tabular-nums"}}>{fmt(pool)}</div>
        {activeCycle&&<div style={{marginTop:8,fontSize:15}}>{activeCycle.recipient_name} is paid next</div>}
      </div>
      {activeCycle&&cycleSlots.length>0&&(
        <Section title={`Cycle ${activeCycle.number}`}>
          <Bar part={paidSlots.length} of={cycleSlots.length}/>
          <div style={small}>{paidSlots.length} of {cycleSlots.length} paid{activeCycle.end_date?`, ${dueLabel(activeCycle.end_date)}`:""}</div>
          {cycleSlots.map(s=><Row key={s.id} title={s.member_name} value={s.paid>0?fmt(s.paid):null} note={SLOT_STATUS[s.status]||s.status} bad={s.status==="overdue"}/>)}
        </Section>
      )}
      {heldTranches.length>0&&(
        <Section title="Held for later">
          {heldTranches.map(t=><Row key={t.id} title={t.member_name} sub={`Tranche ${t.number} of ${t.total_tranches}`} value={fmt(t.amount)} note={`released in cycle ${t.release_cycle}`}/>)}
        </Section>
      )}
    </div>
  );
}

function NewRoundModal({group,members,onConfirm,onClose}) {
  const [queue,setQueue]=useState(members);
  const [dragIdx,setDragIdx]=useState(null);
  const [overIdx,setOverIdx]=useState(null);
  function move(from,to){const q=[...queue];const [moved]=q.splice(from,1);q.splice(to,0,moved);setQueue(q);}
  function onDrop(i){if(dragIdx===null||dragIdx===i)return;move(dragIdx,i);setDragIdx(null);setOverIdx(null);}
  // Phones can't drag these rows, so each one has arrows too
  const arrow=(m,i,to,label,d)=><button aria-label={`Move ${m.name} ${label}`} disabled={to<0||to>=queue.length} onClick={()=>move(i,to)} style={{width:44,height:44,background:"none",border:"none",color:C.text,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",opacity:to<0||to>=queue.length?.25:1}}><Icon d={d}/></button>;
  return(
    <Modal title={`Start round ${(group.round_number||1)+1}`} onClose={onClose}>
      <div style={{marginBottom:12}}>Put members in the order the group agreed on. The first one is paid first.</div>
      <div style={{marginBottom:20}}>
        {queue.map((m,i)=>(
          <div key={m.id} draggable onDragStart={()=>setDragIdx(i)} onDragOver={e=>{e.preventDefault();setOverIdx(i);}} onDrop={()=>onDrop(i)} onDragEnd={()=>{setDragIdx(null);setOverIdx(null);}}
            style={{display:"flex",alignItems:"center",padding:"4px 0",borderBottom:`1px solid ${C.border}`,background:overIdx===i?C.mine:C.bg,opacity:dragIdx===i?.4:1}}>
            <div style={{color:C.muted,width:28}}>{i+1}</div>
            <div style={{flex:1,minWidth:0,fontWeight:600}}>{m.name}</div>
            {arrow(m,i,i-1,"up","M6 15l6-6 6 6")}{arrow(m,i,i+1,"down","M6 9l6 6 6-6")}
          </div>
        ))}
      </div>
      <Btn full onClick={()=>onConfirm(queue)}>Start round {(group.round_number||1)+1}</Btn>
    </Modal>
  );
}

function MembersPanel({members,activeMembers,group,user,votes,isAdmin,act}) {
  const [removeConfirm,setRemoveConfirm]=useState(null);

  async function initiateRemoval(member){
    await act("start_removal",{p_member_id:member.id}); setRemoveConfirm(null);
  }
  const castRemovalVote=(vote,choice)=>act("cast_vote",{p_vote_id:vote.id,p_choice:choice});

  const removed=members.filter(m=>m.status==="removed");
  return (
    <div>
      {activeMembers.map(m=>{
        const removalVote=votes.find(v=>v.status==="open"&&v.removal_member_id===m.id);
        const tags=[m.user_id===user.id&&"you",m.user_id===group.admin_id&&"admin",m.status==="pending-cycle"&&"joins next cycle"].filter(Boolean).join(", ");
        return(
          <Row key={m.id} title={<>{m.name}{tags&&<span style={{color:C.muted,fontWeight:400}}> ({tags})</span>}</>} sub={m.phone} value={`${fmt(m.total_contributed)} in`} note={`${fmt(m.total_received)} out`}>
            {isAdmin&&m.user_id!==user.id&&!removalVote&&(
              removeConfirm===m.id
                ?<div style={{marginTop:8}}><div style={{marginBottom:10}}>Ask the group to vote on removing {m.name}?</div><div style={{display:"flex",gap:8}}><Btn size="sm" variant="danger" onClick={()=>initiateRemoval(m)}>Start the vote</Btn><Btn size="sm" variant="plain" onClick={()=>setRemoveConfirm(null)}>Cancel</Btn></div></div>
                :<Link color={C.muted} onClick={()=>setRemoveConfirm(m.id)} style={{fontWeight:400,fontSize:14,paddingBottom:0}}>Remove member</Link>
            )}
            {removalVote&&<RemovalVoteBar vote={removalVote} user={user} activeMembers={activeMembers} member={m} onVote={castRemovalVote}/>}
          </Row>
        );
      })}
      {removed.length>0&&<Section title="Removed">{removed.map(m=><Row key={m.id} title={<span style={{color:C.muted,fontWeight:400}}>{m.name}</span>} note={fmtD(m.removed_at||m.joined_at)}/>)}</Section>}
    </div>
  );
}

function RemovalVoteBar({vote,user,activeMembers,member,onVote}) {
  const [choices,setChoices]=useState([]);
  useEffect(()=>{ db.select("vote_choices",`vote_id=eq.${vote.id}`).then(setChoices).catch(()=>{}); },[vote]); // votes reload after each action
  const yeas=choices.filter(c=>c.choice==="yea").length;
  const nays=choices.filter(c=>c.choice==="nay").length;
  const myVote=choices.find(c=>c.user_id===user.id);
  const canVote=!myVote&&member.user_id!==user.id;
  const total=yeas+nays;
  return(
    <div style={{marginTop:10}}>
      <div style={{fontWeight:600}}>The group is voting on removing {member.user_id===user.id?"you":member.name}.</div>
      <div style={small}>{yeas} remove, {nays} keep, {total} of {activeMembers.length} voted</div>
      {canVote&&<div style={{display:"flex",gap:8,marginTop:10}}><Btn size="sm" variant="danger" onClick={()=>onVote(vote,"yea")}>Remove</Btn><Btn size="sm" variant="plain" onClick={()=>onVote(vote,"nay")}>Keep</Btn></div>}
      {myVote&&<div style={{marginTop:4}}>You voted {myVote.choice==="yea"?"Remove":"Keep"}</div>}
    </div>
  );
}

const LOAN_STATUS={voting:"Being voted on",approved:"Approved",active:"Being repaid",settled:"Repaid",rejected:"Rejected"};
const ENTRY={"contribution":"Contribution","payout":"Payout","tranche-release":"Tranche release","loan-disbursement":"Loan paid out","loan-repayment":"Loan repayment","loan-deduction":"Kept back for loan"};

// ── My Status Panel ───────────────────────────────────────────────────────────
function MyStatusPanel({group,activeCycle,cycleSlots,contributions,tranches,loans,user,members,served}) {
  const myMember=members.find(m=>m.user_id===user.id);
  if(!myMember) return <Empty>You are not a member of this group.</Empty>;
  const mySlot=cycleSlots.find(s=>s.member_id===myMember.id);
  const myContribs=contributions.filter(c=>c.member_id===myMember.id&&c.type==="contribution");
  const myPayouts=contributions.filter(c=>c.member_id===myMember.id&&["payout","tranche-release"].includes(c.type));
  const myTranches=tranches.filter(t=>t.member_id===myMember.id);
  const heldTranches=myTranches.filter(t=>t.status==="held");
  const myLoan=loans.find(l=>l.member_id===myMember.id&&["voting","approved","active"].includes(l.status));
  // Place in this round's line; -1 once they have had their turn
  const queuePos=activeCycle?[activeCycle.recipient_id,...upcomingRecipients(group.recipient_queue,served,activeCycle.recipient_id,members)].indexOf(myMember.id):-1;
  return(
    <div>
      {activeCycle&&(
        <Section title={`Cycle ${activeCycle.number}`} first>
          <Row title={mySlot?SLOT_STATUS[mySlot.status]||mySlot.status:"You join from the next cycle"} value={mySlot?fmt(mySlot.status==="paid"?mySlot.paid:mySlot.expected-mySlot.paid):null}
            sub={mySlot?.status==="pending"?"Pay by M-Pesa, then ask the admin to record it.":null} note={mySlot?.status==="paid"?null:activeCycle.end_date?dueLabel(activeCycle.end_date):null} bad={mySlot?.status==="overdue"}/>
        </Section>
      )}
      {queuePos>=0&&(
        <Section title="My turn">
          <Row title={queuePos===0?"You get this cycle's payout":`You are number ${queuePos+1} in line`} sub={queuePos===0?"It is paid when the cycle closes.":`${queuePos} cycle${queuePos>1?"s":""} before your turn`}/>
        </Section>
      )}
      {myLoan&&(
        <Section title="My loan">
          <Row title={LOAN_STATUS[myLoan.status]} sub={myLoan.reason} value={fmt(myLoan.amount)}>
            {myLoan.status==="active"&&<><Bar part={myLoan.total_repaid} of={myLoan.total_owed}/><div>{fmt(myLoan.total_owed-myLoan.total_repaid)} left to repay, {fmt(myLoan.installment)} per cycle.</div><div style={small}>Pay it on top of your contribution. It goes down when the admin records the money.</div></>}
            {myLoan.status==="voting"&&<div style={small}>The group is voting on your request.</div>}
            {myLoan.status==="approved"&&<div style={small}>The admin still has to pay it out.</div>}
          </Row>
        </Section>
      )}
      {heldTranches.length>0&&(
        <Section title="Held for me">
          {heldTranches.map(t=><Row key={t.id} title={`Tranche ${t.number} of ${t.total_tranches}`} sub={`Released in cycle ${t.release_cycle}`} value={fmt(t.amount)}/>)}
          {heldTranches.length>1&&<Row title="Total held" value={fmt(heldTranches.reduce((s,t)=>s+t.amount,0))}/>}
        </Section>
      )}
      <Section title="What I have paid in">
        {myContribs.length===0?<Empty>Nothing yet.</Empty>:myContribs.map(c=><Row key={c.id} title={fmtD(c.created_at)} sub={c.mpesa_ref} value={fmt(c.amount)}/>)}
      </Section>
      {myPayouts.length>0&&(
        <Section title="What I have received">
          {myPayouts.map(c=><Row key={c.id} title={fmtD(c.created_at)} sub={ENTRY[c.type]} value={fmt(c.amount)}/>)}
        </Section>
      )}
    </div>
  );
}

function TransactionsPanel({contributions}) {
  // A deduction was kept back from a payout, so no money moved in or out
  const sign=t=>INFLOWS.includes(t.type)?"+ ":t.type==="loan-deduction"?"":"− ";
  if(!contributions.length)return <Empty>No transactions yet.</Empty>;
  return contributions.map(t=><Row key={t.id} title={t.member_name} sub={ENTRY[t.type]||t.type} value={sign(t)+fmt(t.amount)} note={[fmtD(t.created_at),t.mpesa_ref].filter(Boolean).join(", ")}/>);
}

function LoansPanel({loans,votes,members,user,isAdmin,act,onRepay}) {
  const castVote=(vote,loanId,choice)=>act("cast_vote",{p_vote_id:vote.id,p_choice:choice});
  const disburse=loan=>act("disburse_loan",{p_loan_id:loan.id});

  if(!loans.length)return <Empty>No loans yet.</Empty>;
  const myMemberId=members.find(m=>m.user_id===user.id)?.id;
  return loans.map(loan=>{
    const vote=votes.find(v=>v.loan_id===loan.id&&v.status==="open");
    return(
      <Row key={loan.id} title={loan.member_name} sub={loan.reason} value={fmt(loan.amount)} note={LOAN_STATUS[loan.status]}>
        <div style={{...small,marginTop:6}}>{fmt(loan.total_owed)} to repay with {loan.interest_rate}% interest, {fmt(loan.installment)} per cycle</div>
        {["active","settled"].includes(loan.status)&&<><Bar part={loan.total_repaid} of={loan.total_owed}/><div style={small}>{fmt(loan.total_repaid)} repaid, {fmt(loan.total_owed-loan.total_repaid)} left</div></>}
        {loan.status==="active"&&isAdmin&&<Btn size="sm" variant="plain" style={{marginTop:10}} onClick={()=>onRepay(loan)}>Record repayment</Btn>}
        {/* The admin pays the money out after the vote passes */}
        {loan.status==="approved"&&(isAdmin
          ?<div style={{marginTop:10}}><div style={{marginBottom:10}}>The group approved this loan. Confirm once you have sent {fmt(loan.amount)} to {loan.member_name}. It cannot be undone.</div><Btn size="sm" onClick={()=>disburse(loan)}>Confirm payout</Btn></div>
          :<div style={{marginTop:6}}>Approved, waiting for admin to pay it out.</div>)}
        {vote&&<LoanVoteBar vote={vote} loanId={loan.id} loanMemberId={loan.member_id} myMemberId={myMemberId} members={members} user={user} onVote={castVote}/>}
      </Row>
    );
  });
}

function LoanVoteBar({vote,loanId,loanMemberId,myMemberId,members,user,onVote}) {
  const [choices,setChoices]=useState([]);
  useEffect(()=>{ db.select("vote_choices",`vote_id=eq.${vote.id}`).then(setChoices).catch(()=>{}); },[vote]); // votes reload after each action
  const yeas=choices.filter(c=>c.choice==="yea").length;
  const nays=choices.filter(c=>c.choice==="nay").length;
  const myVote=choices.find(c=>c.user_id===user.id);
  const canVote=!myVote&&loanMemberId!==myMemberId;
  const total=yeas+nays;
  return(
    <div style={{marginTop:10}}>
      <div style={small}>{yeas} approve, {nays} reject, {total} of {members.length} voted</div>
      {canVote&&<div style={{display:"flex",gap:8,marginTop:10}}><Btn size="sm" onClick={()=>onVote(vote,loanId,"yea")}>Approve</Btn><Btn size="sm" variant="plain" onClick={()=>onVote(vote,loanId,"nay")}>Reject</Btn></div>}
      {myVote&&<div>You voted {myVote.choice==="yea"?"Approve":"Reject"}</div>}
      {loanMemberId===myMemberId&&<div>This is your request. The others vote on it.</div>}
    </div>
  );
}

function VotesPanel({votes,members,user,isAdmin,act}) {
  const regularVotes=votes.filter(v=>!v.removal_member_id&&!v.loan_id);
  const castVote=(voteId,choice)=>act("cast_vote",{p_vote_id:voteId,p_choice:choice});

  if(!regularVotes.length)return <Empty>No votes yet.{isAdmin&&" You can start one with the + button in the chat."}</Empty>;
  return regularVotes.map(v=><VoteCard key={v.id} vote={v} user={user} members={members} isAdmin={isAdmin} onVote={castVote} onCloseVote={()=>act("close_vote",{p_vote_id:v.id})}/>);
}

function VoteCard({vote,user,members,isAdmin,onVote,onCloseVote}) {
  const [choices,setChoices]=useState([]);
  const [showVoters,setShowVoters]=useState(false);
  useEffect(()=>{ db.select("vote_choices","vote_id=eq."+vote.id).then(c=>setChoices(c||[])).catch(()=>{}); },[vote]); // votes reload after each action
  const yeas=choices.filter(c=>c.choice==="yea");
  const nays=choices.filter(c=>c.choice==="nay");
  const myVote=choices.find(c=>c.user_id===user.id);
  // Whoever asks to delete the group has already answered
  const canVote=!myVote&&vote.status==="open"&&!!members.find(m=>m.user_id===user.id)&&!(vote.deletes_group&&isAdmin);

  // Map user ids to names using members list
  const nameOf=uid=>members.find(m=>m.user_id===uid)?.name||"Unknown";

  const voters={yes:yeas,no:nays}[showVoters]||[];
  return(
    <Row title={vote.question} sub={<>{vote.description&&<>{vote.description}<br/></>}{vote.created_by_name}, {fmtD(vote.created_at)}</>} note={vote.status==="open"?"Open":"Closed"}>
      <div style={{display:"flex",gap:20,marginTop:4}}>
        <Link onClick={()=>setShowVoters(s=>s==="yes"?false:"yes")}>{yeas.length} yes</Link>
        <Link onClick={()=>setShowVoters(s=>s==="no"?false:"no")}>{nays.length} no</Link>
      </div>
      {/* Tap a count to see who voted that way */}
      {voters.length>0&&<div style={{...small,marginBottom:8}}>{voters.map(c=>nameOf(c.user_id)).join(", ")}</div>}
      <div style={{display:"flex",gap:8,alignItems:"center"}}>
        {canVote&&<><Btn size="sm" variant={vote.deletes_group?"danger":"primary"} onClick={()=>onVote(vote.id,"yea")}>{vote.deletes_group?"Yes, delete it":"Yes"}</Btn><Btn size="sm" variant="plain" onClick={()=>onVote(vote.id,"nay")}>{vote.deletes_group?"No, keep it":"No"}</Btn></>}
        {myVote&&<span>You voted {myVote.choice==="yea"?"Yes":"No"}</span>}
        {isAdmin&&vote.status==="open"&&<Link style={{marginLeft:"auto"}} onClick={onCloseVote}>{vote.deletes_group?"Cancel request":"End vote"}</Link>}
      </div>
    </Row>
  );
}

// ── Group Settings Panel ─────────────────────────────────────────────────────
function GroupSettingsPanel({group,contributions,act}) {
  const hasPayments=contributions.length>0;
  const [form,setForm]=useState({name:group.name,description:group.description||"",contribution_amount:group.contribution_amount,payout_schedule:group.payout_schedule,payout_percent:group.payout_percent,interest_rate:group.interest_rate,max_loan_multiplier:group.max_loan_multiplier});
  const [saving,setSaving]=useState(false); const [saved,setSaved]=useState(false);
  const set=k=>e=>setForm(f=>({...f,[k]:e.target.value}));
  async function save(){
    if(!form.name.trim())throw new Error("Enter a group name.");
    if(!hasPayments&&!(Number(form.contribution_amount)>0))throw new Error("Enter a contribution amount above zero.");
    setSaving(true);
    try {
      await act("update_group_settings",{p_group_id:group.id,p_name:form.name,p_description:form.description,...(!hasPayments?{p_contribution_amount:Number(form.contribution_amount),p_payout_schedule:form.payout_schedule,p_payout_percent:Number(form.payout_percent),p_interest_rate:Number(form.interest_rate),p_max_loan_multiplier:Number(form.max_loan_multiplier)}:{})});
      setSaved(true); setTimeout(()=>setSaved(false),2000);
    } finally { setSaving(false); }
  }
  return(
    <div>
      <Inp label="Group name" value={form.name} onChange={set("name")}/>
      <Inp label="Description" placeholder="What the group is for" value={form.description} onChange={set("description")}/>
      {hasPayments
        ?<Note>Contribution, payout and loan settings can't change once payments have been recorded.</Note>
        :<>
          <Inp label="Each member pays (TZS)" type="number" value={form.contribution_amount} onChange={set("contribution_amount")}/>
          <Sel label="How often" value={form.payout_schedule} onChange={set("payout_schedule")}><option value="weekly">Every week</option><option value="monthly">Every month</option></Sel>
          <Sel label="How a payout is released" value={form.payout_percent} onChange={set("payout_percent")}><option value="25">25% at a time, in 4 parts</option><option value="50">50% at a time, in 2 parts</option><option value="100">All at once</option></Sel>
          <Sel label="Interest on loans" value={form.interest_rate} onChange={set("interest_rate")}><option value="0">No interest</option><option value="5">5%</option><option value="10">10%</option><option value="15">15%</option><option value="20">20%</option></Sel>
          <Sel label="Largest loan" value={form.max_loan_multiplier} onChange={set("max_loan_multiplier")}><option value="1">1 contribution</option><option value="2">2 contributions</option><option value="3">3 contributions</option><option value="5">5 contributions</option><option value="0">No limit</option></Sel>
        </>
      }
      <Btn full onClick={save} disabled={saving}>{saving?"Saving...":saved?"Saved":"Save changes"}</Btn>
    </div>
  );
}

function AuditPanel({groupId}) {
  const [logs,setLogs]=useState([]);
  const [valid,setValid]=useState(null);
  const [error,setError]=useState("");
  const [state,setState]=useState("loading"); // loading, offline, error or ready
  const load=()=>db.selectAll("audit_log",`group_id=eq.${groupId}&order=created_at.asc,id.asc`).then(rows=>{
    setLogs(rows); setState("ready");
    return verifyChain(rows).then(setValid);
  }).catch(e=>{setError(e.message);setState(e.offline?"offline":"error");});
  useEffect(()=>{ load(); },[groupId]);
  useRetry(state==="offline",load);
  if(state==="loading"||state==="offline")return <Loading offline={state==="offline"}><BoneRows n={6}/></Loading>;
  if(state==="error")return <Err>Could not load the audit log: {error}</Err>;
  return(
    <div>
      {valid===true&&<Note>Checked. No entry here has been altered.</Note>}
      {valid===false&&<Err>Warning: an entry in this log has been altered or is missing.</Err>}
      {[...logs].reverse().map(log=><div key={log.id} style={{borderBottom:`1px solid ${C.border}`,padding:"12px 0"}}><div>{log.description}</div><div style={small}>{log.user_name}, {fmtD(log.created_at)}</div></div>)}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// MODALS
// ─────────────────────────────────────────────────────────────────────────────
function CloseCycleModal({cycle,act,onClose}) {
  const {data:plan,error}=useAsync(()=>rpc("close_cycle_plan",{p_cycle_id:cycle.id}),[cycle.id]);
  return(
    <Modal title={`Close cycle ${cycle.number}?`} onClose={onClose}>
      {error?<Err>{error}</Err>:!plan?<Loading><Bone w="90%"/><Bone w="70%" style={{margin:"10px 0"}}/><Bone w="50%" style={{marginBottom:24}}/></Loading>:<div style={{marginBottom:20}}>
        {plan.unpaid.length>0&&<Err>{plan.unpaid.join(", ")} {plan.unpaid.length===1?"has":"have"} not paid and will be marked overdue.</Err>}
        {plan.payout.length>0
          ?<><strong>{plan.recipientName} gets {fmt(plan.net)}{plan.payout.length>1?"":" in full"}.</strong>{plan.payout.length>1&&<> {fmt(plan.payout[0].amount)} now, the rest over {plan.payout.length-1} more tranche{plan.payout.length>2?"s":""}.</>}</>
          :"There is nothing to pay out this cycle."}
        {plan.held>0&&` ${fmt(plan.held)} of the ${fmt(plan.pool)} pool is held for earlier recipients.`}
        {plan.deduction>0&&` ${fmt(plan.deduction)} is kept back for their outstanding loan.`}
        <p style={{margin:"12px 0 0",color:C.muted}}>{plan.isLast?"This is the last cycle. Everything still held is paid out and the round ends.":"The next cycle opens right away."}</p>
      </div>}
      <div style={{display:"flex",gap:10}}><Btn full variant="plain" onClick={onClose}>Cancel</Btn><Btn full disabled={!plan} onClick={async()=>{await act("close_cycle",{p_cycle_id:cycle.id});onClose();}}>Close cycle</Btn></div>
    </Modal>
  );
}
function PaymentModal({members,contributions,cycleSlots,loans,repayLoan,onRecord,onClose}) {
  const [memberId,setMemberId]=useState(repayLoan?.member_id||""); const [amount,setAmount]=useState(""); const [ref,setRef]=useState("");
  const [purpose,setPurpose]=useState(repayLoan?"loan":"contribution");

  // What a member can pay right now. Those who joined mid-cycle have no slot until the next one.
  const duesOf=id=>{
    const slot=cycleSlots.find(s=>s.member_id===id); const loan=loans.find(l=>l.member_id===id&&l.status==="active");
    return { slot, loan, owed:slot?.status==="pending"?Math.max(0,slot.expected-slot.paid):0, loanLeft:loan?loan.total_owed-loan.total_repaid:0 };
  };
  const {slot,loan,owed,loanLeft}=duesOf(memberId);
  const both=owed>0&&loanLeft>0;
  const forLoan=loanLeft>0&&(purpose==="loan"||!owed);
  const left=forLoan?loanLeft:owed;
  const suggested=forLoan?Math.min(loan.installment,loanLeft):owed;
  const isPartial=!forLoan&&Number(amount)>0&&Number(amount)<left;
  const isOverpay=Number(amount)>left;
  // Every M-Pesa payment has its own reference, so a repeat may be one payment counted twice
  const [before,setBefore]=useState(null); // what was there when they pressed Record, so the new payment isn't its own repeat
  const plain=r=>(r||"").replace(/\s/g,"").toUpperCase();
  const used=plain(ref)&&(before||contributions).filter(c=>plain(c.mpesa_ref)===plain(ref)).sort((a,b)=>a.created_at<b.created_at?-1:1)[0];

  async function record(){
    setBefore(contributions);
    try{ await onRecord({memberId,loan:forLoan?loan:null,amount,ref}); }finally{ setBefore(null); }
  }

  const options=members.map(m=>({m,...duesOf(m.id)})).filter(o=>o.slot||o.loan);
  const describe=o=>[o.owed>0&&o.slot.paid>0?`${fmt(o.slot.paid)} paid, ${fmt(o.owed)} remaining`:"",o.loanLeft>0?`loan: ${fmt(o.loanLeft)} left`:"",!o.owed&&!o.loanLeft?"fully paid":""].filter(Boolean).join(" · ");

  return(
    <Modal title="Record payment" onClose={onClose}>
      <Sel label="Member" value={memberId} onChange={e=>setMemberId(e.target.value)}>
        <option value="">Select member...</option>
        {options.sort((a,b)=>(!a.owed&&!a.loanLeft)-(!b.owed&&!b.loanLeft)).map(o=><option key={o.m.id} value={o.m.id} disabled={!o.owed&&!o.loanLeft}>{o.m.name}{describe(o)&&` (${describe(o)})`}</option>)}
      </Sel>
      {both&&<>
        <Sel label="What is this money for?" value={purpose} onChange={e=>setPurpose(e.target.value)}>
          <option value="contribution">Contribution ({fmt(owed)} due)</option>
          <option value="loan">Loan repayment ({fmt(loanLeft)} left)</option>
        </Sel>
        <div style={{...small,margin:"-8px 0 16px"}}>If they paid both together, record each part separately.</div>
      </>}
      {forLoan&&<Note>They repay {fmt(loan.installment)} per cycle and have {fmt(loanLeft)} left. This goes back into the pool and does not count as a contribution.</Note>}
      {!forLoan&&owed>0&&slot.paid>0&&<Note>Already paid {fmt(slot.paid)}. Still owes {fmt(owed)}.</Note>}
      <Inp label="Amount (TZS)" type="number" placeholder={left>0?String(suggested):""} value={amount} onChange={e=>setAmount(e.target.value)} error={isOverpay?`That is more than the ${fmt(left)} they owe.`:""}/>
      {isPartial&&<div style={{...small,margin:"-8px 0 16px"}}>This is part of it. They will still owe {fmt(left-Number(amount))}.</div>}
      <Inp label="M-Pesa reference (optional)" placeholder="e.g. RFG7X2K9AB" value={ref} onChange={e=>setRef(e.target.value)}/>
      {used&&<Err>This reference was already used for {used.member_name}'s {fmt(used.amount)} on {fmtD(used.created_at)}. Make sure it isn't the same payment twice. If you record it, the group will see this too.</Err>}
      <Btn full onClick={record} disabled={!memberId||!(Number(amount)>0)||isOverpay}>{used?"Record it anyway":"Record"}</Btn>
    </Modal>
  );
}
function AddMemberModal({groupId,act,onClose}) {
  const [phone,setPhone]=useState(""); const [err,setErr]=useState("");
  async function handle(){
    try { await act("add_member",{p_group_id:groupId,p_phone:phone}); onClose(); } catch(e){setErr(e.message);}
  }
  return(
    <Modal title="Add member" onClose={onClose}>
      {err&&<Err>{err}</Err>}
      <Inp label="Phone number" type="tel" placeholder="0712 345 678" value={phone} onChange={e=>setPhone(e.target.value)}/>
      <div style={{...small,margin:"-8px 0 16px"}}>They need a Glass Box account. They join from the next cycle.</div>
      <Btn full onClick={handle} disabled={!phone}>Add member</Btn>
    </Modal>
  );
}
function CreateVoteModal({groupId,act,onClose}) {
  const [q,setQ]=useState(""); const [desc,setDesc]=useState("");
  async function create(){
    await act("create_vote",{p_group_id:groupId,p_question:q,p_description:desc}); onClose();
  }
  return(
    <Modal title="Create vote" onClose={onClose}>
      <Inp label="Question" placeholder="What are we deciding?" value={q} onChange={e=>setQ(e.target.value)}/>
      <Inp label="Details (optional)" value={desc} onChange={e=>setDesc(e.target.value)}/>
      <Btn full onClick={create} disabled={!q.trim()}>Create vote</Btn>
    </Modal>
  );
}
function LoanRequestModal({group,user,members,loans,pool,act,onClose}) {
  const myMember=members.find(m=>m.user_id===user.id);
  const hasLoan=!!loans.find(l=>l.member_id===myMember?.id&&["active","approved","voting"].includes(l.status));
  const maxLoan=group.max_loan_multiplier>0?Math.min(group.max_loan_multiplier*group.contribution_amount,pool):pool;
  const [amount,setAmount]=useState(""); const [reason,setReason]=useState(""); const [cycles,setCycles]=useState("1"); const [err,setErr]=useState("");
  async function submit(){
    try { await act("request_loan",{p_group_id:group.id,p_amount:Number(amount),p_cycles:Number(cycles),p_reason:reason}); onClose(); } catch(e){setErr(e.message);}
  }
  const total=amount?calcTotal(Number(amount),group.interest_rate||0):0;
  const installment=total&&cycles?calcInstallment(total,Number(cycles)):0;
  return(
    <Modal title="Request a loan" onClose={onClose}>
      {hasLoan&&<Note>You already have a loan or a request waiting.</Note>}
      {err&&<Err>{err}</Err>}
      <Inp label={`Amount (TZS), up to ${fmt(maxLoan)}`} type="number" value={amount} onChange={e=>setAmount(e.target.value)} disabled={hasLoan}/>
      <Sel label="Repay over" value={cycles} onChange={e=>setCycles(e.target.value)} disabled={hasLoan}>
        {[1,2,3,4,5,6].map(n=><option key={n} value={n}>{n} cycle{n>1?"s":""}</option>)}
      </Sel>
      <Inp label="Reason" placeholder="What is this loan for?" value={reason} onChange={e=>setReason(e.target.value)} disabled={hasLoan}/>
      {Number(amount)>0&&<Note>You repay {fmt(total)}{total>Number(amount)?`, including ${fmt(total-Number(amount))} interest`:""}. That is {fmt(installment)} per cycle.</Note>}
      <Btn full onClick={submit} disabled={hasLoan||!(Number(amount)>0)||!reason.trim()}>Send request</Btn>
    </Modal>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// PROFILE
// ─────────────────────────────────────────────────────────────────────────────
function Profile({user,onLogout,onUserUpdate}) {
  const [emailModal,setEmailModal]=useState(false);
  const [tab,setTab]=useState("overview");
  const [contribs,setContribs]=useState([]);
  const [payouts,setPayouts]=useState([]);
  const [activeLoans,setActiveLoans]=useState([]);
  const [pinModal,setPinModal]=useState(false);
  const [pf,setPf]=useState({current:"",next:"",confirm:""});
  const [pinErr,setPinErr]=useState("");
  const [state,setState]=useState("loading"); // loading, offline, error or ready
  const [myGroups,setMyGroups]=useState([]);

  const [allLoans,setAllLoans]=useState([]);
  const [myMembers,setMyMembers]=useState([]);

  async function load(){
    try {
      const all=await db.select("members",`user_id=eq.${user.id}`);
      const mems=all.filter(m=>m.status!=="removed");
      setMyMembers(mems);
      const [c,p]=await Promise.all([
        db.select("contributions",`user_id=eq.${user.id}&type=eq.contribution&order=created_at.desc`),
        // By member, because older payout rows were saved without the right user id
        all.length?db.select("contributions",`member_id=in.(${all.map(m=>m.id).join(",")})&type=in.(payout,tranche-release)&order=created_at.desc`):[],
      ]);
      setContribs(c); setPayouts(p);
      if(mems.length){
        const gids=[...new Set(mems.map(m=>m.group_id))];
        const gs=await db.select("groups",`id=in.(${gids.join(",")})`);
        setMyGroups(gs);
        // Fetch ALL loans not just active
        const ls=await db.select("loans",`member_id=in.(${mems.map(m=>m.id).join(",")})&order=requested_at.desc`).catch(e=>{if(e.offline)throw e;return [];});
        setAllLoans(ls);
        setActiveLoans(ls.filter(l=>l.status==="active"));
      }
      setState("ready");
    } catch(e) { console.error(e); setState(e.offline?"offline":"error"); }
  }
  useEffect(()=>{ load(); },[user.id]);
  useRetry(state==="offline",load);

  async function changePin(){
    // Step 1: verify current PIN by re-authenticating
    try {
      const email=user.phone+"@glassbox.app";
      await sbAuth("token?grant_type=password",{email,password:pf.current+pf.current});
    } catch(e) { setPinErr(e.offline?e.message:"Incorrect current PIN."); return; }
    if(pf.next!==pf.confirm){setPinErr("New PINs do not match.");setPf(f=>({...f,confirm:""}));return;}
    try {
      // Step 2: update password — this invalidates ALL existing sessions on all devices
      const res=await authFetch(SUPA_URL+"/auth/v1/user",{
        method:"PUT",
        body:JSON.stringify({password:pf.next+pf.next})
      });
      if(!res.ok)throw new Error("Failed to update PIN.");

      // Step 3: sign in fresh with new PIN to get a valid session for this device
      const email=user.phone+"@glassbox.app";
      const newSession=await sbAuth("token?grant_type=password",{email,password:pf.next+pf.next});
      setSession(newSession);

      setPf({current:"",next:"",confirm:""});setPinErr("");setPinModal(false);
      // Show confirmation
      alert("PIN updated. All other devices have been signed out.");
    } catch(e) { setPinErr(e.message||"Failed to update PIN. Try again."); }
  }

  const totalContrib=contribs.reduce((s,c)=>s+c.amount,0);
  const totalReceived=payouts.reduce((s,c)=>s+c.amount,0);

  const groupName=id=>myGroups.find(g=>g.id===id)?.name||"Former group";
  const waiting=myMembers.filter(m=>m.status==="pending-cycle"), voting=allLoans.filter(l=>l.status==="voting");
  return(
    <div style={{paddingTop:24}}>
      <Title>{user.name}</Title>
      <div style={{color:C.muted,marginTop:4}}>+{user.phone}<br/>Member since {fmtD(user.created_at)}</div>

      <div style={{display:"flex",gap:24,borderBottom:`1px solid ${C.border}`,margin:"18px 0 16px"}}>
        {[["overview","Overview"],["activity","Activity"],["security","Security"]].map(([id,label])=>(
          <button key={id} onClick={()=>setTab(id)} style={{background:"none",border:"none",padding:"10px 0",fontWeight:600,color:tab===id?C.text:C.muted,cursor:"pointer",borderBottom:`2px solid ${tab===id?C.text:"transparent"}`,marginBottom:-1}}>{label}</button>
        ))}
      </div>

      {tab!=="security"&&(state==="loading"||state==="offline")&&<Loading offline={state==="offline"}><BoneRows/></Loading>}
      {tab!=="security"&&state==="error"&&<><Empty>Your records could not be loaded.</Empty><Btn onClick={load}>Try again</Btn></>}
      {tab==="overview"&&state==="ready"&&(
        <div>
          <Row title="Paid in" value={fmt(totalContrib)}/>
          <Row title="Received" value={fmt(totalReceived)}/>
          <Row title="Groups" value={String(myGroups.length)}/>
          {waiting.length>0&&<Section title="Joining next cycle">{waiting.map(m=><Row key={m.id} title={groupName(m.group_id)}/>)}</Section>}
          {(activeLoans.length>0||voting.length>0)&&(
            <Section title="Loans">
              {activeLoans.map(loan=><Row key={loan.id} title={groupName(loan.group_id)} sub={loan.reason} value={fmt(loan.total_owed-loan.total_repaid)} note="left to repay"><Bar part={loan.total_repaid} of={loan.total_owed}/><div style={small}>{fmt(loan.total_repaid)} repaid, {fmt(loan.installment)} per cycle</div></Row>)}
              {voting.map(loan=><Row key={loan.id} title={groupName(loan.group_id)} sub={loan.reason} value={fmt(loan.amount)} note={LOAN_STATUS.voting}/>)}
            </Section>
          )}
        </div>
      )}
      {tab==="activity"&&state==="ready"&&(
        <div>
          <Section title="Paid in" first>{contribs.length===0?<Empty>Nothing yet.</Empty>:contribs.map(c=><Row key={c.id} title={groupName(c.group_id)} sub={c.mpesa_ref} value={fmt(c.amount)} note={fmtD(c.created_at)}/>)}</Section>
          <Section title="Received">{payouts.length===0?<Empty>Nothing yet.</Empty>:payouts.map(c=><Row key={c.id} title={groupName(c.group_id)} value={fmt(c.amount)} note={fmtD(c.created_at)}/>)}</Section>
          {allLoans.length>0&&<Section title="Loans">{allLoans.map(loan=><Row key={loan.id} title={groupName(loan.group_id)} sub={<>{loan.reason}<br/>{fmtD(loan.requested_at)}</>} value={fmt(loan.amount)} note={LOAN_STATUS[loan.status]}/>)}</Section>}
        </div>
      )}
      {tab==="security"&&(
        <div>
          <Row title="Email" sub={<>{user.email&&<>{user.email}<br/></>}{!user.email_verified&&"Confirm one so you can get back in if you forget your PIN."}</>} note={user.email_verified?"Confirmed":<Link style={{padding:0}} onClick={()=>setEmailModal(true)}>{user.email?"Confirm":"Add email"}</Link>}/>
          <Row title="PIN" sub="The only thing that protects your account. Tell nobody." note={<Link style={{padding:0}} onClick={()=>setPinModal(true)}>Change PIN</Link>}/>
        </div>
      )}
      {tab!=="activity"&&<div style={{marginTop:24}}><Btn variant="plain" onClick={onLogout}>Sign out</Btn></div>}

      {emailModal&&(
        <Modal title="Confirm your email" onClose={()=>setEmailModal(false)}>
          <ConfirmEmail user={user} onConfirmed={email=>{onUserUpdate({email_verified:true,email});setEmailModal(false);}}/>
        </Modal>
      )}
      {pinModal&&(
        <Modal title="Change PIN" onClose={()=>{setPinModal(false);setPinErr("");setPf({current:"",next:"",confirm:""});}}>
          <PinPad label="Current PIN" value={pf.current} onChange={v=>setPf(f=>({...f,current:v}))}/>
          <PinPad label="New PIN" value={pf.next} onChange={v=>setPf(f=>({...f,next:v}))}/>
          <PinPad label="New PIN again" value={pf.confirm} onChange={v=>setPf(f=>({...f,confirm:v}))}/>
          {pinErr&&<Err>{pinErr}</Err>}
          <Btn full onClick={changePin} disabled={pf.current.length<4||pf.next.length<4||pf.confirm.length<4}>Update PIN</Btn>
        </Modal>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// ROOT
// ─────────────────────────────────────────────────────────────────────────────
export default function App() {
  const [user,setUser]=useState(null);
  const [authScreen,setAuthScreen]=useState("landing");
  const [view,setView]=useState("home");
  const [selectedGroup,setSelectedGroup]=useState(null);
  const [boot,setBoot]=useState(_token&&_userId?"loading":"done"); // loading, offline or done

  // Restore session on load — verify token is still valid then fetch profile
  function restore(){
    // Verify the token with Supabase, renewing it if it has expired
    return authFetch(SUPA_URL+"/auth/v1/user")
      .then(r=>{ if(!r.ok)throw new Error("Could not verify session"); return rpc("ensure_profile"); })
      .then(profile=>{ setUser(profile); setAuthScreen(null); setBoot("done"); })
      .catch(e=>{ console.error(e); setBoot(e.offline?"offline":"done"); }); // the session is kept, so reopening the app signs back in
  }
  useEffect(()=>{ if(boot==="loading")restore(); },[]);
  useRetry(boot==="offline",restore);

  function handleLogin(u){ setUser(u); setAuthScreen(null); setView("home"); }
  const updateUser=patch=>setUser(u=>({...u,...patch}));
  function handleLogout(){ setSession(null); setUser(null); setAuthScreen("landing"); setView("home"); }

  // Register session expiry handler — redirects to login if token expires mid-session
  useEffect(()=>{
    _onSessionExpired = ()=>{ setUser(null); setAuthScreen("login"); };
    return ()=>{ _onSessionExpired = null; };
  },[]);

  if(boot!=="done") return <div style={{maxWidth:640,margin:"0 auto",padding:"0 20px 104px"}}><HomeLoading offline={boot==="offline"}/><Nav view="home" setView={()=>{}}/></div>;

  if(!user){
    if(authScreen==="landing")return <Landing onLogin={()=>setAuthScreen("login")} onRegister={()=>setAuthScreen("register")}/>;
    if(authScreen==="login")return <Login onSuccess={handleLogin} onBack={()=>setAuthScreen("landing")}/>;
    if(authScreen==="register")return <Register onSuccess={handleLogin} onBack={()=>setAuthScreen("landing")}/>;
  }

  const inGroup=view==="group-detail";
  return(
    <div>
      {!inGroup&&<Nav view={view} setView={setView}/>}
      <div style={{maxWidth:640,margin:"0 auto",padding:inGroup?0:"0 20px 104px"}}>
        {view==="home"&&<Home user={user} setView={setView} setSelectedGroup={setSelectedGroup}/>}
        {view==="groups"&&<GroupBrowser user={user} setView={setView} setSelectedGroup={setSelectedGroup}/>}
        {view==="create-group"&&<CreateGroup user={user} setView={setView} onUserUpdate={updateUser} onGroupCreated={id=>{setSelectedGroup(id);setView("group-detail");}}/>}
        {view==="group-detail"&&selectedGroup&&<GroupDetail user={user} groupId={selectedGroup} setView={setView}/>}
        {view==="profile"&&<Profile user={user} onLogout={handleLogout} onUserUpdate={updateUser}/>}
      </div>
    </div>
  );
}

"use client";

import { useEffect, useMemo, useState } from "react";
import { Bot, Github, GitPullRequest, ShieldCheck, Sparkles, AlertCircle, ExternalLink, LogOut, ScanSearch, CheckCircle2 } from "lucide-react";

type Issue = { number:number; title:string; body:string|null; url:string; labels:string[]; updatedAt:string; status?:"eligible"|"already_has_pr"|"needs_review" };
type RepoScan = { repository:string; description:string|null; defaultBranch:string; totalOpenIssues:number; alreadyHasPr:number; assignedIssues:Issue[]; eligibleIssues:Issue[]; scanError?:string; scanWarnings?:{issueNumber:number;message:string}[] };
type ScanResult = { account:string; assignedOpenIssueCount:number; repositoriesScanned:number; repositories:RepoScan[]; eligibleIssueCount:number };
type Output = { repository:string; issue?:number; status:string; pullRequestUrl?:string; error?:string; reason?:string; solvedIssues?:number };
type IssueProgress = { repository:string; issue:number; stage:string; message:string };
type ProgressEvent = { issue:number; stage:string; message:string };

function stagePercent(stage:string) {
  const values:Record<string,number> = { queued:5, validating:15, finding_files:35, writing_fix:65, ready_for_pr:82, saving_changes:90, creating_pr:95, completed:100, needs_attention:100 };
  return values[stage] ?? 12;
}
function stageLabel(stage:string) {
  const labels:Record<string,string> = { queued:"Queued", validating:"Checking issue", finding_files:"Finding relevant files", writing_fix:"Writing the fix", ready_for_pr:"Fix prepared", saving_changes:"Saving changes", creating_pr:"Creating pull request", completed:"Solved · PR created", needs_attention:"Needs attention" };
  return labels[stage] || stage;
}

async function readProgressResponse(response:Response, onProgress:(event:ProgressEvent)=>void):Promise<any> {
  if(!response.ok) return readApiResponse(response);
  const reader=response.body?.getReader();
  if(!reader) throw new Error("This browser could not read the live progress stream. Please retry.");
  const decoder=new TextDecoder();
  let buffer="";let result:any=null;
  const consume=(line:string)=>{
    if(!line.trim())return;
    const event=JSON.parse(line);
    if(event.type==="progress")onProgress(event.progress);
    else if(event.type==="result")result=event.result;
    else if(event.type==="error")throw new Error(event.error||"The issue-fixing process failed.");
  };
  while(true){
    const {value,done}=await reader.read();
    buffer+=decoder.decode(value||new Uint8Array(),{stream:!done});
    const lines=buffer.split("\n");buffer=lines.pop()||"";
    for(const line of lines)consume(line);
    if(done)break;
  }
  if(buffer.trim())consume(buffer);
  return result||{};
}

async function readApiResponse(response: Response): Promise<any> {
  const raw = await response.text();
  let data: any;
  try { data = raw ? JSON.parse(raw) : {}; }
  catch {
    const excerpt = raw.replace(/\\s+/g, " ").slice(0, 240);
    throw new Error("Server returned a non-JSON response (HTTP " + response.status + "). " + (excerpt || "The server returned an empty response."));
  }
  if (!response.ok) throw new Error(data.error || ("Request failed with HTTP " + response.status + "."));
  return data;
}

export default function Home() {
  const [user,setUser] = useState<{login:string;avatar_url?:string}|null>(null);
  const [loadingAuth,setLoadingAuth] = useState(true);
  const [scanning,setScanning] = useState(false);
  const [working,setWorking] = useState(false);
  const [scan,setScan] = useState<ScanResult|null>(null);
  const [selected,setSelected] = useState<string[]>([]);
  const [mode,setMode] = useState<"separate"|"combined">("separate");
  const [outputs,setOutputs] = useState<Output[]>([]);
  const [progress,setProgress] = useState<IssueProgress[]>([]);
  const [notice,setNotice] = useState("");
  const [error,setError] = useState("");

  useEffect(() => {
    let active = true;
    fetch("/api/auth/me",{cache:"no-store"}).then(async r => {
      const d = await readApiResponse(r);
      if (active) setUser(d.user || null);
    }).catch(e => { if(active) setError(e instanceof Error ? e.message : "Could not verify GitHub session."); })
      .finally(() => { if(active) setLoadingAuth(false); });
    const params = new URLSearchParams(window.location.search);
    const authError = params.get("authError");
    if(authError){setError("GitHub sign-in failed: "+authError.replaceAll("_"," "));window.history.replaceState({},"",window.location.pathname);}
    return () => {active=false;};
  },[]);

  async function resumeCombinedJob(jobId:string, repository:string) {
    localStorage.setItem("autoissue_active_combined_job",JSON.stringify({jobId,repository}));
    let statusResponse=await fetch("/api/fix/batch?jobId="+encodeURIComponent(jobId),{cache:"no-store"});
    let statusData=await readApiResponse(statusResponse);
    let job=statusData.job;
    const syncProgress=(items:any[])=>{
      for(const item of items||[]) updateIssueProgress(repository,{issue:item.issue,stage:item.stage,message:item.message});
    };
    syncProgress(job.progress);
    while(job.current_index<job.issue_numbers.length) {
      let data:any=null;
      let lastError:unknown=null;
      for(let attempt=0;attempt<3&&!data;attempt++) {
        try {
          const response=await fetch("/api/fix/batch/step",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({jobId})});
          data=await readApiResponse(response);
        } catch(e) {
          lastError=e;
          if(attempt<2) await new Promise(resolve=>setTimeout(resolve,1000*(attempt+1)));
        }
      }
      if(!data) throw lastError instanceof Error?lastError:new Error("Could not continue the saved batch.");
      const nextJob=data.job;
      if(nextJob.current_index===job.current_index) await new Promise(resolve=>setTimeout(resolve,1500));
      job=nextJob;
      syncProgress(job.progress);
      setNotice("Processed "+job.current_index+" of "+job.issue_numbers.length+" issues for "+repository+". Preparing one combined PR…");
    }
    let finalData:any=null;
    let finalError:unknown=null;
    for(let attempt=0;attempt<3&&!finalData;attempt++) {
      try {
        const finalResponse=await fetch("/api/fix/batch/finalize",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({jobId})});
        finalData=await readApiResponse(finalResponse);
      } catch(e) {
        finalError=e;
        if(attempt<2) await new Promise(resolve=>setTimeout(resolve,1500*(attempt+1)));
      }
    }
    if(!finalData) throw finalError instanceof Error?finalError:new Error("Could not publish the combined pull request.");
    const result=finalData.result||{};
    if(result.status==="created") {
      setOutputs(old=>[...old,{repository,status:"created",pullRequestUrl:result.pullRequestUrl,solvedIssues:(result.includedIssues||[]).length,reason:"Implemented issues "+(result.includedIssues||[]).map((n:number)=>"#"+n).join(", ")}]);
    }
    for(const item of result.issueResults||[]) if(item.status==="needs_attention") {
      setOutputs(old=>[...old,{repository,issue:item.issue,status:"needs_attention",reason:(item.reason||"Needs attention")+(item.plan?.length?" · Plan: "+item.plan.join("; "):"")}]);
    }
    if(result.status!=="created" && !result.issueResults?.length) setOutputs(old=>[...old,{repository,status:"needs_attention",reason:result.reason||"No safe changes were produced."}]);
    localStorage.removeItem("autoissue_active_combined_job");
    return result;
  }

  useEffect(() => {
    if(!user || working) return;
    const saved=localStorage.getItem("autoissue_active_combined_job");
    if(!saved) return;
    try {
      const job=JSON.parse(saved);
      if(typeof job.jobId!=="string"||typeof job.repository!=="string") throw new Error("Invalid saved batch job.");
      setWorking(true);setError("");setNotice("Resuming your saved combined batch for "+job.repository+"…");
      resumeCombinedJob(job.jobId,job.repository).then(()=>setNotice("Combined batch finished. Review the pull request before merging."))
        .catch(e=>setError(e instanceof Error?e.message:"Could not resume the combined batch."))
        .finally(()=>setWorking(false));
    } catch { localStorage.removeItem("autoissue_active_combined_job"); }
  },[user]);

  const selectedCount = selected.length;
  const issueKey = (repo:string, number:number) => repo+"#"+number;
  const selectedByRepo = useMemo(() => {
    const groups = new Map<string,number[]>();
    for (const key of selected) {
      const split = key.lastIndexOf("#");
      const repo = key.slice(0,split);
      const number = Number(key.slice(split+1));
      groups.set(repo,[...(groups.get(repo)||[]),number]);
    }
    return groups;
  },[selected]);

  async function scanAccount() {
    setScanning(true);setError("");setNotice("Scanning repositories and finding your assigned open issues…");setOutputs([]);setSelected([]);
    try {
      const response = await fetch("/api/scan-account",{cache:"no-store"});
      const data = await readApiResponse(response);
      setScan(data);
      setNotice("Scanned "+data.repositoriesScanned+" repositories. Found "+data.assignedOpenIssueCount+" assigned open issue(s), including "+data.eligibleIssueCount+" eligible for fixing.");
    } catch(e) {setError(e instanceof Error?e.message:"Could not scan your GitHub account.");setNotice("");}
    finally {setScanning(false);}
  }

  function toggleIssue(key:string) {
    setSelected(old => old.includes(key) ? old.filter(x=>x!==key) : old.length>=250 ? old : [...old,key]);
  }
  function toggleRepo(repo:RepoScan) {
    const keys=repo.eligibleIssues.map(issue=>issueKey(repo.repository,issue.number));
    const all=keys.every(key=>selected.includes(key));
    if(all){setSelected(old=>old.filter(key=>!keys.includes(key)));}
    else {setSelected(old=>[...old,...keys.filter(key=>!old.includes(key)) ].slice(0,250));}
  }

  function updateIssueProgress(repository:string,event:ProgressEvent) {
    setProgress(old=>{
      const key=repository+"#"+event.issue;
      const existing=old.findIndex(item=>item.repository+"#"+item.issue===key);
      const next={repository,issue:event.issue,stage:event.stage,message:event.message};
      if(existing<0)return [...old,next];
      return old.map((item,index)=>index===existing?next:item);
    });
  }

  async function createPullRequests() {
    if(!scan || !selected.length)return;
    const grouped=[...selectedByRepo.entries()];
    if(mode==="combined" && grouped.some(([,numbers])=>numbers.length>50)){
      setError("One combined PR supports up to 50 issues in each repository. Select fewer issues per repository.");return;
    }
    setWorking(true);setError("");setNotice("Getting approval tokens…");setOutputs([]);
    setProgress(grouped.flatMap(([repository,numbers])=>numbers.map(issue=>({repository,issue,stage:"queued",message:"Waiting to be processed."}))));
    const results:Output[]=[];
    try {
      for(const [repository,numbers] of grouped) {
        const approvalResponse=await fetch("/api/approve",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({repository,issueNumbers:numbers})});
        const approvalData=await readApiResponse(approvalResponse);
        const approvals=numbers.map((issueNumber:number,i:number)=>({issueNumber,token:approvalData.approvals[i]}));
        if(mode==="combined") {
          setNotice("Creating one combined PR for "+repository+"…");
          const response=await fetch("/api/fix/batch",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({repository,mode,approvals})});
          const started=await readApiResponse(response);
          localStorage.setItem("autoissue_active_combined_job",JSON.stringify({jobId:started.jobId,repository}));
          const result=await resumeCombinedJob(started.jobId,repository);
          if(result.status==="created")results.push({repository,status:"created",pullRequestUrl:result.pullRequestUrl,solvedIssues:(result.includedIssues||[]).length,reason:"Implemented issues "+(result.includedIssues||[]).map((n:number)=>"#"+n).join(", ")});
          for(const item of result.issueResults||[]) if(item.status==="needs_attention") results.push({repository,issue:item.issue,status:"needs_attention",reason:(item.reason||"Needs attention")+(item.plan?.length?" · Plan: "+item.plan.join("; "):"")});
          if(result.status!=="created" && !result.issueResults?.length)results.push({repository,status:"needs_attention",reason:result.reason||"No safe changes were produced."});
        } else {
          setNotice("Creating separate PRs for selected issues in "+repository+"…");
          for(let start=0;start<approvals.length;start+=10) {
            const chunk=approvals.slice(start,start+10);
            const response=await fetch("/api/fix/batch",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({repository,mode,approvals:chunk})});
            const data=await readProgressResponse(response,(event)=>updateIssueProgress(repository,event));
            for(const item of data.results||[])results.push({repository,...item});
          }
        }
        setOutputs([...results]);
      }
      const created=results.filter(r=>r.status==="created").length;
      const solved=results.reduce((sum,r)=>sum+(r.status==="created"?(r.issue?1:(r.solvedIssues||0)):0),0);
      setNotice("Finished. "+solved+" issue(s) solved; created "+created+" pull request(s). Review each PR before merging.");
      setSelected([]);
    } catch(e) {setError(e instanceof Error?e.message:"Could not create pull requests.");setNotice("");}
    finally {setOutputs(results);setWorking(false);}
  }

  async function logout(){await fetch("/api/auth/logout",{method:"POST"});setUser(null);setScan(null);setSelected([]);}

  if(loadingAuth)return <main className="shell"><div className="muted">Loading AutoIssue AI…</div></main>;
  return <main className="shell">
    <header className="topbar"><div className="brand"><span className="brandmark"><Bot size={22}/></span>AutoIssue <span style={{color:"var(--accent)"}}>AI</span></div><div className="pill">GITHUB ISSUE ASSISTANT</div></header>
    <section className="hero"><div className="eyebrow">Your AI engineering assistant</div><h1>Find assigned issues. Create reviewed pull requests.</h1><p>Scan your GitHub account once, select the issues you want fixed, and choose how you want your pull requests created.</p></section>
    {!user ? <section className="panel connect"><span className="brandmark" style={{margin:"0 auto",width:52,height:52}}><Github size={27}/></span><h2>Connect your GitHub account</h2><p>AutoIssue scans repositories you can access and only works on issues you select and approve.</p>{error&&<div className="notice error">{error}</div>}<a className="btn btn-primary" style={{display:"inline-flex",alignItems:"center",gap:9,textDecoration:"none",marginTop:12}} href="/api/auth/github"><Github size={17}/> Continue with GitHub</a></section> :
    <>
      <section className="panel">
        <div className="sectionhead"><div><div className="eyebrow">Connected GitHub account</div><h2 style={{marginTop:6}}>{user.login}</h2></div><button className="btn btn-secondary" onClick={logout}><LogOut size={15} style={{verticalAlign:"middle",marginRight:7}}/>Disconnect</button></div>
        <div className="notice"><ShieldCheck size={15} style={{verticalAlign:"middle",marginRight:7,color:"var(--accent)"}} /><span>You approve the selected issues before work starts. AutoIssue never merges PRs and never runs tests or builds.</span></div>
        <button className="btn btn-primary" style={{marginTop:18}} disabled={scanning||working} onClick={scanAccount}>{scanning?<><span className="spinner"/> Scanning account…</>:<><ScanSearch size={16} style={{verticalAlign:"middle",marginRight:7}}/>Scan my GitHub account</>}</button>
      </section>
      {(notice||error)&&<div className={"notice "+(error?"error":"")} style={{marginTop:16}}>{error?<><AlertCircle size={15} style={{verticalAlign:"middle",marginRight:7}}/>{error}</>:<><Sparkles size={15} style={{verticalAlign:"middle",marginRight:7,color:"var(--accent)"}}/>{notice}</>}</div>}
      {progress.length>0&&<section style={{marginTop:24}}>
        <div className="sectionhead"><div><div className="eyebrow">Live execution</div><h2 style={{marginTop:6}}>Issue progress</h2></div><span className="pill">{progress.filter(item=>item.stage==="completed").length} of {progress.length} solved</span></div>
        <div className="repo-card">{progress.map(item=>{
          const terminal=item.stage==="completed"||item.stage==="needs_attention";
          const percent=stagePercent(item.stage);
          return <div className="issue" key={item.repository+"#"+item.issue} style={{display:"block"}}>
            <div style={{display:"flex",justifyContent:"space-between",gap:12,alignItems:"center",flexWrap:"wrap"}}>
              <div><div className="issue-title">{item.repository} · #{item.issue}</div><div className={"status "+(item.stage==="completed"?"good":item.stage==="needs_attention"?"warn":"")}>{stageLabel(item.stage)}</div></div>
              <span className="repo-meta">{percent}%</span>
            </div>
            <div style={{height:7,background:"var(--border)",borderRadius:99,overflow:"hidden",marginTop:10}}><div style={{height:"100%",width:percent+"%",background:item.stage==="needs_attention"?"#d97706":"var(--accent)",borderRadius:99,transition:"width .25s ease"}}/></div>
            <div className="repo-meta" style={{marginTop:8}}>{item.message}</div>
          </div>;
        })}</div>
      </section>}
      {scan&&<section style={{marginTop:28}}>
        <div className="sectionhead"><div><div className="eyebrow">Issues assigned to you</div><h2 style={{marginTop:6}}>Scan results <span className="pill" style={{marginLeft:8}}>{scan.assignedOpenIssueCount} found · {scan.eligibleIssueCount} eligible</span></h2></div><button className="btn btn-secondary" onClick={()=>setSelected(scan.repositories.flatMap(repo=>repo.eligibleIssues.map(issue=>issueKey(repo.repository,issue.number))).slice(0,100))}>Select all visible issues</button></div>
        {scan.repositories.length===0?<div className="panel empty"><CheckCircle2 size={24} color="var(--accent)"/><div>No assigned open issues without PRs were found.</div></div>:
        <div className="repo-list">{scan.repositories.map(repo=><article className="repo-card" key={repo.repository}>
          <div className="repo-head"><div><div className="repo-name"><Github size={15} style={{verticalAlign:"middle",marginRight:8,color:"var(--muted)"}}/>{repo.repository}</div><div className="repo-meta">{repo.totalOpenIssues} assigned · {repo.alreadyHasPr} already have PR · {repo.eligibleIssues.length} eligible · {repo.defaultBranch}</div></div><button className="btn btn-secondary" onClick={()=>toggleRepo(repo)}>Select repository</button></div>
          {repo.scanError?<div className="notice error" style={{margin:14}}>{repo.scanError}</div>:<>{repo.scanWarnings?.map(warning=><div className="notice error" key={warning.issueNumber} style={{margin:14}}>Issue #{warning.issueNumber} needs a scan check: {warning.message}</div>)}{repo.assignedIssues.map(issue=><label className="issue" key={issue.number} style={{cursor:issue.status==="eligible"?"pointer":"default"}}>
            <input type="checkbox" checked={selected.includes(issueKey(repo.repository,issue.number))} onChange={()=>toggleIssue(issueKey(repo.repository,issue.number))} disabled={issue.status!=="eligible"||(!selected.includes(issueKey(repo.repository,issue.number))&&selected.length>=100)}/>
            <span className="issue-num">#{issue.number}</span><span style={{flex:1,minWidth:0}}><a className="issue-title" href={issue.url} target="_blank" rel="noreferrer" onClick={e=>e.stopPropagation()} style={{color:"inherit",textDecoration:"none"}}>{issue.title} <ExternalLink size={12} style={{verticalAlign:"middle",color:"var(--muted)"}}/></a><span className="issue-labels">{issue.labels.slice(0,4).map(label=><span className="label" key={label}>{label}</span>)}<span className="label">{issue.status==="eligible"?"Eligible for fixing":issue.status==="needs_review"?"Needs PR check":"Already has PR"}</span></span></span>
          </label>)}
        </>}</article>)}</div>}
        {selectedCount>0&&<div className="panel" style={{marginTop:18}}>
          <div className="sectionhead"><div><div className="eyebrow">Selected issues</div><h2 style={{marginTop:6}}>{selectedCount} selected</h2></div></div>
          <div style={{display:"flex",gap:10,flexWrap:"wrap",marginBottom:16}}>
            <label className="btn btn-secondary" style={{display:"inline-flex",alignItems:"center",gap:8,cursor:"pointer"}}><input type="radio" checked={mode==="separate"} onChange={()=>setMode("separate")}/> Separate PRs</label>
            <label className="btn btn-secondary" style={{display:"inline-flex",alignItems:"center",gap:8,cursor:"pointer"}}><input type="radio" checked={mode==="combined"} onChange={()=>setMode("combined")}/> One combined PR per repository</label>
          </div>
          <div className="repo-meta" style={{marginBottom:14}}>A pull request belongs to one repository, so issues selected from different repositories are processed separately by repository.</div>
          <button className="btn btn-primary" disabled={working||!selectedCount} onClick={()=>{if(window.confirm("Approve AutoIssue AI to fix "+selectedCount+" selected issue(s) and create "+(mode==="combined"?"one combined PR per repository":"separate PRs")+"? No tests or builds will run. Nothing will be merged."))createPullRequests();}}>{working?<><span className="spinner"/> Working on issues…</>:<><GitPullRequest size={16} style={{verticalAlign:"middle",marginRight:7}}/>Approve & create pull requests</>}</button>
        </div>}
      </section>}
      {outputs.length>0&&<section style={{marginTop:24}}><h2 style={{font:"700 18px Manrope",marginBottom:12}}>Pull request results</h2><div className="repo-card">{outputs.map((result,i)=><div className="issue" key={i}><div style={{flex:1}}><div className="issue-title">{result.repository}{result.issue?" · #"+result.issue:""}</div><div className={"status "+(result.status==="created"?"good":"warn")}>{result.status==="created"?"Pull request created":result.status==="needs_attention"?"Needs attention":"Failed"}</div>{(result.reason||result.error)&&<div className="repo-meta">{result.reason||result.error}</div>}</div>{result.pullRequestUrl&&<a className="btn btn-secondary" href={result.pullRequestUrl} target="_blank" rel="noreferrer" style={{textDecoration:"none"}}><GitPullRequest size={15} style={{verticalAlign:"middle",marginRight:6}}/>Open PR</a>}</div>)}</div></section>}
    </>}
    <footer className="footer">AutoIssue AI · Human approval first · Small fixes only · No tests or builds · Never merges pull requests</footer>
  </main>;
}

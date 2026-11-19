"use client";

import { useEffect, useMemo, useState } from "react";
import { Bot, Github, GitPullRequest, ShieldCheck, Sparkles, AlertCircle, ExternalLink, LogOut, ScanSearch, CheckCircle2 } from "lucide-react";

type Issue = { number:number; title:string; body:string|null; url:string; labels:string[]; updatedAt:string; status?:"eligible"|"already_has_pr"|"needs_review" };
type RepoScan = { repository:string; description:string|null; defaultBranch:string; totalOpenIssues:number; alreadyHasPr:number; assignedIssues:Issue[]; eligibleIssues:Issue[]; scanError?:string; scanWarnings?:{issueNumber:number;message:string}[] };
type ScanResult = { account:string; assignedOpenIssueCount:number; repositoriesScanned:number; repositories:RepoScan[]; eligibleIssueCount:number };
type Output = { repository:string; issue?:number; status:string; pullRequestUrl?:string; error?:string; reason?:string };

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

  async function createPullRequests() {
    if(!scan || !selected.length)return;
    const grouped=[...selectedByRepo.entries()];
    if(mode==="combined" && grouped.some(([,numbers])=>numbers.length>50)){
      setError("One combined PR supports up to 50 issues in each repository. Select fewer issues per repository.");return;
    }
    setWorking(true);setError("");setNotice("Getting approval tokens…");setOutputs([]);
    const results:Output[]=[];
    try {
      for(const [repository,numbers] of grouped) {
        const approvalResponse=await fetch("/api/approve",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({repository,issueNumbers:numbers})});
        const approvalData=await readApiResponse(approvalResponse);
        const approvals=numbers.map((issueNumber:number,i:number)=>({issueNumber,token:approvalData.approvals[i]}));
        if(mode==="combined") {
          setNotice("Creating one combined PR for "+repository+"…");
          const response=await fetch("/api/fix/batch",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({repository,mode,approvals})});
          const data=await readApiResponse(response);
          if(data.result?.status==="created")results.push({repository,status:"created",pullRequestUrl:data.result.pullRequestUrl,reason:"Implemented issues "+(data.result.includedIssues||[]).map((n:number)=>"#"+n).join(", ")});
          for(const item of data.result?.issueResults||[]) if(item.status==="needs_attention") results.push({repository,issue:item.issue,status:"needs_attention",reason:(item.reason||"Needs attention")+(item.plan?.length?" · Plan: "+item.plan.join("; "):"")});
          if(data.result?.status!=="created" && !data.result?.issueResults?.length)results.push({repository,status:"needs_attention",reason:data.result?.reason||"No safe changes were produced."});
        } else {
          setNotice("Creating separate PRs for selected issues in "+repository+"…");
          for(let start=0;start<approvals.length;start+=10) {
            const chunk=approvals.slice(start,start+10);
            const response=await fetch("/api/fix/batch",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({repository,mode,approvals:chunk})});
            const data=await readApiResponse(response);
            for(const item of data.results||[])results.push({repository,...item});
          }
        }
        setOutputs([...results]);
      }
      const created=results.filter(r=>r.status==="created").length;
      setNotice("Finished. Created "+created+" pull request(s). Review each PR before merging.");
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
          <button className="btn btn-primary" disabled={working||!selectedCount} onClick={()=>{if(window.confirm("Approve AutoIssue AI to fix "+selectedCount+" selected issue(s) and create "+(mode==="combined"?"one combined PR per repository":"separate PRs")+"? No tests or builds will run. Nothing will be merged."))createPullRequests();}}>{working?<><span className="spinner"/> Creating PRs…</>:<><GitPullRequest size={16} style={{verticalAlign:"middle",marginRight:7}}/>Approve & create pull requests</>}</button>
        </div>}
      </section>}
      {outputs.length>0&&<section style={{marginTop:24}}><h2 style={{font:"700 18px Manrope",marginBottom:12}}>Pull request results</h2><div className="repo-card">{outputs.map((result,i)=><div className="issue" key={i}><div style={{flex:1}}><div className="issue-title">{result.repository}{result.issue?" · #"+result.issue:""}</div><div className={"status "+(result.status==="created"?"good":"warn")}>{result.status==="created"?"Pull request created":result.status==="needs_attention"?"Needs attention":"Failed"}</div>{(result.reason||result.error)&&<div className="repo-meta">{result.reason||result.error}</div>}</div>{result.pullRequestUrl&&<a className="btn btn-secondary" href={result.pullRequestUrl} target="_blank" rel="noreferrer" style={{textDecoration:"none"}}><GitPullRequest size={15} style={{verticalAlign:"middle",marginRight:6}}/>Open PR</a>}</div>)}</div></section>}
    </>}
    <footer className="footer">AutoIssue AI · Human approval first · Small fixes only · No tests or builds · Never merges pull requests</footer>
  </main>;
}

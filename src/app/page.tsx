"use client";
import { useEffect, useMemo, useState } from "react";
import { Bot, Github, GitPullRequest, Plus, RefreshCw, ShieldCheck, Sparkles, Trash2, CheckCircle2, AlertCircle, ExternalLink, LogOut, FolderGit2 } from "lucide-react";

type Issue = { number:number; title:string; body:string|null; url:string; labels:string[]; updatedAt:string };
type Scan = { repository:string; description:string|null; defaultBranch:string; totalOpenIssues:number; alreadyHasPr:number; eligibleIssues:Issue[] };
type Result = { issue:number; title:string; status:string; pullRequestUrl?:string; reason?:string; error?:string };
type RepoState = { scan:Scan; results?:Result[]; running?:boolean; progress?:number };

export default function Home(){
 const [user,setUser]=useState<{login:string;avatar_url?:string}|null>(null);
 const [repoInput,setRepoInput]=useState(""); const [repoSearch,setRepoSearch]=useState(""); const [availableRepos,setAvailableRepos]=useState<{full_name:string;private:boolean;description:string|null;default_branch:string;html_url:string}[]>([]); const [loadingRepos,setLoadingRepos]=useState(false); const [repos,setRepos]=useState<RepoState[]>([]);
 const [busy,setBusy]=useState(false); const [notice,setNotice]=useState(""); const [error,setError]=useState("");
 const [loadingAuth,setLoadingAuth]=useState(true);
 useEffect(()=>{let active=true;fetch('/api/auth/me',{cache:'no-store',credentials:'same-origin'}).then(async r=>{const d=await r.json().catch(()=>({error:'The server returned an unreadable sign-in response.'}));if(!r.ok)throw new Error(d.error||'Could not verify your GitHub session.');if(active)setUser(d.user||null);}).catch(e=>{if(active)setError(e instanceof Error?e.message:'Could not verify your GitHub session.');}).finally(()=>{if(active)setLoadingAuth(false);});const params=new URLSearchParams(window.location.search);const authError=params.get('authError');if(authError){setError('GitHub sign-in failed: '+authError.replaceAll('_',' '));window.history.replaceState({},'',window.location.pathname);}return()=>{active=false;}},[]);
 useEffect(()=>{if(!user)return;let active=true;setLoadingRepos(true);fetch('/api/github/repos').then(async r=>{const d=await r.json();if(!r.ok)throw new Error(d.error||'Could not load GitHub repositories.');return d.repositories||[];}).then(list=>{if(active)setAvailableRepos(list);}).catch(e=>{if(active)setError(e instanceof Error?e.message:'Could not load repositories.');}).finally(()=>{if(active)setLoadingRepos(false);});return()=>{active=false;}},[user]);
 const totals=useMemo(()=>repos.reduce((a,r)=>a+r.scan.eligibleIssues.length,0),[repos]);
 async function scanRepo(){
  const name=repoInput.trim().replace(/^https?:\/\/github\.com\//,'').replace(/\.git$/,'').replace(/^\/+|\/+$/g,'');
  if(!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name)){setError('Enter a GitHub repository as owner/repository.');return;}
  if(repos.some(r=>r.scan.repository.toLowerCase()===name.toLowerCase())){setError('That repository is already in your scan list.');return;}
  setError('');setBusy(true);setNotice('Scanning '+name+' for open issues without pull requests…');
  try{const res=await fetch('/api/scan',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({repository:name})});const data=await res.json();if(!res.ok)throw new Error(data.error||'Repository scan failed.');setRepos(old=>[...old,{scan:data}]);setRepoInput('');setNotice(`Scan complete: ${data.eligibleIssues.length} issue(s) need attention in ${name}.`);}
  catch(e){setError(e instanceof Error?e.message:'Could not scan repository.');setNotice('');}finally{setBusy(false);}
 }
 async function scanAllAgain(){setBusy(true);setError('');setNotice('Refreshing repository scans…');const next:RepoState[]=[];for(const item of repos){try{const res=await fetch('/api/scan',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({repository:item.scan.repository})});const data=await res.json();if(!res.ok)throw new Error(data.error);next.push({scan:data});}catch(e){next.push(item);setError(`${item.scan.repository}: ${e instanceof Error?e.message:'scan failed'}`);}}setRepos(next);setBusy(false);setNotice('Repository scans refreshed.');}
 async function approveRepo(index:number){
  const item=repos[index];if(!item||item.running||!item.scan.eligibleIssues.length)return;
  const ok=window.confirm(`Approve AutoIssue AI to fix all ${item.scan.eligibleIssues.length} eligible issue(s) in ${item.scan.repository}, one at a time, and create pull requests?\n\nNo tests or builds will run. No pull requests will be merged.`);
  if(!ok)return;
  setError('');setNotice(`Recording approval for ${item.scan.repository}…`);
  const issues=item.scan.eligibleIssues;
  let approvalTokens:string[];
  try{
   const approvalResponse=await fetch('/api/approve',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({repository:item.scan.repository,issueNumbers:issues.map(issue=>issue.number)})});
   const approvalData=await approvalResponse.json();
   if(!approvalResponse.ok)throw new Error(approvalData.error||'Could not record batch approval.');
   approvalTokens=approvalData.approvals;
   if(!Array.isArray(approvalTokens)||approvalTokens.length!==issues.length)throw new Error('The server returned an incomplete approval. Please try again.');
  }catch(e){setError(e instanceof Error?e.message:'Could not record batch approval.');setNotice('');return;}
  setNotice(`Working through ${item.scan.repository}…`);
  setRepos(old=>old.map((r,i)=>i===index?{...r,running:true,progress:0,results:[]}:r));
  const results:Result[]=[];
  for(let i=0;i<issues.length;i++){
   const issue=issues[i];setRepos(old=>old.map((r,j)=>j===index?{...r,progress:i,results:[...results]}:r));
   try{const res=await fetch('/api/fix',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({repository:item.scan.repository,issueNumber:issue.number,approvalToken:approvalTokens[i]})});const data=await res.json();if(!res.ok)throw new Error(data.error||'Fix failed.');results.push({issue:issue.number,title:issue.title,status:data.status,pullRequestUrl:data.pullRequestUrl,reason:data.reason});}
   catch(e){results.push({issue:issue.number,title:issue.title,status:'error',error:e instanceof Error?e.message:'Unexpected error'});}
   setRepos(old=>old.map((r,j)=>j===index?{...r,progress:i+1,results:[...results]}:r));
  }
  setRepos(old=>old.map((r,j)=>j===index?{...r,running:false,progress:issues.length,results}:r));
  const made=results.filter(r=>r.status==='created').length;setNotice(`Finished ${item.scan.repository}: ${made} pull request(s) created; ${results.length-made} issue(s) skipped or failed.`);
 }
 function removeRepo(index:number){setRepos(old=>old.filter((_,i)=>i!==index));}
 async function logout(){await fetch('/api/auth/logout',{method:'POST'});setUser(null);setRepos([]);}
 if(loadingAuth)return <main className="shell"><div className="muted">Loading AutoIssue AI…</div></main>;
 return <main className="shell">
  <header className="topbar"><div className="brand"><span className="brandmark"><Bot size={22}/></span>AutoIssue <span style={{color:'var(--accent)'}}>AI</span></div><div className="pill">REPOSITORY ISSUE AGENT</div></header>
  <section className="hero"><div className="eyebrow">Your AI engineering assistant</div><h1>Turn open issues into reviewed pull requests.</h1><p>Connect GitHub, add repositories, and let AutoIssue find open issues that do not already have a pull request. You stay in control: approve one repository batch at a time.</p></section>
  {!user?<section className="panel connect"><span className="brandmark" style={{margin:'0 auto',width:52,height:52}}><Github size={27}/></span><h2>Connect your GitHub account</h2><p>AutoIssue needs permission to read your repositories and create branches and pull requests only after you approve a repository batch.</p>{error&&<div className="notice error" role="alert" style={{marginTop:14,textAlign:'left'}}><AlertCircle size={15} style={{verticalAlign:'middle',marginRight:7}}/>{error}</div>}<a className="btn btn-primary" style={{display:'inline-flex',alignItems:'center',gap:9,textDecoration:'none',marginTop:12}} href="/api/auth/github"><Github size={17}/> Continue with GitHub</a><div className="footer">Your GitHub token is encrypted before storage. Each account has its own connection.</div></section>:<>
   <section className="panel"><div className="sectionhead"><div><div className="eyebrow">Connected account</div><h2 style={{marginTop:6}}>{user.login}</h2></div><button className="btn btn-secondary" onClick={logout}><LogOut size={15} style={{verticalAlign:'middle',marginRight:7}}/>Disconnect</button></div><div className="notice"><ShieldCheck size={15} style={{verticalAlign:'middle',marginRight:7,color:'var(--accent)'}}/>Your approval is required once per repository batch. AutoIssue never merges PRs and never runs tests or builds.</div></section>
   <section className="panel" style={{marginTop:20}}><div className="sectionhead"><div><div className="eyebrow">Step 1 · Add repositories</div><h2 style={{marginTop:6}}>Which repositories should I scan?</h2></div><FolderGit2 size={22} color="var(--accent)"/></div><div style={{display:"grid",gridTemplateColumns:"minmax(180px,1fr) minmax(180px,1fr)",gap:10,marginTop:16}}><input className="input" value={repoSearch} onChange={e=>setRepoSearch(e.target.value)} placeholder="Search your GitHub repositories…"/><select className="input" value={repoInput} onChange={e=>setRepoInput(e.target.value)}><option value="">{loadingRepos?"Loading repositories…":"Choose a connected repository…"}</option>{availableRepos.filter(r=>r.full_name.toLowerCase().includes(repoSearch.toLowerCase())).map(r=><option key={r.full_name} value={r.full_name}>{r.full_name}{r.private?" · private":""}</option>)}</select></div><form className="repoform" onSubmit={e=>{e.preventDefault();scanRepo();}}><input className="input" value={repoInput} onChange={e=>setRepoInput(e.target.value)} placeholder="Or enter owner/repository manually"/><button className="btn btn-primary" disabled={busy||!repoInput.trim()}><Plus size={16} style={{verticalAlign:'middle',marginRight:6}}/>Add & scan</button></form><div className="footer">Choose from repositories your GitHub account can access, or enter owner/repository manually. AutoIssue checks open issues and filters out issues already referenced by a pull request.</div></section>
   {(notice||error)&&<div className={'notice '+(error?'error':'')} style={{marginTop:16}}>{error?<><AlertCircle size={15} style={{verticalAlign:'middle',marginRight:7}}/>{error}</>:<><Sparkles size={15} style={{verticalAlign:'middle',marginRight:7,color:'var(--accent)'}}/>{notice}</>}</div>}
   {repos.length>0&&<section style={{marginTop:28}}><div className="sectionhead"><div><div className="eyebrow">Step 2 · Review findings</div><h2 style={{marginTop:6}}>Your repository queue <span className="pill" style={{marginLeft:8}}>{repos.length} repos · {totals} issues</span></h2></div><button className="btn btn-secondary" disabled={busy} onClick={scanAllAgain}><RefreshCw size={15} style={{verticalAlign:'middle',marginRight:7}}/>Refresh all</button></div>
    <div className="repo-list">{repos.map((item,index)=><article className="repo-card" key={item.scan.repository}><div className="repo-head"><div><div className="repo-name"><Github size={15} style={{verticalAlign:'middle',marginRight:8,color:'var(--muted)'}}/>{item.scan.repository}</div><div className="repo-meta">Default branch: {item.scan.defaultBranch} · {item.scan.totalOpenIssues} open issues · {item.scan.alreadyHasPr} already have PR references</div></div><button className="btn btn-secondary" onClick={()=>removeRepo(index)} disabled={item.running} title="Remove repository"><Trash2 size={15}/></button></div>
     {item.scan.eligibleIssues.length?item.scan.eligibleIssues.map(issue=><div className="issue" key={issue.number}><div className="issue-num">#{issue.number}</div><div style={{flex:1,minWidth:0}}><a className="issue-title" href={issue.url} target="_blank" rel="noreferrer" style={{color:'inherit',textDecoration:'none'}}>{issue.title} <ExternalLink size={12} style={{verticalAlign:'middle',color:'var(--muted)'}}/></a><div className="issue-labels">{issue.labels.slice(0,5).map(label=><span className="label" key={label}>{label}</span>)}<span className="status">Updated {new Date(issue.updatedAt).toLocaleDateString()}</span></div></div></div>):<div className="empty"><CheckCircle2 size={22} color="var(--accent)" style={{margin:'0 auto 8px'}}/><div>No eligible issues found.</div><div style={{fontSize:12,marginTop:4}}>Every open issue is already linked to a PR, or the repository has no open issues.</div></div>}
     {item.running&&<div style={{padding:'14px 18px'}}><div className="status good">Working through issues… {item.progress||0} of {item.scan.eligibleIssues.length}</div><div className="progress"><span style={{width:`${((item.progress||0)/item.scan.eligibleIssues.length)*100}%`}}/></div></div>}
     {item.results&&item.results.length>0&&<div style={{padding:'6px 0'}}>{item.results.map(result=><div className="issue" key={result.issue}><div style={{flex:1}}><div className="issue-title">#{result.issue} · {result.title}</div><div className={'status '+(result.status==='created'?'good':result.status==='error'?'warn':'')}>{result.status==='created'?'Pull request created':result.status==='skipped'?'Skipped by safety review':'Needs attention'}</div>{result.reason&&<div className="repo-meta">{result.reason}</div>}{result.error&&<div className="repo-meta">{result.error}</div>}</div>{result.pullRequestUrl&&<a className="btn btn-secondary" href={result.pullRequestUrl} target="_blank" rel="noreferrer" style={{textDecoration:'none'}}><GitPullRequest size={15} style={{verticalAlign:'middle',marginRight:6}}/>Open PR</a>}</div>)}</div>}
     <div className="repo-actions"><div className="status">{item.running?'Batch in progress':`${item.scan.eligibleIssues.length} issue(s) ready for review`}</div><button className="btn btn-primary" disabled={item.running||busy||!item.scan.eligibleIssues.length} onClick={()=>approveRepo(index)}>{item.running?<><span className="spinner"/> Processing…</>:<>Approve & fix this repo ({item.scan.eligibleIssues.length})</>}</button></div>
    </article>)}</div>
   </section>}
  </>}
  <footer className="footer">AutoIssue AI · Human approval first · Small fixes only · No tests or builds · Never merges pull requests</footer>
 </main>;
}

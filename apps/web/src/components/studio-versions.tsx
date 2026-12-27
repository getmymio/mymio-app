'use client';

import {useEffect,useRef,useState} from 'react';
import {Layers,LoaderCircle} from 'lucide-react';
import {archivePoint} from '@/lib/studio-video-recovery';
import {useWorkField} from '@/lib/studio-progress';
import {api} from '@/lib/api';
import {restoreVideoDraft,videoTime,type VideoDraft} from '@/lib/studio-video';
import {ChatDialog} from './chat-dialog';
import './studio-publishing.css';

type Version={id:string;name:string;duration:number;cuts:number;format:VideoDraft['format'];created_at:string};
const formats={source:'Original',vertical:'Vertical',landscape:'Landscape',square:'Square',channel_pair:'Landscape + vertical'};
type Operation='save'|'open'|'remove';
function failureText(error:unknown){
  if(error instanceof DOMException&&error.name==='TimeoutError')return 'Studio is taking longer than usual. Check the saved list and try again.';
  return error instanceof Error?error.message:'Studio could not finish. Try again.';
}

export function StudioVersions({draft,locked,onOpen,saveLabel}:{saveLabel?:string;draft:VideoDraft;locked:boolean;onOpen:(draft:VideoDraft)=>void}){
  const [open,setOpen]=useState(false),[refresh,setRefresh]=useState(0);
  const [items,setItems]=useState<Version[]>([]),[name,setName]=useWorkField(draft.sourceId+':version-name','');
  const [earlier,setEarlier]=useState<Awaited<ReturnType<typeof archivePoint>>>();
  const [restore,askRestore]=useState(false);
  useEffect(()=>{
    let here=true;setEarlier(undefined);askRestore(false);
    if(open)void archivePoint(draft.sourceId).then(copy=>{
      if(here&&copy?.draft.sourceId===draft.sourceId&&!copy.draft.pending)setEarlier(copy);
    }).catch(()=>{});
    return()=>{here=false};
  },[open,draft.sourceId]);
  const [pending,setPending]=useState<Operation|null>(null),[listing,setListing]=useState(false),[problem,setProblem]=useState(''),[note,setNote]=useState('');
  const [listError,setListError]=useState('');
  const busy=pending!==null;
  const [confirm,setConfirm]=useState<{item:Version;action:'open'|'remove'}|null>(null);
  const path='/api/studio/video/sources/'+draft.sourceId+'/versions';
  const submission=useRef<{name:string;draft:VideoDraft;id:string}|null>(null);
  const action=useRef(false),mounted=useRef(false),nameField=useRef<HTMLInputElement>(null);
  const opener=useRef<HTMLButtonElement|null>(null),cancel=useRef<HTMLButtonElement|null>(null);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
  useEffect(()=>{
    if(!open)return;
    const ctl=new AbortController();
    setListing(true);setListError('');
    void api<{versions:Version[]}>(path,{signal:AbortSignal.any([ctl.signal,AbortSignal.timeout(15000)]),cache:'no-store'}).then(data=>{
      if(!Array.isArray(data.versions))throw new Error('Reopen Yap! to load saved versions.');
      if(!ctl.signal.aborted)setItems(data.versions);
    }).catch(e=>{
      if(ctl.signal.aborted)return;
      const missingRoute=e.status===404&&/^(not found|Mymio could not complete this request \(404\))/i.test(e.message);
      setListError(missingRoute?'Choose Quit MyMio Core in the system tray and reopen Yap! to load saved versions, then refresh this list.':failureText(e));
    }).finally(()=>{if(!ctl.signal.aborted)setListing(false);});
    return ()=>ctl.abort();
  },[open,path,refresh]);
  useEffect(()=>{if(confirm)cancel.current?.focus();},[confirm]);
  function cancelConfirm(){
    setConfirm(null);setProblem('');opener.current?.focus();
  }
  async function run(kind:Operation,work:()=>Promise<void>){
    if(action.current||locked)return;
    action.current=true;setPending(kind);setProblem('');setNote('');
    try{await work();}catch(e){if(mounted.current){setProblem(failureText(e));if(kind==='save')nameField.current?.focus();}}
    finally{action.current=false;if(mounted.current)setPending(null);}
  }
  function save(){
    if(!name.trim())return;
    void run('save',async()=>{
      const title=name.trim();
      if(submission.current?.draft!==draft||submission.current.name!==title)submission.current={name:title,draft,id:crypto.randomUUID().replaceAll('-','')};
      const result=await api<Version>(path+'/'+submission.current.id,{method:'PUT',signal:AbortSignal.timeout(15000),body:JSON.stringify({name:title,draft})});
      if(!mounted.current)return;
      setItems(previous=>[result,...previous.filter(v=>v.id!==result.id)]);setConfirm(null);setName('');setNote('Saved '+result.name+'. You can keep editing this cut.');submission.current=null;
    });
  }
  function accepted(){
    if(!confirm)return;
    const {item,action:choice}=confirm;
    void run(choice,async()=>{
      if(choice==='remove'){
        await api(path+'/'+item.id,{method:'DELETE',signal:AbortSignal.timeout(15000)});
        if(mounted.current){setItems(previous=>previous.filter(v=>v.id!==item.id));setNote('Removed '+item.name+'.');nameField.current?.focus();}
      }else{
        const result=await api<Version&{draft:VideoDraft}>(path+'/'+item.id,{cache:'no-store',signal:AbortSignal.timeout(15000)});
        if(!mounted.current)return;
        if(result.draft?.sourceId!==draft.sourceId)throw new Error('This version does not belong to the open recording.');
        onOpen(restoreVideoDraft(draft.sourceId,result.draft));setOpen(false);
      }
      if(mounted.current)setConfirm(null);
    });
  }
  return <>
    <button type="button" className="button" disabled={locked} aria-haspopup="dialog" onClick={()=>{setOpen(true);setNote('');setProblem('');setConfirm(null);}}><Layers size={14}/>Saved versions{saveLabel&&<small aria-hidden="true" title="Working edit on this device"> · {saveLabel}</small>}</button>
    <ChatDialog id="studio-edit-versions" title="Saved versions" eyebrow="STUDIO" size="compact" description="Save this cut under a name. You can reopen it here while working on another edit of the same recording." open={open} onClose={()=>{if(!busy)setOpen(false);}}>
      <form className="sve-version-save" onSubmit={e=>{e.preventDefault();save();}}>
        <label>Version name<input ref={nameField} maxLength={80} placeholder="e.g. Tournament recap" value={name} readOnly={busy} onChange={e=>{setName(e.target.value);setProblem('');setNote('');}}/></label>
        <button type="submit" className="button primary" disabled={busy||locked||listing||!!listError||!name.trim()}>{pending==='save'?<><LoaderCircle size={14} className="spin"/>Saving…</>:'Save current edit'}</button>
      </form>
      {earlier&&<div className="sve-version-feedback"><strong>Previous autosave</strong> · {new Date(earlier.time).toLocaleString()} · {earlier.draft.cuts.length} cuts
        {!restore?<button type="button" className="text-button" disabled={busy||locked} onClick={()=>askRestore(true)}>Recover previous edit</button>:<>
          <p>This opens the earlier edit. Your current edit becomes the previous autosave.</p>
          <button type="button" className="button" disabled={busy||locked} onClick={()=>askRestore(false)}>Keep editing</button>{' '}
          <button type="button" className="button primary" disabled={busy||locked} onClick={()=>{onOpen(restoreVideoDraft(draft.sourceId,earlier.draft));setOpen(false);}}>Restore autosave</button>
        </>}</div>}
      {problem&&!confirm&&<p className="sve-version-feedback" role="alert">{problem}</p>}
      {note&&<p className="sve-version-feedback" role="status">{note}</p>}
      {listing?<p role="status">Loading versions…</p>:listError?<p role="alert">{listError} <button type="button" className="text-button" onClick={()=>setRefresh(v=>v+1)}>Refresh list</button></p>:items.length>0?
        <ul className="sve-versions" aria-label="Versions of this recording">{items.map(item=><li key={item.id}>
          <div className="sve-version-row"><div><strong>{item.name}</strong><small>{formats[item.format]} · {item.cuts} {item.cuts===1?'cut':'cuts'} · {videoTime(item.duration,true)}</small></div>
            {(['open','remove'] as const).map(choice=><button type="button" key={choice} className={choice==='open'?'button small':'text-button'} disabled={busy||locked} aria-label={(choice==='open'?'Open ':'Remove ')+item.name} onClick={e=>{opener.current=e.currentTarget;setConfirm({item,action:choice});setNote('');setProblem('');}}>{choice==='open'?'Open':'Remove'}</button>)}
          </div>
          {confirm?.item.id===item.id&&<div className="sve-version-confirm" role="group" aria-label={confirm.action==='open'?'Confirm opening version':'Confirm removing version'}>
            <p>{confirm.action==='open'?'Replace the current edit with “'+item.name+'”? Save the current edit first to keep a copy.':'Remove “'+item.name+'” from saved versions? This affects only the saved copy.'}</p>
            <button type="button" ref={cancel} className="button" disabled={busy} onClick={cancelConfirm}>Cancel</button> <button type="button" className="button primary" disabled={busy||locked} onClick={accepted}>{pending==='open'?'Opening…':pending==='remove'?'Removing…':confirm.action==='open'?'Open saved version':'Remove version'}</button>
            {problem&&<p className="sve-version-feedback" role="alert">{problem} <button type="button" className="text-button" onClick={()=>{setConfirm(null);setProblem('');setRefresh(v=>v+1);nameField.current?.focus();}}>Refresh list</button></p>}
          </div>}
        </li>)}</ul>:<p>No saved versions yet.</p>}
    </ChatDialog>
  </>;
}

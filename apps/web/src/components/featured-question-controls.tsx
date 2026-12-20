'use client';

import {useEffect,useRef,useState} from 'react';
import {Copy,Eye,EyeOff,RefreshCw} from 'lucide-react';
import {api,mediaUrl} from '@/lib/api';
import {appUrl} from '@/lib/application';
import {ChatDialog} from './chat-dialog';
import {FeaturedQuestionGraphic,featuredEndpoint,featuredPlatforms,featuredPlatformNames,featuredSample,
  type FeaturedPlatform,type FeaturedSelection,type FeaturedState,type FeaturedStyle} from './featured-question-graphic';

type Setup=FeaturedState&{key:string};
const headers={'X-Mymio-Launchpad':'1'};

export function FeaturedQuestionControls({selection,onClose}:{selection?:FeaturedSelection;onClose:()=>void}){
  const [setup,setSetup]=useState<Setup|null>(null);
  const [revision,refresh]=useState(0);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [note,setNote]=useState('');
  const [font,setFont]=useState(22);
  const [style,setStyle]=useState<FeaturedStyle>('card');
  const [platforms,setPlatforms]=useState<FeaturedPlatform[]>([...featuredPlatforms]);
  const sourceInput=useRef<HTMLInputElement>(null);

  useEffect(()=>{
    const controller=new AbortController();
    setError('');
    void api<Setup>(featuredEndpoint,{headers,cache:'no-store',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(6000)])}).then(result=>{
      if(!controller.signal.aborted)setSetup(result);
    }).catch(problem=>{
      if(!controller.signal.aborted)setError(problem instanceof Error?problem.message:'Could not load featured questions.');
    });
    return()=>controller.abort();
  },[revision]);

  const source=setup?.key&&platforms.length?mediaUrl(appUrl('live','/chat-overlay/')+'?'+new URLSearchParams({mode:'featured',key:setup.key,
    style,font:String(font),platforms:platforms.join(',')})):'';

  async function update(path:string,method:'POST'|'PUT',payload:Record<string,unknown>,message:string){
    setBusy(true);setError('');setNote('');
    try{
      const next=await api<FeaturedState>(featuredEndpoint+path,{method,headers,body:JSON.stringify(payload),signal:AbortSignal.timeout(6000)});
      setSetup(previous=>previous?{...previous,...next}:null);setNote(message);
    }catch(problem){
      setError(problem instanceof Error?problem.message:'Could not update the featured question.');
    }finally{setBusy(false);}
  }

  async function copySource(){
    try{await navigator.clipboard.writeText(source);setNote('OBS Browser Source link copied.');}
    catch{sourceInput.current?.focus();sourceInput.current?.select();setNote('Copy the selected link manually.');}
  }

  const isCurrent=selection?.id===setup?.card?.id&&Boolean(selection);
  const show=()=>selection&&void update('','POST',{action:'show',source:selection.source,id:selection.id},'The selected question is on the live source.');
  const clear=()=>void update('','POST',{action:'clear'},'The featured question is cleared.');

  return <ChatDialog id="featured-question-controls" title={selection?'Preview a question':'Featured question'} eyebrow="ON STREAM" onClose={onClose}>
    <div className="featured-question-controls">
      {!setup&&!error&&<p role="status">Checking the featured question source…</p>}
      {error&&<div className="featured-question-control-row"><p className="error-text" role="alert">{error}</p>
        <button type="button" className="button small" disabled={busy} onClick={()=>refresh(value=>value+1)}><RefreshCw size={14}/> Refresh status</button></div>}
      {(selection||!setup?.card)&&<section aria-label="Question preview">
        <h3>{selection?'Preview':'Sample preview'}</h3>
        <FeaturedQuestionGraphic card={selection??featuredSample} font={font} style={style}/>
        {selection&&<button type="button" className="button primary" disabled={!setup||busy||isCurrent} onClick={show}>
          <Eye size={16}/> {isCurrent?'On the live source':'Show on stream'}</button>}
      </section>}
      {setup?.card&&<section aria-label="Live question">
        {isCurrent?<p>This question is on the live source.</p>:<><h3>On the live source</h3><FeaturedQuestionGraphic card={setup.card} font={font} style={style}/></>}
        <button type="button" className="button small" disabled={busy} onClick={clear}><EyeOff size={15}/> Clear from stream</button>
      </section>}
      {note&&<p role="status">{note}</p>}
      <details open={selection?undefined:true}>
        <summary>OBS source and appearance</summary>
        <section aria-label="Featured question Browser Source">
          <p>Add this link as a Browser Source in OBS. Start with 1100 × 360. The source is transparent when the question is cleared.</p>
          <label htmlFor="featured-question-source-url">Featured question Browser Source URL</label>
          <div className="featured-question-control-row"><input id="featured-question-source-url" readOnly value={source} ref={sourceInput} onFocus={event=>event.target.select()}/>
            <button type="button" className="button small" disabled={!source} onClick={()=>void copySource()}><Copy size={15}/> Copy OBS link</button></div>
          <fieldset className="featured-question-choices"><legend>Chat shown by this source</legend>
            {featuredPlatforms.map(platform=><label key={platform}><input type="checkbox" checked={platforms.includes(platform)} onChange={event=>{
              setPlatforms(event.currentTarget.checked?[...platforms,platform]:platforms.filter(item=>item!==platform));
              setNote('Copy the updated link into OBS to apply the change.');
            }}/>{featuredPlatformNames[platform]}</label>)}
          </fieldset>
          <p>Copy a separate link for each output if you want it to show questions from only one platform.</p>
          <div className="featured-question-control-row">
            <label>Style<select value={style} onChange={event=>{setStyle(event.currentTarget.value==='plain'?'plain':'card');setNote('Copy the updated link into OBS to apply the change.');}}><option value="card">Card</option><option value="plain">Text on transparent</option></select></label>
            <label>Text size<select value={font} onChange={event=>{setFont(Number(event.currentTarget.value));setNote('Copy the updated link into OBS to apply the change.');}}>{[18,22,26,32,40].map(size=><option key={size} value={size}>{size} px</option>)}</select></label>
          </div>
          <label className="featured-question-control-row"><input type="checkbox" disabled={!setup||busy} checked={setup?.paired_moderators??false} onChange={event=>{
            const allowed=event.currentTarget.checked;
            void update('/settings','PUT',{paired_moderators:allowed},allowed?'Paired Launchpad moderators can show and clear questions.':'Only operators can show and clear questions.');
          }}/> Let paired Launchpad moderators feature questions</label>
        </section>
      </details>
    </div>
  </ChatDialog>;
}

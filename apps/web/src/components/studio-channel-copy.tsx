'use client';

import {useEffect,useRef,useState} from 'react';
import {Copy,Download,LoaderCircle} from 'lucide-react';
import {API,api} from '@/lib/api';
import {chapterList,type ChapterSettings} from '@/lib/studio-chapters';
import {editCues,type VideoCue,type VideoCut} from '@/lib/studio-video';
import Link from './app-link';

type CopyFields={clip_title:string;short_title:string;description:string};
const empty:CopyFields={clip_title:'',short_title:'',description:''};
const labels={clip_title:'Landscape clip title',short_title:'Shorts title',description:'Description'};

function editedSpeech(cuts:VideoCut[],cues:VideoCue[]){
  const lines=editCues(cuts,cues).map(c=>c.text);
  const all=lines.join(' ');
  if(all.length<=2600)return all;
  // Sample complete phrases across the edit so the payoff can influence both titles.
  const groups=[lines.slice(0,Math.ceil(lines.length/3)),lines.slice(Math.ceil(lines.length/3),Math.ceil(lines.length*2/3)),lines.slice(Math.ceil(lines.length*2/3)).reverse()];
  return groups.map((group,i)=>{
    const kept:string[]=[];let length=0;
    for(const line of group){
      const room=845-length;
      if(!kept.length&&line.length>room){kept.push(clipText(line,room));break;}
      if(length+line.length+1>845)break;
      kept.push(line);length+=line.length+1;
    }
    return (i===2?kept.reverse():kept).join(' ');
  }).filter(Boolean).join(' … ');
}

function clipText(text:string,limit:number){
  const clean=text.replace(/\s+/g,' ').trim();
  if(clean.length<=limit)return clean;
  const clipped=clean.slice(0,limit-1).replace(/\s+\S*$/u,'');
  return (clipped||clean.slice(0,limit-1))+'…';
}

export function buildChannelCopyInputs(cuts:VideoCut[],cues:VideoCue[],language:string|null,notes:string){
  return {transcript:editedSpeech(cuts,cues),notes:notes.trim(),language:language||'auto'};
}

type Props={sourceId:string;sourceName?:string;cuts:VideoCut[];cues:VideoCue[];language:string|null;chapters?:ChapterSettings};
export function StudioChannelCopy({sourceId,sourceName,cuts,cues,language,chapters}:Props){
  const key='mymio:studio:channel-copy:v1:'+API+':'+sourceId;
  const [notes,setNotes]=useState(''),[fields,setFields]=useState<CopyFields>({...empty});
  const [savedFor,setSavedFor]=useState(''),[loaded,setLoaded]=useState(false),[busy,setBusy]=useState(false);
  const [problem,setProblem]=useState(''),[copied,setCopied]=useState(''),[setup,setSetup]=useState(false);
  const controller=useRef<AbortController|null>(null);
  const inputs=buildChannelCopyInputs(cuts,cues,language,notes);
  const {transcript}=inputs;
  const copyFields=useRef<Partial<Record<keyof CopyFields,HTMLTextAreaElement|null>>>({});
  const fingerprint=JSON.stringify([cuts.map(({start,end})=>[start,end]),language,transcript,notes.trim()]);
  useEffect(()=>{
    try{
      const saved=JSON.parse(localStorage.getItem(key)??'null');
      if(saved&&typeof saved.notes==='string'&&typeof saved.fingerprint==='string'&&Object.keys(empty).every(k=>typeof saved.fields?.[k]==='string')){
        setNotes(saved.notes);setFields(saved.fields);setSavedFor(saved.fingerprint);
      }
    }catch{}
    setLoaded(true);return()=>controller.current?.abort();
  },[key]);
  useEffect(()=>{
    if(loaded){try{localStorage.setItem(key,JSON.stringify({notes,fields,fingerprint:savedFor}));}catch{}}
  },[loaded,key,notes,fields,savedFor]);
  async function generate(){
    if(busy||(!transcript&&notes.trim().length<3))return;
    const request=new AbortController();controller.current=request;
    setBusy(true);setProblem('');setSetup(false);setCopied('');
    try{
      const result=await api<CopyFields>('/api/studio/video/channel-copy',{method:'POST',signal:request.signal,body:JSON.stringify(inputs)});
      if(!request.signal.aborted){setFields(result);setSavedFor(fingerprint);}
    }catch(e){if(!request.signal.aborted){setProblem(e instanceof Error?e.message:'The channel draft could not be generated.');setSetup((e as {status?:number}).status===409);}}
    finally{if(controller.current===request){setBusy(false);controller.current=null;}}
  }
  function startFromEdit(){
    const sourceTitle=sourceName?.replace(/\.[^.]+$/,'').replace(/[_-]+/g,' ')??'';
    const namedCut=cuts.find(c=>c.title.trim()&&!/^cut \d+$|^full replay$/i.test(c.title.trim()))?.title;
    const spoken=editCues(cuts,cues)[0]?.text??'';
    const short=inputs.notes||spoken||namedCut||sourceTitle;
    setFields({clip_title:clipText(namedCut||short,90),short_title:clipText(short,90),description:clipText(inputs.notes||transcript||namedCut||sourceTitle,420)});
    setSavedFor(fingerprint);setProblem('');setSetup(false);setCopied('Editable draft prepared from the current cut.');
  }
  async function copy(field:keyof CopyFields){
    try{await navigator.clipboard.writeText(fields[field]);setCopied(labels[field]+' copied.');}
    catch{copyFields.current[field]?.focus();copyFields.current[field]?.select();setCopied(labels[field]+' selected. Use your usual Copy shortcut.');}
  }
  function downloadNotes(){
    const chapterText=chapters?chapterList(cuts,chapters).text:'';
    const text=[['Landscape clip title',fields.clip_title],['Shorts title',fields.short_title],['Description',[fields.description,chapterText].filter(Boolean).join('\n\n')]]
      .filter(([,value])=>value.trim()).map(([name,value])=>name+'\n'+value).join('\n\n');
    if(!text)return;
    const url=URL.createObjectURL(new Blob([text+'\n'],{type:'text/plain;charset=utf-8'}));
    const link=document.createElement('a');
    link.href=url;
    link.download=(sourceName?.replace(/\.[^.]+$/,'')||'studio')+'-posting-notes.txt';
    link.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
    setCopied('Posting notes downloaded.');
  }
  return <details className="sve-disclosure sve-channel-copy"><summary>Prepare titles and description</summary>
    <p className="sve-field-help">{transcript?'Use the cut details for a quick draft, or ask your installed model for a stronger hook.':'Add a note about the moment to guide the titles and description.'}</p>
    <label>Editor note<textarea maxLength={320} rows={2} value={notes} readOnly={busy} onChange={e=>setNotes(e.target.value)} placeholder="We saved the round with one second left."/></label>
    <div className="sve-actions"><button className="button" disabled={!loaded||busy||(!transcript&&notes.trim().length<3)} onClick={()=>void generate()}>{busy&&<LoaderCircle size={14} className="spin"/>}{busy?'Drafting locally…':savedFor?'Regenerate channel copy':'Draft channel copy'}</button>
      <button className="text-button" disabled={!loaded||busy||!(sourceName||transcript||notes.trim())} onClick={startFromEdit}>Use cut details</button>
      {busy&&<button className="text-button" onClick={()=>controller.current?.abort()}>Stop</button>}</div>
    {problem&&<p role="alert">{problem} {setup&&<Link href="/streamer/?tab=chat">Open Chat persona</Link>}</p>}
    {savedFor&&<><p className="sve-field-help">{fingerprint===savedFor?'Review your draft before posting.':'These titles are from an earlier edit or note. Review them or regenerate.'}</p>
      {(Object.keys(labels) as (keyof CopyFields)[]).map(field=><div className="sve-copy-field" key={field}><label>{labels[field]}<textarea ref={el=>{copyFields.current[field]=el;}} rows={field==='description'?3:2} maxLength={field==='description'?420:90} value={fields[field]} readOnly={busy} onChange={e=>{setFields({...fields,[field]:e.target.value});setCopied('');}}/></label>
        <button className="icon-button" aria-label={'Copy '+labels[field]} disabled={!fields[field]||busy} onClick={()=>void copy(field)}><Copy size={14}/></button></div>)}
      <button type="button" className="button small" disabled={busy||fingerprint!==savedFor||!Object.values(fields).some(v=>v.trim())} onClick={downloadNotes}><Download size={14}/>Download posting notes</button>
    </>}
    {copied&&<p role="status">{copied}</p>}
  </details>;
}

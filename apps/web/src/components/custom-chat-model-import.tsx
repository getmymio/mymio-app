'use client';

import {useEffect,useRef,useState,type FormEvent} from 'react';
import {ArrowDownToLine,LoaderCircle,Upload} from 'lucide-react';
import {api} from '@/lib/api';
import type {ChatModel} from '@/lib/live-chat';

const languages=[['en','English'],['pl','Polish'],['sv','Swedish'],['fr','French'],['it','Italian'],['es','Spanish'],['de','German']] as const;
const maxFileSize=2*1024**3;
export function CustomChatModelImport({online,disabled=false,onAdded}:{online:boolean;disabled?:boolean;onAdded:()=>void|Promise<void>}){
  const [kind,setKind]=useState<'huggingface'|'file'>('huggingface'),[name,setName]=useState(''),[repo,setRepo]=useState(''),[filename,setFilename]=useState(''),[format,setFormat]=useState('auto'),[codes,setCodes]=useState<string[]>(['en']),[file,setFile]=useState<File|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const mounted=useRef(false),request=useRef<AbortController|null>(null),picker=useRef<HTMLInputElement|null>(null);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;request.current?.abort();request.current=null;};},[]);
  async function submit(event:FormEvent){
    event.preventDefault();if(!online||disabled||request.current)return;setError('');setNotice('');
    if(!codes.length){setError('Choose at least one language declared by the model.');return;}
    if(kind==='file'&&(!file||!file.name.toLowerCase().endsWith('.gguf'))){setError('Choose a GGUF model file.');return;}
    if(file&&kind==='file'&&file.size>maxFileSize){setError('This import accepts files up to 2 GB. Choose a smaller quantized model.');return;}
    const controller=new AbortController();request.current=controller;setBusy(true);let expired=false;const timer=setTimeout(()=>{expired=true;controller.abort();},kind==='file'?300000:45000);
    try{
      let body:FormData|string;
      if(kind==='file'){const form=new FormData();form.append('file',file!);form.append('name',name.trim());form.append('language_codes',codes.join(','));form.append('chat_format',format);body=form;}
      else body=JSON.stringify({...(name.trim()?{name:name.trim()}:{}),repo:repo.trim(),filename:filename.trim(),language_codes:codes,chat_format:format});
      const model=await api<ChatModel>(`/api/chat/imports/${kind}`,{method:'POST',signal:controller.signal,body});
      if(!mounted.current||controller.signal.aborted)return;
      setNotice(kind==='file'?`${model.name} was imported on this computer. Select it in your language settings to use it.`:`${model.name} was added to your model list. Download it from its card when you are ready.`);
      if(kind==='file'){setFile(null);if(picker.current)picker.current.value='';}
      await onAdded();
    }catch(failure){if(mounted.current&&(!controller.signal.aborted||expired))setError(expired?'Heart did not confirm this import in time. Your choices are kept; refresh the model list before retrying.':failure instanceof Error?failure.message:'The model could not be imported. Your choices are kept.');}
    finally{clearTimeout(timer);if(request.current===controller){request.current=null;if(mounted.current)setBusy(false);}}
  }
  return <section className="panel" aria-label="Import a custom chat model"><details className="streamer-advanced"><summary>Add your own GGUF model <span>Optional</span></summary><div className="panel-content">
    <p>Use another local chat model, including community variants. The model must support the local runtime. Languages and reply format are your declared settings; compatibility is checked when it runs.</p>
    <form onSubmit={event=>void submit(event)}><fieldset className="live-form-fields" disabled={!online||disabled||busy}>
      <label>Import source<select aria-label="Chat model import source" value={kind} onChange={event=>{setKind(event.target.value as typeof kind);setError('');setNotice('');}}><option value="huggingface">Hugging Face repository</option><option value="file">A GGUF file on this computer</option></select></label>
      <label>Model name<input aria-label="Custom chat model name" maxLength={100} value={name} onChange={event=>setName(event.target.value)} placeholder="Optional display name"/></label>
      {kind==='huggingface'?<><label>Hugging Face repository<input aria-label="Hugging Face repository" required value={repo} maxLength={200} onChange={event=>setRepo(event.target.value)} placeholder="owner/model"/></label><label>GGUF filename<input aria-label="GGUF filename" required value={filename} maxLength={500} onChange={event=>setFilename(event.target.value)} placeholder="model-Q4_K_M.gguf"/><small>Use the exact filename, including any folder shown in the repository. Heart checks public metadata and pins this file; adding it does not download model weights.</small></label></>:<label>Local GGUF file<input ref={picker} aria-label="Local GGUF file" type="file" accept=".gguf" onChange={event=>{setFile(event.target.files?.[0]??null);setError('');}}/><small>{file?`${file.name} / ${(file.size/1e6).toFixed(1)} MB`:'Choose a GGUF file up to 2 GB. It will be copied and checked on this computer.'}</small></label>}
      <div><span>Declared languages</span><div className="live-persona-list" role="group" aria-label="Custom model languages">{languages.map(([id,label])=><label className="check-label" key={id}><input type="checkbox" aria-label={`Custom model supports ${label}`} checked={codes.includes(id)} onChange={event=>setCodes(current=>event.target.checked?[...current,id]:current.filter(code=>code!==id))}/>{label}</label>)}</div><small>Choose the languages the publisher declares for this exact model.</small></div>
      <label>Reply format<select aria-label="Custom model reply format" value={format} onChange={event=>setFormat(event.target.value)}><option value="auto">Auto - use the GGUF chat template</option><option value="chatml">ChatML</option><option value="llama-3">Llama 3</option><option value="qwen-nonthinking">Qwen without thinking</option></select><small>Auto uses the template stored in the GGUF file. Check the model card if a specific format is needed.</small></label>
      <button className="button" disabled={!codes.length||kind==='file'&&!file}>{kind==='file'?<Upload size={14}/>:<ArrowDownToLine size={14}/>}Add custom chat model</button>
    </fieldset></form>
    {!online&&<p className="notice" role="status">Connect Mymio Heart to import a chat model.</p>}{busy&&<p className="muted" role="status"><LoaderCircle className="spin" size={15}/>{kind==='file'?'Copying and checking your GGUF model. Large files can take a while.':'Checking the repository and GGUF metadata.'}</p>}{error&&<p className="notice error-text" role="alert">{error}</p>}{notice&&<p className="live-inline-success" role="status">{notice}</p>}
  </div></details></section>;
}

'use client';
import {useCallback,useEffect,useRef,useState,type FormEvent} from 'react';
import {Check,Copy,Layers,LoaderCircle,Pencil,Plus,RefreshCw,Save,Trash2} from 'lucide-react';
import {api} from '@/lib/api';
import Link from './app-link';
import {processingEnvelope,processingSummary,sameProcessing,type ProcessingPreset,type ProcessingPresets,type ProcessingSettings} from '@/lib/processing-presets';
import {ChatDialog} from './chat-dialog';
import {useHeart} from './workspace';
import {useStreamer} from '@/lib/streamer-context';
import {copySandbox} from '@/lib/speech-sandbox';
import {ProcessingPresetDetails,ProcessingPresetOptions,processingProblem} from './processing-preset-options';
import './processing-presets.css';

type Props={mode:'sandbox'|'live';online:boolean;embedded?:boolean;settings?:ProcessingSettings;busy?:boolean;blocked?:string;blockedLink?:string;models?:readonly{id:string;name:string}[];onLoad?:(settings:ProcessingSettings)=>void;onApplied?:()=>Promise<void>};
type Editor={mode:'create'|'edit'|'rename'|'delete';preset:ProcessingPreset|null;name:string;description:string;settings:ProcessingSettings};
const failure=(error:unknown)=>error instanceof Error?error.message:'Presets could not be saved. Your current settings are kept.';

export function ProcessingPresetPanel({mode,online,embedded=false,settings,busy=false,blocked='',blockedLink,models,onLoad,onApplied}:Props){
  const {profiles}=useHeart();
  const [snapshot,setSnapshot]=useState<ProcessingPresets|null>(null),[selected,setSelected]=useState(''),[loadedId,setLoadedId]=useState('');
  const [loading,setLoading]=useState(false),[working,setWorking]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const [editor,setEditor]=useState<Editor|null>(null);
  const [assetBusy,setAssetBusy]=useState(false),[availableModels,setAvailableModels]=useState<readonly{id:string;name:string}[]>(models??[]);
  const mounted=useRef(false),request=useRef<AbortController|null>(null),revision=useRef(0),mutation=useRef<AbortController|null>(null);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;revision.current++;request.current?.abort();mutation.current?.abort();};},[]);
  const refresh=useCallback(async()=>{
    if(!online)return;request.current?.abort();const controller=new AbortController();request.current=controller;const version=++revision.current;let expired=false;
    setLoading(true);setError('');const timer=setTimeout(()=>{expired=true;controller.abort();},10000);
    try{const next=processingEnvelope(await api<unknown>('/api/processing-presets',{signal:controller.signal}));
      if(mounted.current&&!controller.signal.aborted&&version===revision.current){setSnapshot(next);setSelected(current=>{
        if(next.presets.some(item=>item.id===current))return current;
        const linked=mode==='sandbox'?new URL(window.location.href).searchParams.get('processing_preset'):null;
        return linked&&next.presets.some(item=>item.id===linked)?linked:mode==='live'?next.active?.id??'':'';
      });}
    }catch(problem){if(mounted.current&&version===revision.current&&(!controller.signal.aborted||expired))setError(expired?'Loading presets timed out. Refresh to retry.':failure(problem));}
    finally{clearTimeout(timer);if(mounted.current&&version===revision.current)setLoading(false);}
  },[online,mode]);
  useEffect(()=>{if(online)void refresh();},[online,refresh]);
  useEffect(()=>{if(models){setAvailableModels(models);return;}if(!online)return;const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),8000);void api<{models:Array<{id:string;name:string}>}>('/api/sandbox/config',{signal:controller.signal}).then(value=>{if(!controller.signal.aborted&&Array.isArray(value.models))setAvailableModels(value.models);}).catch(()=>{}).finally(()=>clearTimeout(timer));return()=>{clearTimeout(timer);controller.abort();};},[online,models]);
  useEffect(()=>{const changed=()=>{if(mode==='live'&&online&&!working)void refresh();};window.addEventListener('mymio-processing-settings-updated',changed);return()=>window.removeEventListener('mymio-processing-settings-updated',changed);},[mode,online,working,refresh]);
  const preset=snapshot?.presets.find(item=>item.id===selected)??null;
  const current=mode==='sandbox'?settings:snapshot?.current;
  const loaded=snapshot?.presets.find(item=>item.id===loadedId);
  const modified=mode==='sandbox'?Boolean(loaded&&!sameProcessing(current,loaded.settings)):Boolean(snapshot?.active?.modified);
  const disabled=!online||busy||Boolean(working)||loading;
  const canUpdate=preset&&!preset.builtin&&current&&(mode==='sandbox'?loadedId===preset.id:snapshot?.active?.id===preset.id);
  const editorProblem=editor&&(editor.mode==='create'||editor.mode==='edit')?processingProblem(editor.settings):null;
  function openEditor(editorMode:Editor['mode'],source:ProcessingSettings,selectedPreset:ProcessingPreset|null=null){setError('');setAssetBusy(false);setEditor({mode:editorMode,preset:selectedPreset,name:editorMode==='create'?(selectedPreset?`${selectedPreset.name} copy`:''):selectedPreset?.name??'',description:selectedPreset?.description??'',settings:copySandbox(source)});}

  async function mutate(path:string,method:'POST'|'PUT'|'DELETE',body?:unknown){
    const controller=new AbortController();mutation.current=controller;let expired=false;const timer=setTimeout(()=>{expired=true;controller.abort();},12000);
    try{return processingEnvelope(await api<unknown>(path,{method,signal:controller.signal,...(body===undefined?{}:{body:JSON.stringify(body)})}));}
    catch(problem){if(expired)throw new Error('Heart did not confirm this change in time. Refresh presets before retrying; your draft is kept.');throw problem;}
    finally{clearTimeout(timer);if(mutation.current===controller)mutation.current=null;}
  }
  function accept(next:ProcessingPresets){setSnapshot(next);setError('');}
  function load(){if(!preset||disabled)return;onLoad?.(preset.settings);setLoadedId(preset.id);setNotice(`${preset.name} loaded into this test. Save or apply it in Streamer when ready.`);setError('');}
  async function apply(){
    if(!preset||disabled||blocked||preset.issues.length)return;setWorking('apply');setError('');setNotice('');
    try{const next=await mutate(`/api/processing-presets/${encodeURIComponent(preset.id)}/apply`,'POST');if(!mounted.current)return;accept(next);await onApplied?.();if(mounted.current)setNotice(`${preset.name} applied for new incoming alerts. Existing queued and held alerts keep their settings.`);}
    catch(problem){if(mounted.current)setError(failure(problem));}
    finally{if(mounted.current)setWorking('');}
  }
  async function update(){
    if(!preset||!canUpdate||disabled||!current)return;setWorking('update');setError('');setNotice('');
    try{const next=await mutate(`/api/processing-presets/${encodeURIComponent(preset.id)}`,'PUT',{name:preset.name,description:preset.description,settings:current});if(mounted.current){accept(next);setNotice(`${preset.name} updated. Apply it in Streamer to use the saved changes live.`);}}
    catch(problem){if(mounted.current)setError(failure(problem));}
    finally{if(mounted.current)setWorking('');}
  }
  async function save(event:FormEvent){
    event.preventDefault();if(!editor||disabled||assetBusy||editorProblem||!editor.name.trim())return;
    setWorking(editor.mode);setError('');setNotice('');
    try{
      const prefix='/api/processing-presets',next=await mutate(editor.mode==='create'?prefix:`${prefix}/${encodeURIComponent(editor.preset!.id)}`,editor.mode==='create'?'POST':editor.mode==='delete'?'DELETE':'PUT',editor.mode==='delete'?undefined:{name:editor.name.trim(),description:editor.description.trim(),settings:editor.mode==='rename'?editor.preset!.settings:editor.settings});
      if(!mounted.current)return;accept(next);
      if(editor.mode==='create'){const made=next.presets.find(item=>!snapshot?.presets.some(old=>old.id===item.id));if(made){setSelected(made.id);if(mode==='sandbox'&&sameProcessing(current,made.settings))setLoadedId(made.id);}setNotice('Processing preset saved. It is available in Sandbox and Streamer.');}
      else if(editor.mode==='delete'){if(loadedId===editor.preset!.id)setLoadedId('');setSelected('');setNotice('Preset deleted. Current test and live settings are kept.');}
      else if(editor.mode==='edit')setNotice('Preset options saved. Load it into your test or apply it in Streamer when ready.');
      else setNotice('Preset name and description updated.');
      setEditor(null);
    }catch(problem){if(mounted.current)setError(failure(problem));}
    finally{if(mounted.current)setWorking('');}
  }
  const content=<div className="panel-content">
    <p className="processing-preset-help">{mode==='sandbox'?'Save cleanup, filtering, review, speech and overlay settings together. Your message and AI persona stay separate.':'Choose a tested setup for message cleanup, review, speech and overlays. Apply it to new incoming alerts.'}</p>
    <div className="processing-preset-picker"><label>Processing preset<select aria-label={`${mode==='sandbox'?'Sandbox':'Live'} processing preset`} value={selected} disabled={disabled||!snapshot} onChange={event=>{setSelected(event.target.value);setNotice('');setError('');}}><option value="">{mode==='sandbox'?'Current test settings':'Choose a preset'}</option>{snapshot&&[true,false].map(builtin=><optgroup label={builtin?'Built-in presets':'Your presets'} key={String(builtin)}>{snapshot.presets.filter(item=>item.builtin===builtin).map(item=><option value={item.id} key={item.id}>{item.name}</option>)}</optgroup>)}</select></label>
      <button className="button primary" type="button" disabled={disabled||!preset||mode==='live'&&Boolean(blocked||preset?.issues.length)} onClick={()=>mode==='sandbox'?load():void apply()}>{working==='apply'?<LoaderCircle size={15} className="spin"/>:<Check size={15}/>} {mode==='sandbox'?'Load into test':'Apply to new alerts'}</button>
      <button className="text-button" type="button" disabled={disabled} onClick={()=>void refresh()} aria-label="Refresh processing presets"><RefreshCw size={15}/></button>
    </div>
    {mode==='live'&&snapshot?.active&&<p className="processing-preset-state" role="status">Live preset: <strong>{snapshot.active.name}</strong>{snapshot.active.modified?' · Modified in other settings':' · Applied'}</p>}
    {mode==='sandbox'&&loaded&&<p className="processing-preset-state" role="status">Test preset: <strong>{loaded.name}</strong>{modified?' · Modified':' · Loaded'}</p>}
    {preset&&<div className="processing-preset-summary" aria-label="Selected preset summary"><strong>{preset.name}</strong>{preset.description&&<p>{preset.description}</p>}<ul>{processingSummary(preset.settings,{profiles,models:availableModels}).map(row=><li key={row}>{row}</li>)}</ul><ProcessingPresetDetails settings={preset.settings} names={{profiles,models:availableModels}}/>{preset.issues.length>0&&<div className="notice"><strong>Review before live use</strong><ul>{preset.issues.map((issue,index)=><li key={`${issue.code}-${index}`}>{issue.message}</li>)}</ul>{mode==='sandbox'?<p>You can load this preset into the test and choose available resources.</p>:<Link className="text-button" href={`/sandbox/?processing_preset=${encodeURIComponent(preset.id)}`}>Review this preset in Sandbox</Link>}</div>}</div>}
    {blocked&&mode==='live'&&<p className="processing-preset-help" role="status">{blocked}{blockedLink&&<> <Link className="text-button" href={blockedLink}>Review unsaved analysis changes</Link></>}</p>}
    {busy&&<p className="processing-preset-help">{mode==='sandbox'?'Finish or stop the current test before changing presets.':'Wait for the current settings operation to finish before applying a preset.'}</p>}
    {!online&&<p className="processing-preset-help">Connect Heart to load or save shared presets.</p>}
    {loading&&<p role="status">Loading processing presets…</p>}
    {notice&&<p className="notice" role="status">{notice}</p>}{error&&!editor&&<p className="notice error-text" role="alert">{error}</p>}
    <div className="processing-preset-actions"><button className="button small" type="button" disabled={disabled||!current} onClick={()=>current&&openEditor('create',current)}><Plus size={14}/>Save current settings as preset</button>
      {preset&&<button className="button small" type="button" disabled={disabled} onClick={()=>openEditor(preset.builtin?'create':'edit',preset.settings,preset)}>{preset.builtin?<Copy size={14}/>:<Pencil size={14}/>} {preset.builtin?'Customize a copy':'Edit all preset options'}</button>}
      {canUpdate&&<button className="text-button" type="button" disabled={disabled||!modified} onClick={()=>void update()}><Save size={14}/>Update selected preset</button>}
      {preset&&!preset.builtin&&<><button className="text-button" type="button" disabled={disabled} onClick={()=>openEditor('rename',preset.settings,preset)}>Rename</button><button className="text-button" type="button" disabled={disabled} onClick={()=>openEditor('delete',preset.settings,preset)}><Trash2 size={14}/>Delete</button></>}
    </div>
  </div>;
  return <>
    {mode==='live'&&!embedded?<details className="panel processing-presets processing-presets-live" onToggle={event=>{if(event.currentTarget.open&&!working&&!loading&&online)void refresh();}}><summary><Layers size={17}/><strong>Processing presets</strong><span>{snapshot?.active?.name??'Reuse your sandbox settings'}</span></summary>{content}</details>:<section className="panel processing-presets" aria-label={mode==='sandbox'?'Sandbox processing presets':'Live processing presets'}><div className="panel-header"><h2><Layers size={17}/>Processing presets</h2>{mode==='sandbox'&&<span className="tag subtle">SHARED WITH STREAMER</span>}</div>{content}</section>}
    {editor&&<ChatDialog id={`processing-preset-${editor.mode}`} title={editor.mode==='create'?'Save processing preset':editor.mode==='edit'?'Edit processing preset':editor.mode==='rename'?'Rename processing preset':'Delete processing preset'} description={editor.mode==='delete'?'The preset definition will be removed. Applied live settings and the current test remain unchanged.':'Review every processing option and save the definition. Your current test and Live settings change only when explicitly loaded or applied.'} onClose={()=>{if(!working&&!assetBusy){setEditor(null);setError('');}}}><form className="processing-preset-editor" onSubmit={event=>void save(event)} onInvalidCapture={event=>{let details=event.target instanceof HTMLElement?event.target.closest('details'):null;while(details){details.open=true;details=details.parentElement?.closest('details')??null;}if(event.target instanceof HTMLElement)event.target.scrollIntoView({block:'center'});}}>
      {editor.mode==='delete'?<p>Delete <strong>{editor.preset?.name}</strong>?</p>:<><label>Preset name<input aria-label="Preset name" value={editor.name} maxLength={80} disabled={Boolean(working)} onChange={event=>setEditor(current=>current?{...current,name:event.target.value}:current)}/></label><label>Description<textarea aria-label="Preset description" maxLength={300} rows={3} value={editor.description} disabled={Boolean(working)} onChange={event=>setEditor(current=>current?{...current,description:event.target.value}:current)}/></label>{(editor.mode==='create'||editor.mode==='edit')&&<ProcessingPresetOptions value={editor.settings} profiles={profiles} models={availableModels} disabled={Boolean(working)||assetBusy} onBusyChange={setAssetBusy} onChange={settings=>setEditor(current=>current?{...current,settings}:current)}/>}</>}
      {editorProblem&&<p className="notice error-text" role="status">{editorProblem}</p>}{error&&<p className="notice error-text" role="alert">{error}</p>}<div className="processing-preset-actions preset-editor-footer"><button className="button primary" type="submit" disabled={disabled||assetBusy||Boolean(editorProblem)||!editor.name.trim()}>{working?<LoaderCircle size={15} className="spin"/>:editor.mode==='delete'?<Trash2 size={15}/>:<Save size={15}/>} {working?'Saving…':editor.mode==='delete'?'Delete preset':editor.mode==='rename'?'Save name':editor.mode==='edit'?'Save preset changes':'Save preset'}</button><button className="button" type="button" disabled={Boolean(working)||assetBusy} onClick={()=>{setEditor(null);setError('');}}>Cancel</button><span>Saving does not apply to Live.</span></div>
    </form></ChatDialog>}
  </>;
}

export function LiveProcessingPresets({analysisDirty=false,analysisBusy=false,onApplied,embedded=false}:{analysisDirty?:boolean;analysisBusy?:boolean;onApplied?:()=>void;embedded?:boolean}){
  const {health}=useHeart(),{dirty,saving,loaded,reloadSettings}=useStreamer();
  const blocked=dirty?'Save or discard your current Streamer design and rule changes before applying a preset.':analysisDirty?'Save or discard your Donation Analysis changes before applying a preset.':!loaded?'Wait for saved Streamer settings to load before applying a preset.':'';
  return <ProcessingPresetPanel mode="live" embedded={embedded} online={Boolean(health)} busy={saving||analysisBusy} blocked={blocked} blockedLink={analysisDirty?'/streamer/?tab=analysis':undefined} onApplied={async()=>{await reloadSettings();onApplied?.();window.dispatchEvent(new Event('mymio-processing-preset-applied'));}}/>;
}

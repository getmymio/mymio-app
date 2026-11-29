'use client';

import {useCallback,useEffect,useRef,useState,type FormEvent} from 'react';
import {FlaskConical,LoaderCircle,Plus,RefreshCw,Save,Tags,Trash2} from 'lucide-react';
import {API,api} from '@/lib/api';
import {pollWhileVisible} from '@/lib/visible-polling';
import {CHAT_ACTION_LANGUAGES,actionFormIssue,actionPromptForLanguage,chatActionLanguage,parseActionTags,type ChatAction,type ChatActionActivity,type ChatActionLanguage,type ChatActionPreview,type ChatActionsState} from '@/lib/chat-actions';
import {ChatDialog} from './chat-dialog';
import './chat-actions.css';

type ActionDraft={isNew:boolean;action:ChatAction;tagText:string;promptLanguage?:ChatActionLanguage;fallbackLanguage?:ChatActionLanguage|null;mergeSavedPromptFields?:boolean;mergeSavedExtraField?:boolean};
const storageKey=`mymio:live:action-draft:v1:${API}`;
const failMessage=(error:unknown)=>error instanceof Error?error.message:'The action change could not be saved.';
const copy=(action:ChatAction):ChatAction=>({...action,tags:[...action.tags],prompts:{...action.prompts},extra_prompt:action.extra_prompt??''});
function validDraft(value:unknown):value is ActionDraft{
  if(!value||typeof value!=='object')return false;
  const draft=value as ActionDraft,action=draft.action;
  return typeof draft.isNew==='boolean'&&typeof draft.tagText==='string'&&draft.tagText.length<=250&&Boolean(action)&&
    typeof action.id==='string'&&/^[a-zA-Z0-9_-]{1,64}$/.test(action.id)&&typeof action.name==='string'&&action.name.length<=60&&
    typeof action.prompt==='string'&&action.prompt.length<=1200&&typeof action.enabled==='boolean'&&Array.isArray(action.tags)&&
    action.tags.length<=5&&action.tags.every(tag=>typeof tag==='string'&&tag.length<=64)&&
    (draft.promptLanguage===undefined||CHAT_ACTION_LANGUAGES.some(language=>language.id===draft.promptLanguage))&&
    (draft.fallbackLanguage===undefined||draft.fallbackLanguage===null||CHAT_ACTION_LANGUAGES.some(language=>language.id===draft.fallbackLanguage))&&
    (draft.mergeSavedPromptFields===undefined||typeof draft.mergeSavedPromptFields==='boolean')&&
    (draft.mergeSavedExtraField===undefined||typeof draft.mergeSavedExtraField==='boolean')&&
    (action.extra_prompt===undefined||typeof action.extra_prompt==='string'&&action.extra_prompt.length<=600)&&
    (action.prompts===undefined||Boolean(action.prompts)&&typeof action.prompts==='object'&&!Array.isArray(action.prompts)&&Object.keys(action.prompts).length<=7&&Object.entries(action.prompts).every(([code,prompt])=>CHAT_ACTION_LANGUAGES.some(language=>language.id===code)&&typeof prompt==='string'&&prompt.length<=1200));
}

export function ChatActions({online,active=true,disabled=false,language='en',onChange}:{online:boolean;active?:boolean;disabled?:boolean;language?:string;onChange?:(state:ChatActionsState)=>void}){
  const replyLanguage=chatActionLanguage(language);
  const [state,setState]=useState<ChatActionsState|null>(null),[loading,setLoading]=useState(false),[busy,setBusy]=useState('');
  const [error,setError]=useState(''),[notice,setNotice]=useState(''),[draft,setDraft]=useState<ActionDraft|null>(null);
  const [dialogOpen,setDialogOpen]=useState(false),[confirmRemove,setConfirmRemove]=useState(false),[draftReady,setDraftReady]=useState(false);
  const [previewMessage,setPreviewMessage]=useState(''),[preview,setPreview]=useState<ChatActionPreview|null>(null),[previewError,setPreviewError]=useState('');
  const [previewLanguage,setPreviewLanguage]=useState<ChatActionLanguage>(replyLanguage);
  const [activity,setActivity]=useState<ChatActionActivity|null>(null),[activityError,setActivityError]=useState('');
  const mounted=useRef(false),callback=useRef(onChange),pending=useRef<AbortController|null>(null),version=useRef(0),busyRef=useRef(false);
  const activityRequest=useRef<AbortController|null>(null),activityVersion=useRef(0),activityLoaded=useRef(false);
  callback.current=onChange;
  const load=useCallback(async()=>{
    if(pending.current||busyRef.current)return;
    const controller=new AbortController(),token=++version.current;pending.current=controller;setLoading(true);
    let expired=false;const timer=setTimeout(()=>{expired=true;controller.abort();},12000);
    try{
      const value=await api<ChatActionsState>('/api/chat/actions',{signal:controller.signal});
      if(!mounted.current||token!==version.current||controller.signal.aborted)return;
      setState(value);callback.current?.(value);setError('');
      setDraft(current=>{
        if(!current||current.isNew||!current.mergeSavedPromptFields&&!current.mergeSavedExtraField)return current;
        const saved=value.actions.find(action=>action.id===current.action.id);
        if(!saved)return current;
        const prompts=current.mergeSavedPromptFields?{...saved.prompts,...current.action.prompts,en:current.action.prompts?.en??current.action.prompt}:current.action.prompts;
        return {...current,mergeSavedPromptFields:false,mergeSavedExtraField:false,action:{...current.action,prompts,extra_prompt:current.mergeSavedExtraField?saved.extra_prompt??'':current.action.extra_prompt}};
      });
    }catch(error){if(mounted.current&&token===version.current&&(!controller.signal.aborted||expired))setError(expired?'Loading actions timed out. Retry when Heart is available.':failMessage(error));}
    finally{clearTimeout(timer);if(token===version.current){pending.current=null;if(mounted.current)setLoading(false);}}
  },[]);
  useEffect(()=>{
    mounted.current=true;
    try{const stored=sessionStorage.getItem(storageKey);if(stored){if(stored.length>24000)throw new Error('Too large');const value:unknown=JSON.parse(stored);if(!validDraft(value))throw new Error('Invalid');setDraft({...value,promptLanguage:value.promptLanguage??'en',fallbackLanguage:value.fallbackLanguage===undefined?(value.isNew?'en':undefined):value.fallbackLanguage,mergeSavedPromptFields:value.mergeSavedPromptFields??value.action.prompts===undefined,mergeSavedExtraField:value.mergeSavedExtraField??value.action.extra_prompt===undefined,action:copy(value.action)});setNotice('Your unfinished action is kept in this browser tab.');}}
    catch{try{sessionStorage.removeItem(storageKey);}catch{}setNotice('The unfinished action could not be restored. Saved actions remain in Heart.');}
    setDraftReady(true);
    return()=>{mounted.current=false;version.current++;pending.current?.abort();pending.current=null;activityVersion.current++;activityRequest.current?.abort();activityRequest.current=null;};
  },[]);
  useEffect(()=>{if(online)void load();},[online,load]);
  useEffect(()=>{setPreviewLanguage(replyLanguage);setPreview(null);},[replyLanguage]);
  useEffect(()=>{if(!draftReady)return;try{if(draft)sessionStorage.setItem(storageKey,JSON.stringify(draft));else sessionStorage.removeItem(storageKey);}catch{setNotice('Browser draft storage is unavailable. Keep this page open until your action is saved.');}},[draft,draftReady]);
  useEffect(()=>{if(!online)return;const refresh=()=>{if(!busyRef.current&&document.visibilityState==='visible')void load();};window.addEventListener('focus',refresh);return()=>window.removeEventListener('focus',refresh);},[online,load]);
  const loadActivity=useCallback(async()=>{
    if(activityRequest.current)return;
    const controller=new AbortController(),token=++activityVersion.current;activityRequest.current=controller;
    const timer=setTimeout(()=>controller.abort(),10000);
    try{const value=await api<ChatActionActivity>('/api/chat/actions/status',{signal:controller.signal});if(!mounted.current||token!==activityVersion.current||controller.signal.aborted)return;setActivity(value);activityLoaded.current=true;setActivityError('');}
    catch{if(mounted.current&&token===activityVersion.current&&activityLoaded.current)setActivityError('Automatic reply activity could not refresh. Your saved actions are kept.');}
    finally{clearTimeout(timer);if(token===activityVersion.current)activityRequest.current=null;}
  },[]);
  useEffect(()=>{if(!online||!active)return;const refresh=()=>{if(document.visibilityState==='visible')void loadActivity();};window.addEventListener('focus',refresh);const stop=pollWhileVisible(refresh,5000);return()=>{window.removeEventListener('focus',refresh);stop();activityVersion.current++;activityRequest.current?.abort();activityRequest.current=null;};},[online,active,loadActivity]);

  async function save(next:ChatActionsState,kind:string):Promise<ChatActionsState|null>{
    if(!online||disabled||busyRef.current)return null;
    busyRef.current=true;pending.current?.abort();const controller=new AbortController(),token=++version.current;pending.current=controller;setBusy(kind);setError('');setNotice('');
    let expired=false;const timer=setTimeout(()=>{expired=true;controller.abort();},15000);
    try{
      const value=await api<ChatActionsState>('/api/chat/actions',{method:'PUT',signal:controller.signal,body:JSON.stringify(next)});
      if(!mounted.current||token!==version.current||controller.signal.aborted)return null;
      setState(value);callback.current?.(value);setPreview(null);return value;
    }catch(error){if(mounted.current&&token===version.current&&(!controller.signal.aborted||expired))setError(expired?'Heart did not confirm this change. Your action draft is kept; refresh saved actions before retrying.':failMessage(error));return null;}
    finally{clearTimeout(timer);if(token===version.current){pending.current=null;busyRef.current=false;if(mounted.current){setBusy('');setLoading(false);}}}
  }
  function open(action?:ChatAction){
    setConfirmRemove(false);setError('');
    if(draft){setDialogOpen(true);if(action?.id!==draft.action.id)setNotice('Finish or discard your unfinished action before editing another.');return;}
    const item=action?copy(action):{id:`custom-${crypto.randomUUID().replaceAll('-','')}`,name:'',tags:[],prompt:'',prompts:{},extra_prompt:'',enabled:true};
    setDraft({isNew:!action,action:item,tagText:item.tags.join(', '),promptLanguage:replyLanguage,...(!action?{fallbackLanguage:replyLanguage}:{})});setDialogOpen(true);
  }
  function close(){setDialogOpen(false);setConfirmRemove(false);if(draft)setNotice('Your unfinished action is kept. Resume it or discard it when you are ready.');}
  function discard(){setDraft(null);setDialogOpen(false);setConfirmRemove(false);setError('');setNotice('Unfinished action discarded. Saved actions are unchanged.');}
  async function saveDraft(event:FormEvent){
    event.preventDefault();if(!state||!draft)return;
    const issue=actionFormIssue(draft.action,draft.tagText,state.actions);
    if(issue){setError(issue);return;}
    if(draft.isNew&&state.actions.length>=32){setError('You can save up to 32 actions. Remove one before creating another.');return;}
    if(!draft.isNew&&!state.actions.some(action=>action.id===draft.action.id)){setError('This action was removed elsewhere. Discard this draft and create a new action.');return;}
    const action={...draft.action,name:draft.action.name.trim(),prompt:draft.action.prompt.trim(),tags:parseActionTags(draft.tagText),prompts:Object.fromEntries(Object.entries(draft.action.prompts??{}).map(([language,prompt])=>[language,prompt.trim()])),extra_prompt:(draft.action.extra_prompt??'').trim()};
    const actions=draft.isNew?[...state.actions,action]:state.actions.map(row=>row.id===action.id?action:row);
    if(await save({...state,actions},'save')){setDraft(null);setDialogOpen(false);setNotice(`${action.name} action saved. Its tags and instructions are ready.`);}
  }
  async function remove(){
    if(!state||!draft||draft.isNew)return;
    const name=draft.action.name;
    if(await save({...state,actions:state.actions.filter(action=>action.id!==draft.action.id)},'remove')){setDraft(null);setDialogOpen(false);setConfirmRemove(false);setNotice(`${name} action removed. Its tags will no longer match.`);}
  }
  async function toggle(action?:ChatAction){
    if(!state)return;
    const next=action?{...state,actions:state.actions.map(row=>row.id===action.id?{...row,enabled:!row.enabled}:row)}:{...state,enabled:!state.enabled};
    if(await save(next,action?`toggle:${action.id}`:'toggle:all'))setNotice(action?`${action.name} action ${action.enabled?'turned off':'turned on'}.`:`Action tags ${state.enabled?'turned off':'turned on'}. Saved actions are kept.`);
  }
  async function checkTag(event:FormEvent){
    event.preventDefault();if(!online||disabled||busyRef.current||!previewMessage.trim())return;
    busyRef.current=true;pending.current?.abort();const controller=new AbortController(),token=++version.current;pending.current=controller;setBusy('preview');setPreviewError('');setPreview(null);
    let expired=false;const timer=setTimeout(()=>{expired=true;controller.abort();},12000);
    try{const value=await api<ChatActionPreview>('/api/chat/actions/preview',{method:'POST',signal:controller.signal,body:JSON.stringify({message:previewMessage,language:previewLanguage})});if(mounted.current&&token===version.current&&!controller.signal.aborted)setPreview(value);}
    catch(error){if(mounted.current&&token===version.current&&(!controller.signal.aborted||expired))setPreviewError(expired?'Tag checking timed out. No model was run.':failMessage(error));}
    finally{clearTimeout(timer);if(token===version.current){pending.current=null;busyRef.current=false;if(mounted.current)setBusy('');}}
  }
  async function retryTrigger(sourceId:string){
    if(!online||disabled||busyRef.current)return;
    busyRef.current=true;pending.current?.abort();const controller=new AbortController(),token=++version.current;pending.current=controller;setBusy(`retry:${sourceId}`);setActivityError('');
    const timer=setTimeout(()=>controller.abort(),15000);
    try{await api(`/api/chat/actions/triggers/${encodeURIComponent(sourceId)}/retry`,{method:'POST',signal:controller.signal});if(mounted.current&&token===version.current&&!controller.signal.aborted){setNotice('Automatic reply retry requested. Its progress appears below.');void loadActivity();}}
    catch(error){if(mounted.current&&token===version.current)setActivityError(controller.signal.aborted?'Heart did not confirm this retry. Refresh activity before retrying.':failMessage(error));}
    finally{clearTimeout(timer);if(token===version.current){pending.current=null;busyRef.current=false;if(mounted.current)setBusy('');}}
  }
  function updateLanguagePrompt(text:string){
    if(!draft)return;
    const selected=draft.promptLanguage??replyLanguage;
    const updateFallback=selected==='en'||draft.isNew&&draft.fallbackLanguage===selected&&!draft.action.prompts?.en;
    setDraft({...draft,action:{...draft.action,prompts:{...draft.action.prompts,[selected]:text},...(updateFallback?{prompt:text}:{})}});
  }
  function useFallback(){
    if(!draft)return;
    const prompts={...draft.action.prompts};delete prompts[draft.promptLanguage??replyLanguage];
    setDraft({...draft,action:{...draft.action,prompts}});
  }
  const locked=disabled||!!busy,formIssue=draft&&state?actionFormIssue(draft.action,draft.tagText,state.actions):null;
  const editorLanguage=draft?.promptLanguage??replyLanguage,editorLanguageName=CHAT_ACTION_LANGUAGES.find(language=>language.id===editorLanguage)!.name;
  const editorPrompt=draft?actionPromptForLanguage(draft.action,editorLanguage):null;
  return <section className="panel chat-actions" aria-label="Tag actions">
    <div className="panel-header"><h2><Tags size={18}/>Tag actions</h2><button className="icon-button" aria-label="Refresh tag actions" disabled={!online||loading||locked} onClick={()=>void load()}><RefreshCw size={16} className={loading?'spin':undefined}/></button></div>
    <div className="panel-content">
      <p>Begin a message with a pattern such as <code>[q] What should we play?</code>, <code>[f] Nice to meet you</code> or <code>[b] Alex</code>. Each action has editable patterns and instructions.</p>
      <p className="muted">All patterns match only at the beginning of a message, after any leading spaces. A pattern inside a sentence does not trigger an action. Matching uses a literal, anchored rule; no model runs to recognize it.</p>
      <p className="muted">Preset actions include instructions in all seven reply languages. Customize a language separately, then add optional extra instructions that apply to every language.</p>
      <p className="muted">Incoming contributions can trigger replies when the companion and action tags are on, after the source message passes your saved stream-review settings.</p>
      {!online&&<p className="notice" role="status">Connect Heart to load or save action tags.</p>}
      {loading&&!state&&<p className="muted" role="status"><LoaderCircle size={14} className="spin"/>Loading tag actions...</p>}
      {error&&!dialogOpen&&<p className="notice error-text" role="alert">{error}</p>}
      {notice&&<p className="live-inline-success" role="status">{notice}</p>}
      {state&&<>
        <div className="chat-actions-toolbar">
          <button type="button" role="switch" aria-checked={state.enabled} aria-label="Enable action tags" className="chat-action-switch" disabled={!online||locked} onClick={()=>void toggle()}><span className="chat-action-switch-track" aria-hidden="true"/><span>Action tags <strong>{state.enabled?'on':'off'}</strong></span></button>
          <button className="button" disabled={locked||state.actions.length>=32} onClick={()=>open()}><Plus size={14}/>Create action</button>
          {draft&&!dialogOpen&&<button className="text-button" disabled={locked} onClick={()=>setDialogOpen(true)}>Resume unfinished action</button>}
        </div>
        {!state.enabled&&<p className="live-chat-note" role="status">Action tags are off. Saved actions and prompts are kept; messages use normal conversation.</p>}
        <div className="chat-actions-grid">
          {state.actions.map(action=><article className={`chat-action-card${action.enabled?'':' is-off'}`} key={action.id} aria-label={`${action.name} action`}>
            <div className="chat-action-card-heading"><h3>{action.name}</h3><button type="button" className="chat-action-switch is-small" role="switch" aria-checked={action.enabled} aria-label={`Enable ${action.name} action`} disabled={!online||locked} onClick={()=>void toggle(action)}><span className="chat-action-switch-track" aria-hidden="true"/><span>{action.enabled?'On':'Off'}</span></button></div>
            <div className="chat-action-tags">{action.tags.map(tag=><code key={tag}>{tag}</code>)}</div>
            <p>{actionPromptForLanguage(action,replyLanguage).text}</p>
            {!actionPromptForLanguage(action,replyLanguage).translated&&<small className="chat-action-language-note">Default instructions used for {CHAT_ACTION_LANGUAGES.find(language=>language.id===replyLanguage)!.name}.</small>}
            {action.extra_prompt&&<p className="chat-action-extra-note"><strong>Additional:</strong> {action.extra_prompt}</p>}
            <button className="button" disabled={locked} onClick={()=>open(action)}>Edit {action.name}</button>
          </article>)}
        </div>
        {!state.actions.length&&<p className="live-chat-note">No actions are saved. Create an action with a tag and instructions to get started.</p>}
        <form className="chat-action-preview" onSubmit={event=>void checkTag(event)}>
          <h3><FlaskConical size={16}/>Check a tag</h3><p className="muted">Check which saved action a message will use. This does not run a model or send anything to the stream.</p>
          <label>Instruction language<select aria-label="Tag preview language" value={previewLanguage} onChange={event=>{setPreviewLanguage(event.target.value as ChatActionLanguage);setPreview(null);}}>{CHAT_ACTION_LANGUAGES.map(language=><option key={language.id} value={language.id}>{language.name}</option>)}</select></label>
          <label>Message to check<input aria-label="Action tag test message" maxLength={2000} placeholder="[q] What should we play?" value={previewMessage} onChange={event=>{setPreviewMessage(event.target.value);setPreview(null);}}/></label>
          <button className="button" disabled={!online||locked||!previewMessage.trim()}>{busy==='preview'?<LoaderCircle size={14} className="spin"/>:<FlaskConical size={14}/>}Check tag</button>
          {previewError&&<p className="notice error-text" role="alert">{previewError}</p>}
          {preview&&<div className="chat-action-preview-result" role="status"><strong>{preview.action?`${preview.action.name} action matched`:'Normal conversation'}</strong><p>{preview.action?`Matched ${preview.action.matched_tag??'selected action'}. Message sent to the model:`:'No enabled pattern matched at the beginning. The message stays unchanged:'}</p><blockquote>{preview.message||'(No message after the pattern; the action will use its default task or ask for clarification.)'}</blockquote>{preview.prompt&&<details><summary>View action instructions</summary>{preview.language&&<p>{preview.prompt_language?`${CHAT_ACTION_LANGUAGES.find(language=>language.id===preview.prompt_language)?.name??preview.prompt_language} instructions`:`Default instructions (fallback for ${CHAT_ACTION_LANGUAGES.find(language=>language.id===preview.language)?.name??preview.language})`}{preview.action&&state.actions.find(action=>action.id===preview.action!.id)?.extra_prompt?' + additional instructions':''}</p>}<pre>{preview.prompt}</pre></details>}</div>}
        </form>
        {activity&&<section className="chat-action-activity" aria-label="Automatic action replies"><div><h3>Automatic reply activity</h3><button className="icon-button" type="button" aria-label="Refresh automatic reply activity" disabled={!online||locked} onClick={()=>void loadActivity()}><RefreshCw size={14}/></button></div><p className="muted">{activity.counts.pending} waiting · {activity.counts.running} generating · {activity.counts.failed+activity.counts.cancelled} need attention</p>{activityError&&<p className="notice error-text" role="alert">{activityError}</p>}{!activity.items.length?<p className="muted">Approved tagged messages will appear here when an automatic reply starts.</p>:<ol>{activity.items.map(item=><li key={item.source_id}><div><strong>{item.action_name}</strong><span className="tag">{item.status}</span></div>{item.reason&&<p>{item.reason}</p>}{item.can_retry&&<button className="button" type="button" disabled={!online||locked} onClick={()=>void retryTrigger(item.source_id)}>{busy===`retry:${item.source_id}`?<LoaderCircle size={14} className="spin"/>:<RefreshCw size={14}/>}Retry {item.action_name} reply</button>}</li>)}</ol>}</section>}
      </>}
    </div>
    {dialogOpen&&draft&&<ChatDialog id="chat-action-editor" title={draft.isNew?'Create an action':`Edit ${state?.actions.find(action=>action.id===draft.action.id)?.name??'action'}`} description="Choose the tags and instructions your local model should use for this action." closeLabel="Close action editor" onClose={close}>
      <form onSubmit={event=>void saveDraft(event)}>
        <fieldset className="live-form-fields" disabled={locked}>
          <label>Action name<input aria-label="Action name" maxLength={60} required value={draft.action.name} onChange={event=>setDraft({...draft,action:{...draft.action,name:event.target.value}})}/></label>
          <label>Tags and patterns<input aria-label="Action tags" maxLength={250} required placeholder="[q], #question, !ask" value={draft.tagText} onChange={event=>setDraft({...draft,tagText:event.target.value})}/><small>One to five unique literal patterns, separated by commas or spaces. Every pattern must begin the message, after optional leading spaces. Brackets such as [q] may directly precede text; # or ! commands need a space, colon or the end of the message.</small></label>
          <label>Prompt language<select aria-label="Action prompt language" value={editorLanguage} onChange={event=>setDraft({...draft,promptLanguage:event.target.value as ChatActionLanguage})}>{CHAT_ACTION_LANGUAGES.map(language=><option key={language.id} value={language.id}>{language.name}</option>)}</select></label>
          <p className="chat-action-language-note" role="status">{editorPrompt?.translated?`Saved ${editorLanguageName} instructions are shown. Editing changes only this language${editorLanguage==='en'?' and the default fallback':''}.`:`No ${editorLanguageName} translation is saved. Default instructions are shown as a fallback; editing creates a ${editorLanguageName} override.`}</p>
          <label>Model instructions<textarea aria-label="Action model instructions" maxLength={1200} rows={7} required value={editorPrompt?.text??''} onChange={event=>updateLanguagePrompt(event.target.value)}/><small>{(editorPrompt?.text.length??0).toLocaleString()} / 1,200 characters. Say what to do, what details matter and how the reply should sound. The selected persona, reply language and content mode still apply.</small></label>
          {editorPrompt?.translated&&<button className="text-button" type="button" onClick={useFallback}>Use default instructions for {editorLanguageName}</button>}
          <label>Additional instructions<textarea aria-label="Action additional instructions" maxLength={600} rows={3} value={draft.action.extra_prompt??''} onChange={event=>setDraft({...draft,mergeSavedExtraField:false,action:{...draft.action,extra_prompt:event.target.value}})}/><small>{(draft.action.extra_prompt?.length??0).toLocaleString()} / 600 characters. Appended after the language prompt in every reply. This adds to the preset without replacing it.</small></label>
          <details className="chat-action-fallback"><summary>Default instructions for untranslated languages</summary><label>Default instructions<textarea aria-label="Action fallback instructions" maxLength={1200} rows={4} value={draft.action.prompt} onChange={event=>setDraft({...draft,fallbackLanguage:null,action:{...draft.action,prompt:event.target.value}})}/><small>Used when no instructions are saved for a reply language. Editing this keeps the saved translations, including any separate English instructions.</small></label></details>
          <label className="check-label"><input type="checkbox" checked={draft.action.enabled} onChange={event=>setDraft({...draft,action:{...draft.action,enabled:event.target.checked}})}/>Enable this action</label>
          {formIssue&&<p className="muted">{formIssue}</p>}
          {error&&<p className="notice error-text" role="alert">{error}</p>}
          <div className="live-queue-actions"><button className="button primary" disabled={!online||locked||!!formIssue}>{busy==='save'?<LoaderCircle size={14} className="spin"/>:<Save size={14}/>}Save action</button><button className="button" type="button" onClick={discard}>Discard draft</button></div>
          {!draft.isNew&&!confirmRemove&&<button className="text-button chat-action-remove" type="button" onClick={()=>setConfirmRemove(true)}><Trash2 size={14}/>Remove action</button>}
          {confirmRemove&&<div className="live-chat-note"><strong>Remove {draft.action.name}?</strong><p>Its tags will stop matching future messages. Existing replies stay in history.</p><div className="live-queue-actions"><button className="button" type="button" onClick={()=>setConfirmRemove(false)}>Keep action</button><button className="button" type="button" disabled={!online||locked} onClick={()=>void remove()}><Trash2 size={14}/>Confirm removal</button></div></div>}
        </fieldset>
      </form>
    </ChatDialog>}
  </section>;
}

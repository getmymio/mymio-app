'use client';

import {useEffect,useRef,useState} from 'react';
import {ArrowDownToLine,Check,Copy,LoaderCircle,Sparkles,Upload} from 'lucide-react';
import {saveFile,type Job} from '@/lib/api';
import type {ChatLanguage,PersonaQuestion} from '@/lib/live-chat';
import {packagePicker,pickerCancelled,type VoicePackageDestination,type VoicePackageWritable} from '@/lib/voice-packages';
import {MAX_QUESTIONNAIRE_BYTES,personaAssistanceApi as api,personaAssistanceKey,questionnaireFilename,questionnaireFingerprint,questionnaireProblem,questionnaireRequestId,validPersonaDraft,type PersonaAssistanceResult,type PersonaAssistanceStatus,type PersonaDraft} from '@/lib/persona-questionnaire';
import './persona-questionnaire-tools.css';
import type {AnswerLanguageReviews} from '@/lib/persona-questionnaire';

type Pending={request_id:string;source:PersonaDraft;include_unanswered?:boolean;job_id?:string};
const active=(job:Job|null)=>Boolean(job&&['queued','running'].includes(job.status));
const copy=(value:PersonaDraft):PersonaDraft=>JSON.parse(JSON.stringify(value)) as PersonaDraft;

export function PersonaQuestionnaireTools({draft,editorId,questions,languages,online,disabled,runtimeInstallable,onApply,onRefresh}:{draft:PersonaDraft;editorId:string;questions:PersonaQuestion[];languages:ChatLanguage[];online:boolean;disabled:boolean;runtimeInstallable:boolean;onApply:(draft:PersonaDraft,source:'import'|'improve')=>void;onRefresh:()=>Promise<unknown>}){
  const key=personaAssistanceKey(editorId);
  const [busy,setBusy]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const [imported,setImported]=useState<PersonaDraft|null>(null),[importApplied,setImportApplied]=useState(false);
  const [pastedJson,setPastedJson]=useState(''),[importSource,setImportSource]=useState<'import'|'improve'>('import');
  const [flow,setFlow]=useState(false),[method,setMethod]=useState<'external'|'local'|null>(null),[prompt,setPrompt]=useState(''),[promptSource,setPromptSource]=useState<PersonaDraft|null>(null);
  const [status,setStatus]=useState<PersonaAssistanceStatus|null>(null),[setupJob,setSetupJob]=useState<Job|null>(null),[job,setJob]=useState<Job|null>(null),[suggestions,setSuggestions]=useState<PersonaAssistanceResult|null>(null),[applied,setApplied]=useState(false),[unknown,setUnknown]=useState(false);
  const mounted=useRef(false),controller=useRef<AbortController|null>(null),pending=useRef<Pending|null>(null),file=useRef<HTMLInputElement>(null),promptField=useRef<HTMLTextAreaElement>(null),review=useRef<HTMLElement>(null);
  const generating=active(job),installing=active(setupJob),locked=disabled||Boolean(busy)||generating||installing;
  const languageName=(code:string)=>languages.find(language=>language.id===code)?.name??code.toUpperCase();
  const changedAfterGeneration=Boolean(pending.current&&questionnaireFingerprint(pending.current.source)!==questionnaireFingerprint(draft));
  const promptChanged=Boolean(promptSource&&questionnaireFingerprint(promptSource)!==questionnaireFingerprint(draft));
  const [includeUnanswered,setIncludeUnanswered]=useState(false);
  const [languageReviews,setLanguageReviews]=useState<AnswerLanguageReviews>({});
  const [decisions,setDecisions]=useState<Record<string,{keep:boolean;answer:string;language:string}>>({});
  const [reviewSource,setReviewSource]=useState<PersonaDraft|null>(null);

  function startAnswerReview(warnings:AnswerLanguageReviews={},original?:PersonaDraft){
    setLanguageReviews(warnings);
    setReviewSource(original??copy(draft));
    setDecisions({});
  }
  function keeping(id:string){
    const decision=decisions[id];
    if(decision&&decision.answer===draft.answers[id]&&decision.language===draft.answer_languages[id])return decision.keep;
    return Boolean(languageReviews[id]||reviewSource&&(!reviewSource.answers[id]?.trim()||reviewSource.answers[id]!==draft.answers[id]||reviewSource.answer_languages[id]!==draft.answer_languages[id]));
  }
  function chooseAnswer(id:string,proposed:string,disabled:boolean){
    const warning=languageReviews[id];
    if(!proposed.trim()||(!warning&&proposed===draft.answers[id]))return null;
    return <div>{reviewSource&&!reviewSource.answers[id]?.trim()&&<small>The AI filled a blank question. Select this if it fits your persona.</small>}{warning&&<p className="notice">Check the language. The suggestion reads as {languageName(warning.detected)}. Your original answer uses or is marked {warning.expected.map(languageName).join(' / ')}.</p>}
      <label><input type="checkbox" checked={!keeping(id)} disabled={disabled} onChange={event=>{const keep=!event.target.checked;setDecisions(current=>({...current,[id]:{keep,answer:draft.answers[id],language:draft.answer_languages[id]}}));}}/> Use this suggestion</label>
    </div>;
  }

  function remember(value:Pending|null){pending.current=value;try{if(value)sessionStorage.setItem(key,JSON.stringify(value));else sessionStorage.removeItem(key);}catch{/* The current dialog can still review results. */}}
  useEffect(()=>{
    mounted.current=true;
    try{const raw=sessionStorage.getItem(key);if(raw&&raw.length<32000){const value=JSON.parse(raw) as Pending;if(/^[a-f0-9]{32}$/.test(value.request_id)&&validPersonaDraft(value.source)&&(!value.job_id||typeof value.job_id==='string'&&/^[a-zA-Z0-9_-]{1,80}$/.test(value.job_id))){remember(value);void recover(value);}else sessionStorage.removeItem(key);}}catch{/* Old browser history never replaces the current answers. */}
    return()=>{mounted.current=false;controller.current?.abort();};
  },[key]);
  useEffect(()=>{
    if(!job||!active(job))return;
    let stopped=false,timer:ReturnType<typeof setTimeout>;const request=new AbortController();
    async function poll(){try{const value=await api<Job>(`/api/jobs/${encodeURIComponent(job!.id)}`,{signal:request.signal});if(stopped)return;setJob(value);if(active(value))timer=setTimeout(poll,900);else finish(value);}catch(failure){if(stopped)return;if([404,410].includes((failure as {status?:number}).status??0)){setJob({...job!,status:'failed',message:'This generation history is no longer available. Your answers are kept; generate new suggestions when ready.'});setError('This generation history is no longer available. Your original answers are kept.');return;}setError(`${questionnaireProblem(failure)} Your original answers are kept; check generation status to continue.`);timer=setTimeout(poll,2500);}}
    timer=setTimeout(poll,500);return()=>{stopped=true;clearTimeout(timer);request.abort();};
  },[job?.id,job?.status]);
  useEffect(()=>{
    if(!setupJob||!active(setupJob))return;
    let stopped=false,timer:ReturnType<typeof setTimeout>;
    async function poll(){try{const value=await api<Job>(`/api/jobs/${encodeURIComponent(setupJob!.id)}`);if(stopped)return;setSetupJob(value);if(active(value))timer=setTimeout(poll,1000);else{if(value.status==='failed')setError(value.message);void loadStatus();void onRefresh();}}catch(failure){if(stopped)return;if([404,410].includes((failure as {status?:number}).status??0)){setSetupJob({...setupJob!,status:'failed',message:'This setup task is no longer available. Your answers are kept. Check the local model, then retry setup if needed.'});setError('This setup task is no longer available. Check the local model before retrying. Your answers are kept.');return;}setError(questionnaireProblem(failure));timer=setTimeout(poll,2500);}}
    timer=setTimeout(poll,700);return()=>{stopped=true;clearTimeout(timer);};
  },[setupJob?.id,setupJob?.status]);

  function finish(value:Job){
    setUnknown(false);
    if(value.status==='complete'){
      const result=value.result as PersonaAssistanceResult|null;
      if(result?.draft){startAnswerReview(result.language_reviews,result.original_draft??pending.current?.source);setImported(null);setSuggestions(result);setFlow(true);setMethod('local');setApplied(false);setNotice('AI suggestions are ready. Review every answer, then choose whether to use them.');requestAnimationFrame(()=>review.current?.focus());}
      else setError('The local model returned no usable questionnaire. Your original answers are kept; try again or use the external prompt.');
    }else if(value.status==='failed')setError(value.message);
    else if(value.status==='cancelled')setNotice('Answer generation stopped. Your original answers are kept.');
  }
  async function recover(value=pending.current){
    if(!value)return;setBusy('recover');setError('');setFlow(true);setMethod('local');
    try{const found=value.job_id?await api<Job>(`/api/jobs/${encodeURIComponent(value.job_id)}`):(await api<Job[]>('/api/jobs')).find(item=>item.request_id===value.request_id);if(!mounted.current)return;if(found){remember({...value,job_id:found.id});setJob(found);setFlow(true);setMethod('local');if(!active(found))finish(found);}else{setUnknown(true);setNotice('Mymio has not confirmed this generation request. Retry the same request to avoid starting it twice.');}}
    catch(failure){if(mounted.current){
      if(value.job_id&&[404,410].includes((failure as {status?:number}).status??0)){
        remember(null);setUnknown(false);setFlow(true);setMethod('local');setError('This generation history has expired. Your questionnaire is kept. Check the local model to start a new review.');
      }else{setUnknown(true);setFlow(true);setMethod('local');setError(questionnaireProblem(failure));}
    }}
    finally{if(mounted.current)setBusy('');}
  }
  async function exportAnswers(){
    setBusy('export');setError('');
    let writable:VoicePackageWritable|null=null;
    try{
      const picker=packagePicker();let destination:VoicePackageDestination|null=null;
      // The browser requires the save picker directly from this click, before
      // any network wait consumes its user activation.
      if(picker)destination=await picker.call(window,{suggestedName:questionnaireFilename(draft.name),types:[{description:'Mymio persona questionnaire',accept:{'application/json':['.json']}}]});
      if(!mounted.current)return;
      const document=await api<unknown>('/api/chat/persona-assistance/export',{method:'POST',body:JSON.stringify(draft)});
      if(!mounted.current)return;
      const content=JSON.stringify(document,null,2);
      if(destination){
        writable=await destination.createWritable();await writable.write(new TextEncoder().encode(content));await writable.close();writable=null;
        if(mounted.current)setNotice(`Saved ${destination.name}. The JSON includes your answers and their languages.`);
      }else{saveFile(questionnaireFilename(draft.name),content,'application/json');setNotice('Questionnaire JSON download started. Your browser controls the final save location; enable “Ask where to save each file” in Downloads settings to choose a folder.');}
    }catch(failure){if(writable)await writable.abort?.().catch(()=>{});if(mounted.current){if(pickerCancelled(failure))setNotice('Export was not started or saved. Your questionnaire is kept.');else setError(`${questionnaireProblem(failure)} Your answers are kept; try another save location.`);}}
    finally{if(mounted.current)setBusy('');}
  }
  async function importAnswers(selected:File|null){
    if(!selected)return;setBusy('import');setError('');setNotice('');setImportApplied(false);
    try{
      if(selected.size>MAX_QUESTIONNAIRE_BYTES)throw new Error('This JSON file is too large. Choose a persona questionnaire up to 64 KB.');
      let document:unknown;try{document=JSON.parse((await selected.text()).replace(/^\uFEFF/,''));}catch{throw new Error('This is not readable JSON. Export a persona questionnaire or use the JSON returned by the AI prompt.');}
      const value=await api<{draft:PersonaDraft}>('/api/chat/persona-assistance/import',{method:'POST',body:JSON.stringify({document})});
      if(!mounted.current)return;remember(null);setJob(null);setUnknown(false);setSuggestions(null);setImported(value.draft);setNotice('Imported answers are shown below. Choose Use imported answers to replace the current draft; saved personas are kept.');requestAnimationFrame(()=>review.current?.focus());
      setImportSource('import');
    }catch(failure){if(mounted.current)setError(questionnaireProblem(failure));}finally{if(mounted.current)setBusy('');if(file.current)file.current.value='';}
  }
  async function reviewPastedJson(){
    setBusy('import');setError('');setNotice('');setImportApplied(false);
    try{
      if(new TextEncoder().encode(pastedJson).length>MAX_QUESTIONNAIRE_BYTES)throw new Error('This JSON response is too large. Keep the questionnaire under 64 KB.');
      let document:unknown;try{const text=pastedJson.replace(/^\uFEFF/,'').trim(),fenced=text.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i);document=JSON.parse(fenced?fenced[1]:text);}catch{throw new Error('Paste the JSON object returned by the AI, without explanation around it.');}
      const original=promptSource??draft;
      const value=await api<PersonaAssistanceResult>('/api/chat/persona-assistance/import',{method:'POST',body:JSON.stringify({document,original_draft:original})});
      if(!mounted.current)return;startAnswerReview(value.language_reviews,original);remember(null);setJob(null);setUnknown(false);setSuggestions(null);setImported(value.draft);setImportSource('improve');setNotice(value.over_budget_question_ids?.length&&value.message?value.message:'Review the returned answers, then choose which suggestions to use. Edits made since preparing the prompt are kept by default.');requestAnimationFrame(()=>review.current?.focus());
    }catch(failure){if(mounted.current)setError(questionnaireProblem(failure));}finally{if(mounted.current)setBusy('');}
  }
  async function preparePrompt(keepMethod=false){
    setBusy('prompt');setError('');setNotice('');
    try{const result=await api<{prompt:string}>('/api/chat/persona-assistance/prompt',{method:'POST',body:JSON.stringify(draft)});if(!mounted.current)return;remember(null);setJob(null);setUnknown(false);setPrompt(result.prompt);setPromptSource(copy(draft));setFlow(true);if(!keepMethod)setMethod(null);setImported(null);setPastedJson('');setSuggestions(null);setApplied(false);}
    catch(failure){if(mounted.current)setError(questionnaireProblem(failure));}finally{if(mounted.current)setBusy('');}
  }
  async function copyPrompt(){
    try{await navigator.clipboard.writeText(prompt);setNotice('Prompt copied. Paste it into ChatGPT, Gemini or another LLM, then paste its JSON response here.');}
    catch{promptField.current?.focus();promptField.current?.select();setNotice('Select and copy the prompt below. Paste it into your chosen LLM, then import its JSON response here.');}
  }
  async function loadStatus(){
    setBusy('status');setError('');
    try{const value=await api<PersonaAssistanceStatus>('/api/chat/persona-assistance/status');if(mounted.current)setStatus(value);}catch(failure){if(mounted.current)setError(questionnaireProblem(failure));}finally{if(mounted.current)setBusy('');}
  }
  async function chooseLocal(){setMethod('local');await loadStatus();}
  async function setup(path:string){
    setBusy('setup');setError('');
    try{const value=await api<Job>(path,{method:'POST'});if(mounted.current){setSetupJob(value);if(!active(value)){if(value.status==='failed')setError(value.message);else void loadStatus();}void onRefresh();}}catch(failure){if(mounted.current)setError(questionnaireProblem(failure));}finally{if(mounted.current)setBusy('');}
  }
  async function generate(){
    const retry=unknown&&pending.current&&!job;
    const value=retry?pending.current!:{request_id:questionnaireRequestId(),source:copy(draft),include_unanswered:includeUnanswered};
    remember(value);setBusy('generate');setError('');setNotice('');setSuggestions(null);setApplied(false);setJob(null);
    const request=new AbortController();controller.current=request;
    try{const next=await api<Job>('/api/chat/persona-assistance/improve',{method:'POST',body:JSON.stringify({...value.source,request_id:value.request_id,include_unanswered:value.include_unanswered??true}),signal:request.signal});if(!mounted.current)return;remember({...value,job_id:next.id});setJob(next);setUnknown(false);if(!active(next))finish(next);}
    catch(failure){if(mounted.current){const code=(failure as {status?:number}).status;setUnknown(!code||code>=500);if(code&&code<500)remember(null);setError(`${questionnaireProblem(failure)} Your original answers are kept.`);}}
    finally{controller.current=null;if(mounted.current)setBusy('');}
  }
  async function stop(){
    if(!job||!active(job))return;setBusy('stop');setError('');
    try{const next=await api<Job>(`/api/chat/persona-assistance/jobs/${encodeURIComponent(job.id)}/cancel`,{method:'POST'});if(mounted.current){setJob(next);if(!active(next))finish(next);}}catch(failure){if(mounted.current)setError(questionnaireProblem(failure));}finally{if(mounted.current)setBusy('');}
  }
  function selectedDraft(value:PersonaDraft,source:'import'|'improve'){
    const selected=copy(source==='improve'?draft:value);
    if(source==='improve')for(const {id} of questions){
      if(value.answers[id]?.trim()&&!keeping(id))selected.answers[id]=value.answers[id];
    }
    return selected;
  }
  const proposed=imported??suggestions?.draft;
  const selection=proposed?selectedDraft(proposed,imported?importSource:'improve'):null;
  const excess=selection?Object.values(selection.answers).reduce((total,answer)=>total+Array.from(answer).length,0)-6000:0;
  const budgetHelp=excess>0&&<p className="notice" role="status">These choices exceed the questionnaire limit by {excess} characters. Choose shorter answers before applying.</p>;
  function apply(selected:PersonaDraft,source:'import'|'improve'){
    if(excess>0)return;
    onApply(selected,source);if(source==='import')setImportApplied(true);else setApplied(true);
    if(source==='improve')remember(null);
    setNotice(source==='import'?'Imported answers are now in the editor. Review or edit them, then save the persona when ready.':'AI suggestions are now in your draft. Review or edit them, then save the persona when ready.');
  }
  const importedCount=imported?questions.filter(question=>imported.answers[question.id]?.trim()).length:0;
  return <section className="persona-questionnaire-tools" aria-label="Persona answer tools">
    <div className="persona-questionnaire-actions"><button type="button" className="button" disabled={!online||locked||!questions.length} onClick={()=>file.current?.click()}><Upload size={14}/>Import answers JSON</button><input ref={file} type="file" accept=".json,application/json" hidden aria-label="Persona questionnaire JSON" onChange={event=>void importAnswers(event.target.files?.[0]??null)}/><button type="button" className="button" disabled={!online||locked||!questions.length} onClick={()=>void exportAnswers()}><ArrowDownToLine size={14}/>Export answers JSON</button><button type="button" className="button" disabled={!online||locked||!questions.length} onClick={()=>void preparePrompt()}>{busy==='prompt'?<LoaderCircle size={14} className="spin"/>:<Sparkles size={14}/>}Improve answers with AI</button></div>
    <p className="persona-questionnaire-help">Import fills this questionnaire for review. Answer languages are kept when you change the persona’s reply language.</p>
    {error&&<p className="notice error-text" role="alert">{error}</p>}{notice&&<p className="notice" role="status">{notice}</p>}
    {busy&&<p role="status"><LoaderCircle size={14} className="spin"/>{busy==='import'?'Reading the imported questionnaire…':busy==='export'?'Preparing questionnaire JSON…':busy==='prompt'?'Preparing your answer-improvement prompt…':busy==='stop'?'Stopping local generation…':'Checking local AI…'}</p>}
    {imported&&<section ref={review} tabIndex={-1} className="persona-questionnaire-review" aria-label="Imported questionnaire answers">
      <h3>{imported.name||'Imported persona'} · {importedCount} answered questions</h3><p>Persona language: {languageName(imported.language)}.</p>
      <ol>{questions.filter(({id})=>imported.answers[id]?.trim()).map(({id,text})=><li key={id}>
        <h4>{text}</h4><small>{languageName(imported.answer_languages[id]??imported.language)}</small>
        {importSource==='improve'&&<p><strong>Your current answer</strong> {draft.answers[id]||'Not answered'}</p>}
        <p>{imported.answers[id]}</p>{importSource==='improve'&&chooseAnswer(id,imported.answers[id],locked||importApplied)}
      </li>)}</ol>
      {budgetHelp}<button type="button" className="button primary" disabled={locked||importApplied||excess>0} onClick={()=>{if(selection)apply(selection,importSource);setImportApplied(true);}}>{importApplied?<Check size={14}/>:null}{importSource==='improve'?(importApplied?'Suggestions applied':'Use selected suggestions'):(importApplied?'Imported answers applied':'Use imported answers')}</button>
      <button type="button" className="text-button" disabled={locked} onClick={()=>{setImported(null);setImportApplied(false);}}>Close import preview</button>
    </section>}
    {flow&&<section className="persona-questionnaire-ai" aria-label="Improve persona answers"><h3>Choose how to improve your answers</h3><p>Suggestions use your existing preferences. Review changes before applying them to the questionnaire.</p><div className="persona-questionnaire-actions"><button type="button" className={`button ${method==='external'?'primary':''}`} aria-pressed={method==='external'} disabled={locked} onClick={()=>setMethod('external')}>Prompt for ChatGPT / Gemini</button><button type="button" className={`button ${method==='local'?'primary':''}`} aria-pressed={method==='local'} disabled={locked} onClick={()=>void chooseLocal()}>Local Gemma 3 4B Instruct</button></div>
      {method==='external'&&<div className="persona-questionnaire-external"><p>Copy this prompt into the LLM you choose. Paste its JSON response below to review the changes. Mymio does not send your answers to an external service.</p>{promptChanged&&<p className="notice" role="status">Your answers changed after this prompt was prepared. Update it to include the current draft.</p>}<label>Answer improvement prompt<textarea ref={promptField} aria-label="Answer improvement prompt" readOnly rows={9} value={prompt}/></label><div className="persona-questionnaire-actions"><button type="button" className="button primary" disabled={!prompt||promptChanged||locked} onClick={()=>void copyPrompt()}><Copy size={14}/>Copy AI prompt</button><button type="button" className="button" disabled={locked} onClick={()=>void preparePrompt(true)}>Update prompt from current answers</button></div><label>Paste the AI JSON response<textarea aria-label="AI questionnaire JSON response" rows={6} maxLength={65536} value={pastedJson} onChange={event=>setPastedJson(event.target.value)}/></label><button type="button" className="button" disabled={locked||!pastedJson.trim()} onClick={()=>void reviewPastedJson()}>Review AI JSON response</button></div>}
      {method==='local'&&<div className="persona-questionnaire-local"><p>Gemma 3 4B Instruct runs on this computer. Choosing this option checks availability; downloading and generation use the buttons below.</p>{status&&<><p><strong>{status.model_name}</strong> · {typeof status.size_bytes==='number'?`${Math.round(status.size_bytes/1024/1024)} MB`:'Size unavailable'} · {status.model_ready?'Downloaded':'Download needed'}</p>{status.message&&<p className="notice">{status.message}</p>}{!status.runtime_available&&<button type="button" className="button" disabled={locked||!runtimeInstallable} onClick={()=>void setup('/api/chat/runtime/install')}>Install local chat engine</button>}{!status.model_ready&&status.downloadable&&<button type="button" className="button" disabled={locked} onClick={()=>void setup(`/api/chat/models/${encodeURIComponent(status.model_id)}/download`)}>Download Gemma 3 4B Instruct</button>}<div className="persona-questionnaire-actions"><button type="button" className="button primary" disabled={locked||!status.model_ready||!status.runtime_available||status.busy||unknown} onClick={()=>void generate()}><Sparkles size={14}/>Generate improved answers locally</button><button type="button" className="text-button" disabled={locked} onClick={()=>void loadStatus()}>Check local model</button></div></>}{!status&&!busy&&<button type="button" className="button" onClick={()=>void loadStatus()}>Check local model</button>}
        {questions.some(q=>!draft.answers[q.id]?.trim())&&<label className="check-label"><input type="checkbox" checked={includeUnanswered} disabled={locked} onChange={event=>setIncludeUnanswered(event.target.checked)}/>Also suggest answers for blank questions</label>}
        {setupJob&&<div className="persona-questionnaire-job" role="status"><p>{setupJob.message}</p>{active(setupJob)&&<progress max={100} value={setupJob.progress??undefined} aria-label="Persona improvement model setup progress"/>}</div>}
        {job&&<div className="persona-questionnaire-job"><p role="status">{job.message}</p>{generating&&<><progress max={100} value={job.progress??undefined} aria-label="Persona answer generation progress"/><button type="button" className="button" disabled={busy==='stop'} onClick={()=>void stop()}>Stop answer generation</button></>}</div>}
        {unknown&&<div className="notice"><p>Mymio has not confirmed the generation request. Keep your original answers and check status before retrying.</p><button type="button" className="button" disabled={Boolean(busy)} onClick={()=>void recover()}>Check generation status</button><button type="button" className="button" disabled={Boolean(busy)} onClick={()=>void generate()}>Retry the same generation request</button></div>}
      </div>}
      {suggestions&&<section ref={review} tabIndex={-1} className="persona-questionnaire-review" aria-label="AI answer suggestions">
        <h3>Review the suggested answers</h3><p>{suggestions.message||'Choose the changes to use. Your other answers stay in the draft.'}</p>
        {changedAfterGeneration&&<p className="notice">You edited the questionnaire after generation started. Review your current answers before applying changes.</p>}
        <ol>{questions.map(question=>{
          const id=question.id,next=suggestions.draft.answers[id]??'',previous=draft.answers[id]??'';
          const inferred=suggestions.inferred_question_ids?.includes(id)||!previous.trim()&&Boolean(next.trim());
          return <li key={id}><h4>{question.text}</h4><small>{languageName(draft.answer_languages[id]??draft.language)}{inferred?' · Suggested from your other preferences':''}</small>
            <div className="persona-answer-comparison"><div><strong>Your current answer</strong><p>{previous||'Not answered'}</p></div><div><strong>AI suggestion</strong><p>{next||'No suggestion — add your own answer'}</p></div></div>
            {chooseAnswer(id,next,locked||applied)}
          </li>;
        })}</ol>
        {budgetHelp}<button type="button" className="button primary" disabled={locked||applied||excess>0} onClick={()=>{if(selection)apply(selection,'improve');}}>{applied?<Check size={14}/>:null}{applied?'AI suggestions applied':'Use AI suggestions'}</button>
        {Object.keys(languageReviews).length>0&&!applied&&<button type="button" className="button" disabled={locked} onClick={()=>void generate()}>Try again from my answers</button>}
        <button type="button" className="text-button" disabled={locked} onClick={()=>{setSuggestions(null);setApplied(false);setJob(null);setUnknown(false);remember(null);setNotice('AI suggestions discarded. Your answers are kept.');}}>Discard AI suggestions</button>
      </section>}
    </section>}
  </section>;
}

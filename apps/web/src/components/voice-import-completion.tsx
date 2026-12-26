'use client';

import {ArrowRight,ClipboardCheck,Headphones} from 'lucide-react';
import {useEffect,useRef,useState,type FormEvent} from 'react';
import Link from './app-link';
import {api,mediaUrl,type Profile,type Reference} from '@/lib/api';
import {ChatDialog} from './chat-dialog';
import {SavedCloneAudition} from './saved-clone-audition';
import {ImportCloneComparison} from './import-clone-comparison';
import {importActionLabel} from '@/lib/voice-import-review';
import {savedCandidateIds,type ImportNextAction,type VoiceImport} from '@/lib/voice-import';
import {completionAnchor,completionFallback,completionLanguage,importCompletionLink,importVoiceReadiness,readinessValue,type ImportedProfileCompletion,type VoiceReadinessScore} from '@/lib/voice-completion';
import './voice-import-completion.css';

function Score({score,name,stale=false}:{score:VoiceReadinessScore;name:string;stale?:boolean}){
  const value=stale?null:readinessValue(score);
  return <div className="voice-extraction-score"><strong>{stale?'Not current':value===null?'Not scored':`${value}/100`}</strong><span>Extraction readiness</span>{value!==null&&<meter min={0} max={100} value={value} aria-label={`Extraction readiness for ${name}`}/>}</div>;
}

function ScoreDetails({score}:{score:VoiceReadinessScore}){
  return <details data-advanced className="voice-extraction-evidence"><summary>How this score was calculated</summary><p>{score.passed_checks} of {score.total_checks} required checks passed · {score.failed_checks} failed · {score.unknown_checks} unknown. Missing checks do not count as passed.</p>{score.components.map(component=><div key={component.id}><strong>{component.label}: {component.passed_checks}/{component.total_checks}</strong><ul>{component.checks.map(check=><li key={check.id}><span>{check.label}</span><span className={`check-${check.status}`}>{check.status==='passed'?'Passed':check.status==='failed'?'Needs attention':'Not known'}</span></li>)}</ul></div>)}<p>{score.qualification}</p></details>;
}

export function VoiceImportCompletion({record,dirty,busy,onAction}:{record:VoiceImport;dirty:boolean;busy:boolean;onAction:(action:ImportNextAction)=>void}){
  const summary=record.assessment?.completion??completionFallback(record),voices=importVoiceReadiness(record);
  const testable=new Set(record.assessment?.ready_to_test_ids??[]),saved=savedCandidateIds(record);
  return <section className="voice-extraction-results" aria-label="Voice completion and scores"><header><ClipboardCheck size={23}/><div><h2>Voice completion</h2><p>{dirty?'Your draft changed. Save your review to refresh completion labels and scores.':summary.summary}</p></div></header><p className="voice-extraction-qualification">Each score describes the recommended reference for that speaker and language. It measures extraction checks, not clone similarity. Listen to the reference and a new speech test before using a voice live.</p>{!voices.length?<p role="status">{summary.label}</p>:<ul className="voice-extraction-voices">{voices.map(voice=>{
    const name=`${voice.name} · ${completionLanguage(voice.language_id)}`,value=readinessValue(voice.readiness_score);
    const blocker=voice.blockers.find(issue=>issue.blocking_for_auto)??voice.blockers[0];
    const action={...voice.next_action,candidate_id:voice.next_action.candidate_id??voice.recommended_candidate_id,persona_id:voice.persona_id};
    const takes=record.candidates.filter(item=>voice.candidate_ids.includes(item.id)&&testable.has(item.id))
      .sort((a,b)=>Number(b.id===voice.recommended_candidate_id)-Number(a.id===voice.recommended_candidate_id)||(b.rank??0)-(a.rank??0));
    return <li key={JSON.stringify([voice.persona_id,voice.language_id])} id={completionAnchor(voice.persona_id,voice.language_id)} tabIndex={-1} aria-label={`Completion for ${name}`}><div className="voice-extraction-title"><div><h3>{voice.name}</h3><span>{completionLanguage(voice.language_id)}</span><p className={`voice-extraction-status status-${dirty?'needs_attention':voice.completion.status}`}>{dirty?'Needs recheck':voice.completion.label}</p></div><Score score={voice.readiness_score} name={name} stale={dirty}/></div><p>{dirty?'Save your edited samples before relying on the previous checks.':voice.completion.summary}</p>{!dirty&&value===null&&voice.readiness_score.not_scored_reason&&<p className="voice-extraction-note">{voice.readiness_score.not_scored_reason}</p>}{!dirty&&blocker&&<p className="voice-extraction-blocker"><strong>Check next:</strong> {blocker.message}</p>}{voice.profile_ids.length?<div className="voice-extraction-actions">{voice.profile_ids.map((id,index)=><Link className="button small" key={id} href={`/sandbox/?voice=${encodeURIComponent(id)}`}><Headphones size={14}/>Test saved voice{voice.profile_ids.length>1?` ${index+1}`:''}</Link>)}<Link className="text-button" href={`/voices/?voice=${encodeURIComponent(voice.profile_ids[0])}`}>{voice.completion.status==='completed_pending_review'?'Review saved voice':'Open in My Voices'}<ArrowRight size={13}/></Link></div>:!dirty&&<div className="voice-extraction-next"><p><strong>Next step:</strong> {voice.next_action.message}</p>{!['wait','open_saved_voices'].includes(action.code)&&<button type="button" className="button small" disabled={busy} onClick={()=>onAction(action)}>{importActionLabel(action.code)}<ArrowRight size={13}/></button>}</div>}{!dirty&&takes.length>=2&&
      <ImportCloneComparison key={`${record.id}:${record.revision}:${takes[0].id}:${takes[1].id}`} importId={record.id} language={voice.language_id} first={takes[0]} second={takes[1]} disabled={busy} saved={saved}
        onReview={id=>onAction({code:'compare_audio',message:'Listen and check this reference.',candidate_id:id,persona_id:voice.persona_id})}/>}
      {!dirty&&<ScoreDetails score={voice.readiness_score}/>}</li>;
  })}</ul>}</section>;
}

export function ImportedVoiceCompletion({value,profile,reference,online,onSaved}:{value:ImportedProfileCompletion;profile:Profile;reference:Reference|undefined;online:boolean;onSaved:()=>void}){
  const [current,setCurrent]=useState(value),[open,setOpen]=useState(false);
  useEffect(()=>{setCurrent(value);},[value]);
  const score=readinessValue(current.readiness_score);
  const updated=(result:Profile)=>{if(result.import_completion)setCurrent(result.import_completion);onSaved();};
  return <>
    <aside className={`voice-extraction-compact status-${current.completion.status}`} aria-label="Imported voice completion">
      <strong>{current.completion.label}</strong>
      <span>{completionLanguage(current.language_id)} · {score===null?'Not scored':`Extraction readiness: ${score}/100`}</span>
      <details className="extraction-explanation"><summary>What this means</summary><p>{current.completion.summary}</p></details>
      <span>{current.clone_review?.auditioned?'Clone auditioned':'Clone audition pending'}</span>
      <div className="voice-extraction-actions">
        <button type="button" className="button small" disabled={!online||!reference||!current.review_token} onClick={()=>setOpen(true)}>
          {current.review?.valid&&current.review.reviewed?'Review listening approval':'Review this voice'}
        </button>
        {current.source_available===false?<span>The import workspace was removed. The saved reference is available here.</span>:
          <Link href={importCompletionLink(current)}>Review source and checks<ArrowRight size={13}/></Link>}
      </div>
    </aside>
    {open&&reference&&<SavedVoiceReviewDialog profile={profile} reference={reference} value={current} online={online} onUpdated={updated} onClose={()=>setOpen(false)}/>}
  </>;
}

function SavedVoiceReviewDialog({profile,reference,value,online,onUpdated,onClose}:{profile:Profile;reference:Reference;value:ImportedProfileCompletion;online:boolean;onUpdated:(profile:Profile)=>void;onClose:()=>void}){
  const reviewKey=JSON.stringify([profile.id,value.review_token,value.review_revision,reference.id,reference.transcript,value.language_id]);
  const [checks,setChecks]=useState({binding:reviewKey,reference:false,words:false,language:false});
  const currentChecks=checks.binding===reviewKey?checks:{binding:reviewKey,reference:false,words:false,language:false};
  const referenceChecked=currentChecks.reference,wordsChecked=currentChecks.words,languageChecked=currentChecks.language;
  const checked=(field:'reference'|'words'|'language',value:boolean)=>setChecks(previous=>({...previous.binding===reviewKey?previous:{binding:reviewKey,reference:false,words:false,language:false},[field]:value}));
  const setReferenceChecked=(value:boolean)=>checked('reference',value),setWordsChecked=(value:boolean)=>checked('words',value),setLanguageChecked=(value:boolean)=>checked('language',value);
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[unconfirmed,setUnconfirmed]=useState(false);
  const [clone,setClone]=useState<{binding:string;id:string|null}|null>(null);
  const clonePreviewId=clone?.binding===reviewKey?clone.id:null;
  const mounted=useRef(false),operation=useRef<AbortController|null>(null);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;operation.current?.abort();};},[]);
  const eligible=online&&!busy&&!unconfirmed&&Boolean(value.review_token)&&Number.isInteger(value.review_revision);
  async function submit(event:FormEvent|undefined,reviewed=true){
    event?.preventDefault();if(!eligible||reviewed&&(!referenceChecked||!wordsChecked||!languageChecked))return;
    const controller=new AbortController();operation.current=controller;setBusy(true);setError('');let expired=false;
    const timer=setTimeout(()=>{expired=true;controller.abort();},15000);
    try{
      const result=await api<Profile>(`/api/voice-import/imports/${encodeURIComponent(value.import_id)}/voice-review`,{method:'POST',signal:controller.signal,body:JSON.stringify({revision:value.review_revision,profile_id:profile.id,review_token:value.review_token,reviewed,listened_reference:reviewed&&referenceChecked,checked_transcript:reviewed&&wordsChecked,checked_language:reviewed&&languageChecked,clone_preview_id:reviewed?clonePreviewId:null})});
      if(!mounted.current)return;
      if(!result.import_completion)throw new Error('Heart did not return the updated review. Check the saved voice before trying again.');
      onUpdated(result);onClose();
    }catch(failure){if(mounted.current){const status=(failure as {status?:number}).status;setUnconfirmed(expired||controller.signal.aborted||failure instanceof TypeError||failure instanceof SyntaxError||failure instanceof Error&&failure.message.includes('unreachable')||status===409||Boolean(status&&status>=500));setError(expired?'The listening check was not confirmed in time. Refresh this saved voice before trying again.':failure instanceof Error?failure.message:'The listening check could not be saved.');}}
    finally{clearTimeout(timer);operation.current=null;if(mounted.current)setBusy(false);}
  }
  async function refresh(){
    if(!online||busy)return;const controller=new AbortController();operation.current=controller;setBusy(true);setError('');const timer=setTimeout(()=>controller.abort(),15000);
    try{const profiles=await api<Profile[]>('/api/profiles',{signal:controller.signal});if(!mounted.current)return;const saved=profiles.find(row=>row.id===profile.id);if(!saved?.import_completion)throw new Error('This voice or its source review is unavailable. Close this dialog and check My Voices.');onUpdated(saved);if(saved.import_completion.review?.valid&&saved.import_completion.review.reviewed){onClose();return;}setReferenceChecked(false);setWordsChecked(false);setLanguageChecked(false);setUnconfirmed(false);setError('The current voice is not approved. Listen to the current recording and check its words and language before confirming.');}
    catch(failure){if(mounted.current)setError(controller.signal.aborted?'The saved voice could not be checked in time. Keep this dialog and try Refresh again.':failure instanceof Error?failure.message:'The saved voice could not be checked.');}
    finally{clearTimeout(timer);operation.current=null;if(mounted.current)setBusy(false);}
  }
  return <ChatDialog id={`voice-listening-review-${profile.id}`} title={`Review ${profile.name}`} eyebrow="MY VOICES"
    description="Check the reference first. Audition a fresh sentence to hear how the clone will sound." onClose={()=>{if(!busy)onClose();}}>
    <form onSubmit={event=>void submit(event)} className="voice-listening-review">
      <label>Reference recording<audio controls preload="none" src={mediaUrl(reference.url)} aria-label={`Review reference for ${profile.name}`}/></label>
      <div className="voice-listening-transcript">
        <strong>Exact transcript</strong><blockquote>{reference.transcript}</blockquote><span>Language: {completionLanguage(value.language_id)}</span>
      </div>
      <fieldset disabled={!online||busy||unconfirmed}>
        <label><input type="checkbox" checked={referenceChecked} onChange={event=>setReferenceChecked(event.target.checked)}/>I listened to the reference and heard the intended speaker.</label>
        <label><input type="checkbox" checked={wordsChecked} onChange={event=>setWordsChecked(event.target.checked)}/>The transcript matches the words spoken in the reference.</label>
        <label><input type="checkbox" checked={languageChecked} onChange={event=>setLanguageChecked(event.target.checked)}/>The selected language matches this reference.</label>
      </fieldset>
      {value.review_token&&<SavedCloneAudition key={reviewKey} importId={value.import_id} profileId={profile.id}
        reviewToken={value.review_token} language={value.language_id} disabled={!eligible} onConfirmed={id=>setClone({binding:reviewKey,id})}/>}
      {error&&<p role="alert">{error}</p>}
      {unconfirmed&&<div className="voice-listening-unconfirmed" role="status">
        <p>Refresh to check which decisions were saved.</p>
        <button type="button" className="button small" disabled={!online||busy} onClick={()=>void refresh()}>Refresh saved voice review</button>
      </div>}
      <div className="voice-extraction-actions">
        <button type="submit" className="button primary" disabled={!eligible||!referenceChecked||!wordsChecked||!languageChecked}>
          {busy?'Saving review…':clonePreviewId?'Save reference and audition':'Confirm reference'}
        </button>
        <button type="button" className="button" disabled={busy} onClick={onClose}>Close</button>
        {value.review?.valid&&value.review.reviewed&&<button type="button" className="text-button" disabled={!eligible} onClick={()=>void submit(undefined,false)}>Withdraw listening approval</button>}
      </div>
    </form>
  </ChatDialog>;
}

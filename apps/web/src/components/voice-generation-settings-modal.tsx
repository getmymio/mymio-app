'use client';

import {useEffect,useRef,useState,type FormEvent} from 'react';
import {Check,LoaderCircle,RotateCcw,Save} from 'lucide-react';
import {API,api,type GenerationOptions,type SpeechTraits} from '@/lib/api';
import {application,appUrl} from '@/lib/application';
import {updateGeneration} from '@/lib/experimental-generation';
import {FISH_DRAMA3_CHECKPOINT,speechRuntimeAvailable} from '@/lib/voice-checkpoint';
import {ChatDialog} from './chat-dialog';
import {useHeart} from './heart-context';
import {NATIVE_GENERATION_DEFAULTS,VoiceGenerationControls,VoiceRenderingQuality,validGeneration} from './voice-generation-controls';
import {VoiceStepComparison} from './voice-step-comparison';
import {normalizeSpeechTraits,speechTraitsError,validSpeechTraitsShape,VoiceSpeechTraits} from './voice-speech-traits';
import './voice-generation-settings-modal.css';

export type VoiceGenerationSettings={profile_id:string;name:string}&VoiceGenerationSettingsProposal;
export type VoiceGenerationSettingsProposal={generation:GenerationOptions|null;speed:number;speech_traits?:SpeechTraits|null};
type DraftRecord={settings:VoiceGenerationSettingsProposal;base:VoiceGenerationSettingsProposal;unconfirmed:boolean};
const allowed=(value:unknown):value is VoiceGenerationSettingsProposal=>Boolean(value&&typeof value==='object'&&Number.isFinite((value as VoiceGenerationSettingsProposal).speed)&&(value as VoiceGenerationSettingsProposal).speed>=.5&&(value as VoiceGenerationSettingsProposal).speed<=2&&((value as VoiceGenerationSettingsProposal).generation===null||validGeneration((value as VoiceGenerationSettingsProposal).generation))&&validSpeechTraitsShape((value as VoiceGenerationSettingsProposal).speech_traits));
const choices=(value:VoiceGenerationSettingsProposal)=>{
  const speechTraits=normalizeSpeechTraits(value.speech_traits);
  return {generation:value.generation,speed:value.speed,...(speechTraits?{speech_traits:speechTraits}:{})};
};
const stable=(value:unknown):unknown=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).filter(([,item])=>item!==undefined).sort(([left],[right])=>left.localeCompare(right)).map(([key,item])=>[key,stable(item)])):value;
const same=(left:VoiceGenerationSettingsProposal,right:VoiceGenerationSettingsProposal)=>JSON.stringify(stable(choices(left)))===JSON.stringify(stable(choices(right)));
const problem=(failure:unknown)=>{
  if((failure as {status?:number})?.status===404&&failure instanceof Error&&(/^(not found|mymio could not complete this request \(404\)\. please try again\.)$/i.test(failure.message.trim())))return 'The running Mymio backend has not loaded the new voice settings yet. Choose Quit MyMio Core in the tray, reopen Yap!, then retry. Your saved voices and recordings are kept.';
  return failure instanceof Error?failure.message:'These voice settings could not be confirmed. Your draft is kept.';
};

/** Edits are local until Save settings. Only the comparison action renders audio. */
export function VoiceGenerationSettingsModal({voiceId,initialProposal,onSaved,onClose,online=true}:{voiceId:string;initialProposal?:Omit<VoiceGenerationSettingsProposal,'speed'>&{speed?:number};onSaved?:(settings:VoiceGenerationSettings)=>void;onClose:()=>void;online?:boolean}){
  const {profiles,references,health,checkpoints}=useHeart();
  const profile=profiles.find(item=>item.id===voiceId);
  const usesFish=profile?.checkpoint_id===FISH_DRAMA3_CHECKPOINT;
  const engineAvailable=speechRuntimeAvailable(health,checkpoints,profile?.checkpoint_id);
  const [saved,setSaved]=useState<VoiceGenerationSettings|null>(null),[generation,setGeneration]=useState<GenerationOptions|null>(null),[speed,setSpeed]=useState(1);
  const [speechTraits,setSpeechTraits]=useState<SpeechTraits|null|undefined>(undefined);
  const [busy,setBusy]=useState<'load'|'save'|'check'|''>('load'),[error,setError]=useState(''),[notice,setNotice]=useState(''),[uncertain,setUncertain]=useState(false),[storageWarning,setStorageWarning]=useState('');
  const [ready,setReady]=useState(false),[discarding,setDiscarding]=useState(false);
  const [profileDraftBlocked,setProfileDraftBlocked]=useState(false);
  const mounted=useRef(false),request=useRef<AbortController|null>(null),body=useRef<HTMLFormElement>(null),proposal=useRef(initialProposal),restore=useRef<DraftRecord|null>(null),lastSubmitted=useRef<VoiceGenerationSettingsProposal|null>(null),focusFrame=useRef(0);
  const draftKey=`mymio:voice-generation-settings:v1:${API}:${voiceId}`;
  const current={generation,speed,speech_traits:speechTraits};
  const valid=allowed(current),dirty=Boolean(saved&&valid&&!same(saved,current)),traitError=speechTraitsError(speechTraits);
  const fishFixedDuration=usesFish&&generation?.duration!=null;

  function restoreValues(settings:VoiceGenerationSettingsProposal,defaultTraits?:SpeechTraits|null){
    setGeneration(settings.generation);setSpeed(settings.speed);
    setSpeechTraits(settings.speech_traits===undefined?defaultTraits:settings.speech_traits);
  }

  function remember(record:DraftRecord|null){
    try{if(record)sessionStorage.setItem(draftKey,JSON.stringify(record));else sessionStorage.removeItem(draftKey);setStorageWarning('');}
    catch{setStorageWarning('This browser cannot keep the settings draft. Keep this dialog open until you save or cancel your edits.');}
  }
  function hasProfileDraft(){
    try{
      const raw=sessionStorage.getItem(`mymio:voice-profile-draft:v1:${API}`);
      if(!raw||raw.length>120000)return false;
      const value=JSON.parse(raw);
      return value?.editingId===voiceId||value?.profileReceipt?.target===voiceId;
    }catch{return false;}
  }
  function close(){
    if(busy==='save'||busy==='check'){setNotice('Wait for this settings request to finish before closing the dialog.');return;}
    if(dirty||uncertain){setDiscarding(true);return;}
    onClose();
  }
  function edit(change:()=>void){change();setError('');setNotice('');setDiscarding(false);}
  function revealFocus(){
    cancelAnimationFrame(focusFrame.current);
    focusFrame.current=requestAnimationFrame(()=>{
      const dialog=body.current?.closest('dialog'),header=dialog?.querySelector('header'),active=document.activeElement;
      if(!dialog||!header||!(active instanceof HTMLElement)||!dialog.contains(active)||header.contains(active))return;
      const field=active.getBoundingClientRect(),top=Math.max(dialog.getBoundingClientRect().top,header.getBoundingClientRect().bottom)+8;
      if(field.top<top)dialog.scrollTop+=field.top-top;
    });
  }
  async function load(checking=false){
    const blocked=hasProfileDraft();setProfileDraftBlocked(blocked);
    if(blocked){setBusy('');return;}
    if(!online){setBusy('');setError('Start Mymio Heart to read this voice’s saved settings. No settings were changed.');return;}
    request.current?.abort();const controller=new AbortController();request.current=controller;
    setBusy(checking?'check':'load');setError('');let expired=false;
    const timer=setTimeout(()=>{expired=true;controller.abort();},12000);
    try{
      const value=await api<VoiceGenerationSettings>(`/api/profiles/${encodeURIComponent(voiceId)}/generation`,{signal:controller.signal});
      if(!mounted.current||controller.signal.aborted)return;
      if(value.profile_id!==voiceId||typeof value.name!=='string'||!allowed(value))throw new Error('Heart returned incomplete voice settings. Reload the saved settings before changing this voice.');
      setSaved(value);setReady(true);setDiscarding(false);
      if(checking){
        const pending=lastSubmitted.current??current;
        if(same(value,pending)){
          restoreValues(value);setUncertain(false);lastSubmitted.current=null;remember(null);
          setNotice('Heart confirms these settings are saved for this voice.');onSaved?.(value);
        }else{
          setUncertain(false);lastSubmitted.current=null;
          setNotice('Saved settings checked. Your pending edits are kept below. Compare them with the saved settings, then choose Save when ready.');
        }
      }else{
        const restored=proposal.current?null:restore.current;
        const candidate=proposal.current?{...proposal.current,speed:proposal.current.speed??value.speed,
          generation:usesFish?value.generation:proposal.current.generation}:null;
        const next=candidate&&allowed(candidate)?candidate:restored?.settings??value;
        restoreValues(next,value.speech_traits);setUncertain(Boolean(restored?.unconfirmed));
        if(restored?.unconfirmed){
          if(same(value,restored.settings)){setUncertain(false);lastSubmitted.current=null;remember(null);setNotice('Heart confirms your earlier settings save completed.');}
          else{lastSubmitted.current=restored.settings;setNotice('Your pending settings draft was restored. Check saved settings before retrying the unconfirmed save.');}
        }else if(proposal.current)setNotice('The proposed controls are an untested draft. Review them below; your saved voice changes only when you choose Save settings.');
        else if(restored)setNotice('Your unfinished settings draft was restored. Review it before saving.');
      }
    }catch(failure){if(mounted.current&&!(!expired&&controller.signal.aborted))setError(expired?'Heart did not respond in time. Your draft is kept; retry reading the saved settings.':problem(failure));}
    finally{clearTimeout(timer);if(request.current===controller)request.current=null;if(mounted.current)setBusy('');}
  }
  useEffect(()=>{
    mounted.current=true;
    try{const raw=sessionStorage.getItem(draftKey);if(raw&&raw.length<=80000){const value=JSON.parse(raw);if(allowed(value.settings)&&allowed(value.base)&&typeof value.unconfirmed==='boolean')restore.current=value;}}
    catch{setStorageWarning('The earlier voice settings draft could not be restored. Saved voices and recordings are kept.');}
    void load();
    return()=>{mounted.current=false;request.current?.abort();cancelAnimationFrame(focusFrame.current);};
  },[voiceId]);
  useEffect(()=>{
    if(!ready||!saved||!valid)return;
    remember(dirty||uncertain||busy==='save'?{settings:current,base:choices(saved),unconfirmed:uncertain||busy==='save'}:null);
  },[ready,saved,generation,speed,speechTraits,dirty,uncertain,busy,valid]);
  useEffect(()=>{
    if(!ready)return;
    const dialog=body.current?.closest('dialog'),header=dialog?.querySelector('header');
    if(!dialog||!header)return;
    const sync=()=>{dialog.style.scrollPaddingTop=`${header.getBoundingClientRect().height+12}px`;};
    const observer=new ResizeObserver(sync);observer.observe(header);sync();return()=>observer.disconnect();
  },[ready]);
  async function save(event:FormEvent){
    event.preventDefault();if(!saved||busy||!online||!valid||!dirty||uncertain||traitError||fishFixedDuration)return;
    if(hasProfileDraft()){setProfileDraftBlocked(true);setNotice('Your pending voice settings are kept. Finish or cancel the separate profile draft before saving these controls.');return;}
    const sendsTraits=Boolean(saved.speech_traits||speechTraits);
    const submitted={...choices(current),...(sendsTraits?{speech_traits:normalizeSpeechTraits(speechTraits)??null}:{})};
    const expected={...choices(saved),...(sendsTraits?{speech_traits:normalizeSpeechTraits(saved.speech_traits)??null}:{})};
    const controller=new AbortController();request.current=controller;lastSubmitted.current=submitted;
    remember({settings:submitted,base:choices(saved),unconfirmed:true});setBusy('save');setError('');setNotice('');let expired=false;
    const timer=setTimeout(()=>{expired=true;controller.abort();},12000);
    try{
      const value=await api<VoiceGenerationSettings>(`/api/profiles/${encodeURIComponent(voiceId)}/generation`,{method:'PATCH',signal:controller.signal,body:JSON.stringify({...submitted,expected_settings:expected})});
      if(!mounted.current||controller.signal.aborted)return;
      if(value.profile_id!==voiceId||!allowed(value))throw new Error('Heart returned incomplete saved settings. Check saved settings before retrying.');
      if(sendsTraits&&!same(value,submitted))throw new Error('Heart did not confirm the pronunciation and delivery settings. Check saved settings before retrying.');
      setSaved(value);restoreValues(value);setUncertain(false);lastSubmitted.current=null;remember(null);setDiscarding(false);
      setNotice(`Settings saved for ${value.name}. They apply to future generations that use this voice’s defaults.`);onSaved?.(value);
    }catch(failure){
      if(mounted.current){
        const status=(failure as {status?:number})?.status;
        const unconfirmed=expired||controller.signal.aborted||status===409||!status||status>=500;
        setUncertain(unconfirmed);
        setError(status===409?'This voice’s saved settings changed in another window. Your edits are kept. Check saved settings before deciding to save again.':unconfirmed?'Heart did not confirm the settings save. Your edits are kept. Check saved settings before retrying.':problem(failure));
      }
    }finally{clearTimeout(timer);if(request.current===controller)request.current=null;if(mounted.current)setBusy('');}
  }
  const blocking=Boolean(busy)||!online||uncertain||profileDraftBlocked;
  return <ChatDialog id="voice-generation-settings" title={saved?`Voice settings · ${saved.name}`:'Voice generation settings'} eyebrow="MY VOICES" description="Choose how this voice sounds and how much processing it uses. Compare privately before saving." closeLabel="Close voice settings" onClose={close}>
    <form ref={body} className="voice-generation-settings-body" aria-label="Saved voice generation settings" aria-busy={Boolean(busy)} onSubmit={event=>void save(event)} onFocusCapture={revealFocus}>
      {error&&<p className="notice error-text" role="alert">{error}</p>}{notice&&<p className="notice" role="status">{notice}</p>}{storageWarning&&<p className="notice" role="status">{storageWarning}</p>}
      {profileDraftBlocked&&<div className="notice voice-generation-settings-profile-draft" role="status">
        <p>A separate profile draft for this voice is still open. Finish saving or cancel that profile edit before changing generation defaults, so a later profile save cannot restore older settings.</p>
        <a href={appUrl(application==='studio'?'studio':'live',`/voices/?voice=${encodeURIComponent(voiceId)}&section=create#create-voice-profile`)}>Finish or cancel the profile edit in My Voices</a>
        <button type="button" className="button small" disabled={Boolean(busy)} onClick={()=>void load()}>Check profile draft again</button>
      </div>}
      {busy&&<p className="voice-generation-settings-progress" role="status"><LoaderCircle size={15} className="spin"/>{busy==='save'?'Saving this voice’s settings…':busy==='check'?'Checking the settings saved in Heart…':'Reading this voice’s saved settings…'}</p>}
      {!ready&&!busy&&!profileDraftBlocked&&<button type="button" className="button" disabled={!online} onClick={()=>void load()}>Retry loading voice settings</button>}
      {ready&&saved&&<>
        {proposal.current&&<p className="voice-generation-settings-proposal">Proposed settings need a listening comparison. Save only when you want future generations of <strong>{saved.name}</strong> to use these controls.</p>}
        <fieldset className="voice-generation-settings-controls" disabled={blocking}>
          {usesFish?<>
            <p className="muted">Fish Audio Drama 3 handles expressive delivery and uses the speaking pace below.</p>
            {fishFixedDuration&&<div className="notice"><p>Switch to natural speech length to use this voice with Fish Audio Drama 3.</p><button type="button" className="button small" onClick={()=>edit(()=>setGeneration(value=>value?{...value,duration:null}:value))}>Use natural speech length</button></div>}
            <details><summary>Repeatability</summary><label>Seed<input aria-label="Fish Audio seed" type="number" min={-1} max={4294967295} step={1} value={generation?.seed??-1} onChange={event=>edit(()=>setGeneration({...generation??NATIVE_GENERATION_DEFAULTS,seed:Number(event.target.value)}))}/><small>Use −1 for a different take each time. Use a fixed number to compare settings.</small></label></details>
            <label className="check-label"><input type="checkbox" checked={generation?.normalize_text??false} onChange={event=>edit(()=>setGeneration({...generation??NATIVE_GENERATION_DEFAULTS,normalize_text:event.target.checked}))}/>Write out whole numbers in the speech language</label>
          </>:<div className="voice-generation-quality">
            <VoiceRenderingQuality steps={(generation??NATIVE_GENERATION_DEFAULTS).num_step} describedBy="voice-rendering-quality-help"
              onChange={num_step=>edit(()=>setGeneration(updateGeneration(generation??NATIVE_GENERATION_DEFAULTS,{num_step})))}/>
            <p id="voice-rendering-quality-help">Fast uses fewer processing steps and can change the delivery. Standard uses 32 steps. Both use the same model, so peak memory needs are similar.</p>
          </div>}
          {profile&&!usesFish&&<VoiceStepComparison key={profile.id} profile={profile} language={generation?.language_id??profile.samples?.find(s=>s.reference_id===profile.reference_id)?.language_id??references.find(r=>r.id===profile.reference_id)?.language_id}
            generation={generation} speed={speed} traits={speechTraits} disabled={blocking||!valid||Boolean(traitError)||!engineAvailable} onChoose={value=>edit(()=>setGeneration(value))}/>}
          <label>Speaking pace<input aria-label="Voice speaking speed" type="number" min={.5} max={2} step={.01} required value={speed} onChange={event=>edit(()=>setSpeed(Number(event.target.value)))}/><small>Controls how quickly the words are spoken. 1× is normal.{!usesFish&&' A fixed output duration overrides this setting.'}</small></label>
          <VoiceSpeechTraits value={speechTraits} onChange={value=>edit(()=>setSpeechTraits(value))}
            profile={profile} recordings={references} language={generation?.language_id??saved.generation?.language_id}
            generation={generation} speed={speed} blocked={blocking} canRender={Boolean(valid&&engineAvailable)}/>
          {!usesFish&&<VoiceGenerationControls value={generation} onChange={value=>edit(()=>setGeneration(value))} disabled={blocking} allOptions qualityOutside/>}
        </fieldset>
        {!valid&&<p className="notice error-text" role="alert">Check the generation controls and keep speaking speed between 0.5× and 2× before saving.</p>}
        <details className="voice-generation-settings-saved"><summary>Currently saved settings</summary><p>{saved.name} · {saved.speed}× speed · {usesFish?'Fish Audio Drama 3':saved.generation?`${saved.generation.num_step} generation steps`:'OmniVoice engine defaults'}</p><pre>{JSON.stringify(choices(saved),null,2)}</pre></details>
        {uncertain&&<p className="notice" role="status">The earlier save is unconfirmed or another window changed these settings. Check saved settings before retrying. Your pending values stay here.</p>}
        {discarding&&<div className="voice-generation-settings-exit" role="status"><p>{uncertain?'The last save may still have completed.':'Your edits have not been saved.'} Keep this draft for later, or discard the pending edit. Saved voice settings and recordings stay in place.</p><div><button type="button" className="button" onClick={onClose}>Close and keep draft</button><button type="button" className="button" onClick={()=>{remember(null);onClose();}}>Discard draft and close</button><button type="button" className="text-button" onClick={()=>setDiscarding(false)}>Keep editing</button></div></div>}
        <footer className="voice-generation-settings-actions"><button type="submit" className="button primary" disabled={blocking||!dirty||!valid||Boolean(traitError)||fishFixedDuration}>{busy==='save'?<LoaderCircle size={15} className="spin"/>:dirty?<Save size={15}/>:<Check size={15}/>}Save settings</button><button type="button" className="button" disabled={Boolean(busy)} onClick={close}>{dirty||uncertain?'Cancel':'Done'}</button><button type="button" className="text-button" disabled={blocking} onClick={()=>edit(()=>{setGeneration(null);setSpeed(1);setSpeechTraits(null);})}><RotateCcw size={14}/>Restore defaults in draft</button>{uncertain&&<button type="button" className="button" disabled={Boolean(busy)||!online} onClick={()=>void load(true)}>Check saved settings</button>}</footer>
        <p className="voice-generation-settings-scope">These settings apply to new audio generated with this voice.</p>
      </>}
    </form>
  </ChatDialog>;
}

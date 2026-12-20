'use client';

import {useEffect,useRef,useState} from 'react';
import Link from './app-link';
import {useHeart} from './heart-context';
import {api,mediaUrl,type Synthesis} from '@/lib/api';
import {reviewApi,type ReviewPreview,type ReviewSession} from '@/lib/audio-generation-review';
import {auditionRequest,currentReviewProposal,keepReviewAudition,readReviewAudition,type ReviewAudition} from '@/lib/review-audition';
import {speechRuntimeAvailable} from '@/lib/voice-checkpoint';

export default function ReviewVoiceAudition(){
  const {health,checkpoints,profiles,refreshing,resourceError}=useHeart();
  const [trial,setTrial]=useState<ReviewAudition|null>(null),[ready,setReady]=useState(false);
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const request=useRef<AbortController|null>(null);
  useEffect(()=>{
    try{setTrial(readReviewAudition());}catch{setError('This browser could not open the saved test. Prepare it again from the audio review.');}
    setReady(true);return()=>request.current?.abort();
  },[]);
  const voice=profiles.find(p=>p.id===trial?.profileId);
  const checkpointId=trial?.checkpointId??trial?.delivery?.checkpointId??voice?.checkpoint_id;
  const modelMatches=Boolean(voice&&voice.checkpoint_id===checkpointId);
  const modelReady=Boolean(voice&&speechRuntimeAvailable(health,checkpoints,voice.checkpoint_id));
  async function render(){
    if(!trial||!voice||!modelMatches||!modelReady||request.current)return;
    const controller=new AbortController();request.current=controller;setBusy(true);setError('');setNotice('');
    try{
      const review=await reviewApi<ReviewSession>(`/api/audio-review/sessions/${trial.reviewId}`,{signal:controller.signal});
      if(!currentReviewProposal({...trial,checkpointId},review))throw new Error('The review or proposed settings changed. Return to audio review and prepare the current proposal.');
      const body=auditionRequest(trial,voice);
      const output=await api<Synthesis>('/api/synthesize?cancel_on_disconnect=true',{method:'POST',body:JSON.stringify(body),signal:controller.signal});
      if(controller.signal.aborted)return;
      if(!/^\/api\/audio\/[a-zA-Z0-9_-]+\.wav$/.test(output.audio_url)||!output.id||!(output.duration>0))throw new Error('The engine returned an incomplete recording. Try generating the reading again.');
      const result:ReviewPreview={id:output.id,audio_url:output.audio_url,duration:output.duration,text:trial.text,profile_id:voice.id,
        language:trial.language,checkpoint_id:body.checkpoint_id,generation:body.generation,speed:body.speed,settings_known:true,review_id:trial.reviewId,review_revision:trial.revision};
      setTrial({...trial,result});
      try{keepReviewAudition(trial,result);setNotice('Reading ready. Return to audio review to compare it with the original.');}
      catch{setError('Your reading is ready to play here. Browser storage could not keep it for the review.');}
    }catch(failure){if(!controller.signal.aborted)setError(failure instanceof Error?failure.message:'The private reading could not finish. You can retry here.');}
    finally{if(request.current===controller){request.current=null;if(!controller.signal.aborted)setBusy(false);}}
  }
  return <section className="panel" aria-labelledby="review-audition-heading">
    <div className="panel-header"><h2 id="review-audition-heading">Test the proposed voice settings</h2></div>
    <div className="panel-content live-form-fields">
      {!ready?<p role="status">Opening your private test…</p>:!trial?<p>Open a proposal in My Voices and choose a private test to bring its voice and script here.</p>:<>
        <p>Hear the reviewed words with the proposed settings. Your usual sandbox draft stays available.</p>
        <p><strong>{voice?.name??'Saved voice'}</strong>{trial.language&&<> · {trial.language.toUpperCase()}</>}</p>
        <blockquote>{trial.text}</blockquote>
        <p>{trial.delivery?'Uses the original phrase boundaries, style recordings and pauses.':'Uses the selected voice’s Everyday recording. The original phrase delivery is unknown.'}</p>
        {trial.settings.generation.seed<0&&<p className="muted">This reading uses a random seed. Delivery can vary between takes.</p>}
        {resourceError&&<p role="alert">{resourceError}</p>}
        {health&&!refreshing&&!resourceError&&!voice&&<p role="alert">This voice is unavailable. Return to the review and choose a saved voice.</p>}
        {!health&&<p role="status">Connect to Heart to generate this private reading.</p>}
        {voice&&health&&!modelMatches&&<p role="alert">The voice’s speech model changed. Prepare a comparison with the current model in My Voices.</p>}
        {voice&&health&&modelMatches&&!modelReady&&<p role="status">Set up this voice’s speech runtime in <Link href="/models/">Models &amp; training</Link>.</p>}
        {!trial.result&&<button type="button" className="button primary" disabled={busy||!modelReady||!modelMatches} onClick={()=>void render()}>{busy?'Generating the comparison reading…':'Generate comparison reading'}</button>}
        {busy&&<button type="button" className="button" onClick={()=>{request.current?.abort();request.current=null;setBusy(false);setNotice('Generation stopped. Your test settings are kept.');}}>Stop generation</button>}
        {trial.result&&<audio controls preload="none" aria-label="Proposed settings reading" src={mediaUrl(trial.result.audio_url)} onError={()=>{setError('This reading could not be played. Check the connection or generate it again.');setTrial({...trial,result:undefined});}}/>}
      </>}
      {error&&<p role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
      <Link className="button" href="/voices/?section=review">Return to audio review</Link>
      <Link href="/sandbox/?tab=tts">Open the usual voice test</Link>
    </div>
  </section>;
}

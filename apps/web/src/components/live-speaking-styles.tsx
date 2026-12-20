'use client';
import {useCallback,useEffect,useRef,useState} from 'react';
import Link from '@/components/app-link';
import {AudioLines,RefreshCw} from 'lucide-react';
import {api} from '@/lib/api';
import {FISH_DRAMA3_CHECKPOINT} from '@/lib/voice-checkpoint';
import {useHeart} from './workspace';
import './live-speaking-styles.css';

type Status={enabled:boolean;available:boolean;message:string|null;model_name?:string|null;selected_model_id?:string|null;model_selection_reason?:string};
export function LiveSpeakingStyles({profileId}:{profileId:string|null}){
  const {profiles,references,health}=useHeart();
  const profile=profiles.find(item=>item.id===profileId);
  const usesFish=profile?.checkpoint_id===FISH_DRAMA3_CHECKPOINT;
  const [status,setStatus]=useState<Status|null>(null),[error,setError]=useState(''),[loading,setLoading]=useState(false);
  const mounted=useRef(false),request=useRef<AbortController|null>(null),version=useRef(0);
  const load=useCallback(async()=>{
    if(!health||!profileId)return;
    request.current?.abort();const controller=new AbortController();request.current=controller;const token=++version.current;
    setLoading(true);setError('');let expired=false;const timer=setTimeout(()=>{expired=true;controller.abort();},8000);
    try{const result=await api<Status>(`/api/speech-expression/status?profile_id=${encodeURIComponent(profileId)}`,{signal:controller.signal});if(mounted.current&&token===version.current&&!controller.signal.aborted)setStatus(result);}
    catch(failure){if(mounted.current&&token===version.current&&(!controller.signal.aborted||expired))setError('The speaking-style status could not refresh. Your voice rules are kept; open Settings or retry.');}
    finally{clearTimeout(timer);if(mounted.current&&token===version.current)setLoading(false);}
  },[Boolean(health),profileId]);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;version.current++;request.current?.abort();};},[]);
  useEffect(()=>{version.current++;request.current?.abort();request.current=null;setStatus(null);setLoading(false);void load();},[load]);
  useEffect(()=>{const changed=()=>void load();window.addEventListener('mymio-processing-preset-applied',changed);return()=>window.removeEventListener('mymio-processing-preset-applied',changed);},[load]);
  const samples=profile?.samples??[];
  const styles=new Set(samples.filter(sample=>references.some(reference=>reference.id===sample.reference_id&&reference.transcript.trim())).map(sample=>`${sample.emotion}:${sample.speech_type}`));
  if(profile&&!samples.some(sample=>sample.reference_id===profile.reference_id)&&references.some(reference=>reference.id===profile.reference_id&&reference.transcript.trim()))styles.add('neutral:normal');
  return <div className="live-speaking-styles" role="region" aria-label="Speaking styles for Live">
    <div className="section-row"><h3><AudioLines size={17}/>Speaking styles for Live</h3>{profile&&<button className="icon-button" aria-label="Refresh Live speaking styles" disabled={!health||loading} onClick={()=>void load()}><RefreshCw size={14}/></button>}</div>
    {!profile?<p>Choose a default voice to read alerts. Its recorded styles can supply a different delivery within the same message.</p>:<>
      <p><strong>{profile.name}</strong> has {styles.size} recorded {styles.size===1?'style':'styles'} with a transcript. {usesFish?'Fish Audio Drama 3 can follow acting cues with this voice.':styles.size<2?'Add another performed style to hear a change of delivery.':'Mymio chooses matching takes for each part of an alert.'}</p>
      {status&&<p role="status">{!status.enabled?'Automatic suggestions are off.':status.available?usesFish?'Automatic suggestions are on. Fish uses phrase-level acting cues.':'Automatic suggestions are on. Missing styles use an available recording.':status.message??'Words and punctuation guide delivery.'}</p>}
      {status?.model_selection_reason&&<p aria-label="Speaking-style model selection"><strong>Style model: {status.model_name??status.selected_model_id??'not available'}</strong>. {status.model_selection_reason}</p>}
      {error&&<p role="status">{error}</p>}
    </>}
    <div className="live-style-links"><Link className="button small" href={`/settings/${profileId?`?voice=${encodeURIComponent(profileId)}`:''}#expression-private-preview`}>Try styles privately</Link><Link className="text-button" href="/voices/">Record or manage styles</Link><Link className="text-button" href="/settings/#voice-expression">Automatic style settings</Link></div>
    <small>Private previews stay off stream. Save Voice Rules to change the voice used by future alerts.</small>
  </div>;
}

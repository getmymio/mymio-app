import {useState, type FormEvent,type ReactNode} from 'react';
import {ArrowRight} from 'lucide-react';
import {api,mediaUrl,type SpeechType,type VoiceEmotion} from '@/lib/api';
import {SPEECH_TYPES,VOICE_EMOTIONS,speechTypeName} from '@/lib/voice-samples';
import {importDelivery,importLanguages,importSpeakerState,importTime,isEverydayReference,type ImportCandidate,type ImportDeliverySuggestion,type ImportPublication,type ImportReview,type VoiceImport} from '@/lib/voice-import';
import {importCandidateIssues,type ImportReviewItem} from '@/lib/voice-import-review';
import {useHeart} from './workspace';

type AudioProps={record:VoiceImport;onPlay:(element:HTMLAudioElement)=>void};

function SourceExcerpt({record,start,end,label,onPlay}:AudioProps&{start:number;end:number;label:string}){
  const master=record.master_url??`/api/voice-import/imports/${record.id}/audio?kind=master`;
  return <audio controls preload="none" src={`${mediaUrl(master)}#t=${start},${end}`} aria-label={label} onPlay={event=>onPlay(event.currentTarget)}/>;
}

export function DeliveryEvidence({candidate,suggestion,record,onPlay,locked,onChange}:AudioProps&{
  candidate:ImportCandidate;suggestion:ImportDeliverySuggestion;locked:boolean;onChange?:(patch:Partial<ImportCandidate>)=>void;
}){
  const original=record.candidates.find(row=>row.id===candidate.id);
  if(!original||(['start','end','variant','persona_id','transcript','language_id'] as const).some(key=>candidate[key]!==original[key])){
    return <p className="voice-import-help">Save your edits to check delivery for the revised sample.</p>;
  }
  const start=suggestion.context_start,end=suggestion.context_end;
  const hasContext=typeof start==='number'&&typeof end==='number'&&start>=0&&start<=candidate.start&&end>=candidate.end&&end-start>candidate.end-candidate.start+.25;
  const type=suggestion.status==='suggested'?suggestion.speech_type:null;
  const alternate=suggestion.status==='suggested'&&suggestion.kind!=='everyday';
  return <section className="voice-import-delivery-evidence" aria-label="Delivery evidence">
    <h4>{suggestion.kind==='group'?'Group scene':suggestion.status==='suggested'?`Suggested delivery · ${suggestion.label}`:suggestion.label}</h4>
    {suggestion.reasons.length>0&&<ul>{suggestion.reasons.map((reason,index)=><li key={index}>{reason}</li>)}</ul>}
    {hasContext&&<details><summary>Listen in context · {importTime(record.source_offset+start)} to {importTime(record.source_offset+end)}</summary>
      <SourceExcerpt record={record} start={start} end={end} label={`Surrounding passage for sample ${candidate.id}`} onPlay={onPlay}/>
    </details>}
    {!locked&&suggestion.kind!=='group'&&suggestion.status!=='excluded'&&<p className="voice-import-help">
      Current speech type · {speechTypeName(candidate.speech_type)}.
      {alternate&&candidate.speech_type==='normal'&&candidate.emotion==='neutral'?' If you hear everyday speech, keep these settings and confirm the sample after listening.':''}
    </p>}
    {type&&type!==candidate.speech_type&&!locked&&onChange&&<button type="button" className="button small" onClick={()=>onChange({speech_type:type,reviewed:false})}>Use {speechTypeName(type)} speech type</button>}
  </section>;
}

function RecordingList({count,summary,children}:{count:number;summary:string;children:()=>ReactNode}){
  const [visited,setVisited]=useState(false);
  if(!count)return null;
  return <details onToggle={event=>{if(event.currentTarget.open)setVisited(true);}}><summary>{summary} ({count})</summary>{visited&&children()}</details>;
}

type PublishedVoice=ImportPublication['profiles'][number];

function StyleTakeForm({record,candidate,profiles,suggestion,onAttached}:{record:VoiceImport;candidate:ImportCandidate;profiles:PublishedVoice[];suggestion?:ImportDeliverySuggestion;onAttached?:(message:string)=>void}){
  const {health,refresh}=useHeart();
  const [profileId,setProfileId]=useState(profiles[0].id),[transcript,setTranscript]=useState(candidate.transcript);
  const [language,setLanguage]=useState(candidate.language_id??''),[emotion,setEmotion]=useState(candidate.emotion);
  const [type,setType]=useState(candidate.speech_type==='normal'&&suggestion?.status==='suggested'?suggestion.speech_type??'normal':candidate.speech_type);
  const [reviewed,setReviewed]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[saved,setSaved]=useState('');
  const eligible=health&&reviewed&&transcript.trim().length>0&&profiles.some(profile=>profile.id===profileId)
    &&language&&!['auto','unknown','mixed'].includes(language)&&(emotion!=='neutral'||type!=='normal');
  async function submit(event:FormEvent){
    event.preventDefault();
    if(!eligible||busy||saved)return;
    setBusy(true);setError('');
    try{
      const receipt=await api<{profile_id:string;reference_id:string;reused:boolean}>(`/api/voice-import/imports/${encodeURIComponent(record.id)}/style-takes`,{
        method:'POST',signal:AbortSignal.timeout(120000),body:JSON.stringify({revision:record.revision,profile_id:profileId,candidate_id:candidate.id,emotion,speech_type:type,transcript,language_id:language,reviewed:true}),
      });
      if(receipt.profile_id!==profileId||!receipt.reference_id)throw new Error('Heart did not confirm this take. Retry to check whether it was saved.');
      const message=`Alternate take saved to ${profiles.find(profile=>profile.id===profileId)?.name}.`;
      setSaved(message);onAttached?.(message);
      void refresh();
    }catch(failure){setError(failure instanceof Error?failure.message:'Saving the take failed. Your choices are available to retry.');}
    finally{setBusy(false);}
  }
  if(saved)return <p className="notice" role="status">{saved}</p>;
  const originalLanguage=candidate.language_id;
  const extraLanguage=originalLanguage&&!['auto','unknown','mixed'].includes(originalLanguage)&&!importLanguages.some(row=>row.id===originalLanguage)?originalLanguage:null;
  return <form className="voice-import-style-take" aria-label={`Add alternate take from sample ${candidate.id}`} onSubmit={event=>void submit(event)}>
    <fieldset disabled={busy} onChange={()=>{setReviewed(false);setError('');}}>
      {profiles.length===1?<h4>Add a take to {profiles[0].name}</h4>:<label>Saved voice<select value={profileId} onChange={event=>setProfileId(event.target.value)}>{profiles.map(profile=><option key={profile.id} value={profile.id}>{profile.name}</option>)}</select></label>}
      <label>Exact words spoken<textarea rows={2} maxLength={5000} value={transcript} onChange={event=>setTranscript(event.target.value)}/></label>
      <label>Recording language<select value={language} onChange={event=>setLanguage(event.target.value)}><option value="">Choose language</option>{importLanguages.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}{extraLanguage&&<option value={extraLanguage}>{extraLanguage}</option>}</select></label>
      <div className="voice-import-grid"><label>Speech type<select value={type} onChange={event=>setType(event.target.value as SpeechType)}>{SPEECH_TYPES.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
        <label>Performed emotion<select value={emotion} onChange={event=>setEmotion(event.target.value as VoiceEmotion)}>{VOICE_EMOTIONS.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}</select></label></div>
    </fieldset>
    <label className="check-label"><input type="checkbox" checked={reviewed} disabled={busy} onChange={event=>setReviewed(event.target.checked)}/>I listened and confirmed the same speaker, exact words, language and delivery.</label>
    {emotion==='neutral'&&type==='normal'&&<small>Choose the alternate speech type or performed emotion you heard.</small>}
    {error&&<p role="alert" className="error-text">{error}</p>}
    <button className="button small" type="submit" disabled={!eligible||busy}>{busy?'Saving alternate take…':'Add alternate take'}</button>
  </form>;
}

type DeliveryResultsProps=AudioProps&{review:ImportReview;queue:ImportReviewItem[];focusedId?:string;publication?:ImportPublication;onChoose?:(item:ImportReviewItem)=>void;onAttached?:(message:string)=>void};

export function VoiceImportDeliveryResults({record,review,queue,focusedId,publication,onChoose,onAttached,onPlay}:DeliveryResultsProps){
  const assessment=record.assessment;
  const items=new Map(queue.map(item=>[item.candidate.id,item]));
  const primary=new Set(publication?.profiles.map(profile=>assessment?.profile_completions?.[profile.id]?.primary_candidate_id).filter(Boolean));
  const savedTakes=new Set(publication?.profiles.flatMap(profile=>assessment?.profile_completions?.[profile.id]?.sample_candidate_ids??[]));
  const recommended=new Set(assessment?.per_persona?.map(row=>row.recommended_candidate_id));
  const checked=new Map(assessment?.candidates?.map(row=>[row.id,row]));
  const samples=review.candidates.filter(candidate=>{
    const kind=importDelivery(candidate,assessment)?.kind;
    return kind!=='group'&&candidate.classification!=='mixed'&&(onChoose?items.has(candidate.id):primary.has(candidate.id)||savedTakes.has(candidate.id)||candidate.end-candidate.start>=3&&candidate.automatic_reviewability!=='unused');
  });
  const everyday:ImportCandidate[]=[],alternates:ImportCandidate[]=[],other:ImportCandidate[]=[];
  for(const candidate of samples){
    const suggestion=importDelivery(candidate,assessment);
    if(primary.has(candidate.id)&&candidate.emotion==='neutral'&&candidate.speech_type==='normal')everyday.push(candidate);
    else if(primary.has(candidate.id))alternates.push(candidate);
    else if(savedTakes.has(candidate.id))alternates.push(candidate);
    else if(candidate.persona_id&&isEverydayReference(candidate,assessment)&&(candidate.reviewed||candidate.selected||recommended.has(candidate.id)||suggestion?.kind==='everyday'&&suggestion.status==='suggested'||checked.get(candidate.id)?.ready))everyday.push(candidate);
    else if(candidate.speech_type!=='normal'||candidate.emotion!=='neutral'||suggestion?.status==='suggested'&&suggestion.kind!=='everyday')alternates.push(candidate);
    else other.push(candidate);
  }
  const usable=(row:ImportCandidate)=>Boolean(checked.get(row.id)?.ready_to_save_manually||checked.get(row.id)?.ready||assessment?.ready_ids.includes(row.id));
  everyday.sort((left,right)=>Number(primary.has(right.id))-Number(primary.has(left.id))||Number(usable(right))-Number(usable(left))||Number(recommended.has(right.id))-Number(recommended.has(left.id))||Number(right.selected)-Number(left.selected)||(right.rank??0)-(left.rank??0)||left.start-right.start);
  const anchors=new Map<string,ImportCandidate>();
  for(const candidate of everyday){
    if(candidate.persona_id&&!anchors.has(candidate.persona_id))anchors.set(candidate.persona_id,candidate);
  }
  const allAnchors=[...anchors.values()],first=allAnchors.slice(0,5),otherSpeakers=allAnchors.slice(5);
  const rest=everyday.filter(candidate=>anchors.get(candidate.persona_id??'')?.id!==candidate.id);
  const held=review.personas.flatMap(persona=>{
    if(anchors.has(persona.id))return [];
    const rows=review.candidates.filter(row=>row.persona_id===persona.id);
    if(!rows.length||onChoose&&rows.every(row=>checked.get(row.id)?.saved))return [];
    const best=rows.find(row=>recommended.has(row.id))??rows.find(row=>items.has(row.id))??rows[0];
    const delivery=importDelivery(best,assessment);
    const blocker=importCandidateIssues(record,best).find(issue=>issue.blocking_for_auto);
    const reason=blocker?.message??(delivery?.kind==='group'?'The suggested take contains overlapping voices.':delivery?.status==='suggested'&&delivery.kind!=='everyday'?`The suggested take is ${delivery.label.toLowerCase()}.`:'Listen for a single speaker using their ordinary speaking voice.');
    return [{persona,best,reason}];
  });
  const moments=assessment?.delivery_scenes??[];
  const scenes=review.candidates.filter(candidate=>candidate.classification==='mixed'||importDelivery(candidate,assessment)?.kind==='group')
    .filter(candidate=>!moments.some(moment=>moment.kind==='group'&&moment.start<=candidate.start&&moment.end>=candidate.end))
    .map(candidate=>({start:candidate.start,end:candidate.end,reason:importDelivery(candidate,assessment)?.reasons[0]??candidate.reasons[0]??'Multiple voices were detected.'}));
  const events=assessment?.delivery_scenes?[]:[...record.events?.filter(row=>row.kind==='crowd'&&row.status==='mixed')??[],...record.overlaps??[]];
  for(const event of events){
    if(!scenes.some(scene=>scene.start<=event.start&&scene.end>=event.end))scenes.push({start:event.start,end:event.end,reason:event.reason??'Overlapping voices were detected.'});
  }
  function renderSample(candidate:ImportCandidate){
    const item=items.get(candidate.id),suggestion=importDelivery(candidate,assessment);
    const persona=review.personas.find(row=>row.id===candidate.persona_id)?.name??'Unassigned voice';
    const language=importLanguages.find(row=>row.id===candidate.language_id)?.name??candidate.language_id??'Unknown language';
    const legacySaved=assessment?.candidates?.find(row=>row.id===candidate.id)?.saved;
    const targets=publication?.profiles.filter(profile=>{
      if(!candidate.persona_id)return false;
      const completion=assessment?.profile_completions?.[profile.id];
      if(completion)return completion.persona_id===candidate.persona_id&&completion.primary_candidate_id!==candidate.id
        &&!(completion.sample_candidate_ids?.includes(candidate.id)??legacySaved);
      return !legacySaved&&assessment?.per_voice?.some(group=>group.persona_id===candidate.persona_id&&group.profile_ids.includes(profile.id));
    })??[];
    const speaker=importSpeakerState(candidate,assessment);
    const attachable=targets.length>0&&speaker.status!=='multiple_speakers'&&(!speaker.required||speaker.current)&&candidate.classification!=='contaminated'&&Number(candidate.quality.clipped_fraction??0)<.005;
    let sampleNote=item?.issues[0]?.message??suggestion?.reasons[0];
    if(item?.manualReady)sampleNote='Checked by you';
    if(savedTakes.has(candidate.id))sampleNote='Saved alternate take';
    if(primary.has(candidate.id))sampleNote=candidate.emotion==='neutral'&&candidate.speech_type==='normal'?'Saved as the Everyday reference':'Saved default reference';
    if(anchors.get(candidate.persona_id??'')?.id===candidate.id&&!primary.has(candidate.id)&&!usable(candidate)){
      const issue=importCandidateIssues(record,candidate).find(row=>row.blocking_for_auto);
      sampleNote=`Held for review · ${issue?.message??'Listen and confirm the speaker, words and language.'}`;
    }
    return <li key={candidate.id} className={candidate.id===focusedId?'is-focused':''}><div>
      <strong>{persona} <span>{language}</span></strong>
      <p>{suggestion?.label??'Delivery unassessed'} · {importTime(candidate.source_start)} to {importTime(candidate.source_end)}</p>
      {sampleNote&&<small>{sampleNote}</small>}
      {!onChoose&&<details><summary>{attachable?'Listen and add an alternate take':'Listen and see evidence'}</summary>
        <audio controls preload="none" src={mediaUrl((candidate.variant==='enhanced'?candidate.enhanced_url:candidate.audio_url)??`/api/voice-import/imports/${record.id}/audio?kind=${candidate.variant==='enhanced'?'enhanced':'candidate'}&id=${encodeURIComponent(candidate.id)}`)} aria-label={`Listen to delivery sample ${candidate.id}`} onPlay={event=>onPlay(event.currentTarget)}/>
        {suggestion&&<DeliveryEvidence record={record} candidate={candidate} suggestion={suggestion} locked onPlay={onPlay}/>}
        {attachable&&<StyleTakeForm record={record} candidate={candidate} profiles={targets} suggestion={suggestion} onAttached={onAttached}/>}
      </details>}
    </div>{onChoose&&item&&<button type="button" className="button small" aria-label={`Check sample ${candidate.id}`} aria-pressed={candidate.id===focusedId} onClick={()=>onChoose(item)}>Listen / check<ArrowRight size={13}/></button>}</li>;
  }
  return <section className="voice-import-inbox voice-import-delivery" aria-label={onChoose?'Review inbox':'Delivery results'}>
    <header><div><h3>Everyday voice</h3><p>Start with one Everyday reference per speaker. Each row shows its language and times in the source.</p></div></header>
    {first.length?<ul aria-label="Recommended Everyday references">{first.map(renderSample)}</ul>:<p className="voice-import-help">No Everyday recording has been identified. Listen to a clear passage and confirm its delivery, or try another range.</p>}
    <RecordingList count={otherSpeakers.length} summary="More speakers with Everyday references">{()=><ul>{otherSpeakers.map(renderSample)}</ul>}</RecordingList>
    <RecordingList count={held.length} summary="Speakers waiting for an Everyday reference">{()=><ul>{held.map(({persona,best,reason})=><li key={persona.id}><div><strong>{persona.name}</strong><p>{reason}</p></div>{onChoose&&items.has(best.id)&&<button type="button" className="button small" onClick={()=>onChoose(items.get(best.id)!)}>Review this speaker</button>}</li>)}</ul>}</RecordingList>
    <RecordingList count={rest.length} summary="More Everyday recordings">{()=><ul>{rest.map(renderSample)}</ul>}</RecordingList>
    <RecordingList count={alternates.length} summary="Alternate deliveries">{()=><ul>{alternates.map(renderSample)}</ul>}</RecordingList>
    <RecordingList count={other.length} summary="Delivery needs a listening check">{()=><ul>{other.map(renderSample)}</ul>}</RecordingList>
    <RecordingList count={scenes.length} summary="Group scenes">{()=><><p className="voice-import-help">These passages contain evidence of multiple voices. Listen to them in the source recording.</p><ul>{scenes.map((scene,index)=><li key={index}><div>
      <strong>{importTime(record.source_offset+scene.start)} to {importTime(record.source_offset+scene.end)}</strong><p>{scene.reason}</p>
      <SourceExcerpt record={record} start={scene.start} end={scene.end} label={`Group scene ${index+1}`} onPlay={onPlay}/>
    </div></li>)}</ul></>}</RecordingList>
    <RecordingList count={moments.length} summary="Other moments in the source">{()=><>
      <p className="voice-import-help">Listen to these sound events in the original recording. A scene can include several speakers or background sound.</p>
      <ul>{moments.map((moment,index)=><li key={index}><div>
        <strong>{moment.label}</strong><p>{importTime(moment.source_start)} to {importTime(moment.source_end)}{moment.experimental?' · Experimental stereo cue':''}</p>
        {moment.reasons.map((reason,i)=><p key={i}>{reason}</p>)}
        <SourceExcerpt record={record} start={moment.start} end={moment.end} label={`Listen to ${moment.label} at ${importTime(moment.source_start)}`} onPlay={onPlay}/>
      </div></li>)}</ul>
    </>}</RecordingList>
    <details><summary>Listen to the original range</summary>
      <p className="voice-import-help">The automatic checks can miss a performance. Listen through the selected range to hear the full recording.</p>
      <audio controls preload="none" src={mediaUrl(record.master_url??`/api/voice-import/imports/${record.id}/audio?kind=master`)} aria-label="Listen to the full original range" onPlay={event=>onPlay(event.currentTarget)}/>
    </details>
  </section>;
}

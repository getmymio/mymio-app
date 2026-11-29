import type {Page} from '@playwright/test';
import {HEART,mockHeart,silentWav} from './heart-fixture';
import {copyImport,defaultImportOptions,type ImportCandidate,type ImportConfig,type ImportReview,type VoiceImport} from '../src/lib/voice-import';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET, POST, PUT, DELETE, OPTIONS'};
export async function mockVoiceImport(page:Page,{ready=true,status='complete'}:{ready?:boolean;status?:'complete'|'running'|'failed'}={}){
  const heart=await mockHeart(page,{interfaceMode:'simple'}),source={id:'source-1',kind:'youtube' as const,title:'Local interview fixture',duration:480,url:'https://www.youtube.com/watch?v=abcdefghijk',video_id:'abcdefghijk'};
  const modelIds=['silero-vad','yamnet','sherpa-diarization','whisper-tiny','whisper-base','whisper-small','dpdfnet'];
  const config:ImportConfig={defaults:copyImport(defaultImportOptions),runtime:{ready,packages_ready:ready,python_ready:ready,installing:false,issues:ready?[]:['Install the selected local tools before analysis.'],models:modelIds.map((id,index)=>({id,name:id,description:`Local ${id} model`,ready:ready&&[0,1,2,4].includes(index),optional:![0,1,2,4].includes(index),bytes:1000000,license:'Fixture license'}))},limits:{recommended_seconds:90,max_seconds:360,max_upload_bytes:268435456,reference_min_seconds:3,reference_max_seconds:10},languages:[{id:'pl',name:'Polish'},{id:'en',name:'English'}]};
  const sample=(id:string,start:number,patch:Partial<ImportCandidate>={}):ImportCandidate=>({id,persona_id:'persona-1',start,end:start+8,source_start:120+start,source_end:128+start,duration:8,parent_start:start,parent_end:start+10,transcript:'Cześć wszystkim! Dziękuję za wsparcie.',language_id:'pl',language_confidence:.92,quality:{rms:.15,clipped_fraction:0},classification:'suggested_clean',reasons:['Single-speaker acoustic evidence; listening review is required.'],selected:id==='clip-a',reviewed:false,emotion:'neutral',speech_type:'normal',variant:'original',audio_url:`/api/voice-import/imports/import-1/audio?kind=candidate&id=${id}`,...patch});
  const record:VoiceImport={id:'import-1',source_id:source.id,source,job_id:'import-job-1',status,stage:status==='complete'?'Ready for review':'Transcribing measured speech',progress:status==='complete'?100:30,eta_seconds:null,message:status==='complete'?'Review the suggested samples before creating voices.':'Transcribing locally.',source_offset:120,duration:30,options:copyImport(defaultImportOptions),revision:1,personas:[{id:'persona-1',name:'Persona 1'},{id:'persona-2',name:'Persona 2'}],passages:[{start:0,end:10,status:'suggested_clean'},{start:12,end:22,status:'needs_review'}],gaps:[{start:10,end:12}],events:[{start:23,end:25,status:'contaminated',reason:'Music detected under speech.'}],overlaps:[{start:24,end:29,reason:'Simultaneous speakers.'}],sentences:[{start:0,end:10,text:'Cześć wszystkim!',language_id:'pl'}],candidates:[sample('clip-a',0),sample('clip-b',12,{persona_id:'persona-2',language_id:'en',transcript:'Thanks for joining the stream.'}),sample('crowd',22,{persona_id:null,classification:'mixed',language_id:null,selected:false,transcript:'',reasons:['Overlapping voices stay together.']})],waveform:Array.from({length:90},(_,i)=>.15+(i%8)/10),assessment:{technical_complete:true,status:'ready_for_review',ready_ids:['clip-a'],ready_to_test_ids:['clip-a','clip-b'],review_ids:['clip-b'],rejected_ids:['crowd'],summary:'One reference passed the automatic checks. One needs review; overlapping voices remain excluded.',reasons:[],checks:[{id:'decoded',passed:true,message:'Original audio decoded successfully.'},{id:'single_voice',passed:true,message:'Single-speaker reference files are valid.'},{id:'overlap',passed:false,message:'One overlapping region needs to stay excluded.'}]},warnings:[],master_url:'/api/voice-import/imports/import-1/audio?kind=master'};
  function refreshAssessment(){
    if(!record.assessment)return;const assessment=record.assessment;
    assessment.manual_ready_ids=record.candidates.filter(row=>row.reviewed&&row.persona_id&&row.language_id&&!['mixed','unknown','auto'].includes(row.language_id)&&row.transcript.trim()&&!['mixed','contaminated'].includes(row.classification)).map(row=>row.id);
    const unused=record.candidates.filter(row=>row.classification==='mixed'||row.end-row.start<3).map(row=>row.id);assessment.unused_ids=unused;assessment.actionable_review_ids=record.candidates.filter(row=>!unused.includes(row.id)&&!assessment.ready_ids.includes(row.id)&&!assessment.manual_ready_ids!.includes(row.id)).map(row=>row.id);
    assessment.counts={saved:record.publication?.profile_ids.length??0,ready:new Set([...assessment.ready_ids,...assessment.manual_ready_ids]).size,needs_review:assessment.actionable_review_ids.length,unused:unused.length+(record.unreferenced_fragments?.length??0),testable:assessment.ready_to_test_ids.length,candidates:record.candidates.length,personas:record.personas.length};
    if(assessment.candidates)assessment.candidates=assessment.candidates.map(checked=>({...checked,ready_to_save_manually:assessment.manual_ready_ids!.includes(checked.id)}));
  }
  const control={config,source,record,sources:[{...source,in_use:false}],removeSourceCount:0,requests:[] as Array<{path:string;method:string;body:Record<string,unknown>|null}>,imports:[] as VoiceImport[],completeOnPoll:true,saveError:'',publishError:'',abortPublishAfterCommit:false,startAbortAfterCommit:false,publicationCount:0,installCount:0,uploadCount:0,inspectCount:0,prepareCount:0,removeCount:0,createGate:null as Promise<void>|null};
  await page.route(`${HEART}/api/jobs/import-tools-test`,async route=>{config.runtime.ready=true;config.runtime.packages_ready=true;config.runtime.python_ready=true;for(const model of config.runtime.models)if(['silero-vad','yamnet','sherpa-diarization','whisper-base'].includes(model.id))model.ready=true;await route.fulfill({headers,json:{id:'import-tools-test',kind:'voice-import-runtime',status:'complete',progress:100,eta_seconds:0,message:'Selected local tools installed.',result:null}});});
  await page.route(`${HEART}/api/voice-import/**`,async route=>{
    const request=route.request(),path=new URL(request.url()).pathname,method=request.method();
    const json=(body:unknown,status=200)=>route.fulfill({headers,status,json:body});
    if(method==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    if(path.endsWith('/audio')){await route.fulfill({headers,contentType:'audio/wav',body:silentWav(8)});return;}
    if(method==='GET'){
      if(path.endsWith('/config')){await json(config);return;}if(path.endsWith('/logs')){await json({events:[{id:'1',timestamp:'2026-11-13T10:00:00Z',level:record.status==='failed'?'error':'info',stage:record.stage,event:'stage',message:record.status==='failed'?'The local analysis worker stopped.':'Speech, speakers and reference files checked.'}]});return;}if(path.endsWith('/sources')){await json({sources:control.sources});return;}
      if(path.endsWith('/imports')){await json({imports:control.imports});return;}
      if(path.endsWith('/imports/import-1')){refreshAssessment();if(record.status==='running'&&control.completeOnPoll){record.status='complete';record.progress=100;record.stage='Ready for review';record.message='Review the suggested samples before creating voices.';}await json(record);return;}
      if(path.endsWith('/export')){await route.fulfill({headers,contentType:'application/zip',body:Buffer.from('fixture')});return;}
    }
    const body=method==='DELETE'||path.endsWith('/upload')?null:request.postDataJSON() as Record<string,unknown>;
    control.requests.push({path,method,body});
    if(path.endsWith('/prepare')){
      refreshAssessment();control.prepareCount++;record.request_id=String(body!.request_id);record.source_offset=Number(body!.start??0);record.source=copyImport(source);record.options=body!.options as typeof record.options;
      if(body!.install_missing){config.runtime.ready=true;config.runtime.packages_ready=true;config.runtime.python_ready=true;for(const model of config.runtime.models)if(['silero-vad','yamnet','sherpa-diarization',`whisper-${record.options.asr_model}`].includes(model.id))model.ready=true;}
      for(const candidate of record.candidates){candidate.source_start=record.source_offset+candidate.start;candidate.source_end=record.source_offset+candidate.end;}
      if(!control.imports.length)control.imports.push(record);for(const item of control.sources)if(item.id===record.source_id)item.in_use=true;
      if(body!.create_automatically&&record.status==='complete'){control.publicationCount++;record.publication={request_id:String(body!.request_id),profile_ids:['imported-profile'],candidate_ids:record.candidates.filter(row=>row.selected).map(row=>row.id),created_at:'2026-11-13T10:00:00Z',verification_source:'automated_checks',human_reviewed:false};heart.profiles.push({id:'imported-profile',name:'Persona 1',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1});}
      await control.createGate;if(control.startAbortAfterCommit){control.startAbortAfterCommit=false;await route.abort('connectionreset');return;}await json(record,202);return;
    }
    if(path.endsWith('/sources/inspect')){control.inspectCount++;await json(source);return;}
    if(path.endsWith('/sources/upload')){control.uploadCount++;await json({...source,kind:'upload',title:'Uploaded recording.wav'},201);return;}
    if(path.endsWith('/runtime/install')){control.installCount++;await json({id:'import-tools-test',kind:'voice-import-runtime',status:'running',progress:null,eta_seconds:null,message:'Installing selected local tools.',result:null},202);return;}
    if(path.endsWith('/imports')&&method==='POST'){
      record.request_id=String(body!.request_id);record.source_offset=Number(body!.start);for(const candidate of record.candidates){candidate.source_start=record.source_offset+candidate.start;candidate.source_end=record.source_offset+candidate.end;}record.options=body!.options as typeof record.options;
      if(!control.imports.length)control.imports.push(record);for(const item of control.sources)if(item.id===record.source_id)item.in_use=true;await control.createGate;
      if(control.startAbortAfterCommit){control.startAbortAfterCommit=false;await route.abort('connectionreset');return;}
      await json(record,202);return;
    }
    if(path.endsWith('/review')){
      if(control.saveError){await json({detail:control.saveError},409);return;}
      const review=body as unknown as ImportReview;record.personas=copyImport(review.personas);record.candidates=record.candidates.map(original=>{const edit=review.candidates.find(row=>row.id===original.id)!;for(const forbidden of ['quality','classification','path','source_start'])if(forbidden in edit)throw new Error(`Client sent server evidence ${forbidden}`);return {...original,...copyImport(edit),reviewed:edit.start!==original.start||edit.end!==original.end?false:edit.reviewed,classification:original.enhanced_url?(edit.variant==='enhanced'?'enhanced':'suggested_clean'):original.classification,duration:edit.end-edit.start,source_start:record.source_offset+edit.start,source_end:record.source_offset+edit.end};});record.revision++;refreshAssessment();await json(record);return;
    }
    if(path.endsWith('/publish')){
      if(control.publishError){await json({detail:control.publishError},422);return;}
      if(record.publication?.request_id!==body!.request_id){
        control.publicationCount++;
        const id=control.publicationCount===1?'imported-profile':'imported-profile-'+control.publicationCount;
        const ids=body!.selected_ids as string[],names=body!.profile_names as Record<string,string>;
        record.publication={request_id:String(body!.request_id),profile_ids:[...(record.publication?.profile_ids??[]),id],
          candidate_ids:[...(record.publication?.candidate_ids??[]),...ids],verification_source:body!.accept_automated?'automated_checks':'human_review',human_reviewed:!body!.accept_automated,created_at:'2026-11-13T10:00:00Z'};
        heart.profiles.push({id,name:Object.values(names)[0]??'Persona 1',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1});
      }
      if(control.abortPublishAfterCommit){control.abortPublishAfterCommit=false;await route.abort('connectionreset');return;}
      await json({profiles:heart.profiles.filter(row=>record.publication?.profile_ids.includes(row.id)),references:[],request_id:record.publication!.request_id});return;
    }
    if(path.endsWith('/preview')){await json({id:'private-import-test',audio_url:'/api/audio/private-import-test.wav',duration:2,sample_rate:24000});return;}
    if(path.endsWith('/enhance')){const row=record.candidates.find(item=>item.id===body!.candidate_id)!;row.enhanced_url=`/api/voice-import/imports/import-1/audio?kind=enhanced&id=${row.id}`;row.enhancement={comparison_gain:.5};row.variant='enhanced';row.classification='enhanced';row.reviewed=false;record.revision++;await json(record,202);return;}
    if(path.endsWith('/cancel')){record.status='cancelled';record.stage='Cancelled';record.message='The owned import stopped.';await json(record,202);return;}
    if(path.endsWith('/retry')){record.status='running';record.stage='Retrying';await json(record,202);return;}
    if(method==='DELETE'&&path.endsWith('/imports/import-1')){control.removeCount++;control.imports=[];control.sources=[];await json({removed:true,saved_voices_kept:true,source_removed:true});return;}
    if(method==='DELETE'&&path.endsWith('/sources/source-1')){control.removeSourceCount++;control.sources=[];await json({removed:true,saved_voices_kept:true});return;}
    await json({detail:'Unexpected import fixture request'},404);
  });
  return Object.assign(control,{heart});
}

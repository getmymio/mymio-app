import type {Page} from '@playwright/test';
import type {Job} from '../src/lib/api';
import type {AlertQueue,QueueAlert,QueueSettings} from '../src/lib/live-queue';
import type {ChatModel,ChatRuntime,ChatSettings,Persona} from '../src/lib/live-chat';
import {HEART,mockHeart} from './heart-fixture';
const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,PUT,PATCH,DELETE,OPTIONS'};
export async function mockLiveExtras(page:Page,options?:Parameters<typeof mockHeart>[1]){
  const heart=await mockHeart(page,options);heart.profiles.push({id:'voice-live',name:'Live narrator',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1});
  const settings:QueueSettings={paused:false,display_seconds:8,cooldown_seconds:1,review_mode:'manual',max_pending:100};
  const items:QueueAlert[]=['First viewer','Second viewer'].map((user,index)=>({id:`held-${index+1}`,user,text:`Private message from ${user}.`,amount:10,currency:'GBP',profile_id:null,created_at:'2026-11-04T12:00:00Z',kind:'donation',status:'held',review_reason:'Held for a human decision.',reviewed_by:null,display_seconds:8,cooldown_seconds:1}));
  const classifier={available:false,message:'No local review model is ready. Messages remain held for a human.'};
  const snapshot=():AlertQueue=>({settings,items,active:null,counts:Object.fromEntries(['reviewing','held','queued','delivering','rejected','delivered','failed'].map(status=>[status,items.filter(item=>item.status===status).length])) as AlertQueue['counts'],classifier});
  const languages=[['en','English'],['pl','Polish'],['sv','Swedish'],['fr','French'],['it','Italian'],['es','Spanish'],['de','German']].map(([id,name])=>({id,name}));
  const questions=Array.from({length:20},(_,index)=>({id:`q${index+1}`,text:`What should guide preference ${index+1}?`,hint:'Describe the tone, interests or boundaries you want the AI to follow.'}));
  const characterControls={fidelity:65,attitude:0,energy:0};
  const personas:Persona[]=[],chatSettings:ChatSettings={enabled:false,model_id:'local-small',persona_id:null,language:'en',temperature:.7,max_tokens:128};
  const models:ChatModel[]=[{id:'local-small',name:'Local Small',parameters:'0.6B',quantization:'Q8',size_bytes:639000000,license:'Apache-2.0',languages:languages.map(language=>language.name),source_url:'https://huggingface.co/Qwen/Qwen3-0.6B-GGUF',status:'ready',speed_hint:'Small memory requirement; CPU speed depends on this computer.',recommended:true}];
  const runtime:ChatRuntime={runtime_available:true,runtime_version:'test-runtime',installation_available:true,message:null,busy:false,personalization:'prompt',weight_finetuning_available:false,weight_finetuning_reason:'These answers create a persona prompt. Weight fine-tuning is not available in this local workflow.'};
  const jobs:Job[]=[],requests:Array<{path:string;body:Record<string,unknown>}>=[],control={approveError:'',replyError:''};
  await page.route(`${HEART}/api/jobs`,route=>route.fulfill({headers,contentType:'application/json',body:JSON.stringify(jobs)}));
  await page.route(`${HEART}/api/live/queue**`,async route=>{
    const req=route.request(),path=new URL(req.url()).pathname,method=req.method(),json=(value:unknown,status=200)=>route.fulfill({status,headers,contentType:'application/json',body:JSON.stringify(value)});
    if(method==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    if(method==='GET'){await json(path.endsWith('/settings')?settings:snapshot());return;}
    const body=(req.postData()?req.postDataJSON():{}) as Record<string,unknown>;requests.push({path,body});
    if(path.endsWith('/settings')){Object.assign(settings,body);await json(settings);return;}
    if(path.endsWith('/pause')||path.endsWith('/resume')){settings.paused=path.endsWith('/pause');for(const socket of heart.sockets)socket.send(JSON.stringify({type:'queue_status',paused:settings.paused,counts:snapshot().counts}));await json(snapshot());return;}
    if(path.endsWith('/clear')){items.forEach(item=>{if(['held','reviewing','queued'].includes(item.status))item.status='rejected';});await json(snapshot());return;}
    const id=path.split('/').at(-2),item=items.find(alert=>alert.id===id);if(!item){await json({detail:'Alert not found.'},404);return;}
    if(control.approveError&&path.endsWith('/approve')){await json({detail:control.approveError},503);return;}
    item.status=path.endsWith('/approve')?'queued':'rejected';item.reviewed_by='human';await json(item);
  });
  await page.route(`${HEART}/api/chat/**`,async route=>{
    const req=route.request(),path=new URL(req.url()).pathname,method=req.method(),json=(value:unknown,status=200)=>route.fulfill({status,headers,contentType:'application/json',body:JSON.stringify(value)});
    if(method==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    if(method==='GET'){
      if(path==='/api/chat/questions'){await json({questions,languages,character_controls:characterControls,limits:{max_answer_chars:400,max_total_chars:6000}});return;}
      if(path==='/api/chat/actions'){await json({enabled:true,actions:[{id:'question',name:'Question',tags:['[q]','#question','!ask'],prompt:'Answer the question directly and briefly.',enabled:true},{id:'bless',name:'Bless',tags:['[b]','#bless'],prompt:'Offer a warm, personal good wish.',enabled:true}]});return;}
      if(path==='/api/chat/actions/status'){await json({counts:{pending:0,running:0,complete:0,failed:0,cancelled:0},items:[]});return;}
      if(path==='/api/chat/personas'){await json(personas);return;}if(path==='/api/chat/models'){await json(models);return;}if(path==='/api/chat/status'){await json(runtime);return;}if(path==='/api/chat/settings'){await json(chatSettings);return;}
      if(path.endsWith('/export')){await json({...personas[0],system_prompt:'A transparent AI companion persona prompt.'});return;}
    }
    const body=(req.postData()?req.postDataJSON():{}) as Record<string,unknown>;requests.push({path,body});
    if(path==='/api/chat/settings/persona'){
      const persona=personas.find(item=>item.id===body.persona_id);
      if(!persona){await json({detail:'This persona is unavailable.'},404);return;}
      if(new URL(req.url()).searchParams.get('only_if_unset')==='true'&&chatSettings.persona_id){await json(chatSettings);return;}
      Object.assign(chatSettings,{persona_id:persona.id,language:persona.language});await json(chatSettings);return;
    }
    if(path==='/api/chat/settings'){Object.assign(chatSettings,body);await json(chatSettings);return;}
    if(path.startsWith('/api/chat/personas/')&&method==='DELETE'){
      const id=path.split('/').at(-1),index=personas.findIndex(item=>item.id===id);
      if(index<0){await json({detail:'This persona has already been removed.'},404);return;}
      const version=new URL(req.url()).searchParams.get('expected_updated_at');
      if(version!==null&&version!==(personas[index].updated_at??'')){await json({detail:'This persona changed since you opened it.'},409);return;}
      personas.splice(index,1);
      if(chatSettings.persona_id===id)Object.assign(chatSettings,{persona_id:null,enabled:false});
      await json({id,deleted:true,settings:chatSettings});return;
    }
    if(path==='/api/chat/personas'||path.startsWith('/api/chat/personas/')&&method==='PATCH'){
      const id=path==='/api/chat/personas'?`persona-${personas.length+1}`:path.split('/').at(-1)!;
      const index=personas.findIndex(item=>item.id===id),original=personas[index];
      const persona:Persona={...(original??{name:'',language:'en',answers:{},created_at:'2026-11-04T12:00:00Z',personalization:'prompt',is_ai:true}),
        ...body,id,character_controls:(body.character_controls as Persona['character_controls'])??original?.character_controls??characterControls,updated_at:'2026-11-04T12:00:00Z'};
      if(index<0)personas.push(persona);else personas[index]=persona;
      await json(persona);return;
    }
    if(path.endsWith('/download')||path.endsWith('/runtime/install')){const kind=path.endsWith('/runtime/install')?'chat:runtime':`chat:model:${path.split('/').at(-2)}`;const job:Job={id:`chat-job-${jobs.length+1}`,kind,status:'running',progress:null,eta_seconds:null,message:'A real local installation task is running.',result:null};jobs.push(job);await json(job,202);return;}
    if(path==='/api/chat/reply'){
      if(control.replyError){await json({detail:control.replyError},503);return;}
      const persona=personas.find(item=>item.id===body.persona_id),id=`reply-${requests.filter(item=>item.path==='/api/chat/reply').length}`,text='Welcome! Let us make this a calm and friendly stream.';
      const item:QueueAlert={id,user:persona?.name??'AI companion',text,amount:0,currency:'GBP',profile_id:body.profile_id as string|null,created_at:'2026-11-04T12:00:00Z',kind:'reply',status:'held',review_reason:'AI reply waiting for human review.',reviewed_by:null,display_seconds:settings.display_seconds,cooldown_seconds:settings.cooldown_seconds};if(body.speak)items.push(item);
      await json({id,text,is_ai:true,language:body.language,persona_id:persona?.id,model_id:chatSettings.model_id,moderation:{decision:'hold',reason:'Human review is required.',available:false},...(body.speak?{queue_item:item}:{})});return;
    }
    await json({detail:'Unexpected chat fixture request.'},404);
  });
  return{...heart,settings,items,classifier,personas,chatSettings,models,runtime,jobs,requests,control};
}

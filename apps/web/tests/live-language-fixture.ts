import type {Page} from '@playwright/test';
import type {ChatModel,ChatReply,ChatSettings,ModelResolution,Persona} from '../src/lib/live-chat';
import type {QueueAlert} from '../src/lib/live-queue';
import {HEART} from './heart-fixture';
import {mockLiveExtras} from './live-extras-fixture';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,PUT,OPTIONS'};
const allLanguages=['en','pl','sv','fr','it','es','de'];
export async function mockLanguageChat(page:Page){
  const heart=await mockLiveExtras(page);
  const model=(id:string,name:string,codes:string[],size:number,ready=true):ChatModel=>({id,name,language_codes:codes,languages:codes.map(code=>({en:'English',pl:'Polish',de:'German'}[code]??code)),language_focus:codes.length===1?'specialist':'multilingual',parameters:size<500?'0.36B':'1.5B',quantization:'Q4',size_bytes:size*1e6,license:'Apache-2.0',source_url:'https://huggingface.co/example/model',status:ready?'ready':'available',speed_hint:'The size is verified. Response speed depends on this computer.',recommended:false});
  heart.models.splice(0,heart.models.length,
    {...model('english-small','English Small',['en'],386),recommended_for:['en']},
    {...model('polish-small','Polish Small',['pl'],973,false),recommended_for:['pl']},
    model('multi','Multilingual Backup',allLanguages,1107),
    {...model('german-small','German Small',['de'],303,false),experimental:true,speed_hint:'Experimental German model; local quality and speed have not been tested.'},
    // language_codes is authoritative even when a broad legacy label says more.
    {...model('english-only','English Only',['en'],400),languages:['English','Polish']},
  );
  const persona:Persona={id:'language-host',name:'Language host',language:'en',answers:Object.fromEntries(Array.from({length:20},(_,index)=>[`q${index+1}`,'Be kind and concise.'])),created_at:'2026-11-04T12:00:00Z',updated_at:'2026-11-04T12:00:00Z',personalization:'prompt',is_ai:true};
  heart.personas.push(persona);
  Object.assign(heart.chatSettings,{enabled:true,model_id:'multi',persona_id:persona.id,language:'en',model_selection:'per_language',model_by_language:{en:'english-small',pl:'polish-small',sv:'multi',fr:'multi',it:'multi',es:'multi',de:'german-small'},reply_mode:'fast',fallback_model_id:null} satisfies Partial<ChatSettings>);
  const control={saveError:'',replyError:''};
  function resolution():ModelResolution{
    const settings=heart.chatSettings,requested=settings.model_selection==='per_language'?settings.model_by_language?.[settings.language]??null:settings.model_id;
    const primary=heart.models.find(item=>item.id===requested),fallback=heart.models.find(item=>item.id===settings.fallback_model_id),primaryReady=primary?.status==='ready'&&primary.language_codes?.includes(settings.language);
    const fallbackReady=fallback?.status==='ready'&&fallback.language_codes?.includes(settings.language);
    return {language:settings.language,requested_model_id:requested,selected_model_id:primaryReady?primary!.id:fallbackReady?fallback!.id:null,fallback_used:!primaryReady&&Boolean(fallbackReady),reason:primaryReady?null:'Download the selected language model, or explicitly choose an installed compatible fallback.'};
  }
  await page.route(`${HEART}/api/chat/settings`,async route=>{
    const request=route.request(),json=(value:unknown,status=200)=>route.fulfill({headers,status,contentType:'application/json',body:JSON.stringify(value)});
    if(request.method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    if(request.method()==='GET'){await json(heart.chatSettings);return;}
    const body=request.postDataJSON() as Record<string,unknown>;heart.requests.push({path:'/api/chat/settings',body});
    if(control.saveError){await json({detail:control.saveError},503);return;}
    Object.assign(heart.chatSettings,body);await json(heart.chatSettings);
  });
  await page.route(`${HEART}/api/chat/reply`,async route=>{
    const request=route.request(),json=(value:unknown,status=200)=>route.fulfill({headers,status,contentType:'application/json',body:JSON.stringify(value)});
    if(request.method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    const body=request.postDataJSON() as Record<string,unknown>;heart.requests.push({path:'/api/chat/reply',body});
    if(control.replyError){await json({detail:control.replyError},503);return;}
    const resolved=resolution();if(!resolved.selected_model_id){await json({detail:resolved.reason},503);return;}
    const id=`language-reply-${heart.requests.filter(item=>item.path==='/api/chat/reply').length}`,text='A measured reply that still waits for a human before broadcast.';
    const item:QueueAlert={id,user:'Language host (AI)',text,amount:0,currency:'GBP',profile_id:null,created_at:'2026-11-04T12:00:00Z',kind:'reply',status:'held',review_reason:'Human review is required.',reviewed_by:null,display_seconds:heart.settings.display_seconds,cooldown_seconds:heart.settings.cooldown_seconds};
    if(body.speak)heart.items.push(item);
    const reply:ChatReply={id,text,is_ai:true,language:heart.chatSettings.language,persona_id:persona.id,model_id:resolved.selected_model_id,model_resolution:resolved,moderation:{decision:'hold',reason:'Human review is required.',available:false},timings:{inference_seconds:2.7,review_seconds:.6,total_seconds:3.3},usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},reused_model:true,...(body.speak?{queue_item:item}:{})};
    await json(reply);
  });
  return {...heart,languageControl:control};
}

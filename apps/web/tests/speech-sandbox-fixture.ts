import {NATIVE_GENERATION_DEFAULTS} from '../src/components/voice-generation-controls';
import type {Page} from '@playwright/test';
import type {Profile} from '../src/lib/api';
import type {SandboxAudio,SandboxConfig,SandboxInput,SandboxReceipt} from '../src/lib/speech-sandbox';
import {defaultAnalysis} from '../src/lib/donation-analysis';
import {defaultAppearance,defaultLiveSettings} from '../src/lib/streamer-defaults';
import {HEART,mockHeart,reference,checkpoint} from './heart-fixture';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};
export async function mockSpeechSandbox(page:Page,options?:Parameters<typeof mockHeart>[1]){
  const heart=await mockHeart(page,options);
  const profile:Profile={id:'sandbox-voice',name:'My sandbox voice',reference_id:reference.id,checkpoint_id:checkpoint.id,speed:1,generation:{...NATIVE_GENERATION_DEFAULTS,num_step:64,seed:-1,postprocess_output:false,guidance_scale:2}};
  heart.profiles.push(profile);
  const config:SandboxConfig={
    defaults:{profile_id:profile.id,analysis:{...defaultAnalysis},filters:{...defaultLiveSettings,default_profile_id:profile.id},
      chat:{enabled:false,model_id:'sandbox-small',persona_id:null,language:'en',temperature:.7,max_tokens:128,model_selection:'manual',model_by_language:{},reply_mode:'fast',fallback_model_id:null,content_mode:'open'},
      actions:{enabled:true,actions:[{id:'question',name:'Question',tags:['[q]'],prompt:'Answer the viewer directly in one brief sentence.',prompts:{en:'Answer the viewer directly in one brief sentence.',pl:'Odpowiedz widzowi krótko i bezpośrednio.'},extra_prompt:'',enabled:true},{id:'flirt',name:'Flirt',tags:['[f]'],prompt:'Offer a playful compliment.',enabled:true}]},
      expression:{enabled:true,model_selection:'auto',model_id:'sandbox-small',donation_language:'auto',max_segments:4,timeout_seconds:12},
      review:{mode:'llm',model_id:null},speech:{mode:'automatic',quality:'profile',speed:null,generation:null}},
    models:[{id:'sandbox-small',name:'Small local model',parameters:'0.6B',quantization:'Q8_0',size_bytes:600000000,license:'Apache-2.0',languages:['English','Polish','German','French','Italian','Swedish','Spanish'],language_codes:['en','pl','de','fr','it','sv','es'],source_url:'https://huggingface.co/example/small',status:'ready',speed_hint:'Fixture model.',recommended:true},{id:'sandbox-large',name:'Larger optional model',parameters:'4B',quantization:'Q4_K_M',size_bytes:2500000000,license:'Apache-2.0',languages:['English'],language_codes:['en'],source_url:'https://huggingface.co/example/large',status:'available',speed_hint:'Download explicitly before testing.',recommended:false}],
    personas:[],profiles:[profile],languages:[['en','English'],['pl','Polish'],['de','German'],['fr','French'],['it','Italian'],['sv','Swedish'],['es','Spanish']].map(([id,name])=>({id,name})),
    appearance:{...defaultAppearance},profile_languages:{[profile.id]:'en'},runtime:{runtime_available:true,message:null},
  };
  const requests:Array<{path:string;body:Record<string,unknown>}>=[];
  const control:{configError:string;prepareError:string;renderError:string;prepareGate:Promise<void>|null;renderGate:Promise<void>|null;receipt:Partial<SandboxReceipt>}={configError:'',prepareError:'',renderError:'',prepareGate:null,renderGate:null,receipt:{}};
  let count=0,last:SandboxReceipt|null=null;
  await page.route(`${HEART}/api/sandbox/**`,async route=>{
    const request=route.request(),path=new URL(request.url()).pathname;
    const json=(value:unknown,status=200)=>route.fulfill({status,headers,json:value}).catch(()=>{});
    if(request.method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    if(request.method()==='GET'&&path==='/api/sandbox/config'){await json(control.configError?{detail:control.configError}:config,control.configError?503:200);return;}
    const body=request.postDataJSON() as Record<string,unknown>;requests.push({path,body});
    if(path==='/api/sandbox/prepare'){
      if(control.prepareGate)await control.prepareGate;
      if(control.prepareError){await json({detail:control.prepareError},503);return;}
      const input=body as unknown as SandboxInput;
      const reply=control.receipt.reply!==undefined?control.receipt.reply:
        input.chat.enabled?{text:'Thanks for the question. Let us enjoy the stream!',model_id:'sandbox-small',finish_reason:'stop' as const}:null;
      const cleaned=input.text.replaceAll('Czesc','Cześć').replaceAll('dziekuje','dziękuję');
      const filtered=input.filters.filtering_enabled!==false&&input.filters.banned_words?.includes('spoiler')?cleaned.replaceAll('spoiler',''):cleaned;
      const spoken=reply?.text??filtered;
      const language=input.language==='auto'?'en':input.language;
      const plan={source:'punctuation' as const,available:false,reason:'Punctuation guides this fixture.',model_id:null,language,text_sha256:'a'.repeat(64),segments:[{index:0,start_char:0,end_char:spoken.length,text:spoken,emotion:'neutral' as const,speech_type:'normal' as const,pace:'normal' as const,reference_id:reference.id,reference_match:'Everyday take'}]};
      last={id:`sandbox-${++count}`,kind:input.kind,language,original_text:input.text,filtered_text:filtered,repaired_text:cleaned,spoken_text:spoken,profile_id:profile.id,appearance:{...config.appearance},appearance_id:null,routing:{matched_rule:null,profile_id:profile.id,appearance_id:null,reason:'The saved default voice was selected.'},reply,action:{action:input.text.startsWith('[q]')?{id:'question',name:'Question',matched_tag:'[q]',source:'tag'}:null,message:input.text.replace(/^\[q\]\s*/u,''),prompt:null},analysis:{version:1,original_text:input.text,repaired_text:cleaned,spoken_text:spoken,changes:cleaned!==input.text?[{kind:'repair',before:input.text,after:cleaned}]:[],warnings:[],repair:{requested:input.analysis.repair_diacritics||input.analysis.repair_spaces,available:true,applied:cleaned!==input.text,model_id:'sandbox-small',reason:null},emotes:[]},review:{decision:input.review.mode==='manual'?'hold':input.review.mode==='off'?'unreviewed':'allow',available:input.review.mode==='llm',reason:input.review.mode==='manual'?'This policy would hold the alert for a human.':null},delivery_plan:plan,stages:[{id:'routing',label:'Voice and overlay routing',status:'passed',input_text:null,output_text:null,seconds:.01,reason:'The saved default voice was selected.',model_id:null},{id:'filters',label:'Words and symbols',status:filtered!==cleaned?'changed':'passed',input_text:cleaned,output_text:filtered,seconds:.01,reason:null,model_id:null},{id:'reading',label:'Text cleanup and reading',status:cleaned!==input.text?'changed':'passed',input_text:input.text,output_text:cleaned,seconds:.2,reason:null,model_id:input.analysis.enabled?'sandbox-small':null},{id:'reply',label:'AI reply',status:reply?'changed':'skipped',input_text:input.text,output_text:reply?.text??null,seconds:reply?.4:0,reason:reply?null:'AI replies are off in this test.',model_id:reply?.model_id??null}],renderable:true,render_reasons:[],timings:{total_seconds:.25},run_token:`private-test-token-${count}`,expires_at:new Date(Date.now()+15*60000).toISOString(),...control.receipt};
      await json(last);return;
    }
    if(path==='/api/sandbox/render/cancel'){await json({stopped:true});return;}
    if(path==='/api/sandbox/render'){
      if(control.renderGate)await control.renderGate;
      if(control.renderError){await json({detail:control.renderError},503);return;}
      const audio:SandboxAudio={id:'sandbox-audio',audio_url:'/api/audio/sandbox-audio.wav',duration:4,sample_rate:24000,delivery_plan:last?.delivery_plan??null,run_id:last?.id??'sandbox-1',private:true};
      await json(audio);return;
    }
    await json({detail:'Unexpected sandbox fixture request.'},404);
  });
  return {...heart,config,requests,liveRequests:heart.requests,control,get receipt(){return last;}};
}

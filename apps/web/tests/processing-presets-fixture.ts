import type {Page} from '@playwright/test';
import {captureProcessing,type ProcessingPreset,type ProcessingPresets,type ProcessingSettings} from '../src/lib/processing-presets';
import {initialSandbox} from '../src/lib/speech-sandbox';
import {mockSpeechSandbox} from './speech-sandbox-fixture';
import {HEART} from './heart-fixture';

export async function mockProcessingPresets(page:Page){
  const heart=await mockSpeechSandbox(page);
  const base=captureProcessing(initialSandbox(heart.config),heart.config.appearance,true,8);
  const polish=structuredClone(base);polish.language='pl';polish.profile_id=null;
  polish.analysis={...polish.analysis,language:'pl',enabled:true,repair_spaces:true,repair_diacritics:true,express_reactions:true};
  const presets:ProcessingPreset[]=[{id:'polish-clean',name:'Polish cleanup',description:'Restore Polish characters and missing spaces.',builtin:true,settings:polish,issues:[]}];
  const state:{current:ProcessingSettings;active:ProcessingPresets['active'];saveError:string;gate:Promise<void>|null}={current:structuredClone(base),active:null,saveError:'',gate:null};
  const requests:Array<{path:string;method:string;body:Record<string,unknown>|null}>=[];
  const envelope=():ProcessingPresets=>({presets,current:state.current,active:state.active});
  await page.route(`${HEART}/api/processing-presets**`,async route=>{
    const request=route.request(),path=new URL(request.url()).pathname,method=request.method(),headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,PUT,DELETE,OPTIONS'};
    const json=(value:unknown,status=200)=>route.fulfill({status,headers,json:value});
    if(method==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    if(method==='GET'){await json(envelope());return;}
    const body=request.postData()?request.postDataJSON() as Record<string,unknown>:null;requests.push({path,method,body});
    if(state.gate)await state.gate;
    if(state.saveError){await json({detail:state.saveError},503);return;}
    if(path.endsWith('/apply')){
      const id=path.split('/').at(-2)!,preset=presets.find(item=>item.id===id)!;
      state.current=structuredClone(preset.settings);state.active={id,name:preset.name,modified:false};await json(envelope());return;
    }
    if(method==='POST'){
      presets.push({id:`personal-${presets.length}`,name:String(body!.name),description:String(body!.description??''),builtin:false,settings:structuredClone(body!.settings as ProcessingSettings),issues:[]});await json(envelope(),201);return;
    }
    const id=path.split('/').at(-1)!,index=presets.findIndex(item=>item.id===id);
    if(method==='PUT'){presets[index]={...presets[index],name:String(body!.name),description:String(body!.description??''),settings:structuredClone(body!.settings as ProcessingSettings)};await json(envelope());return;}
    if(method==='DELETE'){presets.splice(index,1);if(state.active?.id===id)state.active=null;await json(envelope());return;}
    await json({detail:'Unexpected processing preset request.'},404);
  });
  for(const [path,key] of [['/api/live/settings','filters'],['/api/live/appearance','appearance']] as const){
    await page.route(`${HEART}${path}`,async route=>{
      if(route.request().method()==='GET'){await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:state.current[key]});return;}
      await route.fallback();
    });
  }
  const analysisRequests:Array<Record<string,unknown>>=[];
  await page.route(`${HEART}/api/donation-analysis/**`,async route=>{
    const request=route.request(),path=new URL(request.url()).pathname;
    const json=(value:unknown)=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,PUT,POST,OPTIONS'},json:value});
    if(request.method()==='OPTIONS'){await route.fulfill({status:204,headers:{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,PUT,POST,OPTIONS'}});return;}
    if(path.endsWith('/settings')){
      if(request.method()==='PUT'){state.current.analysis=structuredClone(request.postDataJSON());analysisRequests.push(structuredClone(state.current.analysis));}
      await json(state.current.analysis);return;
    }
    if(path.endsWith('/status')){await json({runtime_available:true,repair_available:true,model_id:state.current.analysis.model_id,models:heart.config.models.map(model=>({...model,ready:model.status==='ready',downloadable:true})),message:null});return;}
    if(path.endsWith('/recent')){await json([]);return;}
    if(path.endsWith('/7tv')){await json({source:'global',set_id:'global',set_name:'Global emotes',updated_at:null,emotes:[],count:0,sets:[]});return;}
    await route.fallback();
  });
  return {...heart,presets,presetState:state,presetRequests:requests,analysisRequests};
}

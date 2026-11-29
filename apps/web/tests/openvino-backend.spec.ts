import {test,expect,type Page} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';
import type {OpenVinoVariant,SpeechBackendStatus} from '../src/lib/speech-backends';

const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';

const endpoint='/api/settings/speech-backend';
const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET, POST, PUT, DELETE, OPTIONS'};
const model=(trial='trial-existing',language='pl'):OpenVinoVariant=>({variant_id:`ov-${trial}`,model_id:'omnivoice',profile_name:'My Polish voice',languages:[language],calibration_language:language,source_trial_id:trial,state:'ready'});
const runtime=(prepared=true):SpeechBackendStatus=>({requested:'pytorch',installed:true,available:true,supported_platform:true,hardware_available:true,state:'ready',message:'Vulkan runtime ready.',
  runtimes:{openvino:{prepared,available:prepared,selected_variant_id:prepared?'ov-trial-existing':null,variants:prepared?[model()]:[],
    candidates:[{trial_id:'trial-new',profile_name:'New Polish voice',language:'pl',state:'completed_trial',prepared_variant_id:null}],message:prepared?'Optimized CPU model ready.':'Prepare a completed local trial first.'}}});

async function fixture(page:Page,prepared=true){
  const heart=await mockHeart(page),state=runtime(prepared),writes:Array<{path:string;method:string;body:Record<string,unknown>}>=[];
  const context={heart,state,writes,failPrepare:false,reads:0};
  await page.route(`${HEART}${endpoint}**`,async route=>{
    const request=route.request(),method=request.method(),path=new URL(request.url()).pathname;
    if(method==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    if(method==='GET'){context.reads++;await route.fulfill({headers,json:state});return;}
    const body=request.postDataJSON();writes.push({path,method,body});
    const optimized=state.runtimes!.openvino!;
    if(path.endsWith('/openvino/provision')){
      if(context.failPrepare){context.failPrepare=false;await route.fulfill({status:409,headers,json:{detail:'Finish the active speech request, then check readiness.'}});return;}
      const candidate=optimized.candidates.find(row=>row.trial_id===body.trial_id)!;
      const variant=model(candidate.trial_id,candidate.language);optimized.variants.push(variant);candidate.prepared_variant_id=variant.variant_id;
      optimized.prepared=true;optimized.available=true;optimized.selected_variant_id??=variant.variant_id;optimized.message='Optimized CPU model ready.';
    }else if(path.endsWith('/openvino/variant'))optimized.selected_variant_id=body.variant_id;
    else if(path===endpoint){
      state.requested=body.speech_backend;
      if('vulkan_device' in body){state.requested_device=body.vulkan_device;state.effective_device=body.vulkan_device??state.devices?.[0]?.index??null;}
    }
    else throw Error(`Unexpected backend mutation: ${method} ${path}`);
    await route.fulfill({headers,json:state});
  });
  return context;
}

test('chooses a detected Vulkan card without changing the OpenVINO selection',async({page})=>{
  const context=await fixture(page);
  Object.assign(context.state,{available:false,devices:[{index:0,description:'Intel Arc'},{index:1,description:'AMD Radeon'}],requested_device:9,effective_device:null});
  await page.goto(livePrefix+'/settings/#speech-backend');
  const card=page.getByRole('region',{name:'Optional speech backend',exact:true});
  await card.getByRole('combobox',{name:'Speech backend',exact:true}).selectOption('vulkan');
  const selector=card.getByRole('combobox',{name:'Vulkan graphics device',exact:true});
  await expect(selector).toHaveValue('9');
  await expect(card).toContainText('Select Automatic or an available GPU.');
  await selector.selectOption({label:'AMD Radeon'});
  expect(context.writes).toEqual([]);
  await card.getByRole('button',{name:'Save speech backend',exact:true}).click();
  await expect(card).toContainText('Current device: AMD Radeon.');
  expect(context.writes).toEqual([{path:endpoint,method:'PUT',body:{speech_backend:'vulkan',vulkan_device:1}}]);
  expect(context.state.runtimes?.openvino?.selected_variant_id).toBe('ov-trial-existing');
});

test('a ready OpenVINO model is selected only by an explicit backend save and preserves the draft across views',async({page})=>{
  const context=await fixture(page);await page.goto(livePrefix+'/settings/#speech-backend');
  const card=page.getByRole('region',{name:'Optional speech backend',exact:true});
  await expect(card.getByRole('option',{name:'OpenVINO · optimized CPU',exact:true})).toHaveJSProperty('disabled',false);
  expect(context.writes).toEqual([]);
  await card.getByRole('combobox',{name:'Speech backend',exact:true}).selectOption('openvino');
  await page.getByRole('group',{name:'Interface view',exact:true}).getByRole('button',{name:'Simple',exact:true}).click();
  await page.getByRole('group',{name:'Interface view',exact:true}).getByRole('button',{name:'Advanced',exact:true}).click();
  await expect(card.getByRole('combobox',{name:'Speech backend',exact:true})).toHaveValue('openvino');expect(context.writes).toEqual([]);
  await card.getByRole('button',{name:'Save speech backend',exact:true}).click();
  await expect.poll(()=>context.writes.length).toBe(1);expect(context.writes[0]).toEqual({path:endpoint,method:'PUT',body:{speech_backend:'openvino'}});
  await expect(card.locator('.speech-backend-saved')).toContainText('OpenVINO');expect(context.heart.requests).toEqual([]);
});

test('shows measured startup headroom before choosing an installed optional backend',async({page})=>{
  const context=await fixture(page),openvino=context.state.runtimes!.openvino!;
  const gib=1024**3;
  Object.assign(openvino,{available_memory_bytes:4.25*gib,recommended_start_memory_bytes:8*gib});
  await page.goto(livePrefix+'/settings/#speech-backend');
  const card=page.getByRole('region',{name:'Optional speech backend',exact:true});
  await card.getByRole('combobox',{name:'Speech backend',exact:true}).selectOption('openvino');
  await expect(card.getByText('Starting OpenVINO needs 8 GiB of system RAM.',{exact:false})).toBeVisible();
  await expect(card.getByText('Keep PyTorch selected for now or free memory and check again.',{exact:false})).toBeVisible();
  expect(context.writes).toEqual([]);
  openvino.available_memory_bytes=9*gib;
  await card.getByRole('button',{name:'Check speech runtime',exact:true}).click();
  await expect(card.getByText('9 GiB available',{exact:true})).toBeVisible();
  await expect(card.getByText('Keep PyTorch selected for now or free memory and check again.',{exact:false})).toHaveCount(0);
  await expect(card.getByRole('combobox',{name:'Speech backend',exact:true})).toHaveValue('openvino');
  expect(context.writes).toEqual([]);
});

test('preparing a completed trial reuses local files and leaves backend activation separate',async({page})=>{
  const context=await fixture(page,false);await page.goto(livePrefix+'/settings/#speech-backend');const card=page.getByRole('region',{name:'Optional speech backend',exact:true});
  await expect(card.getByRole('option',{name:'OpenVINO · optimized CPU · unavailable',exact:true})).toHaveJSProperty('disabled',true);
  expect(context.writes).toEqual([]);await card.getByRole('button',{name:'Prepare OpenVINO from completed trial',exact:true}).click();
  await expect.poll(()=>context.writes.length).toBe(1);expect(context.writes[0]).toEqual({path:`${endpoint}/openvino/provision`,method:'POST',body:{trial_id:'trial-new'}});
  await expect(card.getByRole('combobox',{name:'Speech backend',exact:true})).toHaveValue('pytorch');
  await expect(card.getByRole('option',{name:'OpenVINO · optimized CPU',exact:true})).toHaveJSProperty('disabled',false);
  expect(context.state.requested).toBe('pytorch');expect(context.heart.requests).toEqual([]);
});

test('choosing another prepared model requires its own explicit action and never changes the saved backend',async({page})=>{
  const context=await fixture(page),optimized=context.state.runtimes!.openvino!;optimized.variants.push(model('trial-second','sv'));
  await page.goto(livePrefix+'/settings/#speech-backend');const card=page.getByRole('region',{name:'Optional speech backend',exact:true});
  await card.getByRole('combobox',{name:'Prepared OpenVINO model',exact:true}).selectOption('ov-trial-second');expect(context.writes).toEqual([]);
  await card.getByRole('button',{name:'Select optimized model',exact:true}).click();await expect.poll(()=>context.writes.length).toBe(1);
  expect(context.writes[0]).toEqual({path:`${endpoint}/openvino/variant`,method:'PUT',body:{variant_id:'ov-trial-second'}});
  expect(context.state.requested).toBe('pytorch');await expect(card.getByRole('combobox',{name:'Speech backend',exact:true})).toHaveValue('pytorch');
  await expect(card.getByRole('button',{name:'Save speech backend',exact:true})).toBeDisabled();
});

test('a preparation failure keeps the backend draft and requires a readiness check before retry',async({page})=>{
  const context=await fixture(page,false);context.failPrepare=true;await page.setViewportSize({width:320,height:850});await page.goto(livePrefix+'/settings/#speech-backend');
  const card=page.getByRole('region',{name:'Optional speech backend',exact:true});await card.getByRole('combobox',{name:'Speech backend',exact:true}).selectOption('vulkan');
  await card.getByRole('button',{name:'Prepare OpenVINO from completed trial',exact:true}).click();await expect(card.getByRole('alert')).toContainText('Finish the active speech request');
  await expect(card.getByRole('button',{name:'Prepare OpenVINO from completed trial',exact:true})).toBeDisabled();
  await card.getByRole('button',{name:'Check speech runtime',exact:true}).click();await expect(card.getByRole('button',{name:'Prepare OpenVINO from completed trial',exact:true})).toBeEnabled();
  await expect(card.getByRole('combobox',{name:'Speech backend',exact:true})).toHaveValue('vulkan');expect(context.writes).toHaveLength(1);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
});

test('a completed guided result can be prepared without swapping an existing optimized model or activating OpenVINO',async({page})=>{
  const context=await fixture(page),languages=['en','pl','sv','fr','it','es','de'];
  await page.route(`${HEART}/api/speech-optimizations/openvino`,route=>route.fulfill({headers,json:{experimental:true,tools_ready:true,
    resources:{ready:true,issues:[],available_ram_bytes:12*1024**3,required_ram_bytes:8*1024**3,free_disk_bytes:20*1024**3,required_disk_bytes:10*1024**3},active:[],
    trials:[{id:'trial-new',profile_name:'New Polish voice',language:'pl',status:'complete',message:'Comparison complete.',progress:100,result:{rtf_speedup:2,baseline:{mean_generation_seconds:4,mean_real_time_factor:2},openvino:{mean_generation_seconds:2,mean_real_time_factor:1}}}],
    calibration_prompts:Object.fromEntries(languages.map(code=>[code,[]])),comparison_texts:Object.fromEntries(languages.map(code=>[code,'Fresh comparison.'])),source_url:'https://github.com/scottyeager/OmniVoice',packages:[],qualification:'Diagnostic comparison.'}}));
  await page.goto(livePrefix+'/settings/#runtime-experiments');const next=page.getByRole('region',{name:'Use completed OpenVINO model',exact:true});
  await expect(next.getByRole('button',{name:'Make available as speech backend',exact:true})).toBeEnabled();expect(context.writes).toEqual([]);
  await next.getByRole('button',{name:'Make available as speech backend',exact:true}).click();await expect(next).toContainText('This optimized model is ready in Speech backend.');
  expect(context.writes).toEqual([{path:`${endpoint}/openvino/provision`,method:'POST',body:{trial_id:'trial-new'}}]);
  expect(context.state.requested).toBe('pytorch');expect(context.state.runtimes!.openvino!.selected_variant_id).toBe('ov-trial-existing');
  const choose=next.getByRole('link',{name:'Choose OpenVINO in Speech backend',exact:true});
  await expect(choose).toHaveAttribute('href','#speech-backend');await choose.click();
  const card=page.getByRole('region',{name:'Optional speech backend',exact:true});await expect(card.getByRole('combobox',{name:'Prepared OpenVINO model',exact:true})).toHaveValue('ov-trial-existing');
  expect(context.heart.requests).toEqual([]);
});

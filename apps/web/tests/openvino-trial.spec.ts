import {test,expect,type Page} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';

const endpoint='/api/speech-optimizations/openvino',headers={'Access-Control-Allow-Origin':'*'};
const languages=['en','pl','sv','fr','it','es','de'];
const status=()=>({experimental:true,tools_ready:false,
  resources:{ready:true,issues:[] as string[],available_ram_bytes:12*1024**3,required_ram_bytes:8*1024**3,free_disk_bytes:20*1024**3,required_disk_bytes:10*1024**3},
  active:[] as string[],trials:[] as Array<Record<string,unknown>>,
  calibration_prompts:Object.fromEntries(languages.map(code=>[code,Array.from({length:10},(_,index)=>`${code} Representative sentence number ${index+1}.`)])),
  comparison_texts:Object.fromEntries(languages.map(code=>[code,`${code} A fresh comparison sentence.`])),
  source_url:'https://github.com/scottyeager/OmniVoice',packages:['openvino==2026.4.1'],qualification:'AMD benefit is unverified.'});

async function fixture(page:Page,mode:'simple'|'advanced'='advanced'){
  const heart=await mockHeart(page,{interfaceMode:mode});
  const state=status(),writes:Array<{path:string;body:Record<string,unknown>}>=[];let reads=0;
  await page.route(`${HEART}/api/profiles`,route=>route.fulfill({headers,json:[{id:'voice-polish',name:'My Polish voice',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1,generation:{language_id:'pl'}}]}));
  await page.route(`${HEART}${endpoint}**`,async route=>{
    const request=route.request(),path=new URL(request.url()).pathname;
    if(request.method()==='GET'){reads++;await route.fulfill({headers,json:state});return;}
    const body=request.postData()?request.postDataJSON():{};writes.push({path,body});
    if(path.endsWith('/cancel')){state.active=[];state.trials[0]={...state.trials[0],status:'cancelled',message:'Stopped; retained completed files.'};await route.fulfill({headers,json:state.trials[0]});return;}
    const row={id:'trial-1',profile_name:'My Polish voice',language:body.language,status:'running',message:'Capturing selected-language calibration',progress:null,stage_index:3};
    state.trials=[row];state.active=['trial-1'];await route.fulfill({headers,status:202,json:row});
  });
  return{heart,state,writes,get reads(){return reads;}};
}

test('OpenVINO is Advanced only and opening it never installs tools or starts a trial',async({page})=>{
  const context=await fixture(page,'simple');await page.goto('/settings/#runtime-experiments');
  const card=page.getByRole('region',{name:'Experimental OpenVINO trial',exact:true});
  await expect(card).toHaveCount(0);expect(context.reads).toBe(0);
  await page.getByRole('group',{name:'Interface view',exact:true}).getByRole('button',{name:'Advanced',exact:true}).click();
  await expect(card).toBeVisible();await expect(card.getByRole('combobox',{name:'OpenVINO trial language',exact:true})).toHaveValue('pl');
  await expect(card.getByRole('button',{name:'Prepare and run local trial',exact:true})).toBeDisabled();
  expect(context.writes).toEqual([]);expect(context.heart.requests).toEqual([]);
});

test('an explicit trial uses the selected language corpus and can be cancelled with retained history',async({page})=>{
  const context=await fixture(page);await page.goto('/settings/#runtime-experiments');
  const card=page.getByRole('region',{name:'Experimental OpenVINO trial',exact:true});
  await card.getByRole('combobox',{name:'OpenVINO trial language',exact:true}).selectOption('sv');
  await card.getByText('Calibration and comparison sentences',{exact:true}).click();
  await expect(card.getByRole('textbox',{name:'OpenVINO calibration prompts',exact:true})).toHaveValue(/^sv Representative/u);
  await expect(card.getByRole('textbox',{name:'OpenVINO comparison sentence',exact:true})).toHaveValue('sv A fresh comparison sentence.');
  await card.getByRole('checkbox',{name:'Install the pinned trial tools',exact:false}).check();
  await card.getByRole('button',{name:'Prepare and run local trial',exact:true}).click();
  await expect.poll(()=>context.writes.length).toBe(1);
  expect(context.writes[0]).toMatchObject({path:`${endpoint}/trials`,body:{profile_id:'voice-polish',language:'sv',num_step:16,seed:42,threads:8,repetitions:1,calibration_steps:16,install_tools:true,test_text:'sv A fresh comparison sentence.'}});
  expect((context.writes[0].body.calibration_prompts as string[])).toHaveLength(10);
  await expect(card).toContainText('This stage has no reliable percentage yet.');
  await card.getByRole('button',{name:'Cancel OpenVINO trial',exact:true}).click();
  await expect(card).toContainText('Stopped; retained completed files.');
  expect(context.writes.map(row=>row.path)).toEqual([`${endpoint}/trials`,`${endpoint}/trials/trial-1/cancel`]);
  expect(context.heart.requests).toEqual([]);
});

test('resource blockers explain recovery and keep a trial disabled on narrow screens',async({page})=>{
  const context=await fixture(page);context.state.resources.ready=false;context.state.resources.issues=['Free at least 8 GB of RAM before export. Release idle models and close other apps.'];
  await page.setViewportSize({width:320,height:800});await page.goto('/settings/#runtime-experiments');
  const card=page.getByRole('region',{name:'Experimental OpenVINO trial',exact:true});
  await expect(card).toContainText('Free at least 8 GB of RAM before export.');
  await card.getByRole('checkbox',{name:'Install the pinned trial tools',exact:false}).check();
  await expect(card.getByRole('button',{name:'Prepare and run local trial',exact:true})).toBeDisabled();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  expect(context.writes).toEqual([]);
});

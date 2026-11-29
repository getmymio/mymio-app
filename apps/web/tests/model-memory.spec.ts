import {test,expect,type Page} from '@playwright/test';
import type {ModelMemoryPreferences,ModelMemoryStatus} from '../src/components/model-memory-settings';
import {HEART,mockHeart} from './heart-fixture';

const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET, PUT, POST, OPTIONS'};
type Failure={status:number;detail:string};
async function memoryHeart(page:Page,options:{busy?:boolean;legacy?:boolean;beforeWrite?:(kind:'save'|'release')=>Promise<Failure|void>}={}){
  const heart=await mockHeart(page);
  const state:ModelMemoryStatus={settings:{speech_mode:'auto',ai_mode:'auto',idle_minutes:5,ai_cpu_threads:0,speech_cpu_mode:'auto',speech_cpu_threads:0,ai_device:'auto',ai_gpu_layers:-1,audio_cpu_threads:0,caption_device:'cpu'},speech:{loaded:true,busy:false,checkpoint_id:'omnivoice',device:'cpu',alignment_loaded:true,cpu_optimization:{requested_mode:'auto',mode:'fp32',message:'Native OmniVoice uses full precision SDPA.'}},ai:{model_loaded:true,busy:false,model_id:'qwen3-0.6b-q8',model_name:'Qwen3 0.6B',worker_running:true,cpu_threads:0,effective_cpu_threads:4,loaded_cpu_threads:4},busy:options.busy??false,cpu_count:8};
  if(options.legacy)delete state.settings.speech_cpu_mode;
  await page.route(`${HEART}/api/settings/model-memory**`,async route=>{
    const method=route.request().method();
    if(method==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    if(method==='PUT'||method==='POST'){
      const kind=method==='PUT'?'save':'release',body=method==='PUT'?route.request().postDataJSON():{};
      heart.requests.push({path:new URL(route.request().url()).pathname,body});
      const failure=await options.beforeWrite?.(kind);
      if(failure){await route.fulfill({headers,status:failure.status,contentType:'application/json',body:JSON.stringify({detail:failure.detail})});return;}
      if(kind==='save'){
        expect(Object.keys(body).length).toBeGreaterThan(0);
        expect(Object.keys(body).every(field=>field in state.settings||field==='speech_cpu_mode')).toBe(true);
        const previousPrecision=state.settings.speech_cpu_mode??'auto',previousCpu=state.speech.cpu_optimization;
        state.settings={...state.settings,...body} as ModelMemoryPreferences;
        state.ai.cpu_threads=state.settings.ai_cpu_threads;
        state.ai.effective_cpu_threads=Math.min(state.settings.ai_cpu_threads||4,state.cpu_count);
        if(state.settings.speech_mode==='cold')state.speech.loaded=false;
        state.speech.cpu_optimization={requested_mode:state.settings.speech_cpu_mode,
          mode:state.speech.device?.startsWith('cuda')||state.speech.device?.startsWith('mps')?'inactive':state.speech.loaded?previousCpu?.mode??'fp32':state.settings.speech_cpu_mode==='int8'?'pending':'fp32',
          message:previousPrecision!==state.settings.speech_cpu_mode?'The selected precision applies to the next speech request. The currently loaded model keeps its existing precision.':previousCpu?.message};
        if(state.settings.ai_mode==='cold')state.ai.model_loaded=false;
      }else{state.speech.loaded=false;state.speech.alignment_loaded=false;state.ai.model_loaded=false;state.ai.loaded_cpu_threads=null;}
    }
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(state)});
  });
  return{...heart,state};
}
const panel=(page:Page)=>page.getByRole('region',{name:'Model memory and speed',exact:true});

test('shows low available RAM and keeps memory changes explicit',async({page})=>{
  const heart=await memoryHeart(page);
  heart.state.host_memory={available_bytes:1024**3,speech_auto_release_below_bytes:2*1024**3};
  await page.goto(livePrefix+'/settings/#model-memory');
  const settings=panel(page);
  await expect(settings.getByText('1 GiB available',{exact:true})).toBeVisible();
  await expect(settings).toContainText('Mymio can release idle speech earlier when available system RAM falls below 2 GiB.');
  expect(heart.requests).toEqual([]);
  await settings.getByRole('combobox',{name:'Speech model memory',exact:true}).selectOption('cold');
  await expect(settings).toContainText('The next request takes longer while the model loads.');
  expect(heart.requests).toEqual([]);
});

test('saves independent Hot/Cold choices only after acknowledgment and restores saved settings',async({page})=>{
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const heart=await memoryHeart(page,{beforeWrite:async()=>{await gate;}});
  await page.goto(livePrefix+'/settings/#model-memory');
  const settings=panel(page),speech=settings.getByRole('combobox',{name:'Speech model memory',exact:true}),ai=settings.getByRole('combobox',{name:'AI model memory',exact:true});
  await expect(speech).toHaveValue('auto');
  await expect(ai).toHaveValue('auto');
  await expect(settings.getByText('OmniVoice',{exact:true})).toBeVisible();
  await expect(settings.getByText('Qwen3 0.6B',{exact:true})).toBeVisible();
  await speech.selectOption('hot');await ai.selectOption('cold');
  await expect(settings.getByRole('spinbutton',{name:'Automatic model idle timeout',exact:true})).toHaveCount(0);
  await settings.getByText('AI processor and threads',{exact:true}).click();
  await settings.getByRole('spinbutton',{name:'AI CPU threads',exact:true}).fill('32');
  expect(heart.requests).toEqual([]);
  await settings.getByRole('button',{name:'Save model memory',exact:true}).click();
  await expect.poll(()=>heart.requests.length).toBe(1);
  await expect(speech).toBeDisabled();
  await expect(settings.getByRole('button',{name:'Release model memory',exact:true})).toBeDisabled();
  await expect(settings.getByText('Qwen3 0.6B',{exact:true})).toBeVisible();
  expect(heart.state.settings.ai_mode).toBe('auto');
  release();
  await expect(settings.getByText('No AI model loaded',{exact:true})).toBeVisible();
  await expect(settings).toContainText('Model memory preferences saved.');
  await expect(settings).toContainText('AI CPU threads (next load): 8');
  await expect(settings).not.toContainText('Current AI CPU threads:');
  expect(heart.requests).toEqual([{path:'/api/settings/model-memory',body:{speech_mode:'hot',ai_mode:'cold',ai_cpu_threads:32}}]);
  await page.reload();
  await expect(speech).toHaveValue('hot');await expect(ai).toHaveValue('cold');
  await settings.getByText('AI processor and threads',{exact:true}).click();
  await expect(settings.getByRole('spinbutton',{name:'AI CPU threads',exact:true})).toHaveValue('32');
  await expect(settings.getByRole('button',{name:'Save model memory',exact:true})).toBeDisabled();
  await expect(settings).toContainText('memory mode does not change its quality');
  expect(heart.requests).toHaveLength(1);
});

test('checks AI hardware on request and saves GPU offload and audio CPU limits independently',async({page})=>{
  const heart=await memoryHeart(page);
  let probes=0;
  await page.route(`${HEART}/api/settings/model-memory/ai-devices`,async route=>{
    probes++;
    await route.fulfill({headers,json:{runtime_available:true,cpu_name:'AMD Ryzen',effective_device:'vulkan',message:null,gpu_backends:[
      {id:'vulkan',available:true,reason:null,devices:[{name:'Vulkan0',description:'AMD Radeon'}]},
      {id:'cuda',available:false,reason:'This GGUF build has no CUDA device. CPU remains available.',devices:[]},
    ]}});
  });
  await page.goto(livePrefix+'/settings/#model-memory');
  const settings=panel(page);
  await settings.getByText('AI processor and threads',{exact:true}).click();
  const selector=settings.getByRole('combobox',{name:'AI processor',exact:true});
  await expect(selector.getByRole('option',{name:'Vulkan · check hardware',exact:true})).toHaveJSProperty('disabled',true);
  expect(probes).toBe(0);
  await settings.getByRole('button',{name:'Check AI devices',exact:true}).click();
  const hardware=settings.getByRole('region',{name:'AI hardware check',exact:true});
  await expect(hardware).toContainText('AMD Radeon');
  await expect(hardware).toContainText('CPU remains available.');
  await expect(selector.getByRole('option',{name:'NVIDIA CUDA · unavailable',exact:true})).toHaveJSProperty('disabled',true);
  await selector.selectOption('vulkan');
  await settings.getByRole('spinbutton',{name:'AI GPU layers',exact:true}).fill('12');
  await settings.getByText('Recording analysis and word timing',{exact:true}).click();
  await settings.getByRole('spinbutton',{name:'Audio analysis CPU threads',exact:true}).fill('4');
  await settings.getByRole('combobox',{name:'Whisper Tiny caption processor',exact:true}).selectOption('auto');
  expect(heart.requests).toEqual([]);
  await settings.getByRole('button',{name:'Save model memory',exact:true}).click();
  await expect.poll(()=>heart.state.settings).toMatchObject({ai_device:'vulkan',ai_gpu_layers:12,audio_cpu_threads:4,caption_device:'auto'});
  await page.reload();
  await settings.getByText('AI processor and threads',{exact:true}).click();
  await expect(selector).toHaveValue('vulkan');
  await expect(settings.getByRole('spinbutton',{name:'AI GPU layers',exact:true})).toHaveValue('12');
  expect(probes).toBe(1);
});

test('refresh keeps the local memory draft and adopts settings saved elsewhere',async({page})=>{
  const heart=await memoryHeart(page);
  await page.goto(livePrefix+'/settings/#model-memory');
  const settings=panel(page),speech=settings.getByRole('combobox',{name:'Speech model memory',exact:true});
  await speech.selectOption('hot');
  heart.state.settings.audio_cpu_threads=3;
  await settings.getByRole('button',{name:'Refresh loaded models',exact:true}).click();
  await settings.getByText('Recording analysis and word timing',{exact:true}).click();
  await expect(settings.getByRole('spinbutton',{name:'Audio analysis CPU threads',exact:true})).toHaveValue('3');
  await expect(speech).toHaveValue('hot');
  await settings.getByRole('button',{name:'Save model memory',exact:true}).click();
  await expect.poll(()=>heart.requests).toEqual([{path:'/api/settings/model-memory',body:{speech_mode:'hot'}}]);
  expect(heart.state.settings.audio_cpu_threads).toBe(3);
});

test('keeps editable drafts and confirmed loaded states through busy refreshes and rejected writes',async({page})=>{
  let rejectSave=true,rejectRelease=true;
  const heart=await memoryHeart(page,{busy:true,beforeWrite:async kind=>{
    if(kind==='save'&&rejectSave){rejectSave=false;return{status:409,detail:'AI generation started. Finish the current job first.'};}
    if(kind==='release'&&rejectRelease){rejectRelease=false;return{status:409,detail:'Speech generation is running. Model memory was kept.'};}
  }});
  await page.goto(livePrefix+'/settings/#model-memory');
  const settings=panel(page),speech=settings.getByRole('combobox',{name:'Speech model memory',exact:true}),save=settings.getByRole('button',{name:'Save model memory',exact:true}),free=settings.getByRole('button',{name:'Release model memory',exact:true});
  await speech.selectOption('hot');
  await settings.getByText('AI processor and threads',{exact:true}).click();
  await settings.getByRole('spinbutton',{name:'AI CPU threads',exact:true}).fill('32');
  await expect(save).toBeDisabled();await expect(free).toBeDisabled();
  await expect(settings).toContainText('Your draft can stay here.');
  heart.state.busy=false;
  await settings.getByRole('button',{name:'Refresh model memory',exact:true}).click();
  await expect(speech).toHaveValue('hot');await expect(save).toBeEnabled();
  await save.click();
  await expect(settings.getByRole('alert')).toContainText('AI generation started.');
  await expect(speech).toHaveValue('hot');
  await expect(settings.getByText('OmniVoice',{exact:true})).toBeVisible();
  expect(heart.state.settings.speech_mode).toBe('auto');
  await save.click();
  await expect(settings).toContainText('Model memory preferences saved.');
  await expect(settings).toContainText('Current AI CPU threads: 4');
  await expect(settings).toContainText('AI CPU threads (next load): 8');
  await expect(settings).toContainText('Word timing model is also in memory.');
  expect(heart.state.settings.speech_mode).toBe('hot');
  await free.click();
  await expect(settings.getByRole('alert')).toContainText('Model memory was kept.');
  await expect(settings.getByText('OmniVoice',{exact:true})).toBeVisible();
  await expect(settings.getByText('Qwen3 0.6B',{exact:true})).toBeVisible();
  await free.click();
  await expect(settings.getByText('No speech model loaded',{exact:true})).toBeVisible();
  await expect(settings.getByText('No AI model loaded',{exact:true})).toBeVisible();
  await expect(settings).not.toContainText('Word timing model is also in memory.');
  expect(heart.requests.map(item=>item.path)).toEqual(['/api/settings/model-memory','/api/settings/model-memory','/api/settings/model-memory/release','/api/settings/model-memory/release']);
});

test('releases idle models without saving a pending preference draft or starting any generation',async({page})=>{
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const heart=await memoryHeart(page,{beforeWrite:async()=>{await gate;}});
  await page.goto(livePrefix+'/settings/#model-memory');
  const settings=panel(page),ai=settings.getByRole('combobox',{name:'AI model memory',exact:true});
  await ai.selectOption('hot');
  await settings.getByRole('button',{name:'Release model memory',exact:true}).click();
  await expect.poll(()=>heart.requests.length).toBe(1);
  await expect(settings.getByText('Qwen3 0.6B',{exact:true})).toBeVisible();
  await expect(settings.getByRole('button',{name:'Refresh loaded models',exact:true})).toBeDisabled();
  release();
  await expect(settings.getByText('No AI model loaded',{exact:true})).toBeVisible();
  await expect(ai).toHaveValue('hot');
  await expect(settings).toContainText('Unsaved model memory changes');
  await expect(settings).toContainText('Idle model memory released. Downloaded models and saved preferences are kept.');
  await expect(settings.getByRole('button',{name:'Save model memory',exact:true})).toBeEnabled();
  expect(heart.state.settings.ai_mode).toBe('auto');
  expect(heart.requests).toEqual([{path:'/api/settings/model-memory/release',body:{}}]);
  await settings.getByRole('button',{name:'Refresh loaded models',exact:true}).click();
  await expect(ai).toHaveValue('hot');
  await settings.getByRole('button',{name:'Discard memory draft',exact:true}).click();
  await expect(ai).toHaveValue('auto');
  expect(heart.requests).toHaveLength(1);
});

test('recovers an unavailable endpoint and keeps accessible numeric settings within bounds on a narrow screen',async({page})=>{
  await page.setViewportSize({width:320,height:900});
  const heart=await memoryHeart(page);
  let unavailable=true;
  await page.route(`${HEART}/api/settings/model-memory`,async route=>{if(unavailable)await route.abort('connectionrefused');else await route.fallback();});
  await page.goto(livePrefix+'/settings/#model-memory');
  const settings=panel(page);
  await expect(settings.getByRole('alert')).toContainText('Mymio Heart is unreachable');
  await expect(settings.getByRole('combobox')).toHaveCount(0);
  await expect(settings.getByText('No AI model loaded',{exact:true})).toHaveCount(0);
  unavailable=false;
  await settings.getByRole('button',{name:'Retry model memory',exact:true}).click();
  const timeout=settings.getByRole('spinbutton',{name:'Automatic model idle timeout',exact:true}),save=settings.getByRole('button',{name:'Save model memory',exact:true});
  await expect(timeout).toHaveValue('5');await timeout.fill('0');
  await expect(settings.getByRole('alert')).toContainText('1 to 60 minutes');await expect(save).toBeDisabled();
  await timeout.fill('60');
  await settings.getByText('AI processor and threads',{exact:true}).click();
  const threads=settings.getByRole('spinbutton',{name:'AI CPU threads',exact:true});
  await threads.focus();await expect(threads).toBeFocused();await threads.fill('65');
  await expect(settings.getByRole('alert')).toContainText('0 to 64');await expect(save).toBeDisabled();
  await threads.fill('0');await save.click();
  await expect(settings).toContainText('Model memory preferences saved.');
  await expect(threads).toHaveValue('0');
  await expect(settings).toContainText('0 chooses the thread budget automatically.');
  expect(heart.state.settings.idle_minutes).toBe(60);
  expect(heart.requests).toHaveLength(1);
  const bounds=await settings.evaluate(element=>({left:element.getBoundingClientRect().left,right:element.getBoundingClientRect().right,width:window.innerWidth,document:document.documentElement.scrollWidth}));
  expect(bounds.left).toBeGreaterThanOrEqual(0);expect(bounds.right).toBeLessThanOrEqual(bounds.width);expect(bounds.document).toBeLessThanOrEqual(bounds.width);
});

test('keeps native full precision and recoverable CPU thread choices while retaining memory preferences',async({page})=>{
  await page.setViewportSize({width:320,height:900});
  let reject=true;
  const heart=await memoryHeart(page,{legacy:true,beforeWrite:async kind=>{
    if(kind==='save'&&reject){reject=false;return{status:409,detail:'Speech is running. Wait before changing CPU processing.'};}
  }});
  heart.state.speech.loaded=false;
  heart.state.speech.device='not loaded';
  heart.state.speech.cpu_optimization={requested_mode:'auto',mode:'fp32',message:'Native OmniVoice SDPA.'};
  await page.goto(livePrefix+'/settings/#model-memory');
  const settings=panel(page);
  await settings.getByText('Advanced speech CPU options',{exact:true}).click();
  await expect(settings.getByRole('combobox',{name:'CPU speech optimization',exact:true})).toHaveCount(0);
  await expect(settings.getByRole('combobox',{name:'Speech CPU precision',exact:true})).toHaveValue('auto');
  await expect(settings).toContainText('OmniVoice uses full precision with native SDPA');
  const threads=settings.getByRole('spinbutton',{name:'Speech CPU threads',exact:true});
  await expect(threads).toHaveValue('0');await threads.fill('12');
  expect(heart.requests).toEqual([]);
  await settings.getByRole('button',{name:'Save model memory',exact:true}).click();
  await expect(settings.getByRole('alert')).toContainText('Speech is running.');
  await expect(threads).toHaveValue('12');
  heart.state.speech.loaded=true;heart.state.speech.device='cpu';
  await settings.getByRole('button',{name:'Refresh loaded models',exact:true}).click();
  await expect(threads).toHaveValue('12');
  await expect(settings).toContainText('Current CPU processing: Full precision.');
  await settings.getByRole('button',{name:'Save model memory',exact:true}).click();
  await expect(settings).toContainText('Model memory preferences saved.');
  expect(heart.state.settings).toMatchObject({speech_mode:'auto',ai_mode:'auto',idle_minutes:5,ai_cpu_threads:0,speech_cpu_threads:12,ai_device:'auto',ai_gpu_layers:-1,audio_cpu_threads:0,caption_device:'cpu'});
  expect(heart.requests).toHaveLength(2);
  await page.reload();
  await settings.getByText('Advanced speech CPU options',{exact:true}).click();
  await expect(threads).toHaveValue('12');await threads.fill('4');
  await settings.getByRole('button',{name:'Discard memory draft',exact:true}).click();
  await expect(threads).toHaveValue('12');
  expect(heart.requests).toHaveLength(2);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});

test('opts into INT8 explicitly and preserves the draft through a rejected save and refresh',async({page})=>{
  let reject=true;
  const heart=await memoryHeart(page,{beforeWrite:async kind=>{
    if(kind==='save'&&reject){reject=false;return{status:409,detail:'Speech started. Finish the current request first.'};}
  }});
  await page.goto(livePrefix+'/settings/#model-memory');
  const settings=panel(page),precision=settings.getByRole('combobox',{name:'Speech CPU precision',exact:true});
  await settings.getByText('Advanced speech CPU options',{exact:true}).click();
  await expect(precision).toHaveValue('auto');
  await expect(precision.getByRole('option',{name:'Full precision — recommended',exact:true})).toHaveAttribute('value','auto');
  await precision.selectOption('int8');
  await expect(settings).toContainText('possible change to pronunciation or voice matching');
  await expect(settings).toContainText('Listen for missing words');
  expect(heart.requests).toEqual([]);
  expect(heart.state.settings.speech_cpu_mode).toBe('auto');
  await settings.getByRole('button',{name:'Save model memory',exact:true}).click();
  await expect(settings.getByRole('alert')).toContainText('Speech started.');
  await expect(precision).toHaveValue('int8');
  expect(heart.state.settings.speech_cpu_mode).toBe('auto');
  await settings.getByRole('button',{name:'Refresh loaded models',exact:true}).click();
  await expect(precision).toHaveValue('int8');
  await expect(settings).toContainText('Current CPU processing: Full precision.');
  await settings.getByRole('button',{name:'Save model memory',exact:true}).click();
  await expect(settings).toContainText('Model memory preferences saved.');
  await expect(settings.getByText('OmniVoice',{exact:true})).toBeVisible();
  await expect(settings).toContainText('Current CPU processing: Full precision.');
  await expect(settings).toContainText('The selected precision applies to the next speech request.');
  expect(heart.state.speech.loaded).toBe(true);
  expect(heart.state.settings.speech_cpu_mode).toBe('int8');
  expect(heart.requests).toHaveLength(2);
  await page.reload();
  await settings.getByText('Advanced speech CPU options',{exact:true}).click();
  await expect(precision).toHaveValue('int8');
  await expect(settings).toContainText('Current CPU processing: Full precision.');
  await expect(settings.getByText('OmniVoice',{exact:true})).toBeVisible();
  await expect(settings.getByRole('button',{name:'Save model memory',exact:true})).toBeDisabled();
  expect(heart.requests).toHaveLength(2);
});

for(const savedPrecision of ['int8','compatible'] as const)test(`Simple memory edits preserve saved ${savedPrecision} precision and an Advanced thread draft`,async({page})=>{
  const heart=await memoryHeart(page);
  heart.state.settings.speech_cpu_mode=savedPrecision;
  heart.state.speech.cpu_optimization={requested_mode:savedPrecision,mode:savedPrecision==='int8'?'int8':'fp32'};
  await page.goto(livePrefix+'/settings/#model-memory');
  const settings=panel(page),precision=settings.getByRole('combobox',{name:'Speech CPU precision',exact:true});
  await settings.getByText('Advanced speech CPU options',{exact:true}).click();
  await expect(precision).toHaveValue(savedPrecision);
  await settings.getByRole('spinbutton',{name:'Speech CPU threads',exact:true}).fill('3');
  await page.getByRole('group',{name:'Interface view',exact:true}).getByRole('button',{name:'Simple',exact:true}).click();
  await expect(precision).toBeHidden();
  await settings.getByRole('combobox',{name:'Speech model memory',exact:true}).selectOption('hot');
  await settings.getByRole('button',{name:'Save model memory',exact:true}).click();
  await expect(settings).toContainText('Model memory preferences saved.');
  expect(heart.state.settings).toMatchObject({speech_mode:'hot',speech_cpu_mode:savedPrecision,speech_cpu_threads:3});
  expect(heart.requests).toHaveLength(1);
  await page.getByRole('group',{name:'Interface view',exact:true}).getByRole('button',{name:'Advanced',exact:true}).click();
  await expect(precision).toHaveValue(savedPrecision);
  await expect(settings.getByRole('spinbutton',{name:'Speech CPU threads',exact:true})).toHaveValue('3');
  await page.reload();
  await settings.getByText('Advanced speech CPU options',{exact:true}).click();
  await expect(precision).toHaveValue(savedPrecision);
});

test('keeps CPU precision unavailable on GPU without clearing the saved choice',async({page})=>{
  const heart=await memoryHeart(page);
  heart.state.speech.device='cuda:0';heart.state.settings.speech_cpu_mode='int8';
  heart.state.speech.cpu_optimization={requested_mode:'int8',mode:'inactive'};
  await page.goto(livePrefix+'/settings/#model-memory');
  const settings=panel(page),precision=settings.getByRole('combobox',{name:'Speech CPU precision',exact:true});
  await settings.getByText('Advanced speech CPU options',{exact:true}).click();
  await expect(precision).toHaveValue('int8');await expect(precision).toBeDisabled();
  await expect(settings).toContainText('Speech CPU precision is unavailable while speech uses CUDA:0');
  await expect(settings).toContainText('your saved CPU preference is kept');
  await settings.getByRole('combobox',{name:'AI model memory',exact:true}).selectOption('hot');
  await settings.getByRole('button',{name:'Save model memory',exact:true}).click();
  await expect(settings).toContainText('Model memory preferences saved.');
  expect(heart.state.settings.speech_cpu_mode).toBe('int8');
  heart.state.speech.device='cpu';heart.state.speech.cpu_optimization={requested_mode:'int8',mode:'int8'};
  await settings.getByRole('button',{name:'Refresh loaded models',exact:true}).click();
  await expect(precision).toBeEnabled();await expect(precision).toHaveValue('int8');
  await expect(settings).toContainText('Current CPU processing: Experimental INT8.');
  expect(heart.requests).toHaveLength(1);
});

test('checks the effective device before enabling CPU precision when speech has not loaded',async({page})=>{
  const heart=await memoryHeart(page);
  heart.state.speech.loaded=false;heart.state.speech.device='not loaded';
  await page.route(`${HEART}/api/health`,route=>route.fulfill({headers,contentType:'application/json',body:JSON.stringify({status:'ok',engine_available:true,device:'cuda',training_available:true})}));
  await page.goto(livePrefix+'/settings/#model-memory');
  const settings=panel(page),precision=settings.getByRole('combobox',{name:'Speech CPU precision',exact:true});
  await settings.getByText('Advanced speech CPU options',{exact:true}).click();
  await expect(precision).toHaveValue('auto');await expect(precision).toBeDisabled();
  await expect(settings).toContainText('Speech CPU precision is unavailable while speech uses CUDA');
  expect(heart.requests).toEqual([]);
});

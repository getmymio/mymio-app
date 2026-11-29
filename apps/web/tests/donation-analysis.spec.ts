import {test,expect,type Page} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';
import {AUTO_REPAIR_MODEL,defaultAnalysis,type AnalysisSettings,type AnalysisPreview,type RecentAnalysis} from '../src/lib/donation-analysis';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET, PUT, POST, OPTIONS'};
const emote={id:'66a5d0c14c8f65f8aba1b00a',name:'KEKW',url:'https://cdn.7tv.app/emote/66a5d0c14c8f65f8aba1b00a/2x.webp',static_url:'https://cdn.7tv.app/emote/66a5d0c14c8f65f8aba1b00a/2x_static.webp',animated:true};
const polishRepairModel='bielik-1.5b-v3-q4';
type Write={path:string;body:Record<string,unknown>};
async function analysisHeart(page:Page){
  const heart=await mockHeart(page);
  const control={settings:structuredClone(defaultAnalysis),writes:[] as Write[],previewError:'',saveError:'',loadError:'',syncError:'',ready:true,polishReady:false,polishRouting:false,recent:[] as RecentAnalysis[],recentReads:0,gate:null as Promise<void>|null,
    cache:{source:'global',set_id:'global',set_name:'Global emotes',updated_at:'2026-11-05T18:00:00Z',emotes:[] as typeof emote[],count:0,sets:[]},download:null as {id:string;kind:string;status:string;message:string;progress:number;result:Record<string,unknown>|null}|null};
  const preview=(text:string,settings:AnalysisSettings):AnalysisPreview=>{
    const repaired=settings.enabled&&(settings.repair_diacritics||settings.repair_spaces)
      ?text.replace('Czescwszystkim','Cześć wszystkim').replace(/Dziekuje(za)?/gu,(_,za)=>za?'Dziękuję za':'Dziękuję')
      :text;
    const laugh=settings.express_reactions!==false&&settings.emoji_mode!=='skip'?'[laughter]':'';
    let spoken=repaired.replaceAll(':)','').replaceAll('❤️','').replaceAll('😂',laugh).replace(/\s+/g,' ').trim();
    if(settings.enabled&&settings.seven_tv_mode==='speak')spoken=spoken.replace('KEKW',settings.seven_tv_pronunciations.KEKW||(settings.express_reactions!==false?'[laughter]':'śmiech'));
    return{version:1,original_text:text,repaired_text:repaired,spoken_text:spoken,
      changes:repaired!==text?[{kind:'language_repair',before:text,after:repaired}]:[],warnings:settings.repair_spaces?['Spacing repair can be ambiguous; the original message is retained.']:[],
      repair:{requested:settings.repair_diacritics||settings.repair_spaces,available:control.ready,applied:repaired!==text,model_id:settings.model_id,reason:null},emotes:control.cache.emotes};
  };
  await page.route('https://cdn.7tv.app/**',route=>route.fulfill({contentType:'image/png',body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO/aQd8AAAAASUVORK5CYII=','base64')}));
  await page.route(`${HEART}/api/donation-analysis/**`,async route=>{
    const request=route.request(),url=new URL(request.url()),path=url.pathname;
    const json=(value:unknown,status=200)=>route.fulfill({headers,status,json:value});
    if(request.method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    if(request.method()==='GET'){
      if(path.endsWith('/settings')){await json(control.loadError?{detail:control.loadError}:control.settings,control.loadError?503:200);return;}
      if(path.endsWith('/status')){
        const polish=control.polishRouting&&(url.searchParams.get('language')??control.settings.language)==='pl'&&(url.searchParams.get('model_id')??control.settings.model_id)===AUTO_REPAIR_MODEL;
        const effective=polish&&control.polishReady?polishRepairModel:'qwen3-0.6b-q8';
        const models=[{id:'qwen3-0.6b-q8',name:'Qwen3 0.6B',ready:control.ready,downloadable:true,size_bytes:640000000,language_codes:['en','pl','de','fr','it','sv','es']}];
        if(control.polishRouting)models.push({id:polishRepairModel,name:'Bielik 1.5B',ready:control.polishReady,downloadable:true,size_bytes:1030000000,language_codes:['pl']});
        await json({runtime_available:true,repair_available:control.ready||polish&&control.polishReady,model_id:effective,models,
          requested_model_id:polish?polishRepairModel:'qwen3-0.6b-q8',selected_model_id:control.ready||polish&&control.polishReady?effective:null,
          model_selection_reason:polish?'Automatic prefers Bielik for Polish.':null,message:control.ready?null:'Choose a downloaded local model to repair language.'});return;
      }
      if(path.endsWith('/recent')){control.recentReads++;await json(control.recent);return;}
      if(path.endsWith('/7tv')){await json(control.cache);return;}
    }
    const body=request.postDataJSON();control.writes.push({path,body});
    if(path.endsWith('/settings')){
      await control.gate;
      if(control.saveError){await json({detail:control.saveError},409);return;}
      control.settings=structuredClone(body);await json(control.settings);return;
    }
    if(path.endsWith('/preview')){await json(control.previewError?{detail:control.previewError}:preview(body.text,body.settings),control.previewError?503:200);return;}
    if(path.endsWith('/7tv/sync')){
      if(control.syncError){await json({detail:control.syncError},422);return;}
      control.cache={...control.cache,source:body.source,emotes:[emote],count:1};await json(control.cache);return;
    }
    await json({detail:'Unexpected analysis request'},404);
  });
  await page.route(`${HEART}/api/chat/models/*/download`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    const path=new URL(route.request().url()).pathname;
    control.writes.push({path,body:route.request().postDataJSON()});
    control.download={id:'analysis-model-download',kind:`chat:model:${path.split('/').at(-2)}`,status:'queued',progress:0,message:'Downloading selected repair model.',result:null};
    await route.fulfill({headers,status:202,json:control.download});
  });
  await page.route(`${HEART}/api/jobs/analysis-model-download`,async route=>route.fulfill({headers,json:control.download}));
  return{...heart,control,preview};
}
const hub=(page:Page)=>page.getByRole('region',{name:'Donation analysis hub',exact:true});

test('expressive reading stays a draft and its Polish example is only analysed privately',async({page})=>{
  const heart=await analysisHeart(page);
  Object.assign(heart.control.settings,{express_reactions:false,emoji_mode:'skip',emoticon_mode:'skip'});
  await page.goto('/streamer/?tab=analysis');const view=hub(page);
  await expect(view.getByRole('button',{name:'Expressive reading',exact:true})).toBeEnabled();
  const saved=structuredClone(heart.control.settings);
  await view.getByRole('button',{name:'Expressive reading',exact:true}).click();
  await expect(view.getByRole('checkbox',{name:'Express reactions as sounds',exact:true})).toBeChecked();
  await expect(view.getByRole('combobox',{name:'Emoji in speech',exact:true})).toHaveValue('reaction');
  await expect(view.getByRole('combobox',{name:'Text faces in speech',exact:true})).toHaveValue('reaction');
  await expect(view.getByRole('checkbox',{name:'Restore missing spaces',exact:true})).toBeChecked();
  expect(heart.control.settings).toEqual(saved);expect(heart.control.writes).toEqual([]);
  await view.getByRole('button',{name:'Try the Polish expressive example',exact:true}).click();
  await expect(view.getByRole('textbox',{name:'Donation message to analyse',exact:true})).toHaveValue('Czescwszystkim! Dziekujeza superstream :) ❤️ KEKW');
  await view.getByRole('button',{name:'Run private analysis',exact:true}).click();
  await expect.poll(()=>heart.control.writes.length).toBe(1);
  expect(heart.control.writes[0]).toMatchObject({path:'/api/donation-analysis/preview',body:{settings:{enabled:true,language:'pl',repair_diacritics:true,repair_spaces:true,express_reactions:true}}});
  expect(heart.control.settings).toEqual(saved);expect(heart.requests).toEqual([]);
});

test('native sound palette appends whole supported controls only to the private message',async({page})=>{
  const heart=await analysisHeart(page);await page.goto('/streamer/?tab=analysis');const view=hub(page);
  await view.getByRole('textbox',{name:'Donation message to analyse',exact:true}).fill('Cześć.');
  await view.getByText('Insert a vocal sound',{exact:true}).click();
  const sounds=view.getByRole('group',{name:'Native speech sounds',exact:true});
  await expect(sounds.getByRole('button')).toHaveCount(13);
  await sounds.getByRole('button',{name:'Insert laughter sound',exact:true}).click();
  await sounds.getByRole('button',{name:'Insert question-ah sound',exact:true}).click();
  await expect(view.getByRole('textbox',{name:'Donation message to analyse',exact:true})).toHaveValue('Cześć. [laughter] [question-ah]');
  expect(heart.control.writes).toEqual([]);expect(heart.requests).toEqual([]);
});

test('previews reaction sounds and quiet emoji with optional text cleanup off',async({page})=>{
  const heart=await analysisHeart(page);await page.goto('/streamer/?tab=analysis');const view=hub(page);
  await expect(view.getByRole('checkbox',{name:'Enable donation analysis',exact:true})).not.toBeChecked();
  const reactions=view.getByRole('checkbox',{name:'Express reactions as sounds',exact:true});
  await expect(reactions).toBeChecked();
  const original='Dobre pytanie ❤️ 😂';
  await view.getByRole('textbox',{name:'Donation message to analyse',exact:true}).fill(original);
  const preview=view.getByRole('button',{name:'Run private analysis',exact:true});
  await preview.click();
  await expect(view.locator('.da-results .da-message').first()).toHaveText(original);
  await expect(view.locator('.da-spoken .da-message')).toHaveText('Dobre pytanie [laughter]');
  await reactions.uncheck();
  await expect(view.getByRole('combobox',{name:'Emoji in speech',exact:true})).toBeDisabled();
  await preview.click();
  await expect(view.locator('.da-spoken .da-message')).toHaveText('Dobre pytanie');
  expect(heart.control.writes).toHaveLength(2);
  expect(heart.control.writes[1]).toMatchObject({path:'/api/donation-analysis/preview',body:{settings:{enabled:false,express_reactions:false}}});
  expect(heart.control.settings.express_reactions).toBe(true);expect(heart.requests).toEqual([]);
});

test('previews language and reading choices privately, then saves only after acknowledgement',async({page})=>{
  const heart=await analysisHeart(page);
  heart.control.settings.emoji_mode='speak';
  heart.control.settings.emoticon_mode='preserve';
  await page.goto('/streamer/?tab=analysis');
  const view=hub(page),enabled=view.getByRole('checkbox',{name:'Enable donation analysis',exact:true});
  await expect(enabled).not.toBeChecked();await expect(view.getByRole('button',{name:'Save analysis settings',exact:true})).toBeDisabled();
  await enabled.check();await view.getByRole('combobox',{name:'Donation analysis language',exact:true}).selectOption('pl');
  await view.getByRole('checkbox',{name:'Restore missing language characters',exact:true}).check();
  await view.getByRole('checkbox',{name:'Restore missing spaces',exact:true}).check();
  await view.getByRole('combobox',{name:'Read punctuation',exact:true}).selectOption('pause');
  await view.getByRole('combobox',{name:'Read special symbols',exact:true}).selectOption('skip');
  const emoji=view.getByRole('combobox',{name:'Emoji in speech',exact:true});
  await expect(emoji).toHaveValue('reaction');
  await expect(emoji.getByRole('option')).toHaveText(['Reaction sounds','Quiet']);
  await view.getByRole('combobox',{name:'Text faces in speech',exact:true}).selectOption('skip');
  const original='Czescwszystkim! Dziekuje :) ❤️ 😂';
  await view.getByRole('textbox',{name:'Donation message to analyse',exact:true}).fill(original);
  expect(heart.control.writes).toEqual([]);
  await view.getByRole('button',{name:'Run private analysis',exact:true}).click();
  await expect(view.locator('.da-results')).toContainText('Cześć wszystkim! Dziękuję');
  await expect(view.locator('.da-results .da-message').first()).toHaveText(original);
  await expect(view.locator('.da-spoken .da-message')).toHaveText('Cześć wszystkim! Dziękuję [laughter]');
  expect(heart.control.writes).toHaveLength(1);expect(heart.requests).toEqual([]);
  await expect(page.getByRole('button',{name:'Save changes',exact:true})).toBeHidden();
  let release!:()=>void;heart.control.gate=new Promise(resolve=>{release=resolve;});
  await view.getByRole('button',{name:'Save analysis settings',exact:true}).click();
  await expect.poll(()=>heart.control.writes.filter(item=>item.path.endsWith('/settings')).length).toBe(1);
  await expect(enabled).toBeDisabled();expect(heart.control.settings.enabled).toBe(false);
  release();await expect(view).toContainText('Analysis settings saved. They apply to future donations.');
  expect(heart.control.settings).toMatchObject({enabled:true,language:'pl',repair_diacritics:true,repair_spaces:true,symbol_mode:'skip',emoji_mode:'reaction',emoticon_mode:'skip'});
  await expect(view.getByRole('button',{name:'Save analysis settings',exact:true})).toBeDisabled();
  expect(heart.requests).toEqual([]);
});

test('keeps unsaved analysis across tabs, reloads and rejected saves without sending a donation',async({page})=>{
  const heart=await analysisHeart(page);await page.goto('/streamer/?tab=analysis');
  await hub(page).getByRole('checkbox',{name:'Enable donation analysis',exact:true}).check();
  await hub(page).getByRole('combobox',{name:'Read punctuation',exact:true}).selectOption('speak');
  await hub(page).getByRole('combobox',{name:'Read special symbols',exact:true}).selectOption('skip');
  await hub(page).getByRole('textbox',{name:'Donation message to analyse',exact:true}).fill('Keep this exact message!');
  await page.getByRole('tab',{name:'Moderation',exact:true}).click();await page.getByRole('tab',{name:'Donation analysis',exact:true}).click();
  await expect(hub(page).getByRole('combobox',{name:'Read punctuation',exact:true})).toHaveValue('speak');
  await page.reload();
  await expect(hub(page).getByRole('textbox',{name:'Donation message to analyse',exact:true})).toHaveValue('Keep this exact message!');
  heart.control.saveError='Storage could not save these preferences.';
  await hub(page).getByRole('button',{name:'Save analysis settings',exact:true}).click();
  await expect(hub(page).getByRole('alert')).toContainText('Storage could not save');
  await expect(hub(page).getByRole('combobox',{name:'Read punctuation',exact:true})).toHaveValue('speak');
  expect(heart.control.settings.enabled).toBe(false);
  heart.control.saveError='';await hub(page).getByRole('button',{name:'Save analysis settings',exact:true}).click();
  await expect(hub(page)).toContainText('Analysis settings saved.');
  expect(heart.control.settings.punctuation_mode).toBe('speak');expect(heart.requests).toEqual([]);
});

test('loads 7TV only on demand and keeps custom emote pronunciation separate from its visible image',async({page})=>{
  const heart=await analysisHeart(page);await page.goto('/streamer/?tab=analysis');const view=hub(page);
  await expect(view).toContainText('0 CACHED');
  await view.getByRole('textbox',{name:'7TV emote set link or ID',exact:true}).fill('https://7tv.app/emote-sets/01TESTSET');
  expect(heart.control.writes).toEqual([]);
  await view.getByRole('button',{name:'Load 7TV emotes',exact:true}).click();
  await expect(view).toContainText('1 7TV emotes are cached and available.');
  expect(heart.control.writes[0]).toMatchObject({path:'/api/donation-analysis/7tv/sync',body:{source:'https://7tv.app/emote-sets/01TESTSET',include_global:true}});
  await view.getByRole('checkbox',{name:'Enable donation analysis',exact:true}).check();
  await view.getByRole('combobox',{name:'7TV emotes in speech',exact:true}).selectOption('speak');
  await view.getByRole('textbox',{name:'7TV pronunciation code',exact:true}).fill('KEKW');
  await view.getByRole('textbox',{name:'7TV spoken pronunciation',exact:true}).fill('wielki śmiech');
  await view.getByRole('button',{name:'Add pronunciation',exact:true}).click();
  await view.getByRole('textbox',{name:'Donation message to analyse',exact:true}).fill('KEKW');
  await view.getByRole('button',{name:'Run private analysis',exact:true}).click();
  await expect(view.locator('.da-spoken')).toContainText('wielki śmiech');
  await expect(view.locator('.da-results').getByRole('img',{name:'KEKW',exact:true})).toBeVisible();
  expect(heart.control.settings.seven_tv_pronunciations).toEqual({});
  heart.control.syncError='The emote set link is invalid.';
  await view.getByRole('button',{name:'Load 7TV emotes',exact:true}).click();
  await expect(view.getByRole('alert')).toContainText('Previously cached emotes are kept.');
  await expect(view.locator('.da-emote-cache')).toContainText('1 emotes available');
  expect(heart.requests).toEqual([]);
});

test('recovers failed previews, marks old results stale and reads recent analysis without model calls',async({page})=>{
  const heart=await analysisHeart(page);
  heart.control.recent=[{id:'saved-analysis',user:'Saved supporter',created_at:'2026-11-05T18:00:00Z',status:'held',original_text:'Original joinedmessage',analysis:heart.preview('Original joinedmessage',{...defaultAnalysis,enabled:true,repair_spaces:true})}];
  await page.goto('/streamer/?tab=analysis');const view=hub(page);
  const recent=page.getByRole('region',{name:'Recent donation analysis',exact:true});
  await recent.getByText('Saved supporter',{exact:true}).click();await expect(recent).toContainText('Original joinedmessage');
  await expect(recent).toContainText('Held for review');
  heart.control.previewError='The local repair model timed out.';
  await view.getByRole('button',{name:'Run private analysis',exact:true}).click();
  await expect(view.getByRole('alert')).toContainText('The local repair model timed out.');
  await expect(view.getByRole('textbox',{name:'Donation message to analyse',exact:true})).not.toHaveValue('');
  heart.control.previewError='';await view.getByRole('button',{name:'Run private analysis',exact:true}).click();
  await expect(view.locator('.da-results')).toBeVisible();
  await view.getByRole('textbox',{name:'Donation message to analyse',exact:true}).fill('A different message.');
  await expect(view).toContainText('Run analysis again to update this preview.');
  const writes=heart.control.writes.length,reads=heart.control.recentReads;
  await recent.getByRole('button',{name:'Refresh recent analysis',exact:true}).click();
  await expect.poll(()=>heart.control.recentReads).toBe(reads+1);
  expect(heart.control.writes).toHaveLength(writes);expect(heart.requests).toEqual([]);
});

test('downloads only an explicitly selected repair model and preserves the analysis draft',async({page})=>{
  const heart=await analysisHeart(page);heart.control.ready=false;
  await page.goto('/streamer/?tab=analysis');const view=hub(page);
  await view.getByRole('checkbox',{name:'Restore missing language characters',exact:true}).check();
  await view.getByRole('combobox',{name:'Donation repair model',exact:true}).selectOption('qwen3-0.6b-q8');
  await expect(view.getByRole('combobox',{name:'Donation repair model',exact:true})).toHaveValue('qwen3-0.6b-q8');
  expect(heart.control.writes).toEqual([]);
  await view.getByRole('button',{name:'Download selected repair model',exact:true}).click();
  await expect(view.getByRole('progressbar',{name:'Donation repair model download progress',exact:true})).toHaveAttribute('value','0');
  heart.control.ready=true;Object.assign(heart.control.download!,{status:'complete',progress:100,message:'Repair model downloaded.',result:{model_id:'qwen3-0.6b-q8'}});
  await expect(view.getByRole('button',{name:'Download selected repair model',exact:true})).toHaveCount(0);
  await expect(view.getByRole('checkbox',{name:'Restore missing language characters',exact:true})).toBeChecked();
  expect(heart.control.writes).toHaveLength(1);expect(heart.control.writes[0].path).toBe('/api/chat/models/qwen3-0.6b-q8/download');
  expect(heart.requests).toEqual([]);
});

test('automatic repair follows a draft language and downloads only its chosen recommendation',async({page})=>{
  const heart=await analysisHeart(page);heart.control.polishRouting=true;
  await page.goto('/streamer/?tab=analysis');const view=hub(page);
  await view.getByRole('checkbox',{name:'Restore missing language characters',exact:true}).check();
  const model=view.getByRole('combobox',{name:'Donation repair model',exact:true});
  await expect(model).toHaveValue(AUTO_REPAIR_MODEL);
  await view.getByRole('combobox',{name:'Donation analysis language',exact:true}).selectOption('pl');
  const download=view.getByRole('button',{name:'Download recommended repair model',exact:true});
  await expect(download).toBeEnabled();
  expect(heart.control.writes).toHaveLength(0);
  await download.click();
  await expect.poll(()=>heart.control.writes[0]?.path).toBe(`/api/chat/models/${polishRepairModel}/download`);
  heart.control.polishReady=true;Object.assign(heart.control.download!,{status:'complete',progress:100,message:'Bielik is downloaded.'});
  await expect(view.getByLabel('Repair model selection')).toContainText('Repair model: Bielik 1.5B');
  await expect(download).toHaveCount(0);
  await expect(model).toHaveValue(AUTO_REPAIR_MODEL);
  await view.getByRole('button',{name:'Save analysis settings',exact:true}).click();
  await expect.poll(()=>heart.control.settings).toMatchObject({language:'pl',model_id:AUTO_REPAIR_MODEL});
  await expect(view.getByLabel('Text repair readiness')).toContainText('Text repair is ready');
});

test('recovers initial settings loading and keeps every analysis control usable at phone width',async({page},testInfo)=>{
  const heart=await analysisHeart(page);heart.control.loadError='Analysis settings are temporarily unavailable.';
  await page.setViewportSize({width:320,height:900});await page.goto('/streamer/?tab=analysis');const view=hub(page);
  await expect(view.getByRole('alert')).toContainText('temporarily unavailable');
  await expect(view.getByRole('button',{name:'Save analysis settings',exact:true})).toBeDisabled();
  heart.control.loadError='';await view.getByRole('button',{name:'Refresh saved analysis settings',exact:true}).click();
  await expect(view.getByRole('checkbox',{name:'Enable donation analysis',exact:true})).toBeEnabled();
  await view.getByRole('checkbox',{name:'Enable donation analysis',exact:true}).check();
  await view.getByRole('combobox',{name:'Read punctuation',exact:true}).selectOption('skip');
  await view.getByRole('combobox',{name:'Emoji in speech',exact:true}).selectOption('skip');
  await view.getByRole('combobox',{name:'Text faces in speech',exact:true}).selectOption('skip');
  await view.getByText('Custom pronunciation rules',{exact:true}).click();
  await view.getByRole('button',{name:'Add pronunciation rule',exact:true}).click();
  await expect(view.getByRole('button',{name:'Save analysis settings',exact:true})).toBeDisabled();
  await view.getByRole('textbox',{name:'Pronunciation rule 1 written text',exact:true}).fill('K.F.C.');
  await view.getByRole('textbox',{name:'Pronunciation rule 1 spoken text',exact:true}).fill('Kay Eff See');
  await expect(view.getByRole('button',{name:'Save analysis settings',exact:true})).toBeEnabled();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.screenshot({path:testInfo.outputPath('donation-analysis-mobile.png'),fullPage:true});
  expect(heart.requests).toEqual([]);
});

import {expect,test,type Page} from '@playwright/test';
import {HEART,mockHeart,silentWav} from './heart-fixture';
import {mockLiveExtras} from './live-extras-fixture';
import {mockSpeechSandbox} from './speech-sandbox-fixture';

const app=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const switchName='Show screen guides automatically';
const player=(page:Page)=>page.locator('dialog[open][aria-labelledby="screen-walkthrough-title"]');
const replay=(page:Page)=>page.getByRole('button',{name:'Show me how',exact:true});
const firstVisit={automaticGuides:true,interfaceMode:'simple' as const};

async function expectGuide(page:Page,id:string){
  await expect(player(page).locator('.screen-tour')).toHaveAttribute('data-tour',id);
  await expect(player(page).getByRole('img')).toBeVisible();
}

async function closeGuide(page:Page){
  await player(page).getByRole('button',{name:'Close walkthrough',exact:true}).click();
  await expect(player(page)).toHaveCount(0);
}

// Observe the whole settling window. An immediate toHaveCount(0) alone also
// passes before a delayed, unexpected guide steals focus.
async function expectQuiet(page:Page){
  const opened=await page.evaluate(()=>new Promise<boolean>(resolve=>{
    const selector='dialog[open][aria-labelledby="screen-walkthrough-title"]';
    let seen=Boolean(document.querySelector(selector));
    const observer=new MutationObserver(()=>{if(document.querySelector(selector))seen=true;});
    observer.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['open']});
    window.setTimeout(()=>{observer.disconnect();resolve(seen);},1350);
  }));
  expect(opened).toBe(false);
}

test('first-run setup finishes with the correct automatic guide and reduced-motion illustrations',async({page})=>{
  const heart=await mockHeart(page,{...firstVisit,firstRun:true});
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.route(HEART+'/api/references',route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:[]}));
  await page.goto(app+'/voices/');
  const wizard=page.getByRole('dialog',{name:'Set up Mymio'});
  await expect(wizard).toBeVisible();
  await expectQuiet(page);
  await wizard.getByRole('button',{name:'Close dialog',exact:true}).click();
  await expectGuide(page,'voices-first');
  await expect(player(page).getByRole('switch',{name:switchName})).toBeChecked();
  await expect(player(page).locator('.tour-scene')).toHaveAttribute('data-playing','false');
  await player(page).getByRole('button',{name:'Next step'}).press('Enter');
  await expect(player(page)).toContainText(/Step 2 of \d+/);
  await closeGuide(page);
  expect(heart.requests).toEqual([]);
});

test('working on a WAV keeps the automatic guide from interrupting the first voice',async({page})=>{
  const heart=await mockHeart(page,firstVisit);
  await page.route(HEART+'/api/references',route=>{
    if(route.request().method()==='GET'&&!heart.requests.some(row=>row.path==='/api/references')){
      return route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:[]});
    }
    return route.fallback();
  });
  await page.goto(app+'/voices/');
  await expectGuide(page,'voices-first');
  await closeGuide(page);
  await page.getByRole('link',{name:'Choose a voice source'}).click();
  await page.getByRole('tab',{name:'Upload WAV',exact:true}).click();
  const capture=page.getByRole('region',{name:'Record or upload a voice'});
  await capture.locator('input[type=file]').setInputFiles({name:'everyday.wav',mimeType:'audio/wav',buffer:silentWav()});
  const transcript=capture.getByRole('textbox',{name:'What does the recording say?'});
  await transcript.fill('Cześć wszystkim.');
  await transcript.blur();
  await expectQuiet(page);
  await capture.getByRole('button',{name:'Save recording',exact:true}).click();
  await capture.getByRole('link',{name:'Continue to voice profile'}).click();
  await expect(page.getByRole('textbox',{name:'Voice name',exact:true})).toBeFocused();
  await replay(page).click();
  await expectGuide(page,'voices-profile');
});

test('visiting new tabs opens the matching guide once and replay still works after reload',async({page})=>{
  const heart=await mockHeart(page,firstVisit);
  await page.goto(app+'/settings/');
  await expectGuide(page,'settings-status');
  await expect(player(page).locator('.tour-scene')).toHaveAttribute('data-playing','true');
  await closeGuide(page);
  const nav=page.getByRole('navigation',{name:'Settings sections'});
  await nav.getByRole('link',{name:'Performance',exact:true}).click();
  await expectGuide(page,'settings-processor');
  await closeGuide(page);
  await nav.getByRole('link',{name:'Status & setup',exact:true}).click();
  await expectQuiet(page);
  await page.reload();
  await expect(nav).toBeVisible();
  await expectQuiet(page);
  await replay(page).click();
  await expectGuide(page,'settings-status');
  await page.keyboard.press('Escape');
  await expect(replay(page)).toBeFocused();
  expect(heart.requests).toEqual([]);
});

test('opting out suppresses new screens across hard reload, with manual replay and Settings re-enable',async({page})=>{
  const heart=await mockHeart(page,firstVisit);
  await page.goto(app+'/settings/');
  await expectGuide(page,'settings-status');
  await player(page).getByRole('switch',{name:switchName}).click();
  if(await player(page).isVisible())await closeGuide(page);
  const preference=page.locator('main').getByRole('switch',{name:switchName});
  await expect(preference).not.toBeChecked();
  await page.goto(app+'/observability/');
  await page.reload();
  await expect(replay(page)).toBeVisible();
  await expectQuiet(page);
  await replay(page).click();
  await expectGuide(page,'observability');
  await expect(player(page).getByRole('switch',{name:switchName})).not.toBeChecked();
  await closeGuide(page);
  await page.goto(app+'/settings/#screen-guides');
  await expect(preference).not.toBeChecked();
  await preference.click();
  await expect(preference).toBeChecked();
  await page.getByRole('navigation',{name:'Settings sections'}).getByRole('link',{name:'Data & privacy',exact:true}).click();
  await expectGuide(page,'settings-data');
  expect(heart.requests).toEqual([]);
});

test('a background tab defers the guide and Help keeps focus after the tab becomes visible',async({page})=>{
  const heart=await mockHeart(page,firstVisit);
  await page.addInitScript(()=>{
    Object.defineProperty(document,'hidden',{configurable:true,value:true});
    Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
  });
  await page.goto(app+'/settings/');
  await expect(replay(page)).toBeVisible();
  await expectQuiet(page);
  await page.getByRole('button',{name:'Help and getting started',exact:true}).click();
  const help=page.getByRole('dialog',{name:'Getting started'});
  await expect(help).toBeVisible();
  await page.evaluate(()=>{
    Reflect.deleteProperty(document,'hidden');Reflect.deleteProperty(document,'visibilityState');
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expectQuiet(page);
  await expect(help).toBeVisible();
  await help.getByRole('button',{name:'Close help'}).click();
  await expectGuide(page,'settings-status');
  expect(heart.requests).toEqual([]);
});

test('open tabs share the automatic guide switch and keep manual replay available',async({page,context})=>{
  await mockHeart(page,firstVisit);
  await page.goto(app+'/settings/');
  await expectGuide(page,'settings-status');
  await closeGuide(page);
  const other=await context.newPage();
  await mockHeart(other,firstVisit);
  await other.goto(app+'/settings/');
  const setting=(tab:Page)=>tab.locator('main').getByRole('switch',{name:switchName});
  await expect(setting(other)).toBeChecked();
  await setting(other).click();
  await expect(setting(page)).not.toBeChecked();
  await page.bringToFront();
  await page.goto(app+'/observability/');
  await expectQuiet(page);
  await replay(page).click();
  await expectGuide(page,'observability');
  await player(page).getByRole('switch',{name:switchName}).click();
  await expect(setting(other)).toBeChecked();
});

test('a returning streamer sees the relevant guide once while drafts and held donations stay intact',async({page})=>{
  const live=await mockLiveExtras(page,{automaticGuides:true});
  await page.goto(app+'/streamer/');
  await expectGuide(page,'streamer-dashboard-held');
  await closeGuide(page);
  await page.getByRole('button',{name:'New goal',exact:true}).click();
  const name=page.getByRole('textbox',{name:'Goal name',exact:true});
  await name.fill('New microphone');
  await expectQuiet(page);
  await replay(page).click();
  await expectGuide(page,'streamer-goal');
  await closeGuide(page);
  await expect(name).toHaveValue('New microphone');
  await page.getByRole('button',{name:'Close goal editor'}).click();
  await page.getByRole('tab',{name:'Review queue',exact:true}).click();
  await expectGuide(page,'streamer-queue');
  await closeGuide(page);
  const filter=page.getByRole('combobox',{name:'Queue view'});
  await filter.selectOption('audio');
  await expectGuide(page,'streamer-voice-errors');
  await closeGuide(page);
  await filter.selectOption('review');
  await filter.selectOption('audio');
  await expectQuiet(page);
  await expect(filter).toHaveValue('audio');
  expect(live.items.filter(item=>item.status==='held')).toHaveLength(2);
  expect(live.requests).toEqual([]);
  expect(live.donations).toEqual([]);
});

test('an active sandbox draft keeps focus, and choosing a different test opens its guide',async({page})=>{
  const sandbox=await mockSpeechSandbox(page,firstVisit);
  let release!:()=>void;
  const profilesReady=new Promise<void>(resolve=>{release=resolve;});
  await page.route(HEART+'/api/profiles',async route=>{await profilesReady;await route.fallback();});
  await page.goto(app+'/sandbox/?tab=tts');
  const message=page.getByRole('textbox',{name:'Sandbox message',exact:true});
  try{
    // Start typing while the initial workspace lookup is still finishing.
    await message.fill('My unfinished rehearsal');
  }finally{release();}
  await expectQuiet(page);
  await expect(message).toBeFocused();
  await expect(message).toHaveValue('My unfinished rehearsal');
  const kind=page.getByRole('combobox',{name:'What would you like to test?'});
  await kind.focus();
  await kind.selectOption('donation');
  await expectGuide(page,'sandbox-donation');
  await closeGuide(page);
  await page.reload();
  await expect(kind).toHaveValue('donation');
  await expectQuiet(page);
  await kind.focus();
  await kind.selectOption('tts');
  await expectGuide(page,'sandbox-voice');
  expect(sandbox.requests).toEqual([]);
  expect(sandbox.liveRequests).toEqual([]);
});

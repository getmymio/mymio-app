import {expect,test,type Page} from '@playwright/test';
import {mockHeart} from './heart-fixture';
import {mockLiveExtras} from './live-extras-fixture';
import {mockSpeechSandbox} from './speech-sandbox-fixture';
import type {PadState} from '../src/components/launchpad-types';

const app=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const guide=(page:Page)=>page.locator('dialog[open][aria-labelledby="screen-walkthrough-title"]');
async function expectTour(page:Page,id:string){
  const current=guide(page);
  await expect(current.locator('.screen-tour')).toHaveAttribute('data-tour',id);
  if(id==='menu-streamer'||id.startsWith('streamer-')||id==='menu-launchpad'||id.startsWith('launchpad-')){
    await expect(current.locator('.streamer-story-stage')).toBeVisible();
  }else{
    await expect(current.getByRole('img')).toBeVisible();
  }
}
const dismiss=(page:Page)=>guide(page).getByRole('button',{name:'Close walkthrough'}).click();

test('short desktop Live keeps the app menu anchored and the sidebar footer in view',async({page})=>{
  test.skip(!process.env.MYMIO_TEST_PACKAGED_LIVE,'The desktop layout belongs to the packaged Live workspace.');
  await page.setViewportSize({width:1024,height:768});
  await mockHeart(page,{interfaceMode:'advanced'});
  await page.goto(app+'/settings/');
  const trigger=page.getByLabel('Switch Mymio app',{exact:true});
  await trigger.click();
  const menu=page.getByRole('navigation',{name:'Choose Mymio app'});
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('link',{name:'Mymio Live'})).toHaveAttribute('aria-current','true');
  const triggerBounds=(await trigger.boundingBox())!;
  const menuBounds=(await menu.boundingBox())!;
  expect(Math.abs(triggerBounds.x+triggerBounds.width-menuBounds.x-menuBounds.width)).toBeLessThanOrEqual(1);
  expect(menuBounds.y).toBeGreaterThanOrEqual(triggerBounds.y+triggerBounds.height);
  const footerBounds=(await page.locator('.sidebar-footer').boundingBox())!;
  expect(footerBounds.y+footerBounds.height).toBeLessThanOrEqual(768);
});

test('each desktop sidebar destination has a distinct illustrated overview that can be replayed',async({page})=>{
  test.setTimeout(70000);
  const heart=await mockHeart(page,{interfaceMode:'advanced'});
  await page.goto(app+'/settings/');
  const nav=page.getByRole('navigation',{name:'Main navigation'});
  const parents=[['My voices','voices'],['Speech sandbox','sandbox'],['Streamer','streamer'],['Launchpad','launchpad'],['Voice models & training','models'],['Observability','observability'],['Video editor','studio']];
  const visibleNames=await nav.getByRole('link').evaluateAll(links=>links.map(link=>link.getAttribute('aria-label')).sort());
  expect(visibleNames).toEqual(parents.filter(([,id])=>!(app&&['studio','observability'].includes(id))).map(([label])=>label).sort());
  for(const [label,id] of parents){
    if(app&&id==='studio'){
      await page.goto('/studio/settings/');
      await expect(nav.getByRole('link',{name:'Launchpad',exact:true})).toHaveCount(0);
    }
    const destination=(app&&id==='observability'?page.locator('.sidebar-bottom'):nav).getByRole('link',{name:label,exact:true});
    await destination.click();
    if(id==='launchpad')await expect(page).toHaveURL(/\/launchpad\/board\/$/);
    await expect(destination).toHaveAttribute('aria-current','page');
    await page.getByRole('button',{name:'Show me how',exact:true}).click();
    await expectTour(page,'menu-'+id);
    const chapters=await guide(page).locator('.screen-tour-chapters li').count();
    expect(chapters).toBeGreaterThanOrEqual(3);
    await dismiss(page);
  }
  expect(heart.requests).toEqual([]);
});

test('a menu visit, an already-selected tab and the tabs inside its dialog each get an independent first visit',async({page})=>{
  test.setTimeout(65000);
  const sandbox=await mockSpeechSandbox(page,{automaticGuides:true,interfaceMode:'advanced'});
  await page.goto(app+'/settings/');
  await expectTour(page,'settings-status');await dismiss(page);
  await page.getByRole('navigation',{name:'Main navigation'}).getByRole('link',{name:'Speech sandbox'}).click();
  await expectTour(page,'menu-sandbox');await dismiss(page);
  await page.getByRole('tab',{name:'Voices',exact:true}).click();
  const kind=page.locator('#sandbox-test-kind');
  const pageTour=(await kind.inputValue())==='donation'?'sandbox-donation':'sandbox-voice';
  await expectTour(page,pageTour);await dismiss(page);
  await page.getByRole('button',{name:'Options',exact:true}).click();
  const parent=page.getByRole('dialog',{name:'Private test options',exact:true});
  await expectTour(page,'sandbox-options-voice');await dismiss(page);
  await parent.locator('#sandbox-option-reading').click();
  await expectTour(page,'sandbox-options-reading');await page.keyboard.press('Escape');
  await expect(parent).toBeVisible();
  await expect(parent.locator('#sandbox-option-reading')).toBeFocused();
  await parent.locator('#sandbox-option-voice').click();
  await page.waitForTimeout(650);
  await expect(guide(page)).toHaveCount(0);
  await parent.getByRole('button',{name:'Show me how',exact:true}).click();
  await expectTour(page,'sandbox-options-voice');await dismiss(page);
  await parent.getByRole('button',{name:'Done',exact:true}).click();
  await expect(parent).toHaveCount(0);
  expect(sandbox.requests).toEqual([]);
  expect(sandbox.liveRequests).toEqual([]);
});

test('Launchpad sections explain their own task without operating the connected board',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  const commands:string[]=[];
  const state:PadState={
    board:{revision:1,tiles:[]},profiles:[],personas:[],sounds:[],
    dashboard:{recent:[],totals:[],goals:[]},queue:{paused:false,counts:{},active:null,items:[]},
    quick:{profile_id:null,persona_id:null,persona_enabled:false,sound_id:null},obs:{status:'disconnected',scene:null},
  };
  await page.route('**/api/launchpad/access',route=>route.fulfill({json:{remote:false,paired:true}}));
  await page.routeWebSocket('**/ws/launchpad',socket=>{
    socket.onMessage(message=>commands.push(String(message)));
    socket.send(JSON.stringify({type:'state',state}));
  });
  await page.goto(app+'/launchpad/board/');
  const sections=page.getByRole('navigation',{name:'Launchpad sections'});
  async function watch(id:string){
    await page.getByRole('button',{name:'Show me how',exact:true}).click();
    await expectTour(page,id);
    await expect(guide(page).locator('.streamer-story-stage')).toHaveAttribute('lang','en');
    await dismiss(page);
  }
  await expect(sections).toBeVisible();
  await watch('launchpad-board');
  await sections.getByRole('button',{name:'Queue'}).click();
  await watch('launchpad-queue-waiting');
  await page.getByRole('button',{name:'Needs review'}).click();
  await watch('launchpad-queue-review');
  await page.getByRole('button',{name:'Recent history'}).click();
  await watch('launchpad-queue-history');
  await sections.getByRole('button',{name:'Dashboard'}).click();
  await watch('launchpad-dashboard');
  await sections.getByRole('button',{name:'Quick Controls'}).click();
  await watch('launchpad-controls');
  expect(heart.requests).toEqual([]);
  expect(commands).toEqual([]);
});

test('the Simple and Advanced voice rules each explain the controls in the chosen view',async({page})=>{
  const live=await mockLiveExtras(page,{automaticGuides:true,interfaceMode:'simple'});
  await page.goto(app+'/streamer/?tab=voices');
  await expectTour(page,'streamer-voice-rules');await dismiss(page);
  const view=page.getByRole('group',{name:'Interface view'});
  await view.getByRole('button',{name:'Advanced',exact:true}).click();
  await expectTour(page,'streamer-amount-rules');await dismiss(page);
  await view.getByRole('button',{name:'Simple',exact:true}).click();
  await expect(view.getByRole('button',{name:'Simple',exact:true})).toHaveAttribute('aria-pressed','true');
  await page.getByRole('button',{name:'Show me how',exact:true}).click();
  await expectTour(page,'streamer-voice-rules');await dismiss(page);
  expect(live.donations).toEqual([]);
});

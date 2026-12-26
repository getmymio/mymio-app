import {expect,test,type Page} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';
import {mockSpeechSandbox} from './speech-sandbox-fixture';
import {mockVoiceImport} from './voice-import-fixture';
import {creationFeatures} from '../src/lib/tours/creation-features';
import {creationDemo} from '../src/components/tours/creation-demo';
import type {Tour, TourContext, TourStep} from '../src/lib/tours/types';

const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const studio=prefix?'/studio/editor/':'/studio/';

test('creation walkthroughs illustrate the available controls in Simple and Advanced',()=>{
  const base:TourStep={title:'Example',instruction:'Example',visual:'play',from:'A',to:'B'};
  function features(id:string,advanced:boolean) {
    const tour:Tour={id,title:'Example',steps:[base,base,base]};
    // Feature chapters must work without a browser, backend or private user data.
    const context:TourContext={view:'voices',voiceTab:'library',advanced,url:new URL('http://localhost/'),root:{} as ParentNode};
    return creationFeatures(context,tour);
  }
  const ids=[
    'voices-first','voices-saved-recording','voices-library','voices-capture','voices-profile','voices-edit','voices-recordings','voices-audio-review',
    'voices-media','voices-media-review','voices-media-saved','sandbox-voice','sandbox-donation','sandbox-persona','sandbox-overlay','sandbox-review-trial',
    'studio-edit','studio-edit-advanced','studio-blocks','studio-listen','studio-timeline','studio-video-export',
  ];
  for (const id of ids) {
    for (const advanced of [false,true]) {
      const chapters=features(id,advanced);
      expect(chapters.length,id).toBeGreaterThanOrEqual(2);
      expect(new Set(chapters.map(chapter=>chapter.title)).size,id).toBe(chapters.length);
      for (const chapter of chapters) {
        expect(chapter.demo?.action,id).toBeTruthy();
        expect(chapter.demo?.before,id).toBeTruthy();
        expect(chapter.demo?.after,id).toBeTruthy();
        expect(chapter.demo?.before,id).not.toBe(chapter.demo?.after);
        const screen=creationDemo(id,chapter);
        expect(screen,chapter.title).not.toBeNull();
        expect(screen?.tabs).toContain(screen?.activeTab);
        expect(screen?.fields.length).toBeGreaterThanOrEqual(2);
        expect(screen?.example).toBeTruthy();
        expect(screen?.frames).toHaveLength(3);
      }
    }
  }
  const gated=[
    ['voices-capture','Choose speech type'],['voices-profile','Move a take earlier'],['voices-media','Adjust grouping threshold'],
    ['sandbox-voice','Choose fluent phrasing'],['sandbox-donation','Set viewer tier'],['studio-video-export','Export VTT'],
  ];
  for (const [id,action] of gated) {
    expect(features(id,false).map(step=>step.demo?.action)).not.toContain(action);
    expect(features(id,true).map(step=>step.demo?.action)).toContain(action);
  }
  expect(features('streamer-dashboard',true)).toEqual([]);
  expect(creationDemo('unknown-guide',base)).toBeNull();
  expect(creationDemo('voices-library',base)).toBeNull();
  const first=creationDemo('voices-first',{...base,title:'Start with one recording'});
  const returning=creationDemo('voices-library',{...base,title:'Pick the voice you want to hear'});
  expect(first?.action).toBe('Choose a voice source');
  expect(returning?.action).toBe('Search voices');
  const repaired=features('sandbox-donation',false).find(chapter=>chapter.demo?.action==='Restore missing spaces')!;
  expect(creationDemo('sandbox-donation',repaired)).toMatchObject({
    example:'Thanks for the stream!',fields:expect.arrayContaining([{label:'Received text',value:'Thanksfor the stream!'}]),
  });
});

async function checkTour(page:Page,title:string,chapter?:{title:string;fields:string[]}){
  await page.getByRole('button',{name:'Show me how',exact:true}).click();
  const tour=page.getByRole('dialog',{name:title,exact:true});
  await expect(tour).toBeVisible();
  if (chapter) {
    await tour.getByRole('button',{name:'Pause',exact:true}).click();
    await tour.locator('.screen-tour-chapters summary').click();
    await tour.getByRole('navigation',{name:'Walkthrough chapters'}).getByRole('button',{name:chapter.title,exact:true}).click();
    const picture=tour.locator('.workspace-art-stage');
    await expect(picture.locator('[data-studio-illustration]')).toBeVisible();
    for (const field of chapter.fields) await expect(picture).toHaveAttribute('aria-description',new RegExp(field));
  }
  await tour.getByRole('button',{name:'Close walkthrough',exact:true}).click();
  await expect(tour).toHaveCount(0);
}

test('a first voice walkthrough follows the selected task from an empty library to a recording and review',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  await page.route(HEART+'/api/references',route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:[]}));
  await page.goto(prefix+'/voices/');
  await expect(page.getByRole('link',{name:'Choose a voice source'})).toBeVisible();
  await checkTour(page,'Create your first voice');
  await page.getByRole('link',{name:'Choose a voice source'}).click();
  await expect(page.getByRole('tab',{name:'Add a voice'})).toHaveAttribute('aria-selected','true');
  await checkTour(page,'Turn a recording into a voice');
  await page.getByRole('tab',{name:/^Recordings/}).click();
  await checkTour(page,'Check a saved recording');
  await page.getByRole('tab',{name:'Review generated audio'}).click();
  await checkTour(page,'Review a generated reading');
  expect(heart.requests).toEqual([]);
});

test('a ready recording goes directly to the profile form walkthrough',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  await page.goto(prefix+'/voices/');
  await expect(page.getByRole('link',{name:'Use a saved recording',exact:true})).toBeVisible();
  await checkTour(page,'Make a voice from a saved clip');
  await page.getByRole('link',{name:'Use a saved recording',exact:true}).click();
  await expect(page.getByRole('textbox',{name:'Voice name'})).toBeFocused();
  await checkTour(page,'Finish a voice profile');
  expect(heart.requests).toEqual([]);
});

test('a returning user gets the library and edit walkthroughs',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  heart.profiles.push({id:'guide-voice',name:'Test voice profile',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1});
  await page.goto(prefix+'/voices/');
  await expect(page.getByRole('article',{name:'Voice profile Test voice profile'})).toBeVisible();
  await checkTour(page,'Find and try a saved voice');
  await page.getByRole('button',{name:'Edit Test voice profile',exact:true}).click();
  await expect(page.getByRole('tab',{name:'Edit voice'})).toHaveAttribute('aria-selected','true');
  await checkTour(page,'Update a saved voice');
  expect(heart.requests).toEqual([]);
});

test('sandbox guides follow restored tests and the locally opened overlay without sending a test',async({page})=>{
  const heart=await mockSpeechSandbox(page);
  await page.goto(prefix+'/sandbox/?tab=tts');
  const type=page.getByRole('combobox',{name:'What would you like to test?'});
  await expect(type).toBeEnabled();
  await checkTour(page,'Hear your voice say new words');
  await type.selectOption('donation');
  await expect(page.getByRole('button',{name:'Test donation',exact:true})).toBeEnabled();
  await page.goto(prefix+'/sandbox/');
  await page.getByRole('tab',{name:'Voices',exact:true}).click();
  await expect(type).toHaveValue('donation');
  await checkTour(page,'Rehearse a donation');
  await page.getByRole('button',{name:'Open overlay preview',exact:true}).click();
  await checkTour(page,'Preview an alert in the sandbox');
  await page.getByRole('button',{name:'Close preview',exact:true}).click();
  await page.getByRole('tab',{name:'Personas',exact:true}).click();
  await checkTour(page,'Try a persona reply');
  await page.goto(prefix+'/sandbox/?trial=review');
  await expect(page.getByRole('heading',{name:'Test the proposed voice settings'})).toBeVisible();
  await checkTour(page,'Listen to proposed voice settings');
  expect(heart.requests).toEqual([]);
  expect(heart.liveRequests).toEqual([]);
});

test('the media walkthrough identifies the result of an import',async({page})=>{
  const fixture=await mockVoiceImport(page);
  await page.goto(prefix+'/voices/import/');
  const link=page.getByRole('textbox',{name:'YouTube video link'});
  await expect(link).toBeVisible();
  await checkTour(page,'Find voices in a video or audio file');
  expect(fixture.prepareCount).toBe(0);
  await link.fill(fixture.source.url);
  await page.getByRole('button',{name:'Find and create voices'}).click();
  await expect(page.getByRole('heading',{name:/voice saved/i}).first()).toBeVisible();
  await checkTour(page,'Try a voice from your import');
  expect(fixture.prepareCount).toBe(1);
});

test('reviewing media samples explains the listening check without publishing the suggestions',async({page})=>{
  const fixture=await mockVoiceImport(page);
  await page.goto(prefix+'/voices/import/');
  await page.getByRole('textbox',{name:'YouTube video link'}).fill(fixture.source.url);
  await page.getByRole('checkbox',{name:'Automatically save voices that pass technical checks'}).uncheck();
  await page.getByRole('button',{name:'Find voice samples',exact:true}).click();
  await expect(page.getByRole('region',{name:'Import outcome and next step'})).toBeVisible();
  await checkTour(page,'Review extracted speaker samples');
  expect(fixture.publicationCount).toBe(0);
});

test('Studio guides follow local editor tabs and distinguish advanced captions from simple playback',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'advanced'});
  await page.setViewportSize({width:1440,height:900});
  await page.goto(studio+'?tool=voiceover');
  const edit=page.getByRole('tab',{name:'Edit project',exact:true});
  await expect(edit).toHaveAttribute('aria-selected','true');
  const script=page.getByRole('textbox',{name:'Script',exact:true});
  await script.fill('Zaczynamy relację na żywo.');
  await checkTour(page,'Make a voiceover for your project',{
    title:'Control the caption boundaries',fields:['Split method','Punctuation'],
  });
  await expect(script).toHaveValue('Zaczynamy relację na żywo.');
  await page.getByRole('button',{name:/Subtitle blocks/}).click();
  await checkTour(page,'Time the subtitle blocks');
  await page.getByRole('tab',{name:/Preview & export/}).click();
  await checkTour(page,'Check the timeline and export');
  await page.getByRole('button',{name:'Simple',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Listen & download'})).toBeVisible();
  await checkTour(page,'Listen and download');
  await page.locator('#studio-video-preview input[type="file"]').setInputFiles({name:'My video.mp4',mimeType:'video/mp4',buffer:Buffer.from('Local UI fixture')});
  await expect(page.locator('#studio-video-preview video')).toBeVisible();
  await checkTour(page,'Put the voiceover on your video');
  expect(heart.requests).toEqual([]);
});

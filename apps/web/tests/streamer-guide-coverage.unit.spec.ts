import {expect,test} from '@playwright/test';
import {streamerGuideId} from '../src/lib/tours/streamer-identity';
import {streamerStories,resolveStreamerStory} from '../src/lib/tours/streamer-stories';
import {screenIdentity} from '../src/lib/tours/screen-identity';
import type {TourContext} from '../src/lib/tours/types';

function screen(path:string,advanced=false,visible:Record<string,unknown>={}):TourContext{
  const root={querySelector:(selector:string)=>visible[selector]??null} as unknown as ParentNode;
  return {view:'streamer',url:new URL(path,'http://localhost'),root,advanced,voiceTab:'library'};
}

test('each operating state opens a timed story for that exact task',()=>{
  const dashboardChoice=(choice:string)=>screen('/',false,{'[data-guide-navigation="streamer-dashboard"]':{getAttribute:()=>choice}});
  const states:[TourContext,string][]=[
    [screen('/'),'dashboard'],[screen('/',false,{'.sd-delivery-summary a[href*="/sandbox/"]':{}}),'first-alert'],
    [screen('/',true,{'.sd-delivery-summary.needs-review':{}}),'dashboard-held'],
    [screen('/?setup=test'),'obs-test'],[dashboardChoice('goal'),'goal'],
    [dashboardChoice('dashboard-recent-supporter'),'dashboard-recent-supporter'],
    [dashboardChoice('dashboard-contribution-total'),'dashboard-contribution-total'],
    [screen('/?tab=queue'),'queue'],[screen('/?tab=queue#recent-playback',true),'queue-activity'],
    [screen('/?tab=queue#voice-errors',true),'voice-errors'],
    [screen('/?tab=queue',false,{'select[aria-label="Queue view"]':{value:'pending'}}),'queue-pending'],
    [screen('/?tab=voices'),'voice-rules'],[screen('/?tab=voices',true),'amount-rules'],
    [screen('/?tab=chat',true),'persona'],[screen('/?tab=chat&setup=repair'),'text-repair-setup'],
    [screen('/?tab=analysis',true),'analysis'],[screen('/?tab=analysis#donation-emote-options',true),'emotes'],
    [screen('/?tab=moderation'),'moderation'],[screen('/?tab=moderation#streamer-character-rules',true),'symbols'],
    [screen('/?tab=overlay'),'overlay'],[screen('/?tab=overlay#overlay-browser-source-url',true),'obs-source'],
    [screen('/?tab=facecast'),'facecast'],
    [screen('/?tab=connections#connect-streamelements'),'connect-elements'],[screen('/?tab=connections#connect-streamlabs'),'connect-labs'],
  ];
  for(const [ctx,key] of states){
    const id='streamer-'+key;
    expect(streamerGuideId(ctx)).toBe(id);
    expect(resolveStreamerStory(id,ctx.advanced)?.steps[0].storyboard?.beats.length,id).toBeGreaterThan(1);
  }
  expect(resolveStreamerStory('menu-streamer',false)?.steps[0].storyboard).toBeDefined();
  expect(resolveStreamerStory('not-a-streamer-destination',true)).toBeNull();
});

test('the mounted Facecast tab resolves its own automatic guide',()=>{
  const path='/live/streamer/?tab=facecast';
  expect(screenIdentity(screen(path))).toBeNull();
  expect(screenIdentity(screen(path,false,{
    '#streamer-sections[aria-busy="false"]':{},
    '#streamer-sections [role="tab"][aria-selected="true"]':{id:'streamer-tab-facecast'},
  }))).toBe('streamer-facecast');
});

test('directions, illustrations and outcomes advance together throughout every Streamer story',()=>{
  // Check sentences that previously appeared in visible or spoken directions.
  // Names, emote codes and correctly accented words are all valid in English.
  const oldFixture=/cześć|czescwsz|dziekuje|dzięk(?:i|uj)|odpowiedz jednym|gramy (dalej|jeszcze)|wracamy do gry|naprawdę|szczęścia|witajcie|milego stream/i;
  for(const [id,story] of Object.entries(streamerStories)){
    const full=resolveStreamerStory(id,true)!;
    expect(full.steps.map(step=>step.storyboard)).toEqual(story.scenes);
    expect(new Set(story.scenes.map(s=>s.id)).size,id).toBe(story.scenes.length);
    expect(story.title,id).not.toMatch(oldFixture);
    for(const chapter of story.scenes){
      const where=id+' / '+chapter.id;
      expect(chapter.beats.length,where).toBeGreaterThanOrEqual(2);
      expect(new Set(chapter.beats.map(b=>JSON.stringify(b.panels))).size,where).toBeGreaterThan(1);
      expect(chapter.title,where).not.toMatch(oldFixture);
      for(const moment of chapter.beats){
        expect(moment.seconds,where).toBeGreaterThan(0);
        expect(moment.caption.trim(),where).toBeTruthy();
        expect(moment.caption,where).not.toMatch(oldFixture);
        expect(moment.panels.length,where).toBeGreaterThan(0);
        expect(new Set(moment.panels.map(p=>p.id)).size,where).toBe(moment.panels.length);
        for(const card of moment.panels){
          expect([card.title,...card.items.flatMap(([label,value])=>[label,value])].join(' '),where).not.toMatch(oldFixture);
        }
      }
    }
  }
});

test('Simple and Advanced retain their ordered, task-specific chapters',()=>{
  for(const [id,story] of Object.entries(streamerStories)){
    const simple=resolveStreamerStory(id,false);
    expect(simple?.steps.map(step=>step.storyboard?.id)??[],id).toEqual(story.scenes.filter(s=>!s.advanced).map(s=>s.id));
  }
  for(const [id,chapter] of [
    ['streamer-queue-settings','queue-timing'],['streamer-reply-model','speed'],
    ['streamer-analysis-reading','pronunciation'],['streamer-moderation-words','pattern'],
  ]){
    expect(resolveStreamerStory(id,false)?.steps.map(step=>step.storyboard?.id)).not.toContain(chapter);
    expect(resolveStreamerStory(id,true)?.steps.map(step=>step.storyboard?.id)).toContain(chapter);
  }
});

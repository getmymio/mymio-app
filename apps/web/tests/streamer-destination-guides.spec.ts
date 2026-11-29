import {expect,test,type Page,type Locator} from '@playwright/test';
import {streamerDialogGuideId,streamerSectionId,streamerGuideId} from '../src/lib/tours/streamer-identity';
import {resolveStreamerStory} from '../src/lib/tours/streamer-stories';
import type {TourContext} from '../src/lib/tours/types';
import {mockLiveExtras} from './live-extras-fixture';

const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const keys=[
  'overlay-design','overlay-preview','overlay-appearance','canvas-donation','canvas-reply','analysis-language','analysis-reading','analysis-preview','analysis-recent',
  'moderation-words','moderation-preview','queue-pending','stream-context','viewer-memory','template-library','template-preview',
  'template-remix','layout-blocks','layout-reply','head-editor','overlay-sound','avatar-gallery','persona-test','reply-model','actions','action-editor',
  'queue-settings','checklist','presets','scene-rules','obs-connection','shelf-lower-thirds','shelf-character-cards',
  'shelf-spotlights','shelf-captions','shelf-broadcast','gallery-people','gallery-fantasy','gallery-companions',
  'elements-status','labs-status','preset-create','preset-edit','preset-rename','preset-delete',
  ...Array.from({length:5},(_,i)=>'persona-page-'+(i+1)),
];

test('each Streamer subdestination has a distinct illustrated flow',()=>{
  const storyboards=new Set<string>();
  for(const key of keys){
    const id='streamer-'+key;
    const guide=resolveStreamerStory(id,true);
    expect(guide?.id,id).toBe(id);
    const chapters=guide!.steps.map(step=>step.storyboard!);
    expect(chapters.every(chapter=>chapter.beats.length>=2),id).toBeTruthy();
    storyboards.add(JSON.stringify(chapters.map(chapter=>chapter.beats.map(beat=>beat.panels))));
  }
  expect(storyboards.size).toBe(keys.length);
});

test('the guide follows exact overlay, analysis and moderation destinations, and the selected connected provider',()=>{
  const paths:Record<string,Record<string,string>>={
    overlay:{'overlay-design-step':'overlay-design','overlay-preview-step':'overlay-preview','overlay-style-step':'overlay-appearance','overlay-publish-step':'obs-source'},
    analysis:{'donation-repair-options':'analysis-language','donation-reading-options':'analysis-reading','donation-emote-options':'emotes','donation-analysis-preview':'analysis-preview','recent-donation-analysis':'analysis-recent'},
    moderation:{'streamer-message-rules':'moderation-words','streamer-character-rules':'symbols','streamer-rule-preview':'moderation-preview'},
  };
  for(const [tab,sections] of Object.entries(paths))for(const [hash,key] of Object.entries(sections)){
    expect(streamerSectionId(tab,'#'+hash,true)).toBe('streamer-'+key);
  }
  expect(streamerSectionId('moderation','#streamer-character-rules',false)).toBeNull();
  const ctx={view:'streamer',advanced:true,voiceTab:'library',url:new URL('http://localhost/?tab=connections')} as TourContext;
  for(const [name,id] of [['streamelements','elements'],['streamlabs','labs']]){
    const selected={getAttribute:()=> '#connect-'+name,querySelector:()=>({textContent:'connected'})};
    ctx.root={querySelector:(s:string)=>s.includes('provider-navigation')?selected:null} as unknown as ParentNode;
    expect(streamerGuideId(ctx)).toBe('streamer-'+id+'-status');
  }
  const nested={querySelector:(s:string)=>s.includes('persona-guide-page')?{getAttribute:()=> '2'}:null} as unknown as ParentNode;
  expect(streamerDialogGuideId('chat-persona',nested)).toBe('streamer-persona-page-2');
  expect(resolveStreamerStory(streamerDialogGuideId('chat-persona',nested)!,true)?.title).toBe('Thanks and reactions');
});

async function replay(page:Page,id:string,scope:Locator,art?:string){
  await scope.getByRole('button',{name:'Show me how',exact:true}).click();
  const scene=page.locator('.screen-tour[data-tour="streamer-'+id+'"]');
  await expect(scene).toBeVisible();
  const stage=scene.locator('.streamer-story-stage');
  await expect(stage).toHaveAttribute('lang','en');
  await expect(stage.locator('[data-panel],[data-content-art],[data-live-illustration],[data-illustration],[data-audio-illustration]').first()).toBeVisible();
  if(art)await expect(stage.locator(art).first()).toBeVisible();
  await scene.locator('xpath=ancestor::dialog').getByRole('button',{name:'Close walkthrough',exact:true}).click();
  await expect(scene).toBeHidden();
}

test('template format, design preview and remix each replay on top of the draft they explain',async({page})=>{
  const heart=await mockLiveExtras(page);
  await page.goto(prefix+'/streamer/?tab=overlay');
  await page.getByRole('button',{name:'Browse templates',exact:true}).click();
  const library=page.locator('dialog:has(.template-categories),dialog:has(.template-workbench)').first();
  await replay(page,'template-library',library);
  await library.getByRole('button',{name:'Character cards',exact:true}).click();
  await replay(page,'shelf-character-cards',library,'[data-template="shiba-mail"] .avatar-shiba');
  await library.getByRole('button',{name:/Shiba Mail/}).click();
  await replay(page,'template-preview',library);
  await library.getByRole('button',{name:'Customize',exact:true}).click();
  await library.getByRole('combobox',{name:'Motion style'}).selectOption('quiet');
  await replay(page,'template-remix',library);
  await expect(library.getByRole('combobox',{name:'Motion style'})).toHaveValue('quiet');
  expect(heart.requests).toEqual([]);
});

test('keyboard navigation changes the scoped reply background guide',async({page})=>{
  const heart=await mockLiveExtras(page);
  await page.goto(prefix+'/streamer/?tab=chat');
  await page.getByRole('button',{name:'Stream context & viewer memory',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Stream context & viewer memory',exact:true});
  await replay(page,'stream-context',dialog);
  await dialog.getByRole('tab',{name:'Stream context',exact:true}).press('ArrowRight');
  await expect(dialog.getByRole('tab',{name:'Viewer memory',exact:true})).toBeFocused();
  await replay(page,'viewer-memory',dialog);
  expect(heart.requests).toEqual([]);
});

test('the private repair demonstration progresses from the original text to the repaired result without running analysis',async({page})=>{
  const heart=await mockLiveExtras(page,{interfaceMode:'advanced'});
  await page.goto(prefix+'/streamer/?tab=analysis#donation-analysis-preview');
  await page.getByRole('button',{name:'Show me how',exact:true}).click();
  const guide=page.locator('.screen-tour[data-tour="streamer-analysis-preview"]');
  const stage=guide.locator('.streamer-story-stage');
  const illustration=stage.locator('[data-content-art="repair"]');
  await expect(stage).toHaveAttribute('data-scene','compare-words');
  await expect(illustration).toHaveAttribute('data-state','received');
  await expect(illustration).toContainText('Two words run together');
  await guide.getByRole('combobox',{name:'Walkthrough speed'}).selectOption('2');
  await expect(illustration).toHaveAttribute('data-state','scanning');
  await expect(guide.locator('.screen-tour-caption p')).toContainText('Run private analysis');
  await expect(illustration).toHaveAttribute('data-state','insert');
  await expect(illustration.locator('.sca-space-bracket')).toBeVisible();
  await expect(guide.locator('.screen-tour-caption p')).toContainText('Compare both lines');
  await expect(illustration).toHaveAttribute('data-state','checked');
  await expect(illustration).toContainText('Prepared message');
  await expect(guide.getByRole('button',{name:'Replay',exact:true})).toBeVisible();
  await guide.getByRole('button',{name:'Replay',exact:true}).click();
  await expect(stage).toHaveAttribute('data-beat','0');
  await expect(illustration.locator('.sca-space-bracket')).toHaveCount(0);
  await guide.locator('xpath=ancestor::dialog').getByRole('button',{name:'Close walkthrough'}).click();
  expect(heart.requests).toEqual([]);
});

test('section links and canvas content lead to the matching screens',async({page})=>{
  const heart=await mockLiveExtras(page,{interfaceMode:'advanced'});
  const body=page.locator('body');
  await page.goto(prefix+'/streamer/?tab=analysis');
  for(const [name,id] of [['Language & repair','analysis-language'],['Reading choices','analysis-reading'],['7TV emotes','emotes'],['Private preview','analysis-preview'],['Recent donations','analysis-recent']]){
    await page.getByRole('navigation',{name:'Donation analysis sections'}).getByRole('link',{name,exact:true}).click();
    await replay(page,id,body);
  }
  await page.getByRole('tab',{name:'Moderation',exact:true}).click();
  for(const [name,id] of [['Message rules','moderation-words'],['Characters','symbols'],['Try a message','moderation-preview']]){
    await page.getByRole('navigation',{name:'Message filter setup'}).getByRole('link',{name,exact:true}).click();
    await replay(page,id,body);
  }
  await page.getByRole('tab',{name:'Overlay & OBS',exact:true}).click();
  await page.getByRole('combobox',{name:'Show in preview'}).selectOption('reply');
  await replay(page,'canvas-reply',body);
  await page.getByRole('combobox',{name:'Show in preview'}).selectOption('live');
  await page.getByRole('navigation',{name:'Overlay setup steps'}).getByRole('link',{name:'Preview',exact:true}).click();
  for(const [content,id] of [['live','overlay-preview'],['donation','canvas-donation'],['reply','canvas-reply']]){
    await page.getByRole('combobox',{name:'Show in preview'}).selectOption(content);
    await replay(page,id,body);
  }
  expect(heart.requests).toEqual([]);
});

test('visualizer editors teach the selected head category, framing and private donation or reply layout',async({page})=>{
  const heart=await mockLiveExtras(page);
  await page.goto(prefix+'/streamer/?tab=overlay');
  await page.getByRole('group',{name:'Alert visualizer'}).getByRole('button',{name:'Avatar',exact:true}).click();
  await page.getByRole('button',{name:'Choose overlay avatar'}).click();
  const gallery=page.getByRole('dialog',{name:'Choose an avatar',exact:true});
  await gallery.getByRole('button',{name:'Fantasy',exact:true}).click();
  await replay(page,'gallery-fantasy',gallery,'[data-kind="portrait"] .avatar-goblin');
  await gallery.getByRole('button',{name:'Close avatar gallery'}).click();
  await page.getByRole('button',{name:'Edit talking head',exact:true}).click();
  const head=page.getByRole('dialog',{name:'Edit talking head',exact:true});
  await head.getByRole('button',{name:'Quiet',exact:true}).click();
  await replay(page,'head-editor',head,'[data-kind="portrait"] svg');
  await expect(head.getByRole('button',{name:'Quiet',exact:true})).toHaveAttribute('aria-pressed','true');
  await head.getByRole('button',{name:'Cancel',exact:true}).click();
  await page.getByRole('button',{name:'Layout and blocks',exact:true}).click();
  const blocks=page.getByRole('dialog',{name:'Layout and blocks',exact:true});
  await replay(page,'layout-blocks',blocks);
  await blocks.getByRole('button',{name:'Preview AI reply'}).click();
  await replay(page,'layout-reply',blocks);
  expect(heart.requests).toEqual([]);
});

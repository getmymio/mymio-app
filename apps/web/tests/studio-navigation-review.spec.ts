import {expect,test} from '@playwright/test';
import {HEART,mockHeart,silentWav} from './heart-fixture';
import {exportFingerprint,newVideoDraft} from '../src/lib/studio-video';

const entry=process.env.MYMIO_STUDIO_TEST_ENTRY??'/studio/';

test('YouTube opens by link, keyboard and setup guide without losing the previous room',async({page})=>{
  await mockHeart(page);
  await page.goto(entry+'?tool=publish');
  const rooms=page.getByRole('navigation',{name:'Studio workspaces'});
  const youtube=rooms.getByRole('button',{name:'YouTube',exact:true});
  const voiceover=rooms.getByRole('button',{name:'Voiceover',exact:true});
  const panel=page.getByRole('region',{name:'YouTube',exact:true});
  await expect(youtube).toHaveAttribute('aria-pressed','true');
  await expect(panel).toBeVisible();
  await youtube.press('ArrowLeft');
  await expect(voiceover).toBeFocused();
  await expect(panel).toBeHidden();
  await voiceover.press('ArrowRight');
  await expect(youtube).toBeFocused();
  expect(new URL(page.url()).search).toBe('?tool=publish');
  await page.goBack();
  await expect(voiceover).toBeFocused();
  const openGuide=page.getByRole('button',{name:'Setup & guide',exact:true});
  const guide=page.getByRole('dialog',{name:'Studio setup and guide',exact:true});
  const publish=guide.getByRole('radio',{name:/Publish to YouTube/});
  await openGuide.click();
  await publish.check();
  await guide.getByRole('button',{name:'Next',exact:true}).click();
  await guide.getByRole('button',{name:'Open YouTube',exact:true}).click();
  await expect(guide).toBeHidden();
  await expect(panel).toBeFocused();
  await openGuide.click();
  await expect(publish).toBeChecked();
});

test('Studio room navigation restores the source, draft, and focus through route changes',async({page})=>{
  await mockHeart(page);
  await page.route(HEART+'/api/studio/platforms/kick',route=>route.fulfill({json:{connected:true,channel:'local',can_read_channel:true,broadcast:null}}));
  await page.goto(entry+'?tool=sources&source=kick');
  const rooms=page.getByRole('navigation',{name:'Studio workspaces'});
  const sources=rooms.getByRole('button',{name:'Stream sources',exact:true});
  const editor=rooms.getByRole('button',{name:'Video editor',exact:true});
  const voiceover=rooms.getByRole('button',{name:'Voiceover',exact:true});
  const kick=page.getByRole('button',{name:'Kick broadcast',exact:true});
  await expect(kick).toHaveAttribute('aria-pressed','true');
  await sources.press('ArrowRight');
  await expect(voiceover).toBeFocused();
  expect(new URL(page.url()).search).toBe('?tool=voiceover');
  const script=page.getByRole('textbox',{name:'Script',exact:true});
  await script.fill('A draft kept between Studio rooms.');
  await editor.click();
  await expect(editor).toHaveAttribute('aria-pressed','true');
  await page.goBack();
  await expect(voiceover).toBeFocused();
  await expect(script).toHaveValue('A draft kept between Studio rooms.');
  await page.getByRole('button',{name:'Setup & guide',exact:true}).click();
  const guide=page.getByRole('dialog',{name:'Studio setup and guide',exact:true});
  await expect(guide).toBeVisible();
  await page.goBack();
  await expect(guide).toBeHidden();
  await expect(sources).toBeFocused();
  await expect(kick).toHaveAttribute('aria-pressed','true');
  await page.goForward();
  await expect(voiceover).toBeFocused();
  await sources.click();
  expect(new URL(page.url()).searchParams.get('source')).toBe('kick');
  await expect(kick).toHaveAttribute('aria-pressed','true');
});

test('a new Studio visit resumes the last workspace while direct links take priority',async({page})=>{
  test.skip(!process.env.MYMIO_STUDIO_TEST_ENTRY,'The legacy voiceover bookmark keeps its own default.');
  await mockHeart(page);
  await page.route(HEART+'/api/studio/platforms/kick',route=>route.fulfill({json:{connected:false,broadcast:null}}));
  await page.goto(entry+'?tool=sources&source=kick');
  const kick=page.getByRole('button',{name:'Kick broadcast',exact:true});
  await expect(kick).toHaveAttribute('aria-pressed','true');
  await page.goto(entry);
  await expect(kick).toHaveAttribute('aria-pressed','true');
  await page.goto(entry+'?tool=voiceover');
  const script=page.getByRole('textbox',{name:'Script',exact:true});
  await script.fill('Ready to continue.');
  await page.goto(entry);
  await expect(script).toHaveValue('Ready to continue.');
  await page.goto(entry+'?tool=publish');
  const youtube=page.getByRole('navigation',{name:'Studio workspaces'}).getByRole('button',{name:'YouTube',exact:true});
  await expect(youtube).toHaveAttribute('aria-pressed','true');
  await page.goto(entry);
  await expect(youtube).toHaveAttribute('aria-pressed','true');
  await page.goto(entry+'?tool=video');
  await expect(page.getByRole('button',{name:'Video editor',exact:true})).toHaveAttribute('aria-pressed','true');
});

test('the guide opens the demo directly from Voiceover with no recording selected',async({page})=>{
  await mockHeart(page);
  await page.route(HEART+'/api/studio/video/sources',route=>route.fulfill({json:{sources:[]}}));
  await page.goto(entry+'?tool=voiceover');
  await page.getByRole('button',{name:'Setup & guide',exact:true}).click();
  const guide=page.getByRole('dialog',{name:'Studio setup and guide',exact:true});
  await guide.getByRole('radio',{name:/Make a product demo/}).check();
  await guide.getByRole('button',{name:'Next',exact:true}).click();
  await guide.getByRole('button',{name:'Open Product demo',exact:true}).click();
  await expect(page.getByRole('dialog',{name:'Product demo',exact:true})).toBeVisible();
  await expect(guide).toBeHidden();
});

test('the video setup guide keeps its intended return room when opened from Voiceover',async({page})=>{
  await mockHeart(page);
  await page.route(HEART+'/api/health',route=>route.fulfill({json:{status:'ok',engine_available:true,device:'cpu',training_available:false,ffmpeg_available:false}}));
  await page.goto(entry+'?tool=voiceover');
  await page.getByRole('button',{name:'Setup & guide',exact:true}).click();
  const guide=page.getByRole('dialog',{name:'Studio setup and guide',exact:true});
  await guide.getByRole('radio',{name:/Cut and export a video/}).check();
  await guide.getByRole('button',{name:'Next',exact:true}).click();
  const setup=guide.getByRole('link',{name:'Review video setup',exact:true});
  await expect(setup).toBeVisible();
  const target=new URL((await setup.getAttribute('href'))!,page.url());
  expect(target.searchParams.get('returnTo')).toBe('/studio/?tool=video');
  await setup.click();
  await expect(page).toHaveURL(/\/settings\//);
  expect(new URL(page.url()).searchParams.get('returnTo')).toBe('/studio/?tool=video');
});

test('visiting another room pauses an unfinished Voiceover handoff and keeps it available',async({page})=>{
  await mockHeart(page);
  const id='e'.repeat(32),output='/api/studio/video/exports/'+'f'.repeat(32)+'/video';
  const base='/api/studio/video/sources',source={id,name:'handoff.mp4',duration:1,width:96,height:64,has_audio:false,media_url:base+'/'+id+'/media'};
  const draft=newVideoDraft(id);
  draft.cuts=[{start:0,end:1,key:'cut-1',title:'Test cut'}];
  draft.output={video_url:output,srt_url:null,duration:1,fingerprint:exportFingerprint(draft)};
  await page.addInitScript(({prefix,source,draft})=>{
    localStorage.setItem(prefix+'library',JSON.stringify({items:[{id:source.id,name:source.name}],active:source.id}));
    localStorage.setItem(prefix+source.id,JSON.stringify(draft));
  },{prefix:'mymio:studio-video:v1:'+HEART+':',source,draft});
  await page.route(HEART+base,route=>route.fulfill({json:{sources:[source]}}));
  await page.route(HEART+base+'/'+id,route=>route.fulfill({json:source}));
  await page.route(HEART+source.media_url,route=>route.fulfill({contentType:'audio/wav',body:silentWav(1)}));
  let release!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});
  let transfers=0;
  await page.route(HEART+output,async route=>{
    if(++transfers===1)await held;
    await route.fulfill({contentType:'video/mp4',body:silentWav(1)}).catch(()=>{});
  });
  await page.goto(entry+'?tool=video');
  await page.getByRole('tab',{name:'Export',exact:true}).click();
  const started=page.waitForRequest(HEART+output);
  await page.getByRole('button',{name:'Narrate this edit',exact:true}).click();
  await started;
  const rooms=page.getByRole('navigation',{name:'Studio workspaces'});
  await rooms.getByRole('button',{name:'Video editor',exact:true}).click();
  release();
  await rooms.getByRole('button',{name:'Voiceover',exact:true}).click();
  await expect(page.getByText('handoff-edit.mp4 is attached.')).toBeVisible();
  expect(transfers).toBe(2);
});

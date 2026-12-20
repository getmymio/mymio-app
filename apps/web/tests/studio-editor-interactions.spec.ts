import {expect,test,type Page} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';
import {mockSeekableStudioAudio} from './studio-media-fixture';

const base='/api/studio/video/sources';
const studio=process.env.MYMIO_STUDIO_TEST_ENTRY??(process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/studio/';
function recording(id:string,name:string){
  return {id,name,duration:40,width:320,height:180,has_audio:true,media_url:base+'/'+id+'/media'};
}

// Play real, seekable audio through the source monitor without a video codec dependency.
async function mockRecordings(page:Page,initial:ReturnType<typeof recording>[]){
  await mockHeart(page);
  const sources=[...initial], uploads:string[]=[];
  await mockSeekableStudioAudio(page,base+'/*/media',40);
  await page.route(HEART+base+'/*',route=>{
    const source=sources.find(item=>route.request().url().endsWith('/'+item.id));
    return source?route.fulfill({json:source}):route.fulfill({status:404,json:{detail:'Source not found'}});
  });
  await page.route(HEART+base,route=>{
    if(route.request().method()==='GET')return route.fulfill({json:{sources}});
    if(route.request().method()!=='POST')return route.fallback();
    const name=route.request().postDataBuffer()?.toString().match(/filename="([^"]+)"/)?.[1];
    if(!name)return route.fulfill({status:400,json:{detail:'Expected a recording upload'}});
    uploads.push(name);
    const source=recording(uploads.length.toString(16).padStart(32,'0'),name);
    sources.push(source);
    return route.fulfill({json:source});
  });
  return uploads;
}

test('keyboard edits keep focus on the affected cut and both preview controls can stop an invalid range',async({page})=>{
  const original=recording('a'.repeat(32),'Stream recording.mp4');
  await mockRecordings(page,[original]);
  await page.goto(studio+'?tool=video');
  await page.getByLabel('Recent recordings',{exact:true}).selectOption(original.id);
  const button=(name:string)=>page.getByRole('button',{name,exact:true});
  const input=page.getByLabel('In point',{exact:true});
  const output=page.getByLabel('Out point',{exact:true});
  const rows=page.getByRole('list',{name:'Cuts in export order'}).getByRole('listitem');
  await page.getByText('Exact times',{exact:true}).click();
  await output.fill('15');
  await button('Add to edit').press('Enter');
  await expect(rows).toHaveCount(1);
  await expect(button('Add to edit')).toBeFocused();
  await input.fill('15');
  await output.fill('30');
  await button('Add to edit').press('Enter');
  await expect(rows).toHaveCount(2);

  await button('Trim cut 1').press('Enter');
  const name=page.getByRole('textbox',{name:'Cut name'});
  await expect(name).toBeFocused();
  await name.fill('Discard this change');
  await output.fill('9');
  await button('Cancel cut changes').press('Enter');
  await expect(button('Trim cut 1')).toBeFocused();
  await expect(rows.first()).toContainText('Cut 1');
  await expect(output).toHaveValue('0:15');
  await button('Trim cut 1').press('Enter');
  await name.fill('Opening win');
  await output.fill('12');
  await button('Save cut').press('Enter');
  await expect(button('Trim cut 1')).toBeFocused();
  await expect(rows.first()).toContainText('Opening win');
  await expect(rows.first()).toContainText('0:12');

  await button('Move cut 1 later').press('Enter');
  await expect(rows.last()).toContainText('Opening win');
  await expect(button('Move cut 2 earlier')).toBeFocused();
  await expect(button('Move cut 2 later')).toBeDisabled();
  await page.keyboard.press('Enter');
  await expect(rows.first()).toContainText('Opening win');
  await expect(button('Move cut 1 later')).toBeFocused();
  await expect(button('Move cut 1 earlier')).toBeDisabled();

  const video=page.getByLabel('Original recording');
  const paused=()=>video.evaluate((v:HTMLVideoElement)=>v.paused);
  await expect.poll(()=>video.evaluate((v:HTMLVideoElement)=>v.readyState)).toBeGreaterThanOrEqual(1);
  await button('Preview edit').press('Enter');
  await expect.poll(paused).toBe(false);
  await input.fill('unreadable');
  await expect(input).toHaveAttribute('aria-invalid','true');
  await expect(input).toHaveAccessibleDescription('Enter both times as seconds or minutes:seconds.');
  await input.fill('20');
  await expect(output).toHaveAttribute('aria-invalid','true');
  await expect(output).toHaveAccessibleDescription('The end must be at least 0.1 seconds after the start.');
  await expect(button('Add to edit')).toBeDisabled();
  await button('Stop preview').press('Enter');
  await expect.poll(paused).toBe(true);
  await expect(button('Preview range')).toBeDisabled();
  await button('Preview edit').press('Enter');
  await expect.poll(paused).toBe(false);
  await button('Stop edit preview').press('Enter');
  await expect.poll(paused).toBe(true);

  await button('Remove cut 2').press('Enter');
  await expect(button('Trim cut 1')).toBeFocused();
  await button('Remove cut 1').press('Enter');
  await expect(rows).toHaveCount(0);
  await expect(button('Undo')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Opening win');
  await expect(button('Trim cut 1')).toBeFocused();
});

test('a source file opens once in an empty editor and replacing an existing edit requires confirmation',async({page})=>{
  const uploads=await mockRecordings(page,[]);
  await page.goto(studio+'?tool=sources');
  const chooseLocal=async(name:string)=>{
    const chooser=page.waitForEvent('filechooser');
    await page.getByRole('button',{name:'Choose a local recording',exact:true}).press('Enter');
    await (await chooser).setFiles({name,mimeType:'video/mp4',buffer:Buffer.from('fixture')});
  };
  const library=page.getByLabel('Recent recordings',{exact:true});
  const streamSources=page.getByRole('navigation',{name:'Studio workspaces'}).getByRole('button',{name:'Stream sources'});
  const cuts=page.getByRole('list',{name:'Cuts in export order'}).getByRole('listitem');
  await chooseLocal('First match.mp4');
  await expect(library.locator('option:checked')).toHaveText('First match.mp4');
  await expect(page.getByRole('heading',{name:'Source monitor'})).toBeFocused();
  await expect(page.getByRole('button',{name:'Open clip'})).toHaveCount(0);
  const originalId=await library.inputValue();
  await page.getByRole('button',{name:'Add to edit',exact:true}).press('Enter');
  await expect(cuts).toHaveCount(1);

  await streamSources.press('Enter');
  await chooseLocal('Final round.mp4');
  const confirm=page.getByRole('button',{name:'Open clip',exact:true});
  await expect(confirm).toBeVisible();
  await expect(library).toHaveValue(originalId);
  await expect(cuts).toHaveCount(1);
  await page.getByRole('button',{name:'Dismiss downloaded clip'}).press('Enter');
  await expect(confirm).toHaveCount(0);
  expect(uploads).toEqual(['First match.mp4']);

  await streamSources.press('Enter');
  await chooseLocal('Final round.mp4');
  await confirm.press('Enter');
  await expect(library.locator('option:checked')).toHaveText('Final round.mp4');
  await expect(cuts).toHaveCount(0);
  await library.selectOption(originalId);
  await expect(cuts).toHaveCount(1);
  expect(uploads).toEqual(['First match.mp4','Final round.mp4']);
});

test('seeks the recording, reorders video and keeps caption review aligned with the edit timeline',async({page})=>{
  const original=recording('e'.repeat(32),'Co-stream highlights.mp4');
  await page.setViewportSize({width:1280,height:800});
  await mockRecordings(page,[original]);
  await page.addInitScript(({prefix,source})=>{
    localStorage.setItem(prefix+'library',JSON.stringify({items:[source],active:source.id}));
    localStorage.setItem(prefix+source.id,JSON.stringify({sourceId:source.id,captionVersion:1,
      cuts:[{key:'warmup',title:'Warmup',start:0,end:8},{key:'clutch',title:'Clutch',start:20,end:32}],
      cues:[{start:2,end:4,text:'Warmup line'},{start:23,end:26,text:'Clutch line'}],
      windows:[{start:0,end:40}],captions:true}));
  },{prefix:'mymio:studio-video:v1:'+HEART+':',source:original});
  await page.goto(studio+'?tool=video');

  const timeline=page.getByRole('region',{name:'Edit timeline'});
  const video=page.getByLabel('Original recording');
  const currentTime=()=>video.evaluate((player:HTMLVideoElement)=>player.currentTime);
  const source=timeline.getByRole('slider',{name:'Source playhead'});
  const edit=timeline.getByRole('slider',{name:'Edit playhead'});
  await expect.poll(()=>video.evaluate((player:HTMLVideoElement)=>player.readyState)).toBeGreaterThanOrEqual(1);
  await expect(timeline.getByRole('button',{name:'Review caption at 0:11 · Clutch line'})).toBeInViewport({ratio:1});
  const box=await source.boundingBox();
  if(!box)throw new Error('The source ruler is missing from the timeline.');
  await source.click({position:{x:box.width*.6,y:12}});
  await expect.poll(currentTime).toBeCloseTo(24,0);
  await expect(timeline.getByRole('button',{name:'Review caption at 0:11 · Clutch line'})).toBeVisible();

  await timeline.getByRole('button',{name:'Select cut 2 · Clutch'}).click({button:'right'});
  const menu=page.getByRole('menu',{name:'Actions for Clutch'});
  await menu.getByRole('menuitem',{name:/Move earlier/}).click();
  await expect(menu).toBeHidden();
  await expect(timeline.getByRole('button',{name:'Select cut 1 · Clutch'})).toBeVisible();
  await edit.press('Home');
  await expect.poll(currentTime).toBeCloseTo(20,1);

  await timeline.getByRole('button',{name:'Review caption at 0:03 · Clutch line'}).click();
  await expect.poll(currentTime).toBeCloseTo(23,1);
  await expect(page.getByRole('tab',{name:'Captions',exact:true})).toHaveAttribute('aria-selected','true');
  await expect(page.locator('[data-caption-index="1"] button').first()).toBeFocused();

  await timeline.getByRole('button',{name:'Zoom timeline in'}).click();
  await expect(timeline.getByText('2×',{exact:true})).toBeVisible();
  expect(await timeline.locator('.sve-timeline-scroll').evaluate(element=>element.scrollWidth>element.clientWidth)).toBe(true);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});

test('trims by dragging and right-clicking, then duplicates a cut and steps through edit history',async({page})=>{
  const original=recording('f'.repeat(32),'Trim practice.mp4');
  await page.setViewportSize({width:1280,height:800});
  await mockRecordings(page,[original]);
  await page.goto(studio+'?tool=video');
  await page.getByLabel('Recent recordings',{exact:true}).selectOption(original.id);
  const timeline=page.getByRole('region',{name:'Edit timeline'});
  const source=timeline.getByRole('slider',{name:'Source playhead'});
  const start=timeline.getByRole('slider',{name:'Range in point'});
  const end=timeline.getByRole('slider',{name:'Range out point'});
  await expect(page.getByLabel('In point',{exact:true})).toBeHidden();
  await start.press('Shift+ArrowRight');
  await expect(start).toHaveAttribute('aria-valuenow','1');
  const rail=(await source.boundingBox())!,handle=(await start.boundingBox())!;
  await page.mouse.move(handle.x+handle.width/2,handle.y+handle.height/2);
  await page.mouse.down();
  await page.mouse.move(rail.x+rail.width*.1,handle.y+handle.height/2,{steps:5});
  await page.mouse.up();
  await expect.poll(async()=>Number(await start.getAttribute('aria-valuenow'))).toBeCloseTo(4,0);
  await source.click({button:'right',position:{x:rail.width*.5,y:12}});
  await page.getByRole('menu',{name:'Source timeline actions'}).getByRole('menuitem',{name:'Set out point here'}).click();
  await expect.poll(async()=>Number(await end.getAttribute('aria-valuenow'))).toBeCloseTo(20,0);
  await page.getByRole('button',{name:'Add to edit',exact:true}).click();
  const player=page.getByLabel('Original recording');
  await expect.poll(()=>player.evaluate((video:HTMLVideoElement)=>video.readyState)).toBeGreaterThan(0);
  await source.click({position:{x:rail.width*.25,y:12}});
  await source.press('Space');
  await expect.poll(()=>player.evaluate((video:HTMLVideoElement)=>!video.paused&&video.currentTime>=9.9)).toBe(true);
  await source.press('Space');
  await expect.poll(()=>player.evaluate((video:HTMLVideoElement)=>video.paused)).toBe(true);
  await timeline.getByRole('button',{name:'Select cut 1 · Cut 1'}).press('Shift+F10');
  await page.getByRole('menu',{name:'Actions for Cut 1'}).getByRole('menuitem',{name:'Duplicate cut'}).click();
  await expect(timeline.getByRole('button',{name:'Select cut 2 · Cut 1 · Copy'})).toBeVisible();
  await source.press('Control+z');
  await expect(timeline.getByRole('button',{name:'Select cut 2 · Cut 1 · Copy'})).toHaveCount(0);
  await source.press('Control+z');
  await expect(timeline.getByText('No cuts yet',{exact:true})).toBeVisible();
  await source.press('Control+Shift+z');
  await source.press('Control+Shift+z');
  await expect(timeline.getByRole('button',{name:'Select cut 2 · Cut 1 · Copy'})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});

test('remaps shortcuts without stealing text input and remembers the new key on reload',async({page})=>{
  const original=recording('9'.repeat(32),'Keyboard practice.mp4');
  await mockRecordings(page,[original]);
  await page.goto(studio+'?tool=video');
  await page.getByLabel('Recent recordings',{exact:true}).selectOption(original.id);
  const launcher=page.getByRole('button',{name:'Keyboard shortcuts',exact:true});
  await launcher.click();
  const dialog=page.getByRole('dialog',{name:'Keyboard shortcuts',exact:true});
  const binding=dialog.getByRole('button',{name:'Change shortcut for mark in point'});
  await binding.click();
  await binding.press('o');
  await expect(dialog.getByRole('status')).toContainText('already assigned to mark out point');
  await binding.press('u');
  await expect(binding).toHaveText('U');
  await dialog.getByRole('button',{name:'Done',exact:true}).click();
  const source=page.getByRole('slider',{name:'Source playhead'});
  await source.press('Shift+ArrowRight');
  await source.press('u');
  await expect(page.getByRole('slider',{name:'Range in point'})).toHaveAttribute('aria-valuenow','5');
  await page.getByText('Exact times',{exact:true}).click();
  const input=page.getByLabel('Out point',{exact:true});
  await input.fill('20');
  await input.press('u');
  await expect(input).toHaveValue('20u');
  await page.reload();
  await launcher.click();
  await expect(binding).toHaveText('U');
});

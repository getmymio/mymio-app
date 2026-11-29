import {expect,test,type Page} from '@playwright/test';
import {HEART,mockHeart,silentWav} from './heart-fixture';

const base='/api/studio/video/sources';
const studio=(process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/studio/';
function recording(id:string,name:string){
  return {id,name,duration:40,width:320,height:180,has_audio:true,media_url:base+'/'+id+'/media'};
}

// Play real, seekable audio through the source monitor without a video codec dependency.
async function mockRecordings(page:Page,initial:ReturnType<typeof recording>[]){
  await mockHeart(page);
  const sources=[...initial], uploads:string[]=[];
  const audio=silentWav(40);
  await page.route(HEART+base+'/*/media',route=>route.fulfill({contentType:'audio/wav',body:audio}));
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

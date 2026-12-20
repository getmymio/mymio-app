import {expect,test, type Page} from '@playwright/test';
import {HEART,mockHeart,silentWav} from './heart-fixture';

const entry=(process.env.MYMIO_STUDIO_TEST_ENTRY??'/studio/')+'?tool=voiceover';
const script=(page:Page)=>page.getByRole('textbox',{name:'Script',exact:true});
const start=async(page:Page)=>{
  const heart=await mockHeart(page);
  await page.goto(entry);
  await expect(page.getByRole('button',{name:'Quick test',exact:true})).toBeEnabled();
  return heart;
};
const saved=(page:Page)=>page.evaluate(()=>JSON.parse(localStorage.getItem('mymio-draft')!));
const seekableAudio=(page:Page)=>page.route(HEART+'/api/audio/timeline-test.wav',route=>{
  const bytes=silentWav(4.25);
  const range=/^bytes=(\d+)-(\d*)/.exec(route.request().headers().range??'');
  const start=Number(range?.[1]||0),end=Number(range?.[2]||bytes.length-1);
  const headers:Record<string,string>={'Access-Control-Allow-Origin':'*','Accept-Ranges':'bytes'};
  if(range)headers['Content-Range']='bytes '+start+'-'+end+'/'+bytes.length;
  return route.fulfill({headers,status:range?206:200,contentType:'audio/wav',body:bytes.subarray(start,end+1)});
});

test('a new browser tab recovers narration video, settings, aligned take and playhead without rendering or starting playback',async({page})=>{
  const heart=await start(page);
  await seekableAudio(page);
  await script(page).fill('Polskie słowa. Ready for a second sentence.');
  await page.getByRole('button',{name:'Compile timeline',exact:true}).click();
  await expect(page.getByRole('button',{name:'Open preview',exact:true})).toBeVisible();
  await page.locator('input[type=file][accept="video/mp4,video/webm"]').setInputFiles({
    name:'Środa.mp4',mimeType:'video/mp4',buffer:Buffer.from('video fixture without a codec')
  });
  await expect(page.locator('.studio-imported-video')).toContainText('saved in this browser');
  await page.getByRole('spinbutton',{name:'Clip start (seconds)'}).fill('1.1');
  await page.getByRole('spinbutton',{name:'Clip end (seconds)'}).fill('12.5');
  await page.getByRole('slider',{name:/Original audio/}).fill('48');
  await page.getByRole('checkbox',{name:'Burn subtitles into video'}).check();
  await page.getByRole('slider',{name:'Timeline position'}).fill('2.2');
  await expect.poll(async()=>(await saved(page)).position).toBeCloseTo(2.2);
  const other=await page.context().newPage();
  await page.close();
  const fresh=await mockHeart(other);
  await seekableAudio(other);
  await other.goto(entry);
  await expect(other.getByText('Your completed voiceover was restored.',{exact:false})).toBeVisible();
  await expect(other.getByLabel('Original video preview: Środa.mp4')).toBeVisible();
  await expect(other.getByRole('spinbutton',{name:'Clip start (seconds)'})).toHaveValue('1.1');
  await expect(other.getByRole('spinbutton',{name:'Clip end (seconds)'})).toHaveValue('12.5');
  await expect(other.getByRole('slider',{name:/Original audio/})).toHaveValue('48');
  await expect(other.getByRole('checkbox',{name:'Burn subtitles into video'})).toBeChecked();
  await expect.poll(()=>other.getByLabel('Voiceover playback',{exact:true}).evaluate((a:HTMLAudioElement)=>a.currentTime)).toBeCloseTo(2.2,1);
  expect(await other.getByLabel('Voiceover playback',{exact:true}).evaluate((a:HTMLAudioElement)=>a.paused)).toBeTruthy();
  expect(heart.requests.filter(r=>r.path==='/api/timeline')).toHaveLength(1);
  expect(fresh.requests).toHaveLength(0);
});

test('opening a saved version preserves the other project and unfinished subtitle settings survive refresh',async({page})=>{
  await start(page);
  await script(page).fill('Existing text with Łódź.');
  await page.getByLabel('Project name',{exact:true}).fill('First day');
  await page.getByRole('button',{name:'Project settings',exact:true}).click();
  await page.getByLabel('Max. characters').fill('12');
  await page.reload();
  await expect(page.getByLabel('Max. characters')).toHaveValue('12');
  await page.getByLabel('Max. characters').fill('72');
  await page.getByRole('button',{name:'Done',exact:true}).click();
  await page.getByRole('button',{name:'New project',exact:true}).click();
  await page.getByRole('button',{name:'Start blank project'}).click();
  await script(page).fill('Another story');
  await page.getByRole('button',{name:'Saved projects'}).click();
  await page.getByRole('button',{name:'Open version'}).click();
  await expect(script(page)).toHaveValue('Existing text with Łódź.');
  await expect.poll(async()=>(await saved(page)).maxChars).toBe(72);
  await page.getByRole('button',{name:'Saved projects'}).click();
  await expect(page.getByRole('dialog',{name:'Saved projects'})).toContainText('Another story');
});

test('a stale tab saves its own recovery copy without replacing a newer script',async({page})=>{
  await start(page);
  await script(page).fill('Main');
  const other=await page.context().newPage();
  await start(other);
  await script(page).fill('Main changed');
  await script(other).fill('Private edits');
  await expect(other.getByText(/separate working copy/i)).toBeVisible();
  await other.reload();
  await expect(script(other)).toHaveValue('Private edits');
  expect((await saved(page)).script).toBe('Main changed');
  await page.getByRole('button',{name:'Saved projects'}).click();
  await expect(page.getByRole('dialog',{name:'Saved projects'})).toContainText('Private edits');
});

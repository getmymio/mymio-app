import {test,expect,type Page} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};
const file={name:'original.mp4',mimeType:'video/mp4',buffer:Buffer.from('local fixture with a deliberately unreadable video codec')};
async function project(page:Page){const heart=await mockHeart(page);await page.goto('/studio/');await expect(page.getByRole('button',{name:'Quick test',exact:true})).toBeEnabled();return heart;}
const videoInput=(page:Page)=>page.locator('input[type=file][accept="video/mp4,video/webm"]');
const videoPanel=(page:Page)=>page.getByRole('region',{name:'Video and voiceover export',exact:true});
async function exportedProject(page:Page,failFirstPoll=false,projectName=''){
  const heart=await project(page),posts:string[]=[],checks:string[]=[];
  if(projectName)await page.getByRole('textbox',{name:'Project name',exact:true}).fill(projectName);
  const requestIds=new Map<string,string>();
  await videoInput(page).setInputFiles(file);
  await page.getByRole('tab',{name:'Edit project',exact:true}).click();
  await page.getByRole('button',{name:'Compile timeline',exact:true}).click();
  await page.getByRole('tab',{name:/Preview & export/}).click();
  await expect(page.getByRole('button',{name:'WAV',exact:true})).toBeEnabled();
  await page.route(`${HEART}/api/studio/export`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    posts.push(route.request().postDataBuffer()?.toString()??'');
    const id=`review-video-${posts.length}`;
    const request_id=posts.at(-1)!.match(/name="request_id"\r\n\r\n([a-f0-9]{32})/)?.[1]??'';expect(request_id).toHaveLength(32);requestIds.set(id,request_id);
    await route.fulfill({status:202,headers,contentType:'application/json',body:JSON.stringify({id,kind:'video_export',request_id,status:'running',progress:null,message:'Encoding your video.',eta_seconds:null,result:null})});
  });
  await page.route(`${HEART}/api/jobs/review-video-*`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    const id=new URL(route.request().url()).pathname.split('/').at(-1)!;checks.push(id);
    if(failFirstPoll&&checks.length===1){await route.fulfill({status:503,headers,contentType:'application/json',body:JSON.stringify({detail:'The export status is temporarily unavailable.'})});return;}
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify({id,kind:'video_export',request_id:requestIds.get(id),status:'complete',progress:100,message:'Your voiceover video is ready.',eta_seconds:null,result:{video_url:`/api/studio/exports/${id}`}})});
  });
  await page.route(`${HEART}/api/studio/exports/review-video-*`,route=>route.fulfill({headers,contentType:'video/mp4',body:Buffer.from('finished-local-video')}));
  return{heart,posts,checks};
}

test('asks before replacing the only project draft and restores keyboard focus when keeping it',async({page})=>{
  await project(page);
  const script=page.getByRole('textbox',{name:'Script',exact:true}),title=page.getByRole('textbox',{name:'Project name',exact:true});
  await script.fill('These words are my only copy.');await title.fill('My important project');
  const newProject=page.getByRole('button',{name:'New project',exact:true});await newProject.click();
  const confirm=page.getByRole('region',{name:'Confirm replacing this project',exact:true});
  await expect(confirm.getByRole('button',{name:'Keep current project',exact:true})).toBeFocused();
  await expect(script).toHaveValue('These words are my only copy.');
  expect(await page.evaluate(()=>JSON.parse(localStorage.getItem('mymio-draft')!).script)).toBe('These words are my only copy.');
  await confirm.getByRole('button',{name:'Keep current project',exact:true}).click();await expect(newProject).toBeFocused();
  await page.getByRole('button',{name:'Reset example script',exact:true}).click();
  await expect(script).toHaveValue('These words are my only copy.');
  await confirm.getByRole('button',{name:'Replace with example',exact:true}).click();
  await expect(script).toHaveValue(/Every great story/);await expect(script).toBeFocused();
  await title.fill('Another project');await newProject.click();
  await confirm.getByRole('button',{name:'Start blank project',exact:true}).click();
  await expect(script).toHaveValue('');await expect(title).toHaveValue('Untitled project');await expect(script).toBeFocused();
});

test('lets a new user clear the untouched example or fill an empty project without a confirmation',async({page})=>{
  await project(page);await page.getByRole('button',{name:'New project',exact:true}).click();
  await expect(page.getByRole('region',{name:'Confirm replacing this project',exact:true})).toHaveCount(0);
  await expect(page.getByRole('textbox',{name:'Script',exact:true})).toHaveValue('');
  await page.getByRole('button',{name:'Reset example script',exact:true}).click();
  await expect(page.getByRole('textbox',{name:'Script',exact:true})).toHaveValue(/Every great story/);
});

test('keeps subtitle length freely editable and explains invalid input before generation',async({page})=>{
  const heart=await project(page),length=page.getByRole('spinbutton',{name:'Max. characters',exact:true});
  await page.getByRole('button',{name:'Project settings',exact:true}).click();
  await length.fill('');await expect(length).toHaveValue('');await expect(length).toHaveAttribute('aria-invalid','true');
  await expect(page.getByRole('button',{name:'Compile timeline',exact:true})).toBeDisabled();
  await expect(page.getByText('Enter a whole number from 20 to 300. The last valid block length is kept until you finish editing.',{exact:true})).toBeVisible();
  expect(await page.evaluate(()=>JSON.parse(localStorage.getItem('mymio-draft')!).maxChars)).toBe(100);
  await length.fill('220');await expect(length).toHaveAttribute('aria-invalid','false');await expect(length).toHaveValue('220');
  await expect(page.getByRole('button',{name:'Compile timeline',exact:true})).toBeEnabled();
  expect(await page.evaluate(()=>JSON.parse(localStorage.getItem('mymio-draft')!).maxChars)).toBe(220);
  expect(heart.requests).toHaveLength(0);
});

test('shows the actual Quick test and Compile limits before a rejected request',async({page})=>{
  const heart=await project(page),script=page.getByRole('textbox',{name:'Script',exact:true});
  await script.fill('A sentence. '.repeat(101));
  await expect(page.getByRole('button',{name:'Compile timeline',exact:true})).toBeDisabled();
  await expect(page.getByRole('button',{name:'Quick test',exact:true})).toBeEnabled();
  await expect(page.getByRole('region',{name:'Speech generation requirements',exact:true})).toContainText('timeline compilation supports up to 100');
  await page.getByRole('button',{name:'Project settings',exact:true}).click();
  await page.getByRole('combobox',{name:'Split script by',exact:true}).selectOption('lines');
  await page.getByRole('dialog',{name:'Project settings',exact:true}).getByRole('button',{name:'Done',exact:true}).click();
  await expect(page.getByRole('button',{name:'Compile timeline',exact:true})).toBeEnabled();
  await script.fill('word '.repeat(1001));
  await expect(page.getByRole('button',{name:'Quick test',exact:true})).toBeDisabled();
  await expect(page.getByRole('button',{name:'Quick test',exact:true})).toHaveAttribute('title',/5,000/);
  await expect(page.getByRole('button',{name:'Compile timeline',exact:true})).toBeEnabled();
  expect(heart.requests).toHaveLength(0);
});

test('opens the timeline video track by keyboard and keeps original player controls until voiceover is ready',async({page})=>{
  await project(page);
  await page.getByRole('tab',{name:/Preview & export/}).click();
  const chooser=page.waitForEvent('filechooser'),track=page.getByRole('button',{name:'Add video to timeline track',exact:true});
  await track.focus();await page.keyboard.press('Enter');await(await chooser).setFiles(file);
  const video=page.getByLabel('Original video preview: original.mp4',{exact:true});
  await expect(video).toHaveAttribute('controls','');expect(await video.evaluate(element=>(element as HTMLVideoElement).muted)).toBe(false);
  await expect(page.locator('.preview-stage .preview-subtitle')).toHaveCount(0);
  await expect(page.getByText('Your browser could not preview this video. Try another MP4 or WebM; local video export may still work.',{exact:true})).toBeVisible();
  const original=await video.getAttribute('src');
  await videoInput(page).setInputFiles({name:'wrong.txt',mimeType:'text/plain',buffer:Buffer.from('wrong format')});
  await expect(video).toHaveAttribute('src',original!);
  await expect(page.getByText('Choose an MP4 or WebM video. Your current video is kept.',{exact:true})).toBeVisible();
  await page.getByRole('tab',{name:'Edit project',exact:true}).click();
  await page.getByRole('button',{name:'Compile timeline',exact:true}).click();
  await page.getByRole('tab',{name:/Preview & export/}).click();
  await expect(page.getByRole('button',{name:'WAV',exact:true})).toBeEnabled();
  await expect(video).not.toHaveAttribute('controls','');expect(await video.evaluate(element=>(element as HTMLVideoElement).muted)).toBe(true);
  await expect(page.locator('.preview-stage .preview-subtitle')).toHaveCount(1);
});

test('distinguishes previous video output from changed export settings and clears recovered status errors',async({page})=>{
  const heart=await exportedProject(page,true),panel=videoPanel(page);
  await panel.getByRole('button',{name:'Export voiceover video',exact:true}).click();
  await expect(panel.getByRole('alert')).toContainText('checking again shortly');
  await expect(panel.getByRole('button',{name:'Download MP4',exact:true})).toBeVisible();await expect(panel.getByRole('alert')).toHaveCount(0);
  await panel.getByRole('spinbutton',{name:'Clip start (seconds)',exact:true}).fill('2');
  await panel.getByRole('slider',{name:/Original audio/}).fill('35');
  await expect(panel.getByRole('button',{name:'Download previous MP4',exact:true})).toBeVisible();
  await expect(panel.getByRole('button',{name:'Export updated video',exact:true})).toBeEnabled();
  expect(heart.posts).toHaveLength(1);
  await panel.getByRole('button',{name:'Export updated video',exact:true}).click();
  await expect(panel.getByRole('button',{name:'Download MP4',exact:true})).toBeVisible();
  expect(heart.posts).toHaveLength(2);expect(heart.posts[1]).toContain('name="trim_start"\r\n\r\n2');expect(heart.posts[1]).toContain('name="original_volume"\r\n\r\n0.35');
});

test('recovers an acknowledged video job after navigation only when explicitly requested',async({page})=>{
  const heart=await exportedProject(page,false,'My finished film'),panel=videoPanel(page);
  await panel.getByRole('button',{name:'Export voiceover video',exact:true}).click();
  await expect(panel.getByRole('button',{name:'Download MP4',exact:true})).toBeVisible();
  await page.reload();
  await page.getByRole('tab',{name:/Preview & export/}).click();
  await expect(panel.getByRole('button',{name:'Resume previous export',exact:true})).toBeEnabled();
  const checks=heart.checks.length;expect(heart.posts).toHaveLength(1);
  await expect(panel.getByRole('button',{name:'Download MP4',exact:true})).toHaveCount(0);expect(heart.checks).toHaveLength(checks);
  await panel.getByRole('button',{name:'Resume previous export',exact:true}).click();
  await expect(panel).toContainText('Restored the export for “My finished film”');
  await expect(panel.getByRole('button',{name:'Download MP4',exact:true})).toBeVisible();
  const saved=page.waitForEvent('download');await panel.getByRole('button',{name:'Download MP4',exact:true}).click();
  expect((await saved).suggestedFilename()).toBe('My finished film.mp4');expect(heart.posts).toHaveLength(1);
});

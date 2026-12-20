import {test,expect,type Page} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';
import {demoSrt,sceneAt,scenesFor,newDemo,reorder,type Step} from '../src/lib/studio-demo';
import {focusRect} from '../src/lib/studio-demo-paint';

test('demo timing, shot order and framing share an exact source of truth',()=>{
  const step=(name:string):Step=>({title:name,image:new Blob(),seconds:3,hidden:[],id:name,zoom:1,marker:true});
  const d={...newDemo(),steps:reorder([step('Final'),step('Start')],0,1),title:'Show it',closing:'Try it'};
  const scenes=scenesFor(d);
  expect(scenes.map(s=>s.index)).toEqual([1,0,1,1]);
  expect(sceneAt(scenes,3.5)).toEqual(scenes[1]);
  expect(sceneAt(scenes,12.5)).toEqual(scenes[3]);
  expect(demoSrt(d)).toContain('00:00:03,500 --> 00:00:06,500\nStart');
  expect(focusRect({x:20,y:10,w:200,h:100},{x:1,y:0},2)).toEqual({x:-180,y:10,w:400,h:200});
});

const entry=(process.env.MYMIO_STUDIO_TEST_ENTRY??'/studio/editor/')+'?tool=video';
async function open(page:Page){
  await mockHeart(page);
  await page.route(HEART+'/api/studio/video/sources',route=>route.fulfill({json:{sources:[]}}));
  await page.goto(entry);
  await page.getByRole('button',{name:'Product demo',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Product demo',exact:true});
  await expect(dialog).toBeVisible();
  return dialog;
}

test('screens can be covered, reordered, saved locally and rendered with approved copy',async({page})=>{
  test.setTimeout(145_000);
  const d=await open(page);
  const mock=await page.evaluate(()=>{
    const canvas=document.createElement('canvas');canvas.width=640;canvas.height=360;
    const ctx=canvas.getContext('2d')!;
    return ['#f8fafb','#ddd'].map(color=>{ctx.fillStyle=color;ctx.fillRect(0,0,640,360);return canvas.toDataURL().split(',')[1];});
  });
  await d.getByLabel('Choose demo screenshots').setInputFiles(mock.map((b,i)=>({name:i+'.png',mimeType:'image/png',buffer:Buffer.from(b,'base64')})));
  await d.getByLabel('Step caption').fill('Check the result');
  await d.getByRole('button',{name:'Move step later'}).click();
  await expect(d.getByLabel('Step caption')).toHaveValue('Check the result');
  await d.getByRole('button',{name:'Hide area'}).click();
  const canvas=d.getByLabel('Presentation preview');
  const r=(await canvas.boundingBox())!;
  await page.mouse.move(r.x+r.width*.4,r.y+r.height*.4);
  await page.mouse.down();
  await page.mouse.move(r.x+r.width*.6,r.y+r.height*.6);
  await page.mouse.up();
  await expect(d.getByText(/Undo last cover/)).toBeVisible();
  const center=()=>canvas.evaluate((el:HTMLCanvasElement)=>Array.from(el.getContext('2d')!.getImageData(el.width/2,el.height/2,1,1).data));
  await expect.poll(center).toEqual([16,20,28,255]);
  await d.getByRole('button',{name:'Story',exact:true}).click();
  await d.getByText('Suggest text with local AI').click();
  await d.getByLabel('What should viewers learn?').fill('Make a project');
  let body:any;
  await page.route(HEART+'/api/studio/video/demo-copy',route=>{
    body=route.request().postDataJSON();
    return route.fulfill({json:{title:'Create a project',subtitle:'Start from one screen',closing:'Try this now'}});
  });
  await d.getByRole('button',{name:'Suggest wording'}).click();
  await expect(d.getByLabel('Headline')).toHaveValue('');
  await d.getByRole('button',{name:'Use these lines'}).click();
  expect(body.steps).toEqual(['','Check the result']);
  await expect(d.getByLabel('Headline')).toHaveValue('Create a project');
  await d.getByRole('button',{name:'Save draft'}).click();
  await expect(d.getByText(/Project saved in this browser/)).toBeVisible();
  await d.getByRole('button',{name:'Close dialog'}).click();
  await page.getByRole('button',{name:'Product demo',exact:true}).click();
  await d.getByRole('button',{name:'Open saved'}).click();
  await d.getByRole('button',{name:'Step 2',exact:true}).click();
  await expect.poll(center).toEqual([16,20,28,255]);
  await d.getByRole('button',{name:'Design',exact:true}).click();
  await d.getByLabel('Canvas').selectOption('vertical');
  const portrait=(await canvas.boundingBox())!;
  expect(portrait.width/portrait.height).toBeCloseTo(9/16,2);
  await d.getByLabel('Canvas').selectOption('landscape');
  await d.getByRole('button',{name:'Export',exact:true}).click();
  await expect(d.getByText(/Download screen text/)).toBeVisible();
  await d.getByRole('button',{name:'Render video'}).click();
  const download=d.getByRole('link',{name:/Download (MP4|WebM)/});
  // Software H.264 encoders can take over a minute to render 435 frames.
  // Demand visible progress on the original deadline, then inspect the actual file.
  await expect.poll(async()=>await download.isVisible() || await d.getByRole('progressbar')
    .evaluateAll(nodes=>nodes.some(node=>(node as HTMLProgressElement).value>=.75)),{timeout:55_000}).toBe(true);
  await expect(download).toBeVisible({timeout:45_000});
  const result=await download.evaluate(async (el:HTMLAnchorElement)=>{
    const v=document.createElement('video');v.src=el.href;
    await new Promise((ok,fail)=>{v.onloadedmetadata=ok;v.onerror=fail;});
    v.currentTime=9;
    await new Promise((ok,fail)=>{v.onseeked=ok;v.onerror=fail;});
    const c=document.createElement('canvas');c.width=128;c.height=72;
    const ctx=c.getContext('2d')!;ctx.drawImage(v,0,0,128,72);
    return [v.videoWidth,v.videoHeight,v.duration,...ctx.getImageData(64,36,1,1).data];
  });
  expect(result.slice(0,2)).toEqual([1280,720]);
  expect(result[2]).toBeCloseTo(14.5,1);
  expect(Math.max(...result.slice(3,6))).toBeLessThan(52);
  await d.getByRole('button',{name:'Story',exact:true}).click();
  await d.getByLabel('Headline').fill('New revision');
  await d.getByRole('button',{name:'Export',exact:true}).click();
  await expect(download).toHaveCount(0);
});

test('a shared demo captures settled screens and releases its video track',async({page})=>{
  await page.addInitScript(()=>{
    const source=document.createElement('canvas');source.width=800;source.height=450;
    const ctx=source.getContext('2d')!;
    ctx.fillStyle='#fff';ctx.fillRect(0,0,800,450);
    const feed=source.captureStream(8);
    Object.defineProperty(navigator.mediaDevices,'getDisplayMedia',{value:async()=>feed});
    Object.assign(window,{demoTest:{
      change:()=>{ctx.fillStyle='#005090';ctx.fillRect(280,200,110,60);},
      stopped:()=>feed.getTracks()[0].readyState==='ended'
    }});
    const redraw=()=>{if(feed.active){ctx.fillRect(0,0,1,1);requestAnimationFrame(redraw);}};
    redraw();
  });
  const dialog=await open(page);
  await dialog.getByRole('button',{name:'Share tab'}).click();
  await dialog.getByRole('button',{name:'Auto capture'}).click();
  await expect(dialog.getByText(/1 captured/)).toBeVisible();
  await page.evaluate(()=> (window as any).demoTest.change());
  await expect(dialog.getByText(/2 captured/)).toBeVisible();
  await dialog.getByRole('button',{name:'Finish capture'}).click();
  await expect(dialog.getByRole('button',{name:'Step 2',exact:true})).toBeVisible();
  expect(await page.evaluate(()=> (window as any).demoTest.stopped())).toBe(true);
});

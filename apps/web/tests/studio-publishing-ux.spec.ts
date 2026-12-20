import {test,expect,type Page} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import {HEART,mockHeart,silentWav} from './heart-fixture';
import {newVideoDraft} from '../src/lib/studio-video';

const id='c'.repeat(32),sourcePath='/api/studio/video/sources/'+id;
const source={id,name:'Final.mp4',duration:110,width:320,height:180,has_audio:true,media_url:sourcePath+'/media'};
const draft={...newVideoDraft(id),cuts:[{key:'first',start:20,end:80,title:'Round one'}]};
const versions=HEART+sourcePath+'/versions';
const entry=(process.env.MYMIO_STUDIO_TEST_ENTRY??((process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/studio/'))+'?tool=video';
async function edit(page:Page,currentDraft=draft){
  await mockHeart(page);
  await page.route(HEART+'/api/studio/video/sources',r=>r.fulfill({json:{sources:[source]}}));
  await page.route(HEART+sourcePath,r=>r.fulfill({json:source}));
  await page.route(HEART+source.media_url,r=>r.fulfill({contentType:'audio/wav',body:silentWav(1)}));
  await page.addInitScript(({origin,recording,d})=>{
    const key='mymio:studio-video:v1:'+origin+':';
    localStorage.setItem(key+'library',JSON.stringify({active:recording.id,items:[recording]}));
    localStorage.setItem(key+recording.id,JSON.stringify(d));
  },{origin:HEART,recording:source,d:currentDraft});
  await page.goto(entry);
  await expect(page.getByLabel('Recent recordings',{exact:true})).toHaveValue(id);
}

test('saved versions recover after a failed list, wrap long names and keep confirmation keyboard focus',async({page})=>{
  const name='Tournament'.repeat(8),vId='5'.repeat(32);
  let fail=true,removed=false;
  await edit(page);
  await page.route(versions,r=>fail?r.fulfill({status:404,json:{detail:'Not Found'}}):
    r.fulfill({json:{versions:removed?[]:[{id:vId,name,cuts:1,duration:60,created_at:'2026-09-15',format:'source'}]}}));
  await page.route(versions+'/'+vId,r=>{removed=true;return r.fulfill({json:{removed:true}});});
  const launch=page.getByRole('button',{name:'Saved versions',exact:true});
  await launch.focus();await page.keyboard.press('Enter');
  const modal=page.getByRole('dialog',{name:'Saved versions'});
  await expect(modal.getByRole('alert')).toContainText('system tray');
  fail=false;await modal.getByRole('button',{name:'Refresh list'}).click();
  const remove=modal.getByRole('button',{name:'Remove '+name,exact:true});
  await remove.focus();await page.keyboard.press('Enter');
  const cancel=modal.getByRole('button',{name:'Cancel',exact:true});
  await expect(cancel).toBeFocused();await page.keyboard.press('Enter');await expect(remove).toBeFocused();
  expect(await modal.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  await remove.click();await modal.getByRole('button',{name:'Remove version',exact:true}).click();
  await expect(modal.getByText('No saved versions yet.')).toBeVisible();
  await expect(modal.getByRole('textbox',{name:'Version name'})).toBeFocused();
  await page.keyboard.press('Escape');await expect(launch).toBeFocused();
});

test('chapter validation keeps focus, removing a renamed chapter releases its title, blocked clipboard selects the text',async({page})=>{
  await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async()=>{throw new Error('Denied');}},configurable:true}));
  await edit(page);
  await page.getByRole('tab',{name:'Export',exact:true}).click();
  await page.getByText('YouTube chapters',{exact:true}).click();
  const at=page.getByRole('textbox',{name:'Finished video time'}),title=page.getByRole('textbox',{name:'New chapter title'});
  async function add(time:string,label:string){await at.fill(time);await title.fill(label);await title.press('Enter');}
  await add('00:05','Start');
  await expect(page.getByRole('alert').filter({hasText:'ten seconds'})).toBeVisible();await expect(at).toBeFocused();
  await add('00:15','Team fight');await add('00:35','Finish');
  await page.getByLabel('Chapter title at 00:15').fill('Old name');
  await page.getByRole('button',{name:'Remove chapter at 00:15'}).click();
  await add('00:15','New name');
  const text=page.getByLabel('Chapters for description');
  await expect(text).toHaveValue('00:00 Round one\n00:15 New name\n00:35 Finish');
  await page.getByRole('button',{name:'Copy chapters'}).click();await expect(text).toBeFocused();
  expect(await text.evaluate((el:HTMLTextAreaElement)=>el.selectionStart===0&&el.selectionEnd===el.value.length)).toBe(true);
});

test('a lost save acknowledgement can be retried with the same version id and reopened',async({page})=>{
  await edit(page);
  let failed=false;
  const ids:string[]=[];
  let saved={id:'',name:'Match recap',format:'source',cuts:1,duration:60,created_at:'2026-09-15',draft};
  await page.route(versions,r=>r.fulfill({json:{versions:[]}}));
  await page.route(versions+'/*',async r=>{
    if(r.request().method()==='PUT'){
      const data=r.request().postDataJSON();ids.push(r.request().url().split('/').at(-1)!);
      saved={...saved,id:ids.at(-1)!,name:data.name,draft:data.draft};
      if(!failed){failed=true;return r.abort('connectionreset');}
    }
    return r.fulfill({json:saved});
  });
  await page.getByRole('button',{name:'Saved versions',exact:true}).click();
  const modal=page.getByRole('dialog',{name:'Saved versions'}),name=modal.getByRole('textbox',{name:'Version name'});
  await name.fill('Match recap');await name.press('Enter');await expect(modal.getByRole('alert')).toBeVisible();
  await expect(name).toBeFocused();await expect(name).toHaveValue('Match recap');await name.press('Enter');
  const open=modal.getByRole('button',{name:'Open Match recap',exact:true});
  await expect(open).toBeVisible();expect(ids).toHaveLength(2);expect(ids[0]).toBe(ids[1]);
  await open.click();await modal.getByRole('button',{name:'Open saved version'}).click();
  await expect(modal).toBeHidden();await expect(page.getByRole('list',{name:'Cuts in export order'})).toContainText('Round one');
});

test('a recap drafts chapters from its edited Polish speech and downloads a posting packet without running a model',async({page})=>{
  const recap={...draft,language:'pl',cuts:[{key:'first',title:'Cut 1',start:20,end:51}],
    cues:[
      {start:0,end:1,text:'A line outside the edit'},
      {start:20.2,end:23,text:'Wchodzimy do gry.'},
      {start:30,end:34,text:'Zdobywamy pierwszą bramkę.'},
      {start:40,end:43,text:'Bronimy ostatniego strzału.'}
    ]};
  await edit(page,recap);
  await page.getByRole('tab',{name:'Export',exact:true}).click();
  let modelCalls=0;
  await page.route(HEART+'/api/studio/video/channel-copy',route=>{modelCalls++;return route.abort();});
  await page.getByText('YouTube chapters',{exact:true}).click();
  await page.getByRole('button',{name:'Suggest chapters'}).click();
  const chapterText='00:00 Wchodzimy do gry.\n00:10 Zdobywamy pierwszą bramkę.\n00:20 Bronimy ostatniego strzału.';
  await expect(page.getByLabel('Chapters for description')).toHaveValue(chapterText);
  await page.getByText('Prepare titles and description',{exact:true}).click();
  await page.getByRole('button',{name:'Use cut details'}).click();
  await expect(page.getByRole('textbox',{name:'Shorts title',exact:true})).toHaveValue('Wchodzimy do gry.');
  const download=page.waitForEvent('download');
  await page.getByRole('button',{name:'Download posting notes'}).click();
  const saved=await download;
  expect(saved.suggestedFilename()).toBe('Final-posting-notes.txt');
  const content=await readFile((await saved.path())!,'utf8');
  expect(content).toContain(chapterText);
  expect(content).toContain('Description\nWchodzimy do gry.');
  expect(content).not.toContain('outside the edit');
  expect(modelCalls).toBe(0);
  await page.getByLabel('Chapter title at 00:10').fill('Pierwsza bramka');
  await page.getByRole('button',{name:'Suggest chapters'}).click();
  await expect(page.getByLabel('Chapter title at 00:10')).toHaveValue('Pierwsza bramka');
});

test('cover suggestions favor a clear frame inside the kept section and save the vertical crop',async({page})=>{
  const sample={...source,name:'Highlights.webm',duration:3.2};
  await mockHeart(page);
  await page.route(HEART+'/api/studio/video/sources',route=>route.fulfill({json:{sources:[sample]}}));
  await page.route(HEART+sourcePath,route=>route.fulfill({json:sample}));
  await page.goto(entry);
  const videoBytes=await page.evaluate(async()=>{
    const canvas=document.createElement('canvas');
    canvas.width=160;
    canvas.height=90;
    const ctx=canvas.getContext('2d')!;
    ctx.fillRect(0,0,160,90);
    const stream=canvas.captureStream(20);
    const recorder=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8'});
    const chunks:Blob[]=[];
    recorder.ondataavailable=event=>chunks.push(event.data);
    return new Promise<number[]>((resolve,reject)=>{
      const start=performance.now();
      const timer=setInterval(()=>{
        const elapsed=performance.now()-start;
        ctx.fillStyle='#050505';
        ctx.fillRect(0,0,160,90);
        if(elapsed>1700){
          for(let y=0;y<90;y+=6)for(let x=100;x<160;x+=6){
            ctx.fillStyle=(x+y)%12<6?'#bbb':'#454545';
            ctx.fillRect(x,y,6,6);
          }
        }
        if(elapsed>3280){clearInterval(timer);recorder.stop();}
      },50);
      recorder.onerror=()=>{clearInterval(timer);stream.getTracks().forEach(track=>track.stop());reject(new Error('Could not build test footage.'));};
      recorder.onstop=async()=>{stream.getTracks().forEach(track=>track.stop());resolve([...new Uint8Array(await new Blob(chunks).arrayBuffer())]);};
      recorder.start();
    });
  });
  const bytes=Buffer.from(videoBytes);
  await page.route(HEART+sample.media_url,route=>{
    const range=/^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range??'');
    const first=range?Number(range[1]):0,last=range?.[2]?Math.min(bytes.length-1,Number(range[2])):bytes.length-1;
    const headers:Record<string,string>={'Access-Control-Allow-Origin':'*','Accept-Ranges':'bytes'};
    if(range)headers['Content-Range']='bytes '+first+'-'+last+'/'+bytes.length;
    return route.fulfill({status:range?206:200,headers,contentType:'video/webm',body:bytes.subarray(first,last+1)});
  });
  await page.getByLabel('Recent recordings',{exact:true}).selectOption(id);
  await page.getByText('Exact times',{exact:true}).click();
  await page.getByLabel('In point',{exact:true}).fill('1');
  await page.getByLabel('Out point',{exact:true}).fill('3.2');
  await page.getByRole('button',{name:'Add to edit',exact:true}).click();
  await page.getByRole('tab',{name:'Export',exact:true}).click();
  await page.getByRole('radio',{name:'Vertical Short',exact:true}).check();
  await page.getByRole('radio',{name:'Fill frame',exact:true}).check();
  await page.getByRole('radio',{name:'Right side',exact:true}).check();
  await page.getByRole('button',{name:'Suggest cover frame'}).click();
  await expect(page.getByRole('status').filter({hasText:'Cover suggestion at'})).toBeVisible();
  const media=page.getByLabel('Original recording');
  await expect.poll(()=>media.evaluate((el:HTMLVideoElement)=>!el.seeking&&el.readyState>=2&&el.currentTime)).toBeGreaterThan(1.7);
  const pending=page.waitForEvent('download');
  await page.getByRole('button',{name:'Save cover frame'}).click();
  expect((await pending).suggestedFilename()).toMatch(/^Highlights-vertical-\d+ms\.jpg$/);
});

import {test,expect} from '@playwright/test';
import {createServer,type Server} from 'node:http';
import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {HEART,mockHeart,silentWav} from '../tests/heart-fixture';

let server:Server,origin:string;
test.beforeAll(async()=>{
  const root=path.resolve('out');
  server=createServer(async(req,res)=>{
    const pathname=new URL(req.url??'/', 'http://localhost').pathname;
    const filename=path.resolve(root,`.${pathname}${pathname.endsWith('/')?'index.html':''}`);
    if(!filename.startsWith(root+path.sep)){res.writeHead(404).end();return;}
    try{
      const bytes=await readFile(filename);
      res.setHeader('Content-Type',filename.endsWith('.js')?'text/javascript':filename.endsWith('.css')?'text/css':filename.endsWith('.html')?'text/html':'application/octet-stream');
      res.end(bytes);
    }catch{res.writeHead(404).end();}
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  origin=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
});
test.afterAll(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});

test('80-cue production timeline plays and seeks while measuring browser work',async({page},testInfo)=>{
  await mockHeart(page);
  const script=Array.from({length:80},(_,i)=>`Sentence ${i+1}: A long project keeps each subtitle and voice segment visible while playback moves across the timeline.`).join('\n');
  await page.addInitScript(script=>localStorage.setItem('mymio-draft',JSON.stringify({script,mode:'lines',maxChars:300,reference:'ref-test',checkpoint:'omnivoice'})),script);
  await page.route(`${HEART}/api/timeline`,async route=>{
    if(route.request().method()!=='POST'){await route.fallback();return;}
    const {blocks}=route.request().postDataJSON() as {blocks:Array<{id:string;text:string}>};
    expect(blocks).toHaveLength(80);
    await route.fulfill({contentType:'application/json',headers:{'Access-Control-Allow-Origin':'*'},json:{id:'perf-timeline',audio_url:'/api/audio/perf-timeline.wav',duration:24,sample_rate:24_000,blocks:blocks.map((block,i)=>({...block,start:i*.3,end:(i+1)*.3})),srt_url:'/api/audio/perf-timeline.srt',vtt_url:'/api/audio/perf-timeline.vtt'}});
  });
  await page.route(`${HEART}/api/audio/perf-timeline.wav`,async route=>{
    const wav=silentWav(24),range=route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/),headers={'Access-Control-Allow-Origin':'*','Accept-Ranges':'bytes'};
    if(range){
      const start=Number(range[1]),end=range[2]?Math.min(Number(range[2]),wav.length-1):wav.length-1;
      await route.fulfill({status:206,contentType:'audio/wav',headers:{...headers,'Content-Range':`bytes ${start}-${end}/${wav.length}`},body:wav.subarray(start,end+1)});
    }else await route.fulfill({contentType:'audio/wav',headers,body:wav});
  });
  await page.goto(`${origin}/studio/`);
  await expect(page.getByRole('button',{name:'Compile timeline',exact:true})).toBeEnabled();
  await page.getByRole('button',{name:'Compile timeline',exact:true}).click();
  await page.getByRole('tab',{name:/^Preview & export/}).click();
  await expect(page.locator('.audio-clip.rendered')).toHaveCount(80);
  await expect(page.locator('.mini-wave i').first()).toHaveCSS('height',/./);
  await expect.poll(()=>page.locator('.mini-wave i').first().getAttribute('style')).toBe('height: 3%;');
  const session=await page.context().newCDPSession(page);await session.send('Performance.enable');
  const metrics=async()=>Object.fromEntries((await session.send('Performance.getMetrics')).metrics.map(item=>[item.name,item.value]));
  const results=[];
  for(let i=0;i<3;i++){
    await page.getByRole('slider',{name:'Timeline position',exact:true}).fill('0');
    await page.getByRole('button',{name:'Play timeline',exact:true}).click();
    await page.waitForTimeout(400);
    const audio=page.locator('audio[aria-label="Voiceover playback"]'),at=await audio.evaluate(el=>(el as HTMLAudioElement).currentTime),before=await metrics();
    await page.waitForTimeout(5000);
    const after=await metrics(),until=await audio.evaluate(el=>(el as HTMLAudioElement).currentTime);
    expect(until-at).toBeGreaterThan(4.5);
    await page.getByRole('button',{name:'Pause timeline',exact:true}).click();
    results.push({seconds_played:until-at,script_seconds:after.ScriptDuration-before.ScriptDuration,task_seconds:after.TaskDuration-before.TaskDuration,layout_seconds:after.LayoutDuration-before.LayoutDuration,recalc_style_seconds:after.RecalcStyleDuration-before.RecalcStyleDuration,heap_bytes:after.JSHeapUsedSize});
  }
  await page.getByRole('slider',{name:'Timeline position',exact:true}).fill('20');
  await expect(page.locator('.preview-subtitle')).toContainText('Sentence 67:');
  const result={label:process.env.PERF_LABEL??'current',qualification:'Production export, real browser playback, 80 mocked compiled cues, silent 24-second WAV. Measures UI scripting, not model inference.',results};
  await testInfo.attach('measurements',{body:JSON.stringify(result,null,2),contentType:'application/json'});
  const destination=process.env.MYMIO_PERFORMANCE_OUTPUT_DIR?path.resolve(process.env.MYMIO_PERFORMANCE_OUTPUT_DIR,`studio-${result.label}.json`):testInfo.outputPath('studio-playback.json');
  await writeFile(destination,JSON.stringify(result,null,2));
});

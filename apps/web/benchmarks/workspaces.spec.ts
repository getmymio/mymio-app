import {test,expect} from '@playwright/test';
import {createServer} from 'node:http';
import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {mockSpeechSandbox} from '../tests/speech-sandbox-fixture';

const liveOnly=process.env.MYMIO_LIVE_TEST_PREFIX==='/live';

test(`production ${liveOnly?'Live':'Studio and Live'} workspace readiness inventory`,async({page},testInfo)=>{
  test.setTimeout(240_000);
  await mockSpeechSandbox(page);
  const errors:string[]=[],rows:unknown[]=[];
  page.on('pageerror',error=>errors.push(error.message));
  const shared=['voices/','voices/?section=create','voices/?section=recordings','voices/?section=review','voices/import/','sandbox/?tab=voices','sandbox/?tab=personas','models/','fine-tuning/','settings/','settings/#processing','settings/#model-memory','settings/#speech-backend','settings/#voice-expression','settings/#local-data','settings/#observability-settings','observability/'];
  const applications=liveOnly?['live']:['studio','live'];
  for(const app of applications){
    const root=path.resolve(`../${app}/out`),prefix=`/${app}`;
    const server=createServer(async(req,res)=>{
      const pathname=new URL(req.url??'/', 'http://localhost').pathname;
      if(!pathname.startsWith(prefix+'/')){res.writeHead(404).end();return;}
      const filename=path.resolve(root,`.${pathname.slice(prefix.length)}${pathname.endsWith('/')?'index.html':''}`);
      if(!filename.startsWith(root+path.sep)){res.writeHead(404).end();return;}
      try{const bytes=await readFile(filename);res.setHeader('Content-Type',filename.endsWith('.js')?'text/javascript':filename.endsWith('.css')?'text/css':filename.endsWith('.html')?'text/html':'application/octet-stream');res.end(bytes);}catch{res.writeHead(404).end();}
    });
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const origin=`http://127.0.0.1:${(server.address() as {port:number}).port}${prefix}`;
    const paths=app==='studio'?[...shared,'editor/']:[...shared,'launchpad/board/',...['dashboard','queue','connections','voices','chat','analysis','moderation','overlay'].map(tab=>`streamer/?tab=${tab}`)];
    try{
      await page.goto(`${origin}/voices/`);
      for(const mode of ['simple','advanced']){
        await page.evaluate(selected=>localStorage.setItem('mymio-interface-mode',selected),mode);
        for(const route of paths){
          const start=performance.now();
          await page.goto(`${origin}/${route}`,{waitUntil:'load'});
          await expect(page.locator('main h1').first()).toBeVisible();
          await expect(page.getByRole('banner').getByRole('status').filter({hasText:/^(Connected|Heart connected)$/i}).first()).toBeVisible();
          await expect(page.locator('.workspace')).toHaveAttribute('data-interface-mode',mode);
          // Flush two frames after hydration/metadata, without an arbitrary delay.
          await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
          rows.push({app,mode,route,ready_ms:performance.now()-start,...await page.evaluate(()=>({dom_nodes:document.getElementsByTagName('*').length,heading:document.querySelector('main h1')?.textContent,first_contentful_paint_ms:performance.getEntriesByName('first-contentful-paint')[0]?.startTime??null}))});
        }
      }
    }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
  }
  const report={qualification:'Fresh browser navigations through independently served production exports, Simple and Advanced views. APIs are fixtures. Ready = visible workspace heading and connected metadata plus two animation frames. These are observations, not native model timings.',rows,errors};
  await testInfo.attach('workspace-timings',{body:JSON.stringify(report,null,2),contentType:'application/json'});
  const destination=process.env.MYMIO_PERFORMANCE_OUTPUT_DIR?path.resolve(process.env.MYMIO_PERFORMANCE_OUTPUT_DIR,'workspace-readiness.json'):testInfo.outputPath('workspace-readiness.json');
  await writeFile(destination,JSON.stringify(report,null,2));
  expect(errors).toEqual([]);
});

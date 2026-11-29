import {test} from '@playwright/test';
import {mkdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {useManualScreenGuides} from './heart-fixture';

// Manual read-only audit against a running local Heart. No generation or saves.
test('inspect real saved workspace without generating or saving',async({page})=>{
  test.skip(process.env.MYMIO_UX_AUDIT!=='1','Manual read-only audit requires a running local Heart and MYMIO_UX_AUDIT=1.');
  test.setTimeout(180000);
  await useManualScreenGuides(page);
  await page.addInitScript(()=>{localStorage.setItem('mymio:setup-wizard:v1','complete');localStorage.setItem('mymio-interface-mode','simple');});
  const folder=path.resolve('../../artifacts/ux-review-2026-11-16',process.env.MYMIO_UX_AUDIT_STAGE==='after'?'after':'connected');await mkdir(folder,{recursive:true});
  const results:unknown[]=[];
  for(const width of [1440,390]){
    await page.setViewportSize({width,height:900});
    for(const [name,url] of [['voices','/voices/'],['media','/voices/import/'],['sandbox','/sandbox/'],['studio','/studio/'],['dashboard','/streamer/'],['queue','/streamer/?tab=queue'],['routing','/streamer/?tab=voices'],['moderation','/streamer/?tab=moderation'],['connections','/streamer/?tab=connections'],['overlay','/streamer/?tab=overlay'],['personas','/streamer/?tab=chat'],['models','/models/'],['training','/fine-tuning/'],['settings','/settings/'],['logs','/observability/']]){
      await page.goto(url);await page.locator('.workspace main').waitFor();await page.waitForTimeout(1400);
      await page.screenshot({path:path.join(folder,`${name}-${width}.png`)});
      results.push({name,width,...await page.evaluate(()=>({height:document.documentElement.scrollHeight,scrollWidth:document.documentElement.scrollWidth,alerts:[...document.querySelectorAll('main [role=alert]')].filter(e=>e.getClientRects().length).map(e=>e.textContent)}))});
    }
  }
  await page.setViewportSize({width:1440,height:900});
  for(const [name,url] of [['live-app','http://127.0.0.1:8765/live/voices/'],['studio-app','http://127.0.0.1:8765/studio/editor/']]){
    await page.goto(url);await page.locator('.workspace main').waitFor();await page.waitForTimeout(1000);
    await page.screenshot({path:path.join(folder,`${name}.png`)});
    results.push({name,...await page.evaluate(()=>({width:innerWidth,scrollWidth:document.documentElement.scrollWidth,title:document.title,alerts:[...document.querySelectorAll('main [role=alert]')].filter(e=>e.getClientRects().length).map(e=>e.textContent)}))});
  }
  await writeFile(path.join(folder,'scan.json'),JSON.stringify(results,null,2));
});

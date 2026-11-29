import {test,expect} from '@playwright/test';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {useManualScreenGuides} from './heart-fixture';

test('read-only whole-app task and navigation inventory',async({page})=>{
  test.skip(process.env.MYMIO_TASK_AUDIT!=='1','Opt-in inspection of the running local Heart. No models are run or settings saved.');test.setTimeout(300_000);
  const folder=path.resolve(process.env.MYMIO_TASK_AUDIT_DIR??'../../artifacts/ux-task-recovery-review-2026-11-16/screens');await mkdir(folder,{recursive:true});
  const only=process.env.MYMIO_TASK_AUDIT_SCREEN;
  const previous=only?JSON.parse(await readFile(path.join(folder,'inventory.json'),'utf8')):null;
  const errors:string[]=previous?.errors??[],writes:string[]=previous?.writes??[],inventory:unknown[]=previous?.inventory?.filter((item:{name:string})=>item.name!==only)??[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('http://127.0.0.1:8765/api/**',async route=>{
    if(!['GET','HEAD','OPTIONS'].includes(route.request().method())&&new URL(route.request().url()).pathname!='/api/moderation/preview'){writes.push(`${route.request().method()} ${route.request().url()}`);await route.abort();return;}
    await route.continue();
  });
  await useManualScreenGuides(page);
  await page.addInitScript(()=>localStorage.setItem('mymio:setup-wizard:v1','complete'));
  const screens=[['voices','/voices/'],['record','/voices/?section=create'],['recordings','/voices/?section=recordings'],['audio-review','/voices/?section=review'],['media','/voices/import/'],['sandbox-voices','/sandbox/?tab=voices'],['sandbox-personas','/sandbox/?tab=personas'],['studio','/studio/'],['studio-output','/studio/#studio-listen-download'],['dashboard','/streamer/'],['queue','/streamer/?tab=queue'],['routing','/streamer/?tab=voices'],['moderation','/streamer/?tab=moderation'],['connections','/streamer/?tab=connections'],['persona','/streamer/?tab=chat'],['analysis','/streamer/?tab=analysis'],['overlay','/streamer/?tab=overlay'],['models','/models/'],['training','/fine-tuning/'],['setup','/settings/'],['processor','/settings/#processing'],['memory','/settings/#model-memory'],['speech-backend','/settings/#speech-backend'],['speech-defaults','/settings/#voice-expression'],['data','/settings/#local-data'],['log-settings','/settings/#observability-settings'],['observability','/observability/']];
  for(const width of [1440,390])for(const mode of ['simple','advanced'] as const){
    await page.setViewportSize({width,height:960});
    for(const [name,url] of screens){
      if(only&&name!==only)continue;
      await page.goto(url);await page.getByRole('button',{name:mode==='simple'?'Simple':'Advanced',exact:true}).click();await page.waitForTimeout(350);
      if(name.startsWith('sandbox-'))await expect(page.getByRole('tab',{name:name==='sandbox-voices'?'Voices':'Personas',exact:true})).toHaveAttribute('aria-selected','true');
      const stats=await page.evaluate(()=>{
        const visible=(element:Element)=>element.getClientRects().length>0&&getComputedStyle(element).visibility!=='hidden';
        const main=document.querySelector('main')!;
        const controls=Array.from(main.querySelectorAll<HTMLInputElement|HTMLSelectElement|HTMLTextAreaElement>('input,select,textarea')).filter(visible).filter(e=>e.type!=='hidden');
        return {pageWidth:document.documentElement.scrollWidth,viewport:innerWidth,headings:Array.from(main.querySelectorAll('h1,h2,h3')).filter(visible).map(e=>e.textContent),alerts:Array.from(main.querySelectorAll('[role=alert]')).filter(visible).map(e=>e.textContent),unlabelled:controls.filter(e=>!e.labels?.length&&!e.getAttribute('aria-label')&&!e.getAttribute('aria-labelledby')).map(e=>e.outerHTML.slice(0,180)),selected:Array.from(main.querySelectorAll('[aria-selected=true],[aria-current=location]')).filter(visible).map(e=>e.textContent)};
      });
      inventory.push({name,mode,width,url,...stats});await page.screenshot({path:path.join(folder,`${name}-${mode}-${width}.png`)});
    }
  }
  for(const width of [1440,390])for(const [name,url] of [['mymio-live','http://127.0.0.1:8765/live/voices/'],['mymio-studio','http://127.0.0.1:8765/studio/editor/']]){
    if(only)continue;
    await page.setViewportSize({width,height:960});await page.goto(url);await expect(page.locator('main h1')).toBeVisible();await page.screenshot({path:path.join(folder,`${name}-${width}.png`)});
    inventory.push({name,width,title:await page.title(),pageWidth:await page.evaluate(()=>document.documentElement.scrollWidth),viewport:width});
  }
  await writeFile(path.join(folder,'inventory.json'),JSON.stringify({inventory,errors,writes},null,2));
  expect(writes).toEqual([]);expect(errors).toEqual([]);
  expect(inventory.filter(item=>(item as {pageWidth:number;viewport:number}).pageWidth>(item as {viewport:number}).viewport+1)).toEqual([]);
});

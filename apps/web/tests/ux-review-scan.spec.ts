import {test} from '@playwright/test';
import {mockHeart} from './heart-fixture';
import {mkdir,writeFile} from 'node:fs/promises';
import path from 'node:path';

test('capture app journeys for UX review',async({page})=>{
  test.skip(process.env.MYMIO_UX_AUDIT!=='1','Manual screenshot audit; opt in with MYMIO_UX_AUDIT=1.');
  test.setTimeout(180000);
  await mockHeart(page,{interfaceMode:'simple'});
  const root=path.resolve('../../artifacts/ux-review-2026-11-16');await mkdir(root,{recursive:true});
  const results:unknown[]=[];
  const screens=[['voices','/voices/'],['media','/voices/import/'],['sandbox','/sandbox/'],['dashboard','/streamer/'],['queue','/streamer/?tab=queue'],['overlay','/streamer/?tab=overlay'],['routing','/streamer/?tab=voices'],['moderation','/streamer/?tab=moderation'],['connections','/streamer/?tab=connections'],['personas','/streamer/?tab=chat'],['studio','/studio/'],['models','/models/'],['training','/fine-tuning/'],['settings','/settings/'],['logs','/observability/']];
  for(const width of [1440,390]){
    await page.setViewportSize({width,height:900});
    for(const [name,url] of screens){
      await page.goto(url);await page.locator('.workspace main').waitFor();await page.waitForTimeout(500);
      const metrics=await page.evaluate(()=>{
        const main=document.querySelector('main')!,visible=(element:Element)=>element.getClientRects().length>0&&getComputedStyle(element).visibility!=='hidden';
        const controls=[...main.querySelectorAll('input,textarea,select')].filter(visible).filter(e=>!['hidden','submit'].includes((e as HTMLInputElement).type));
        return{height:document.documentElement.scrollHeight,width:document.documentElement.scrollWidth,viewport:innerWidth,headings:[...main.querySelectorAll('h1,h2,h3')].filter(visible).map(e=>e.textContent),alerts:[...main.querySelectorAll('[role=alert]')].filter(visible).map(e=>e.textContent),unlabelled:controls.filter(e=>!(e as HTMLInputElement).labels?.length&&!e.getAttribute('aria-label')&&!e.getAttribute('aria-labelledby')).map(e=>e.outerHTML.slice(0,200)),overflow:[...main.querySelectorAll('*')].filter(visible).filter(e=>{const r=e.getBoundingClientRect();return r.right>innerWidth+4||r.left<0;}).slice(0,15).map(e=>({tag:e.tagName,class:e.className,text:e.textContent?.slice(0,70)}))};
      });results.push({name,...metrics});
      await page.screenshot({path:path.join(root,`${name}-${width}.png`)});
    }
  }
  await writeFile(path.join(root,'scan.json'),JSON.stringify(results,null,2));
});

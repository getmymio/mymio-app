import {test,expect} from '@playwright/test';
import {mkdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {useManualScreenGuides} from './heart-fixture';

test('manual visual inventory of the saved app',async({page})=>{
  test.skip(process.env.MYMIO_UI_AUDIT!=='1','Opt-in read-only visual inventory requires local Heart.');test.setTimeout(240000);
  const stage=process.env.MYMIO_UI_STAGE==='after'?'after':'before';
  const folder=path.resolve('../../artifacts/ui-review-2026-11-16',stage);await mkdir(folder,{recursive:true});
  await useManualScreenGuides(page);
  await page.addInitScript(()=>localStorage.setItem('mymio:setup-wizard:v1','complete'));
  const results:unknown[]=[];
  const screens=[['voices','/voices/'],['create','/voices/?section=create'],['recordings','/voices/?section=recordings'],['review','/voices/?section=review'],['media','/voices/import/'],['sandbox','/sandbox/'],['studio','/studio/'],['dashboard','/streamer/'],['queue','/streamer/?tab=queue'],['routing','/streamer/?tab=voices'],['moderation','/streamer/?tab=moderation'],['connections','/streamer/?tab=connections'],['personas','/streamer/?tab=chat'],['analysis','/streamer/?tab=analysis'],['overlay','/streamer/?tab=overlay'],['models','/models/'],['training','/fine-tuning/'],['settings','/settings/'],['performance','/settings/#processing'],['memory','/settings/#model-memory'],['speech','/settings/#voice-expression'],['data','/settings/#local-data'],['logging','/settings/#observability-settings'],['logs','/observability/']];
  for(const width of [1440,390]){
    await page.setViewportSize({width,height:960});
    for(const [name,url] of process.env.MYMIO_UI_ONLY_DIALOGS==='1'?[]:screens){
      await page.goto(url);await page.getByRole('button',{name:'Advanced',exact:true}).click();await page.waitForTimeout(500);
      const stats=await page.evaluate(()=>{
        const visible=(e:Element)=>e.getClientRects().length>0&&getComputedStyle(e).visibility!=='hidden'&&!e.closest('.overlay-stage');
        const texts=[...document.querySelectorAll<HTMLElement>('.workspace h1,.workspace h2,.workspace h3,.workspace label,.workspace p,.workspace small,.workspace button,.workspace input,.workspace select,.workspace .eyebrow,.workspace summary')].filter(visible);
        const details=texts.map(e=>{const s=getComputedStyle(e);return{tag:e.tagName,cls:typeof e.className==='string'?e.className:'',text:(e.getAttribute('aria-label')||e.textContent||'').trim().slice(0,90),font:s.fontFamily,size:parseFloat(s.fontSize),color:s.color,background:s.backgroundColor,height:Math.round(e.getBoundingClientRect().height),width:Math.round(e.getBoundingClientRect().width),disabled:e.matches(':disabled')};});
        const canvas=document.createElement('canvas');canvas.width=canvas.height=1;const ctx=canvas.getContext('2d',{willReadFrequently:true})!;
        const rgba=(color:string)=>{ctx.clearRect(0,0,1,1);ctx.fillStyle=color;ctx.fillRect(0,0,1,1);return [...ctx.getImageData(0,0,1,1).data].map((v,i)=>i===3?v/255:v);};
        const over=(fg:number[],bg:number[])=>fg.slice(0,3).map((v,i)=>v*fg[3]+bg[i]*(1-fg[3])).concat(1);
        const lum=(color:number[])=>color.slice(0,3).map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0);
        const contrast=texts.filter(e=>e.textContent?.trim()&&!e.matches(':disabled')&&!e.closest('fieldset:disabled')).flatMap(e=>{
          const chain:HTMLElement[]=[];for(let node:HTMLElement|null=e;node;node=node.parentElement)chain.unshift(node);
          if(chain.some(node=>getComputedStyle(node).opacity!=='1'||getComputedStyle(node).backgroundImage!=='none'))return [];
          let bg=[20,22,25,1];for(const node of chain)bg=over(rgba(getComputedStyle(node).backgroundColor),bg);
          const s=getComputedStyle(e),fg=over(rgba(s.color),bg),ratio=(Math.max(lum(fg),lum(bg))+.05)/(Math.min(lum(fg),lum(bg))+.05),minimum=parseFloat(s.fontSize)>=24||parseFloat(s.fontSize)>=18.66&&Number(s.fontWeight)>=700?3:4.5;
          return ratio<minimum?[{cls:e.className,text:e.textContent!.trim().slice(0,70),color:s.color,ratio:Math.round(ratio*100)/100}]:[];
        });
        return{pageWidth:document.documentElement.scrollWidth,viewport:innerWidth,bodyFont:getComputedStyle(document.body).fontFamily,headings:details.filter(e=>/^H/.test(e.tag)),tiny:details.filter(e=>e.size<12),fonts:[...new Set(details.map(e=>e.font))],controls:details.filter(e=>['INPUT','SELECT','BUTTON'].includes(e.tag)).slice(0,25),contrast};
      });
      results.push({name,width,...stats});await page.screenshot({path:path.join(folder,`${name}-${width}.png`)});
    }
    for(const [name,url,action] of [['voice-dialog','/voices/','voice'],['project-dialog','/studio/','Project settings'],['sandbox-dialog','/sandbox/','Options'],['queue-dialog','/streamer/?tab=queue','Queue settings'],['setup-dialog','/voices/','Open setup wizard'],['model-dialog','/streamer/?tab=chat','Choose model']]){
      await page.goto(url);await page.getByRole('button',{name:'Advanced',exact:true}).click();
      if(action==='voice')await page.getByRole('button',{name:/^Voice settings for /}).first().click();
      else await page.getByRole('button',{name:action,exact:true}).click();
      await page.locator('dialog[open]').last().waitFor();await page.waitForTimeout(250);
      await page.screenshot({path:path.join(folder,`${name}-${width}.png`)});
    }
  }
  for(const width of [1440,390])for(const [name,url] of [['live-app','http://127.0.0.1:8765/live/voices/'],['studio-app','http://127.0.0.1:8765/studio/editor/']]){
    await page.setViewportSize({width,height:960});await page.goto(url);await page.locator('main h1').waitFor();
    if(stage==='after')await expect(page.locator('main h1')).toHaveCSS('font-size',width===1440?'32px':'27px');
    await page.screenshot({path:path.join(folder,`${name}-${width}.png`)});
  }
  if(results.length)await writeFile(path.join(folder,'inventory.json'),JSON.stringify(results,null,2));
});

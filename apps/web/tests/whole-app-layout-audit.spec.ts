import {test,expect} from '@playwright/test';
import {mockSpeechSandbox} from './speech-sandbox-fixture';

test('audit both apps across screen sizes and workspace sections',async({page})=>{
  test.setTimeout(300000);await mockSpeechSandbox(page);
  const shared=['voices/','voices/?section=create','voices/?section=recordings','voices/?section=review','voices/import/','sandbox/','sandbox/?tab=donation','sandbox/?tab=question','models/','fine-tuning/','settings/','settings/#processing','settings/#voice-expression','settings/#local-data','settings/#observability-settings','observability/'];
  const streamer=['dashboard','queue','connections','voices','chat','analysis','moderation','overlay'].map(x=>`streamer/?tab=${x}`);
  const apps=process.env.MYMIO_MULTI_APP_UI_AUDIT==='1'?[{base:'http://127.0.0.1:3001/studio/',paths:[...shared,'editor/']},{base:'http://127.0.0.1:3002/live/',paths:[...shared,...streamer]}]:[{base:'http://127.0.0.1:3000/',paths:[...shared,'studio/',...streamer]}];
  const issues:string[]=[];
  for(const width of [320,390,768,1440]){
    await page.setViewportSize({width,height:900});
    for(const app of apps)for(const path of app.paths){
      const url=app.base+path;await page.goto(url,{waitUntil:'domcontentloaded'});await page.locator('main').waitFor({state:'visible'});await page.waitForTimeout(180);
      const metrics=await page.evaluate(()=>{
        const viewport=document.documentElement.clientWidth;
        const scroll=document.documentElement.scrollWidth;
        const problems=[...document.querySelectorAll<HTMLElement>('main button, main input, main select, main textarea, main a, main h1, main h2')].filter(el=>{
          if(!el.getClientRects().length)return false;const r=el.getBoundingClientRect();
          if(r.width<1||r.height<1||r.top>innerHeight*4)return false;
          for(let p=el.parentElement;p&&p!==document.body;p=p.parentElement){const cs=getComputedStyle(p);if((cs.overflowX==='auto'||cs.overflowX==='scroll'||cs.overflowX==='hidden')&&p.scrollWidth>p.clientWidth+2)return false;}
          return r.left < -2 || r.right > viewport+2;
        }).slice(0,4).map(el=>({tag:el.tagName,text:(el.getAttribute('aria-label')||el.textContent||'').trim().slice(0,55),left:Math.round(el.getBoundingClientRect().left),right:Math.round(el.getBoundingClientRect().right)}));
        return {viewport,scroll,problems};
      });
      if(metrics.scroll>metrics.viewport+2||metrics.problems.length)issues.push(JSON.stringify({width,url,...metrics}));
    }
  }
  console.log('UI AUDIT ISSUES',JSON.stringify(issues,null,2));
  expect(issues).toEqual([]);
});

test('Simple view remains within the screen across main workflows',async({page})=>{
  test.setTimeout(180000);await mockSpeechSandbox(page);
  const shared=['voices/','voices/?section=create','voices/?section=recordings','voices/?section=review','voices/import/','sandbox/','sandbox/?tab=donation','sandbox/?tab=question','models/','settings/','settings/#processing','settings/#voice-expression','settings/#local-data','settings/#observability-settings','observability/'];
  const streamer=['dashboard','queue','connections','voices','chat','analysis','moderation','overlay'].map(x=>`streamer/?tab=${x}`);
  const apps=process.env.MYMIO_MULTI_APP_UI_AUDIT==='1'?[{base:'http://127.0.0.1:3001/studio/',paths:[...shared,'editor/']},{base:'http://127.0.0.1:3002/live/',paths:[...shared,...streamer]}]:[{base:'http://127.0.0.1:3000/',paths:[...shared,'studio/',...streamer]}];
  for(const width of [320,1440]){
    await page.setViewportSize({width,height:900});
    for(const app of apps){
      await page.goto(app.base+'voices/');await page.getByRole('group',{name:'Interface view'}).getByRole('button',{name:'Simple',exact:true}).click();
      for(const path of app.paths){await page.goto(app.base+path,{waitUntil:'domcontentloaded'});await page.locator('main').waitFor({state:'visible'});await page.waitForTimeout(120);
        const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);
        expect(overflow,`${width}px ${app.base+path}`).toBeLessThanOrEqual(2);
      }
    }
  }
});

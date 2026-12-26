import {expect,test,type Page} from '@playwright/test';
import {mockHeart} from './heart-fixture';

const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const trigger=(page:Page)=>page.getByRole('button',{name:'Show me how',exact:true});
const dialog=(page:Page)=>page.locator('dialog[aria-labelledby="screen-walkthrough-title"]');
const chapterList=(page:Page)=>dialog(page).getByRole('navigation',{name:'Walkthrough chapters'}).getByRole('button');

test('desktop settings, model tools and activity explain the current screen and do not change preferences',async({page})=>{
  test.setTimeout(90000);
  const heart=await mockHeart(page,{interfaceMode:'advanced'});
  for(const [route,id] of [
    ['/settings/','settings-status'],['/settings/#appearance','settings-appearance'],['/settings/#processing','settings-processor'],
    ['/settings/#model-memory','settings-memory'],['/settings/#speech-backend','settings-backend'],
    ['/settings/#runtime-experiments','settings-experiment'],['/settings/#voice-expression','settings-expression'],
    ['/settings/#local-data','settings-data'],['/settings/#observability-settings','settings-logs'],
    ['/observability/','observability'],['/models/','speech-models'],['/fine-tuning/','training-recordings']
  ]){
    await page.goto(prefix+route);
    await expect(page.getByRole('button',{name:'Advanced',exact:true})).toHaveAttribute('aria-pressed','true');
    if(route.includes('#'))await expect(page.locator('.settings-navigation a[aria-current]')).toHaveAttribute('href',route.match(/(processing|model-memory|speech-backend|runtime-experiments)$/)?'#processing':route.slice(route.indexOf('#')));
    await trigger(page).click();
    await expect(dialog(page).locator('.screen-tour')).toHaveAttribute('data-tour',id);
    await dialog(page).getByRole('button',{name:'Next step'}).click();
    await expect(dialog(page)).toContainText(/Step 2 of \d+/);
    await dialog(page).locator('.screen-tour-chapters summary').click();
    await chapterList(page).last().click();
    await expect(dialog(page).getByRole('button',{name:'Got it'})).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(trigger(page)).toBeFocused();
  }
  expect(heart.requests).toEqual([]);
});

test('setup plays the current step inline, leaves navigation available and holds the final frame',async({page})=>{
  await page.emulateMedia({reducedMotion:'no-preference'});
  const heart=await mockHeart(page,{firstRun:true,interfaceMode:'simple'});
  await page.goto(prefix+'/voices/');
  const wizard=page.getByRole('dialog',{name:'Set up Yap!'});
  const art=wizard.locator('.setup-step-illustration');
  await expect(art).toHaveAttribute('data-setup-art','0');
  await expect(art).toHaveAttribute('data-playing','true');
  await expect.poll(()=>art.evaluate(node=>node.getAnimations({subtree:true}).some(a=>a.playState==='running'&&Number(a.currentTime)>0))).toBe(true);
  await expect(wizard.getByRole('button',{name:/^(Play|Show me how)$/i})).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(1);
  await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'));});
  await expect(art).toHaveAttribute('data-playing','false');
  await page.evaluate(()=>{Reflect.deleteProperty(document,'hidden');document.dispatchEvent(new Event('visibilitychange'));});
  await expect(art).toHaveAttribute('data-playing','true');
  await wizard.getByRole('button',{name:'Next',exact:true}).press('Enter');
  await expect(art).toHaveAttribute('data-setup-art','1');
  await expect(art).toHaveAttribute('data-playing','true');
  await expect(wizard.getByRole('heading',{name:'Speech engine',exact:true})).toBeFocused();
  await expect.poll(()=>art.evaluate(node=>node.getAnimations({subtree:true}).some(a=>a.playState==='running')),{timeout:9000}).toBe(false);
  await expect(art).toBeVisible();
  await expect(wizard.getByLabel('Setup progress')).toContainText('Step 2 of 4');
  await wizard.getByRole('button',{name:'Back',exact:true}).press('Enter');
  await expect(art).toHaveAttribute('data-setup-art','0');
  await expect(art).toHaveAttribute('data-playing','true');
  await expect(wizard.getByRole('heading',{name:'Hear your first voice'})).toBeFocused();
  await expect(dialog(page)).toHaveCount(0);
  expect(heart.requests).toEqual([]);
});

test('reduced motion advances stationary illustrations and supports keyboard navigation',async({page})=>{
  await page.emulateMedia({reducedMotion:'reduce'});
  await mockHeart(page);
  await page.goto(prefix+'/settings/');
  await trigger(page).focus();
  await page.keyboard.press('Enter');
  const player=dialog(page);
  await expect(player.locator('.tour-scene')).toHaveAttribute('data-playing','false');
  await expect(player.getByRole('button',{name:'Pause'})).toBeVisible();
  await player.getByRole('combobox',{name:'Walkthrough speed'}).selectOption('2');
  await expect(player).toContainText(/Step 2 of \d+/);
  await expect(player.locator('.tour-scene')).toHaveAttribute('data-playing','false');
  await player.getByRole('button',{name:'Pause'}).press('Enter');
  await player.getByRole('button',{name:'Previous step'}).press('Enter');
  await expect(player).toContainText(/Step 1 of \d+/);
  await page.keyboard.press('Escape');
  await expect(trigger(page)).toBeFocused();
});

test('the timed infographic finishes once, pauses when hidden and replays only on request',async({page},info)=>{
  test.setTimeout(90000);
  await page.setViewportSize({width:1440,height:900});
  await mockHeart(page);
  const loadedScripts:string[]=[];
  page.on('response',response=>{if(response.request().resourceType()==='script')loadedScripts.push(response.url());});
  await page.goto(prefix+'/settings/');
  const initialScripts=new Set(loadedScripts);
  await expect(page.locator('.tour-scene')).toHaveCount(0);
  await trigger(page).click();
  const player=dialog(page);
  await expect(player.locator('.tour-scene')).toHaveAttribute('data-playing','true');
  const count=await player.locator('.screen-tour-chapters li').count();
  expect(count).toBeGreaterThan(3);
  const visited=await player.locator('.screen-tour-caption small').evaluateHandle(label=>{
    const history=[label.textContent];
    new MutationObserver(()=>{if(label.textContent!==history.at(-1))history.push(label.textContent);}).observe(label,{childList:true,characterData:true,subtree:true});
    return history;
  });
  await player.getByRole('combobox',{name:'Walkthrough speed'}).selectOption('2');
  expect(loadedScripts.some(url=>!initialScripts.has(url))).toBe(true);
  await player.getByRole('button',{name:'Pause'}).click();
  await expect(player.locator('.tour-scene')).toHaveAttribute('data-playing','false');
  await player.getByRole('button',{name:'Play',exact:true}).click();
  await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'));});
  await expect(player.locator('.tour-scene')).toHaveAttribute('data-playing','false');
  const clockBar=player.locator('.screen-tour-meter i').first();
  const before=await clockBar.evaluate(el=>getComputedStyle(el).transform);
  await page.waitForTimeout(240);
  expect(await clockBar.evaluate(el=>getComputedStyle(el).transform)).toBe(before);
  await page.evaluate(()=>{Reflect.deleteProperty(document,'hidden');document.dispatchEvent(new Event('visibilitychange'));});
  await expect(player.locator('.tour-scene')).toHaveAttribute('data-playing','true');
  await player.screenshot({path:info.outputPath('desktop-screen-guide.png')});
  await expect(player.getByRole('button',{name:'Replay',exact:true})).toBeVisible({timeout:65000});
  expect(await visited.jsonValue()).toEqual(Array.from({length:count},(_,i)=>'Step '+(i+1)+' of '+count));
  await expect(player).toContainText('Step '+count+' of '+count);
  await expect(player.locator('.tour-scene')).toHaveAttribute('data-playing','false');
  await player.getByRole('button',{name:'Replay'}).click();
  await expect(player).toContainText('Step 1 of '+count);
  await player.getByRole('button',{name:'Close walkthrough'}).click();
  await expect(trigger(page)).toBeFocused();
  await expect(page.locator('.tour-scene, .screen-tour-meter')).toHaveCount(0);
});

test('desktop artwork gets the full guide width while surrounding controls use the workspace theme',async({page})=>{
  await mockHeart(page);
  await page.setViewportSize({width:1280,height:720});
  await page.goto(prefix+'/settings/');
  await trigger(page).click();
  const player=dialog(page);
  const geometry=await player.evaluate(el=>{
    const art=el.querySelector('.tour-scene')!,body=el.querySelector('.screen-tour')!;
    const rgb=(variable:string)=>{
      const probe=document.createElement('span');probe.style.color='var('+variable+')';
      document.querySelector('.workspace')!.append(probe);const color=getComputedStyle(probe).color;probe.remove();return color;
    };
    const drawing=art.querySelector('[data-tool-art]')!.getBoundingClientRect();
    const swatch=document.createElement('span');art.append(swatch);swatch.style.color='var(--art-accent)';
    const focus=getComputedStyle(swatch).color;swatch.remove();
    return {width:art.clientWidth,available:body.clientWidth,height:art.clientHeight,modal:getComputedStyle(el).backgroundColor,panel:rgb('--panel'),
      focus,drawingWidth:drawing.width,art:getComputedStyle(art).backgroundColor,
      fit:el.scrollHeight<=el.clientHeight+1};
  });
  expect(geometry.width/geometry.available).toBeGreaterThan(.98);
  expect(geometry.height).toBeGreaterThanOrEqual(245);
  expect(geometry.modal).toBe(geometry.panel);
  expect(geometry.art).toBe('rgb(247, 250, 249)');
  expect(geometry.focus).toBe('rgb(0, 110, 97)');
  expect(geometry.drawingWidth/geometry.width).toBeGreaterThan(.5);
  expect(geometry.fit).toBe(true);
});

test('the workstation check advances through a visible check without changing settings',async({page})=>{
  const heart=await mockHeart(page);
  await page.clock.install({time:new Date('2026-01-01T12:00:00Z')});
  await page.clock.pauseAt(new Date('2026-01-01T12:00:02Z'));
  await page.goto(prefix+'/settings/');
  await trigger(page).click();
  const player=dialog(page);
  const art=player.locator('.workspace-art-stage');
  await expect(art).toHaveAttribute('data-workspace-phase','input');
  await expect(art).toContainText('Awaiting check');
  await page.clock.runFor(2300);
  await expect(art).toHaveAttribute('data-workspace-phase','action');
  await expect(art).toContainText('Checking the local setup');
  await player.getByRole('button',{name:'Pause',exact:true}).click();
  await page.clock.runFor(3000);
  await expect(art).toHaveAttribute('data-workspace-phase','action');
  await player.getByRole('button',{name:'Play',exact:true}).click();
  await page.clock.runFor(2900);
  await expect(art).toHaveAttribute('data-workspace-phase','result');
  await expect(art).toContainText('Local check complete');
  expect(heart.requests).toEqual([]);
});

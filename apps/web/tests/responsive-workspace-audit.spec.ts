import {test,expect} from '@playwright/test';
import {mockSpeechSandbox} from './speech-sandbox-fixture';

test('mobile settings navigation stays compact and reaches every section',async({page})=>{
  await page.setViewportSize({width:320,height:640});await mockSpeechSandbox(page);await page.goto('/settings/');
  const nav=page.getByRole('navigation',{name:'Settings sections'});await expect(nav).toBeVisible();
  const box=await nav.boundingBox();expect(box!.height).toBeLessThan(90);
  await nav.getByRole('link',{name:'Data & privacy'}).click();
  await expect(page.getByRole('heading',{name:'Data & privacy',exact:true})).toBeVisible();
  const mobile=page.getByRole('navigation',{name:'Mobile navigation'});await expect(mobile).toBeVisible();
  await mobile.getByRole('button',{name:'More tools and settings'}).click();
  await expect(page.getByRole('dialog',{name:'More tools & settings'})).toBeVisible();
  await page.getByRole('button',{name:'Close more navigation'}).click();
});

test('tablet Streamer tabs remain readable after resizing from mobile',async({page})=>{
  await mockSpeechSandbox(page);await page.setViewportSize({width:390,height:850});await page.goto('/streamer/?tab=overlay');
  await page.setViewportSize({width:768,height:900});await page.goto('/streamer/?tab=dashboard');
  const tabs=page.getByRole('tablist',{name:'Streamer sections'});await expect(tabs).toBeVisible();
  await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth)).toBeLessThanOrEqual(2);
  for(const tab of await tabs.getByRole('tab').all()){
    const clipped=await tab.evaluate(element=>element.scrollWidth>element.clientWidth+2);
    expect(clipped).toBe(false);
  }
  await tabs.getByRole('tab',{name:'Overlay & OBS'}).click();
  await expect(tabs.getByRole('tab',{name:'Overlay & OBS'})).toHaveAttribute('aria-selected','true');
});

test('uses consistent desktop workspace and Streamer section widths',async({page})=>{
  await page.setViewportSize({width:1920,height:1000});await mockSpeechSandbox(page);
  const pages=[['/voices/','.voice-library-tasks'],['/voices/?section=create','.voices-create-grid'],['/voices/import/','.voice-import-page'],['/studio/','.studio-compose'],['/fine-tuning/','.training-workflow'],['/sandbox/','.sandbox-declutter'],['/settings/','.settings-workspace'],['/models/','.catalog-hub'],['/streamer/?tab=dashboard','.sd-dashboard'],['/streamer/?tab=queue','.live-flow-grid'],['/streamer/?tab=connections','.streamer-connections'],['/streamer/?tab=chat','.live-chat-stack'],['/streamer/?tab=analysis','.donation-analysis'],['/streamer/?tab=moderation','.streamer-moderation-grid']];
  for(const [url,selector] of pages){
    await page.goto(url);await expect.poll(()=>page.evaluate(selector=>{const main=document.getElementById('main-content'),element=main?.querySelector(selector);if(!main||!element||!element.getClientRects().length)return false;const style=getComputedStyle(main),rect=main.getBoundingClientRect(),box=element.getBoundingClientRect();return Math.abs(box.left-(rect.left+parseFloat(style.paddingLeft)))<=2&&Math.abs(box.right-(rect.right-parseFloat(style.paddingRight)))<=2;},selector),{message:`${url} workspace edges match`}).toBe(true);
  }
  for(const width of [1920,2560]){
    await page.setViewportSize({width,height:1000});
    const size=await page.evaluate(()=>{const main=document.getElementById('main-content')!,shell=main.parentElement!,style=getComputedStyle(main);return {main:main.getBoundingClientRect().width,shell:shell.getBoundingClientRect().width,left:parseFloat(style.paddingLeft),right:parseFloat(style.paddingRight)};});
    expect(Math.abs(size.shell-size.main)).toBeLessThanOrEqual(2);
    expect(size.left).toBeLessThanOrEqual(32);expect(size.right).toBeLessThanOrEqual(32);
  }
});

test('setup dialog fits and remains operable on a narrow phone',async({page})=>{
  await page.setViewportSize({width:320,height:640});await mockSpeechSandbox(page);await page.goto('/voices/');
  await page.getByRole('button',{name:'Open setup wizard'}).click();const dialog=page.getByRole('dialog',{name:'Set up Mymio'});
  await expect(dialog).toBeVisible();const dialogBox=await dialog.boundingBox();expect(dialogBox!.x).toBeGreaterThanOrEqual(0);expect(dialogBox!.x+dialogBox!.width).toBeLessThanOrEqual(320);
  await dialog.getByRole('button',{name:'Next',exact:true}).click();await expect(dialog.getByText('Essential for speech',{exact:true})).toBeVisible();
  await dialog.getByRole('button',{name:'Back',exact:true}).click();await dialog.getByRole('button',{name:'Close dialog'}).click();
});

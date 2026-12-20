import {test,expect,type Page} from '@playwright/test';
import {mockSpeechSandbox} from './speech-sandbox-fixture';

async function trackLiveSockets(page:Page){
  await page.addInitScript(()=>{
    const sockets:WebSocket[]=[];
    Object.defineProperty(window,'sandboxTestSockets',{value:sockets});
    const Original=window.WebSocket;
    window.WebSocket=class extends Original{
      constructor(url:string|URL,protocols?:string|string[]){super(url,protocols);if(new URL(String(url),location.href).port==='8765')sockets.push(this);}
    };
  });
}
const socketCount=(page:Page,openOnly=false)=>page.evaluate(openOnly=>{
  const sockets=(window as typeof window&{sandboxTestSockets:WebSocket[]}).sandboxTestSockets;
  return sockets.filter(socket=>!openOnly||socket.readyState===WebSocket.OPEN).length;
},openOnly);

test('opens Greenroom rehearsal from main navigation without starting a test or live feed',async({page})=>{
  const heart=await mockSpeechSandbox(page);await trackLiveSockets(page);
  await page.goto('/voices/');
  await page.getByRole('navigation',{name:'Main navigation',exact:true}).getByRole('link',{name:'Greenroom',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Greenroom',exact:true})).toBeVisible();
  await expect(page).toHaveURL(/\/sandbox\/$/);
  await expect(page).toHaveTitle('Greenroom - Mymio');
  await expect(page.getByRole('tab',{name:'Rehearsal',exact:true})).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('heading',{name:'Check OBS',exact:true})).toBeVisible();
  await page.getByRole('tab',{name:'Voices',exact:true}).click();
  await expect(page.getByRole('button',{name:'Generate preview',exact:true})).toBeEnabled();
  await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('Keep this Greenroom test.');
  await page.getByRole('tab',{name:'Rehearsal',exact:true}).click();
  await page.getByRole('tab',{name:'Voices',exact:true}).click();
  await expect(page.getByRole('textbox',{name:'Sandbox message',exact:true})).toHaveValue('Keep this Greenroom test.');
  await expect(page.locator('.streamer-navigation')).toHaveCount(0);
  expect(heart.requests).toEqual([]);expect(await socketCount(page)).toBe(0);
});

test('disconnects the live feed when moving from Streamer into private testing',async({page})=>{
  const heart=await mockSpeechSandbox(page);await trackLiveSockets(page);
  await page.goto('/streamer/');
  await expect(page.getByRole('heading',{name:'Streamer',exact:true})).toBeVisible();
  await expect.poll(()=>socketCount(page,true)).toBe(1);
  const createdBefore=await socketCount(page);
  await page.getByRole('navigation',{name:'Main navigation',exact:true}).getByRole('link',{name:'Greenroom',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Greenroom',exact:true})).toBeVisible();
  await expect.poll(()=>socketCount(page,true)).toBe(0);
  expect(await socketCount(page)).toBe(createdBefore);
  expect(heart.requests).toEqual([]);
});

test('keeps every mobile navigation destination usable after adding the sandbox',async({page})=>{
  await mockSpeechSandbox(page);await page.setViewportSize({width:320,height:900});
  await page.goto('/sandbox/');
  await expect(page.getByRole('heading',{name:'Check OBS',exact:true})).toBeVisible();
  const navigation=page.getByRole('navigation',{name:'Mobile navigation',exact:true});
  for(const link of await navigation.getByRole('link').all()){
    await expect(link).toBeInViewport({ratio:1});
    const box=await link.boundingBox();expect(box!.width).toBeGreaterThanOrEqual(24);expect(box!.height).toBeGreaterThanOrEqual(44);
  }
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  await navigation.getByRole('link',{name:'Greenroom',exact:true}).focus();
  await expect(navigation.getByRole('link',{name:'Greenroom',exact:true})).toBeFocused();
});

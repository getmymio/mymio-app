import {expect,test,type WebSocketRoute} from '@playwright/test';

const app=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const key='ABCDEFGHIJKLMNOPQRSTUVWX12345678';
const epoch='2026-11-26T18:00:00Z';

const message=(id:string,platform:string,user:string,text:string)=>({id,platform,user,text,created_at:epoch});
const send=(socket:WebSocketRoute,items:ReturnType<typeof message>[])=>socket.send(JSON.stringify({type:'chat_overlay',items}));

test('combined OBS source displays bounded platform-labelled chat and replaces messages after moderation',async({page})=>{
  const sockets:WebSocketRoute[]=[];
  await page.routeWebSocket('**/ws/chat-overlay?*',socket=>sockets.push(socket));
  await page.setViewportSize({width:420,height:650});
  await page.goto(`${app}/chat-overlay/?key=${key}&platforms=twitch,kick,youtube&limit=3`);
  await expect.poll(()=>sockets.length).toBeGreaterThan(0);
  const socket=sockets.at(-1)!;
  expect(new URL(socket.url()).searchParams.get('limit')).toBe('3');
  expect(new URL(socket.url()).searchParams.get('key')).toBe(key);
  const twitch=message('t1','twitch','Alex','Twitch says hello!');
  const kick=message('k1','kick','Mistral','Kick is ready!');
  const youtube=message('y1','youtube','Luma','<img src=x onerror=alert(1)>');
  send(socket,[message('t0','twitch','Sooner','Old message'),twitch,kick,youtube]);

  const source=page.locator('.chat-overlay-source');
  const log=page.getByRole('log',{name:'Combined live chat'});
  await expect(source).toHaveAttribute('data-connected','true');
  await expect(log.locator('.chat-overlay-platform')).toHaveText(['Twitch','Kick','YouTube']);
  await expect(log.getByText(youtube.text,{exact:true})).toBeVisible();
  await expect(log.locator('img')).toHaveCount(0);
  await expect(log.getByText('Old message')).toHaveCount(0);
  await expect(page.locator('body')).toHaveCSS('background-color','rgba(0, 0, 0, 0)');

  send(socket,[twitch,youtube,youtube,message('x1','x','Other','Unexpected platform')]);
  await expect(log.locator('li')).toHaveCount(2);
  await expect(log.getByText('Kick is ready!')).toHaveCount(0);
  await expect(log.getByText('Unexpected platform')).toHaveCount(0);

  const initialCount=sockets.length;
  await socket.close({code:1001,reason:'test reconnect'});
  await expect(source).toHaveAttribute('data-connected','false');
  await expect(log.locator('li')).toHaveCount(0);
  await expect.poll(()=>sockets.length).toBeGreaterThan(initialCount);
  send(sockets.at(-1)!,[message('k2','kick','New viewer','Chat resumes without reloading.')]);
  await expect(log.getByText('Chat resumes without reloading.')).toBeVisible();
});

test('sample preview applies the chosen appearance and platform without opening a chat connection',async({page})=>{
  const sockets:WebSocketRoute[]=[];
  await page.routeWebSocket('**/ws/chat-overlay?*',socket=>sockets.push(socket));
  await page.goto(`${app}/chat-overlay/?preview=1&key=${key}&platforms=kick&limit=1&font=36&style=plain`);
  const log=page.getByRole('log',{name:'Combined live chat'});
  await expect(log.locator('.chat-overlay-platform')).toHaveText(['Kick']);
  await expect(log).toHaveCSS('font-size','36px');
  await expect(log).toHaveAttribute('data-style','plain');
  expect(sockets).toHaveLength(0);
});

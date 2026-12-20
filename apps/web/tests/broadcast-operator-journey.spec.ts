import {expect,test} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';

const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const access={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type, X-Mymio-Production-Tools',
  'Access-Control-Allow-Methods':'GET, POST, PUT, DELETE, OPTIONS'};

test('private chat replies stay on the selected platform',async({page})=>{
  await mockHeart(page);
  const id='a'.repeat(64);
  const item={id,platform:'kick',user:'Pat',channel:'streamer',text:'When is the finals?',kind:'question',reply:true,created_at:'2026-12-16T15:00:00Z'};
  const target={label:'Community night',target:'kick-channel/',read:true,message:null};
  let sent=false;
  await page.route(`${HEART}/api/production/chat-inbox**`,route=>{
    const request=route.request();
    if(request.method()==='OPTIONS')return route.fulfill({status:204,headers:access});
    if(request.url().endsWith('/messages')){
      expect(request.postDataJSON()).toMatchObject({platform:'kick',target:target.target,message:'The finals start at eight.',reply_to:id});
      expect(sent).toBe(false);sent=true;
      return route.fulfill({json:{status:'sent',message:'Message sent to Kick chat.'},headers:access});
    }
    return route.fulfill({json:{items:[{...item,handled:sent}],platforms:{kick:target,twitch:{...target,target:'twitch-channel/'}},receipts:[]},headers:access});
  });
  await page.goto(prefix+'/chat-lens/');
  await page.getByRole('button',{name:'Private chat inbox',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Private chat inbox'});
  await expect(dialog.getByText(item.text)).toBeVisible();
  await dialog.getByRole('button',{name:'Reply',exact:true}).click();
  await expect(dialog.getByLabel('Destination')).toHaveValue('kick');
  await dialog.getByRole('textbox',{name:'Message',exact:true}).fill('The finals start at eight.');
  await dialog.getByRole('button',{name:'Send to Kick',exact:true}).click();
  await expect(dialog.getByText('Message sent to Kick chat.')).toBeVisible();
  await expect(dialog.getByText('No open questions or mentions.')).toBeVisible();
  await dialog.getByRole('button',{name:'Handled',exact:true}).click();
  await expect(dialog.getByText(item.text)).toBeVisible();
});

test('recovery previews privately and only arms on request',async({page})=>{
  await mockHeart(page);
  const base={connected:true,collection:'Community',scenes:['Main','BRB'],program:'Main',holding:'BRB',return_scene:null,
    armed:false,phase:'idle',signal:'unknown',message:'Select a recovery scene.'};
  const calls:string[]=[];
  let armed=false;
  await page.route(`${HEART}/api/production/recovery**`,route=>{
    const request=route.request(),url=new URL(request.url());
    if(request.method()==='OPTIONS')return route.fulfill({status:204,headers:access});
    calls.push(`${request.method()} ${url.pathname}`);
    if(url.pathname.endsWith('/preview')){
      expect(url.searchParams.get('scene')).toBe('BRB');
      return route.fulfill({json:{scene:'BRB',image:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ipO0AAAAASUVORK5CYII='},headers:access});
    }
    if(url.pathname.endsWith('/arm')){
      expect(request.postDataJSON()).toEqual({scene:'BRB',collection:'Community',automatic:false,delay:8});
      armed=true;
    }
    return route.fulfill({json:{...base,armed,phase:armed?'watching':'idle'},headers:access});
  });
  await page.goto(prefix+'/streamer/');
  const recovery=page.locator('#broadcast-recovery');
  await recovery.locator('summary').first().click();
  await recovery.getByRole('button',{name:'Preview privately',exact:true}).click();
  await expect(recovery.getByRole('img',{name:'Private preview of BRB'})).toBeVisible();
  expect(calls.every(call=>call.startsWith('GET'))).toBe(true);
  await recovery.getByRole('button',{name:'Arm recovery',exact:true}).click();
  await expect(recovery.getByRole('button',{name:'Disarm recovery',exact:true})).toBeVisible();
  expect(calls.filter(call=>call.startsWith('POST'))).toEqual(['POST /api/production/recovery/arm']);
});

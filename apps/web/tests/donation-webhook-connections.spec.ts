import {expect,test} from '@playwright/test';
import type {WebhookStatus} from '../src/lib/donation-webhook-status';
import {HEART,mockHeart} from './heart-fixture';

const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';

test('Ko-fi setup copies its relay address and confirms a test before enabling live tips',async({page,context})=>{
  await mockHeart(page,{interfaceMode:'simple'});
  await context.grantPermissions(['clipboard-read','clipboard-write']);
  const status:WebhookStatus={
    port:8772,listener:'stopped',message:'Webhook receiver is off.',
    providers:['kofi','buymeacoffee','fourthwall'].map(id=>({
      id:id as 'kofi'|'buymeacoffee'|'fourthwall',
      enabled:false,status:'disabled',test_mode:false,last_event_at:null,last_test_at:null,public_url:null,
    }))
  };
  const [kofi]=status.providers;
  const requests:{method:string;path:string;body:unknown}[]=[];
  const headers={
    'Access-Control-Allow-Origin':'*',
    'Access-Control-Allow-Headers':'Content-Type,X-Mymio-Launchpad',
    'Access-Control-Allow-Methods':'GET,PUT,DELETE,OPTIONS',
  };
  await page.route(HEART+'/api/donation-webhooks**',async route=>{
    const request=route.request();
    const method=request.method(),path=new URL(request.url()).pathname;
    if(method==='OPTIONS')return route.fulfill({status:204,headers});
    expect(request.headers()['x-mymio-launchpad']).toBe('1');
    if(method==='PUT'){
      const body=request.postDataJSON();
      requests.push({method,path,body});
      if(path.endsWith('/mode'))kofi.test_mode=body.test_mode;
      else{
        Object.assign(kofi,{enabled:true,test_mode:true,status:'waiting',public_url:body.public_base_url+'/webhooks/kofi'});
        status.listener='listening';
      }
    }
    if(method==='DELETE'){
      requests.push({method,path,body:null});
      Object.assign(kofi,{enabled:false,test_mode:false,status:'disabled',last_test_at:null,public_url:null});
      status.listener='stopped';
    }
    return route.fulfill({json:status,headers});
  });

  await page.goto(prefix+'/streamer/?tab=connections');
  await page.getByRole('button',{name:'Set up Ko-fi',exact:true}).click();
  const dialog=page.getByRole('dialog');
  const relay=dialog.getByLabel('Your public HTTPS relay');
  const secret=dialog.getByLabel('Verification token');
  await expect(relay).toBeEnabled();
  await relay.fill('http://tips.example.com');
  await secret.fill('only-in-this-test');
  await expect(dialog.getByRole('button',{name:'Enable Ko-fi webhook'})).toBeDisabled();
  await relay.fill('https://tips.example.com');
  await expect(dialog.getByLabel('Webhook URL')).toHaveValue('https://tips.example.com/webhooks/kofi');
  await dialog.getByRole('button',{name:'Copy webhook URL'}).click();
  await expect(dialog.getByRole('status')).toHaveText('Webhook URL copied.');
  await expect(secret).toHaveAttribute('type','password');
  await dialog.getByRole('button',{name:'Enable Ko-fi webhook'}).click();
  await expect(dialog.getByRole('heading',{name:'Manage Ko-fi'})).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Enable live tips'})).toBeDisabled();
  await expect(secret).toHaveCount(0);
  kofi.last_test_at='2026-11-29T08:00:00Z';
  await expect(dialog.getByText('Test received',{exact:true})).toBeVisible({timeout:7000});
  await dialog.getByRole('button',{name:'Enable live tips'}).click();
  await expect(dialog.getByRole('status')).toHaveText('Live tips are enabled.');
  await expect(dialog.getByText('Ready for tips',{exact:true})).toBeVisible();
  await expect(page.getByLabel('Provider readiness')).toContainText('1 connected');
  await dialog.getByRole('button',{name:'Close dialog'}).click();
  await page.getByRole('tab',{name:'Dashboard',exact:true}).click();
  await expect(page.locator('.sd-stat').filter({hasText:'Connected providers'}).locator('strong')).toHaveText('1');
  await page.getByRole('tab',{name:'Connections',exact:true}).click();
  await page.getByRole('button',{name:'Manage Ko-fi',exact:true}).click();
  await dialog.getByRole('button',{name:'Disconnect Ko-fi'}).click();
  await expect(dialog.getByRole('status')).toHaveText('Webhook disconnected.');
  expect(requests).toEqual([
    {method:'PUT',path:'/api/donation-webhooks/kofi',body:{secret:'only-in-this-test',public_base_url:'https://tips.example.com'}},
    {method:'PUT',path:'/api/donation-webhooks/kofi/mode',body:{test_mode:false}},
    {method:'DELETE',path:'/api/donation-webhooks/kofi',body:null},
  ]);
  expect(await page.evaluate(()=>JSON.stringify(localStorage)+JSON.stringify(sessionStorage))).not.toContain('only-in-this-test');
  await dialog.getByRole('button',{name:'Close dialog'}).click();
  await expect(page.getByRole('button',{name:'Set up Buy Me a Coffee'})).toBeVisible();
  await expect(page.getByRole('button',{name:'Set up Fourthwall'})).toBeVisible();
});

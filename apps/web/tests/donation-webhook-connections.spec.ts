import {expect,test,type Page} from '@playwright/test';
import type {WebhookProvider,WebhookStatus} from '../src/lib/donation-webhook-status';
import {HEART,mockHeart} from './heart-fixture';

const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';

async function mockWebhookConnection(page:Page,provider:WebhookProvider){
  await mockHeart(page,{interfaceMode:'simple'});
  const providerIds:WebhookProvider[]=['kofi','buymeacoffee','fourthwall','streampay','tipped'];
  const status:WebhookStatus={
    port:8772,listener:'stopped',message:'Webhook receiver is off.',
    providers:providerIds.map(id=>({
      id,
      enabled:false,status:'disabled',test_mode:false,last_event_at:null,last_test_at:null,public_url:null,
    }))
  };
  const connection=status.providers.find(row=>row.id===provider)!;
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
      if(path.endsWith('/mode'))connection.test_mode=body.test_mode;
      else{
        const endpoint=body.public_base_url+'/webhooks/'+provider+(provider==='tipped'?'/'+body.secret:'');
        Object.assign(connection,{enabled:true,test_mode:true,status:'waiting',public_url:endpoint});
        status.listener='listening';
      }
    }
    if(method==='DELETE'){
      requests.push({method,path,body:null});
      Object.assign(connection,{enabled:false,test_mode:false,status:'disabled',last_test_at:null,public_url:null});
      status.listener='stopped';
    }
    return route.fulfill({json:status,headers});
  });
  return {connection,requests,status};
}

test('Ko-fi setup copies its relay address and confirms a test before enabling live tips',async({page,context})=>{
  const {connection:kofi,requests}=await mockWebhookConnection(page,'kofi');
  await context.grantPermissions(['clipboard-read','clipboard-write']);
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

test('Tipped generates a private URL and lets the streamer choose when to accept live payments',async({page,context})=>{
  const {requests}=await mockWebhookConnection(page,'tipped');
  await context.grantPermissions(['clipboard-read','clipboard-write']);
  await page.goto(prefix+'/streamer/?tab=connections');
  await page.getByRole('button',{name:'Set up Tipped',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await expect(dialog.getByRole('link',{name:'Open Tipped dashboard'})).toHaveAttribute('href','https://panel.tipped.pl/api');
  await dialog.getByLabel('Your public HTTPS relay').fill('https://tips.example.com');
  const credential=dialog.getByLabel('Private webhook key');
  const enable=dialog.getByRole('button',{name:'Enable Tipped webhook'});
  await expect(credential).toHaveAttribute('type','password');
  await credential.fill('short-key');
  await expect(enable).toBeDisabled();
  await dialog.getByRole('button',{name:'Generate private key'}).click();
  const key=await credential.inputValue();
  expect(key).toMatch(/^[0-9a-f]{48}$/);
  const url='https://tips.example.com/webhooks/tipped/'+key;
  const endpoint=dialog.getByLabel('Private webhook URL');
  await expect(endpoint).toHaveValue(url);
  await dialog.getByRole('button',{name:'Copy webhook URL'}).click();
  await expect.poll(()=>page.evaluate(()=>navigator.clipboard.readText())).toBe(url);
  await enable.click();
  await expect(dialog.getByRole('heading',{name:'Manage Tipped'})).toBeVisible();
  await expect(endpoint).toHaveCount(0);
  await expect(dialog.getByRole('button',{name:'Copy webhook URL'})).toHaveCount(0);
  await dialog.getByRole('button',{name:'Show private URL'}).click();
  await expect(endpoint).toHaveValue(url);
  await dialog.getByRole('button',{name:'Hide private URL'}).click();
  await expect(endpoint).toHaveCount(0);
  await expect(dialog.getByText(/Payments received in test mode stay out of alerts and goals/)).toBeVisible();
  await dialog.getByRole('button',{name:'Enable live tips'}).click();
  await expect(dialog.getByRole('status')).toHaveText('Live tips are enabled.');
  await dialog.getByRole('button',{name:'Edit webhook'}).click();
  await expect(credential).toHaveValue('');
  await expect(endpoint).toHaveCount(0);
  await expect(dialog.getByRole('button',{name:'Save webhook changes'})).toBeEnabled();
  await dialog.getByRole('button',{name:'Cancel changes'}).click();
  await expect(endpoint).toHaveCount(0);
  expect(requests).toEqual([
    {method:'PUT',path:'/api/donation-webhooks/tipped',body:{secret:key,public_base_url:'https://tips.example.com'}},
    {method:'PUT',path:'/api/donation-webhooks/tipped/mode',body:{test_mode:false}},
  ]);
  expect(await page.evaluate(()=>JSON.stringify(localStorage)+JSON.stringify(sessionStorage))).not.toContain(key);
});

test('StreamPay setup uses the signing key and reports the first live tip',async({page})=>{
  const {connection,requests}=await mockWebhookConnection(page,'streampay');
  await page.goto(prefix+'/streamer/?tab=connections');
  await page.getByRole('button',{name:'Set up StreamPay',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await expect(dialog.getByText(/message:new/)).toBeVisible();
  await dialog.getByLabel('Your public HTTPS relay').fill('https://tips.example.com');
  await expect(dialog.getByLabel('Webhook URL')).toHaveValue('https://tips.example.com/webhooks/streampay');
  const key=dialog.getByLabel('Webhook signing key');
  await expect(key).toHaveAttribute('type','password');
  await key.fill('streampay-signing-key');
  await dialog.getByRole('button',{name:'Enable StreamPay webhook'}).click();
  await expect(dialog.getByRole('heading',{name:'Manage StreamPay'})).toBeVisible();
  await dialog.getByRole('button',{name:'Enable live tips'}).click();
  await expect(dialog.getByText('Waiting for delivery',{exact:true})).toBeVisible();
  connection.last_event_at='2026-12-03T08:00:00Z';
  connection.status='ready';
  await expect(dialog.getByText('Receiving tips',{exact:true})).toBeVisible({timeout:7000});
  await expect(page.getByLabel('Provider readiness')).toContainText('1 connected');
  expect(requests).toEqual([
    {method:'PUT',path:'/api/donation-webhooks/streampay',body:{secret:'streampay-signing-key',public_base_url:'https://tips.example.com'}},
    {method:'PUT',path:'/api/donation-webhooks/streampay/mode',body:{test_mode:false}},
  ]);
});

test('a running Heart from before the Polish integrations prompts for a restart',async({page})=>{
  const {requests,status}=await mockWebhookConnection(page,'kofi');
  status.providers=status.providers.filter(row=>row.id!=='tipped'&&row.id!=='streampay');
  await page.goto(prefix+'/streamer/?tab=connections');
  await page.getByRole('button',{name:'Set up Tipped',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await expect(dialog.getByRole('status')).toHaveText('Restart Mymio to load Tipped.');
  await expect(dialog.getByLabel('Private webhook key')).toHaveCount(0);
  expect(requests).toEqual([]);
});

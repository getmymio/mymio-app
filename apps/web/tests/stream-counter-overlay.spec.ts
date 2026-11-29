import {expect,test,type WebSocketRoute} from '@playwright/test';
import {mockHeart} from './heart-fixture';
import {mockLiveExtras} from './live-extras-fixture';

const app=process.env.MYMIO_LIVE_TEST_PREFIX??'';

test('Streamer creates and changes a counter and publishes its own OBS URL',async({page,context})=>{
  await mockHeart(page,{interfaceMode:'simple'});
  await mockLiveExtras(page);
  await context.grantPermissions(['clipboard-read','clipboard-write']);
  const counter={id:'fixture-counter',slug:'wins',name:'Wins',value:0};
  let saved=false;
  await page.route(/\/api\/streamer\/counters(?:\/|$)/,async route=>{
    const request=route.request();
    if(request.method()==='GET')return route.fulfill({json:{counters:saved?[counter]:[]}});
    expect(request.headers()['x-mymio-launchpad']).toBe('1');
    if(request.method()==='DELETE'){
      saved=false;
      return route.fulfill({json:{message:'Removed Wins.'}});
    }
    const payload=request.postDataJSON();
    if(!saved){
      expect(payload).toEqual({name:'Wins',value:2});
      Object.assign(counter,payload);
      saved=true;
      return route.fulfill({status:201,json:{counter,message:'Created Wins.'}});
    }
    if(payload.operation==='add')counter.value+=payload.amount;
    else if(payload.operation==='set'){
      expect(payload.expected_value).toBe(counter.value);
      counter.value=payload.amount;
    }
    return route.fulfill({json:{counter,message:`Wins is now ${counter.value}.`}});
  });
  await page.goto(`${app}/streamer/?tab=tools`);
  const tools=page.getByRole('region',{name:'Stream counters'});
  await tools.getByRole('button',{name:'Add counter'}).click();
  const add=page.getByRole('dialog',{name:'Add stream counter'});
  await add.getByLabel('Counter name').fill('Wins');
  await add.getByLabel('Starting value').fill('2');
  await add.getByRole('button',{name:'Create counter'}).click();
  const row=tools.getByRole('article',{name:'Wins'});
  const count=row.locator('output');
  await expect(count).toHaveText('2');
  await row.getByRole('button',{name:'Increase Wins'}).click();
  await expect(count).toHaveText('3');
  await row.getByRole('button',{name:'Edit Wins'}).click();
  const editor=page.getByRole('dialog',{name:'Edit Wins'});
  await editor.getByLabel('Exact value').fill('13');
  await editor.getByRole('button',{name:'Set value'}).click();
  await expect(editor.getByLabel('Exact value')).toHaveValue('13');
  await editor.getByRole('button',{name:'Close dialog'}).click();
  await expect(count).toHaveText('13');
  await row.getByText('OBS Browser Source and chat command').click();
  await expect(row.getByText('!counter wins',{exact:true})).toBeVisible();
  const url=new URL(await row.getByRole('textbox',{name:'Wins Browser Source URL'}).inputValue());
  expect(url.pathname).toBe(`${app}/counter-overlay/`);
  expect(url.searchParams.get('id')).toBe(counter.id);
  await row.getByRole('button',{name:'Copy Wins OBS URL'}).click();
  await expect(row.getByText('Counter URL copied.')).toBeVisible();
  expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe(url.toString());
});

test('the OBS counter displays saved changes and disappears when the counter is removed',async({page})=>{
  const identifier='fixture-wins';
  let stream:WebSocketRoute|undefined;
  await page.routeWebSocket('**/ws/widgets?*',socket=>{
    const query=new URL(socket.url()).searchParams;
    expect(query.get('kind')).toBe('counter');
    expect(query.get('id')).toBe(identifier);
    stream=socket;
    socket.send(JSON.stringify({type:'widget',value:{counter:{name:'Quest wins',value:2}}}));
  });
  await page.goto(`${app}/counter-overlay/?id=${identifier}`);
  const overlay=page.getByRole('main',{name:'Stream counter overlay'});
  await expect(overlay.getByText('Quest wins')).toBeVisible();
  await expect(overlay.locator('strong')).toHaveText('2');
  await expect(page.locator('body')).toHaveCSS('background-color','rgba(0, 0, 0, 0)');
  stream?.send(JSON.stringify({type:'widget',value:{counter:{name:'Quest wins',value:1234}}}));
  await expect(overlay.locator('strong')).toHaveText('1,234');
  stream?.send(JSON.stringify({type:'widget',value:{counter:null}}));
  await expect(overlay.getByText('Quest wins')).toHaveCount(0);
  await expect(overlay.locator('strong')).toHaveCount(0);
});

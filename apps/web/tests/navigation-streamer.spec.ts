import {test,expect} from '@playwright/test';
import {mockLiveExtras} from './live-extras-fixture';
import {HEART} from './heart-fixture';

const tabOrder=['Dashboard','Review queue','Connections','Voice Rules','Chat persona','Donation analysis','Moderation','Overlay & OBS'];

for(const width of [320,768,1440])test(`streamer separates live operations from its setup journey at ${width}px`,async({page})=>{
  const heart=await mockLiveExtras(page);
  await page.setViewportSize({width,height:1000});await page.goto('/streamer/');
  const navigation=page.getByRole('tablist',{name:'Streamer sections',exact:true});
  await expect(navigation.getByRole('tab',{name:'Dashboard',exact:true})).toBeEnabled();
  await expect(navigation.getByRole('tab')).toHaveText(tabOrder);
  await expect(navigation.locator('.group-operate')).toContainText('Live operations');
  await expect(navigation.locator('.group-setup')).toContainText('Stream setup');
  await expect(navigation.locator('.group-operate').getByRole('tab')).toHaveCount(2);
  await expect(navigation.locator('.group-setup').getByRole('tab')).toHaveCount(6);
  if(width<650){
    expect(await navigation.evaluate(element=>getComputedStyle(element).overflowX)).toBe('auto');
    for(const tab of await navigation.getByRole('tab').all()){await tab.scrollIntoViewIfNeeded();await expect(tab).toBeInViewport({ratio:1});}
  }else expect(await navigation.evaluate(element=>element.scrollWidth<=element.clientWidth+1)).toBe(true);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  const shortcuts=page.getByRole('navigation',{name:'Stream setup shortcuts',exact:true});
  await expect(shortcuts.getByRole('button')).toContainText(['Choose a voice','Check allowed words','Set up OBS overlay','Connect donations']);
  await shortcuts.getByRole('button',{name:/Check allowed words/}).click();
  await expect(page.getByRole('heading',{name:'Moderation',exact:true})).toBeFocused();
  await page.goBack();await expect(navigation.getByRole('tab',{name:'Dashboard',exact:true})).toHaveAttribute('aria-selected','true');
  expect(heart.requests).toEqual([]);
});

test('old section links and cross-group keyboard navigation retain stable URLs',async({page})=>{
  const heart=await mockLiveExtras(page);await page.goto('/connections/');
  const connections=page.getByRole('tab',{name:'Connections',exact:true});
  await expect(connections).toHaveAttribute('aria-selected','true');
  await connections.focus();await connections.press('ArrowLeft');
  await expect(page.getByRole('tab',{name:'Review queue',exact:true})).toBeFocused();
  await expect(page).toHaveURL(/tab=queue/);
  await page.keyboard.press('End');
  await expect(page.getByRole('tab',{name:'Overlay & OBS',exact:true})).toBeFocused();
  await expect(page).toHaveURL(/tab=overlay/);
  await page.keyboard.press('Home');
  await expect(page.getByRole('tab',{name:'Dashboard',exact:true})).toBeFocused();
  expect(heart.requests).toEqual([]);
});

test('section actions own their saves while shared unsaved filters remain recoverable elsewhere',async({page})=>{
  const heart=await mockLiveExtras(page);await page.goto('/streamer/?tab=queue');
  const sharedSave=page.getByRole('button',{name:'Save changes',exact:true});
  await expect(sharedSave).toBeHidden();
  await page.getByRole('button',{name:'Queue settings',exact:true}).click();
  await expect(page.getByRole('button',{name:'Save queue settings',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Close queue settings',exact:true}).click();
  await page.getByRole('tab',{name:'Moderation',exact:true}).click();
  await page.getByLabel('Banned words or phrases',{exact:true}).fill('unfinished filter');
  await expect(sharedSave).toBeEnabled();
  await page.getByRole('tab',{name:'Connections',exact:true}).click();
  await expect(sharedSave).toBeEnabled();
  await expect(page.locator('#streamer-save-help')).toHaveText('Saves overlay design, voice rules and filters.');
  await page.getByRole('tab',{name:'Moderation',exact:true}).click();
  await expect(page.getByLabel('Banned words or phrases',{exact:true})).toHaveValue('unfinished filter');
  expect(heart.requests).toEqual([]);
});

test('connection drafts stay in page memory across sections and hidden connections stop polling',async({page})=>{
  await page.clock.install();
  const heart=await mockLiveExtras(page);let providerReads=0;
  await page.route(`${HEART}/api/integrations`,async route=>{if(route.request().method()==='GET')providerReads++;await route.fallback();});
  await page.goto('/streamer/');
  await expect(page.getByRole('tab',{name:'Dashboard',exact:true})).toBeEnabled();
  await expect(page.locator('.streamer-connections')).toHaveCount(0);
  await page.getByRole('tab',{name:'Connections',exact:true}).click();
  const channel=page.getByRole('textbox',{name:'Channel ID',exact:true});
  const token=page.getByLabel('Connection token',{exact:true});
  await channel.fill('draft-channel-123');await token.fill('draft-token-never-store');
  await page.getByRole('combobox',{name:'Token type',exact:true}).selectOption('apikey');
  await page.getByRole('button',{name:'Show StreamElements token',exact:true}).click();
  await expect(token).toHaveAttribute('type','text');
  await page.getByRole('tab',{name:'Voice Rules',exact:true}).click();
  await expect(page.locator('.streamer-connections')).toHaveCount(1);
  await expect(page.locator('.streamer-connections')).toBeHidden();
  const stoppedAt=providerReads;await page.clock.fastForward(9000);
  expect(providerReads).toBe(stoppedAt);
  await page.getByRole('tab',{name:'Connections',exact:true}).click();
  await expect(channel).toHaveValue('draft-channel-123');
  await expect(token).toHaveValue('draft-token-never-store');
  await expect(token).toHaveAttribute('type','password');
  await expect(page.getByRole('combobox',{name:'Token type',exact:true})).toHaveValue('apikey');
  expect(await page.evaluate(()=>[...Object.values(localStorage),...Object.values(sessionStorage)].some(value=>String(value).includes('draft-token-never-store')))).toBe(false);
  expect(heart.requests).toEqual([]);
});

test('a requested connection can finish while its section is hidden without restarting the request',async({page})=>{
  const heart=await mockLiveExtras(page);let release!:()=>void,posts=0;
  const pending=new Promise<void>(resolve=>{release=resolve;});
  const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};
  await page.route(`${HEART}/api/integrations/streamelements/connect`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    posts++;await pending;
    await route.fulfill({headers,json:{provider:'streamelements',status:'connected',message:'Connected to the provider.',token_configured:true,credentials_persisted:false,dependencies_available:true,connected_at:null,last_event_at:null,accepted:0,blocked:0,duplicates:0,dropped:0,invalid:0}}).catch(()=>{});
  });
  try{
    await page.goto('/streamer/?tab=connections');
    await page.getByRole('textbox',{name:'Channel ID',exact:true}).fill('draft-channel');
    const token=page.getByLabel('Connection token',{exact:true});await token.fill('explicit-test-token');
    await page.getByRole('button',{name:'Connect StreamElements',exact:true}).click();
    await expect.poll(()=>posts).toBe(1);
    await page.getByRole('tab',{name:'Voice Rules',exact:true}).click();
    release();
    await expect(page.locator('#connect-streamelements .tag')).toHaveText('connected');
    await page.getByRole('tab',{name:'Connections',exact:true}).click();
    await expect(token).toHaveValue('');
    expect(posts).toBe(1);expect(heart.requests).toEqual([]);
  }finally{release();}
});

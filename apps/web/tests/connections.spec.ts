import { expect, test } from '@playwright/test';
import { HEART, mockHeart } from './heart-fixture';

const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';

test('recovers an interrupted provider request from current status without resending credentials',async({page})=>{
  await mockHeart(page,{interfaceMode:'simple'});
  await page.clock.install();
  const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};
  const state={provider:'streamlabs',status:'disconnected',message:'Ready.',token_configured:false,dependencies_available:true};
  const writes:string[]=[];
  let allowReads=true;
  await page.route(HEART+'/api/integrations',route=>route.fulfill({status:allowReads?200:503,headers,json:allowReads?[state]:{detail:'Check again.'}}));
  await page.route(HEART+'/api/integrations/streamlabs/*',async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    const action=new URL(route.request().url()).pathname.split('/').at(-1)!;
    writes.push(action);
    Object.assign(state,{status:action==='connect'?'connected':'disconnected',token_configured:action==='connect'});
    allowReads=false;
    // The local service committed the request, but the response never arrived.
  });
  await page.goto((process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/streamer/?tab=connections#connect-streamlabs');
  const provider=page.locator('#connect-streamlabs');
  await expect(provider.locator('.tag')).toHaveText('disconnected');
  await provider.getByLabel('Socket API token').fill('only-in-this-test');
  for(const action of ['connect','disconnect']){
    const button=provider.getByRole('button',{name:action==='connect'?'Connect Streamlabs':'Disconnect',exact:true});
    await button.click();await expect.poll(()=>writes.at(-1)).toBe(action);
    await page.clock.fastForward(16000);
    await expect(provider.getByRole('alert')).toContainText('Check connection status');
    await expect(button).toBeDisabled();
    allowReads=true;
    await provider.getByRole('button',{name:'Check connection status'}).click();
    await expect(provider.locator('.tag')).toHaveText(state.status);
    await expect(provider.getByRole('alert')).toHaveCount(0);
    await expect(provider.getByLabel('Socket API token')).toHaveValue('');
  }
  expect(writes).toEqual(['connect','disconnect']);
});

test('a refused connection keeps the credential editable and reports the rejection at its provider',async({page})=>{
  await mockHeart(page,{interfaceMode:'simple'});
  const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};
  const state={provider:'streamlabs',status:'disconnected',message:'Ready.',token_configured:false,dependencies_available:true};
  let refused=true,writes=0;
  await page.route(HEART+'/api/integrations',route=>route.fulfill({headers,json:[state]}));
  await page.route(HEART+'/api/integrations/streamlabs/connect',route=>{
    if(route.request().method()==='OPTIONS')return route.fulfill({status:204,headers});
    writes++;
    if(refused)return route.fulfill({status:422,headers,json:{detail:'Check the token you pasted.'}});
    Object.assign(state,{status:'connecting',token_configured:true});return route.fulfill({headers,json:state});
  });
  await page.goto((process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/streamer/?tab=connections#connect-streamlabs');
  const panel=page.locator('#connect-streamlabs'),token=panel.getByLabel('Socket API token'),submit=panel.getByRole('button',{name:'Connect Streamlabs'});
  await token.fill('incorrect-draft');await submit.click();
  await expect(panel.getByRole('alert')).toHaveText('Check the token you pasted.');
  await page.getByRole('button',{name:'Refresh provider connections'}).click();
  await expect(token).toHaveValue('incorrect-draft');await expect(panel.getByRole('alert')).toBeVisible();
  refused=false;
  await token.fill('corrected-test-draft');await submit.click();
  await expect(panel.getByRole('button',{name:'Disconnect'})).toBeEnabled();
  await expect(panel.getByRole('alert')).toHaveCount(0);await expect(token).toHaveValue('');
  expect(writes).toBe(2);
});

test('Simple opens the connected provider and keeps an explicit provider choice through refresh and Back',async({page})=>{
  await mockHeart(page,{interfaceMode:'simple'});
  await page.setViewportSize({width:390,height:844});
  const states=['streamelements','streamlabs'].map(provider=>({
    provider,status:provider==='streamlabs'?'connected':'disconnected',message:provider==='streamlabs'?'Receiving tips.':'Ready for connection details.',
    token_configured:provider==='streamlabs',credentials_persisted:false,dependencies_available:true,connected_at:null,last_event_at:null,
    accepted:0,blocked:0,duplicates:0,dropped:0,invalid:0
  }));
  await page.route(`${HEART}/api/integrations`,route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:states}));
  await page.goto(livePrefix+'/streamer/?tab=connections');
  const labs=page.locator('#connect-streamlabs'),elements=page.locator('#connect-streamelements');
  const choose=page.getByRole('navigation',{name:'Choose a streaming provider'});
  await expect(labs.getByRole('button',{name:'Disconnect',exact:true})).toBeVisible();
  await expect(labs.getByRole('button',{name:'Show Streamlabs token'})).toBeHidden();
  await expect(elements).toBeHidden();
  await choose.getByRole('link',{name:/StreamElements/}).click();
  await elements.getByLabel('Channel ID').fill('draft-channel');
  await page.getByRole('button',{name:'Refresh provider connections'}).click();
  await expect(elements.getByLabel('Channel ID')).toHaveValue('draft-channel');
  await choose.getByRole('link',{name:/Streamlabs/}).click();
  await expect(elements).toBeHidden();
  await page.goBack();
  await expect(elements.getByLabel('Channel ID')).toBeVisible();
  await expect(elements.getByLabel('Channel ID')).toHaveValue('draft-channel');
  await page.getByRole('tab',{name:'Dashboard',exact:true}).click();
  await expect(page).not.toHaveURL(/#connect-/);
});

test('provider connection waits for upstream confirmation and forgets the submitted token', async ({ page }) => {
  await mockHeart(page);
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  const initial = (provider: string) => ({ provider, status: 'disconnected', message: 'Ready for connection details.', token_configured: false, credentials_persisted: false, dependencies_available: true, connected_at: null, last_event_at: null, accepted: 0, blocked: 0, duplicates: 0, dropped: 0, invalid: 0 });
  let states = [initial('streamelements'), initial('streamlabs')];
  await page.route(`${HEART}/api/integrations**`, async route => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === 'OPTIONS') { await route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' } }); return; }
    const provider = path.includes('streamelements') ? 'streamelements' : 'streamlabs';
    if (path.endsWith('/connect')) {
      requests.push({ path, body: route.request().postDataJSON() });
      states = states.map(state => state.provider === provider ? { ...state, status: 'connecting', message: 'Waiting for the provider authentication response.', token_configured: true } : state);
    } else if (path.endsWith('/disconnect')) states = states.map(state => state.provider === provider ? initial(provider) : state);
    await route.fulfill({ contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(path === '/api/integrations' ? states : states.find(state => state.provider === provider)) });
  });
  await page.goto(livePrefix+'/connections/');
  const se = page.locator('section.panel').filter({ has: page.getByRole('heading', { name: 'StreamElements', exact: true }) });
  await se.getByLabel('Channel ID').fill('channel-fixture');
  await se.getByLabel('Connection token').fill('fixture-token-only');
  await expect(se.getByLabel('Connection token')).toHaveAttribute('type', 'password');
  await se.getByRole('button', { name: 'Connect StreamElements' }).click();
  await expect(se.locator('.tag')).toHaveText('connecting');
  await expect(se.getByLabel('Connection token')).toHaveValue('');
  expect(requests[0].body).toEqual({ token: 'fixture-token-only', channel_id: 'channel-fixture', token_type: 'jwt' });
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('fixture-token-only');
  await se.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(se.locator('.tag')).toHaveText('disconnected');
  await expect(se.getByRole('button', { name: 'Connect StreamElements' })).toBeDisabled();
});

test('audio-based timing can be switched off through the Speech models', async ({ page }) => {
  await mockHeart(page);
  let enabled = true;
  await page.route(`${HEART}/api/alignment`, async route => {
    if (route.request().method() === 'OPTIONS') { await route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS' } }); return; }
    if (route.request().method() === 'PUT') enabled = route.request().postDataJSON().enabled;
    await route.fulfill({ contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ installed: true, enabled, runtime_available: true }) });
  });
  await page.goto(livePrefix+'/models/');
  const timing = page.getByRole('checkbox', { name: 'Audio-based word timing' });
  await expect(timing).toBeChecked();
  await timing.uncheck();
  await expect(timing).not.toBeChecked();
  expect(enabled).toBe(false);
});

test('shows delivery recovery separately from an authenticated provider connection', async ({ page }) => {
  await mockHeart(page);
  let retrying = true;
  await page.route(`${HEART}/api/integrations`, async route => {
    const state = { provider: 'streamelements', status: 'connected', message: 'Receiving channel tips.', token_configured: true, credentials_persisted: false, dependencies_available: true, connected_at: null, last_event_at: null, accepted: 0, blocked: 0, duplicates: 0, dropped: 0, invalid: 0, dispatch_status: retrying ? 'retrying' : 'ready', dispatch_message: retrying ? 'Local storage needs attention. Alert delivery will retry safely.' : '', dispatch_retries: retrying ? 1 : 0 };
    await route.fulfill({ contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET, OPTIONS' }, body: JSON.stringify([state]) });
  });
  await page.goto(livePrefix+'/connections/');
  const provider = page.locator('section.panel').filter({ has: page.getByRole('heading', { name: 'StreamElements', exact: true }) });
  await expect(provider.locator('.tag')).toHaveText('connected');
  await expect(provider.getByRole('alert')).toContainText('Alert delivery will retry safely.');
  await expect(provider.getByRole('button', { name: 'Disconnect', exact: true })).toBeEnabled();
  retrying = false;
  await expect(provider.getByRole('alert')).toHaveCount(0, { timeout: 6000 });
  await expect(provider.locator('.tag')).toHaveText('connected');
});

test('keeps each provider pending independently and protects submitted credential fields', async ({ page }) => {
  await mockHeart(page);
  const release: Record<string, () => void> = {};
  const requests: string[] = [];
  const states = ['streamelements', 'streamlabs'].map(provider => ({ provider, status: 'disconnected', message: 'Ready for connection details.', token_configured: false, dependencies_available: true }));
  await page.route(`${HEART}/api/integrations`, route => route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET, OPTIONS' }, contentType: 'application/json', body: JSON.stringify(states) }));
  await page.route(`${HEART}/api/integrations/*/connect`, async route => {
    if (route.request().method() === 'OPTIONS') { await route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'POST, OPTIONS' } }); return; }
    const provider = new URL(route.request().url()).pathname.split('/')[3];
    requests.push(provider);
    await new Promise<void>(resolve => { release[provider] = resolve; });
    const state = states.find(item => item.provider === provider)!;
    Object.assign(state, { status: 'connecting', message: 'Waiting for authentication.', token_configured: true });
    await route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'application/json', body: JSON.stringify(state) });
  });
  await page.goto(livePrefix+'/connections/');
  const se = page.locator('section.panel').filter({ has: page.getByRole('heading', { name: 'StreamElements', exact: true }) });
  const sl = page.locator('section.panel').filter({ has: page.getByRole('heading', { name: 'Streamlabs', exact: true }) });
  await se.getByLabel('Channel ID').fill('fixture-channel');
  await se.getByLabel('Connection token').fill('fixture-se-token');
  await sl.getByLabel('Socket API token').fill('fixture-sl-token');
  await se.getByRole('button', { name: 'Connect StreamElements', exact: true }).click();
  await expect(se.getByLabel('Connection token')).toBeDisabled();
  await expect(se.getByLabel('Channel ID')).toBeDisabled();
  await sl.getByRole('button', { name: 'Connect Streamlabs', exact: true }).click();
  await expect.poll(() => requests.length).toBe(2);
  await expect(se.getByRole('button', { name: 'Connect StreamElements', exact: true })).toBeDisabled();
  release.streamlabs();
  await expect(sl.getByRole('button', { name: 'Disconnect', exact: true })).toBeEnabled();
  await expect(se.getByRole('button', { name: 'Connect StreamElements', exact: true })).toBeDisabled();
  release.streamelements();
  await expect(se.getByLabel('Connection token')).toHaveValue('');
  await expect(sl.getByLabel('Socket API token')).toHaveValue('');
  expect(await page.evaluate(() => JSON.stringify(sessionStorage) + JSON.stringify(localStorage))).not.toContain('fixture-se-token');
});

test('marks provider readiness as stale when status refresh fails', async ({ page }) => {
  await mockHeart(page);
  let failed = false;
  await page.route(`${HEART}/api/integrations`, async route => {
    await route.fulfill({ status: failed ? 503 : 200, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET, OPTIONS' }, contentType: 'application/json', body: JSON.stringify(failed ? { detail: 'Provider status is temporarily unavailable.' } : [{ provider: 'streamelements', status: 'connected', message: 'Receiving channel tips.', token_configured: true, dependencies_available: true }]) });
  });
  await page.goto(livePrefix+'/connections/');
  const provider = page.locator('section.panel').filter({ has: page.getByRole('heading', { name: 'StreamElements', exact: true }) });
  await expect(provider.locator('.tag')).toHaveText('connected');
  failed = true;
  await page.getByRole('button', { name: 'Refresh provider connections', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Provider status is temporarily unavailable.' })).toBeVisible();
  await expect(page.getByLabel('Provider readiness').getByText('Ready', { exact: true })).toHaveCount(0);
  await expect(provider.locator('.tag')).toHaveText('connected · last known');
  await expect(provider.getByRole('button', { name: 'Disconnect', exact: true })).toBeEnabled();
});

test('credential text cannot be lost when the visible form finishes becoming interactive', async ({ page }) => {
  await mockHeart(page);
  let release!:()=>void;
  const scripts=new Promise<void>(resolve=>{release=resolve;});
  await page.route('**/_next/**',async route=>{
    if(new URL(route.request().url()).pathname.endsWith('.js'))await scripts;
    await route.continue();
  });
  await page.goto(livePrefix+'/connections/',{waitUntil:'commit'});
  const se=page.locator('section.panel').filter({has:page.getByRole('heading',{name:'StreamElements',exact:true})});
  const channel=se.getByLabel('Channel ID');
  await expect(channel).toBeVisible();
  const editableBeforeSetup=await channel.isEnabled();
  try{if(editableBeforeSetup)await channel.fill('early-channel-fixture');}
  finally{release();}
  await expect(page.locator('.topbar .local-pill')).toHaveText('Connected');
  if(!editableBeforeSetup)await channel.fill('early-channel-fixture');
  await se.getByLabel('Connection token').fill('se-fixture-token');
  await page.getByLabel('Socket API token').fill('sl-fixture-token');
  await page.getByRole('button',{name:'Refresh provider connections',exact:true}).click();
  await expect(channel).toHaveValue('early-channel-fixture');
  await expect(se.getByLabel('Connection token')).toHaveValue('se-fixture-token');
  await expect(se.getByRole('button',{name:'Connect StreamElements',exact:true})).toBeEnabled();
});

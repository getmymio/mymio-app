import {expect,test} from '@playwright/test';
import {mockHeart} from './heart-fixture';
import {mockLiveExtras} from './live-extras-fixture';

const app=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const providers={
  twitch:{status:'ready',message:'Twitch chat is available.'},
  kick:{status:'unavailable',message:'Connect StreamElements to receive Kick chat.'},
  youtube:{status:'waiting',message:'Start your YouTube broadcast to receive its live chat.'},
};

test('Streamer builds and copies a separate chat source with selected platforms and a sample preview',async({page,context})=>{
  await mockHeart(page,{interfaceMode:'simple'});
  await mockLiveExtras(page);
  await context.grantPermissions(['clipboard-read','clipboard-write']);
  let setups=0;
  await page.route('**/api/streamer/chat-overlay',async route=>{
    setups++;
    expect(route.request().headers()['x-mymio-launchpad']).toBe('1');
    await route.fulfill({json:{key:'local-chat-test-key',providers}});
  });
  await page.goto(app+'/streamer/?tab=overlay');
  const launch=page.getByRole('button',{name:'Set up chat overlay'});
  await expect(launch).toBeVisible();
  expect(setups).toBe(0);
  await launch.click();
  const setup=page.getByRole('dialog',{name:'Set up chat overlay'});
  const urlInput=setup.getByRole('textbox',{name:'Chat Browser Source URL'});
  await expect(setup.getByText('Connect StreamElements to receive Kick chat.')).toBeVisible();
  await expect(urlInput).toHaveValue(/key=local-chat-test-key/);
  const preview=setup.locator('iframe[title="Chat overlay sample preview"]');
  await expect(preview).toHaveAttribute('src',/preview=1/);
  expect(await preview.getAttribute('src')).not.toContain('key=');
  const sampleChat=preview.contentFrame().getByRole('log',{name:'Combined live chat'});
  await expect(sampleChat.getByRole('listitem')).toHaveCount(3);
  await setup.getByRole('checkbox',{name:'Kick'}).uncheck();
  await setup.getByText('Appearance',{exact:true}).click();
  await setup.getByLabel('Message style').selectOption('plain');
  await setup.getByLabel('Text size').selectOption('26');
  await setup.getByLabel('Maximum messages').selectOption('8');
  const source=new URL(await urlInput.inputValue());
  expect(source.pathname).toBe(app+'/chat-overlay/');
  expect(Object.fromEntries(source.searchParams)).toEqual({platforms:'twitch,youtube',limit:'8',font:'26',style:'plain',key:'local-chat-test-key'});
  await setup.getByRole('button',{name:'Copy chat URL'}).click();
  await expect(setup.getByRole('button',{name:'URL copied'})).toBeVisible();
  expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe(source.toString());
  await setup.getByRole('button',{name:'Use Twitch only'}).click();
  await expect(setup.getByRole('checkbox',{name:'YouTube'})).not.toBeChecked();
  expect(new URL(await urlInput.inputValue()).searchParams.get('platforms')).toBe('twitch');
  await setup.getByRole('checkbox',{name:'Twitch'}).uncheck();
  await expect(setup.getByRole('button',{name:'Copy chat URL'})).toBeDisabled();
  await expect(setup.getByText('Choose a channel to preview.')).toBeVisible();
  await setup.getByRole('checkbox',{name:'Twitch'}).check();
  await setup.getByRole('button',{name:'Close chat overlay setup'}).click();
  await expect(launch).toBeFocused();
  await page.reload();
  await launch.click();
  await expect(setup.getByRole('checkbox',{name:'Twitch'})).toBeChecked();
  await expect(setup.getByRole('checkbox',{name:'Kick'})).not.toBeChecked();
  await expect(setup.getByRole('checkbox',{name:'YouTube'})).not.toBeChecked();
});

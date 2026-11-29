import {expect,test} from '@playwright/test';
import {HEART,liveSettings,mockHeart} from './heart-fixture';
import {defaultAppearance} from '../src/lib/streamer-defaults';

const editor=(process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/streamer/?tab=overlay';

test('a phone shows the unsaved overlay, publication action and source guidance without covering the editor',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  await page.setViewportSize({width:320,height:700});
  await page.goto(editor);
  const footer=page.getByRole('complementary',{name:'Save shared alert settings'});
  const source=page.getByRole('region',{name:'OBS browser source'});
  const url=source.getByRole('textbox',{name:'Browser source URL'});
  await expect(url).toHaveValue(/overlay/);
  const originalUrl=await url.inputValue();
  await page.getByRole('button',{name:/Preview Shiba Mail preset/}).click();
  await page.getByRole('dialog').getByRole('button',{name:/Use this design/}).click();
  await expect(footer.getByRole('status')).toHaveText('Unsaved overlay design');
  expect((await footer.boundingBox())!.height).toBeLessThanOrEqual(95);
  const discard=footer.getByRole('button',{name:'Discard draft'}),save=footer.getByRole('button',{name:'Save changes'});
  const discardBox=(await discard.boundingBox())!,saveBox=(await save.boundingBox())!;
  expect(discardBox.y).toBe(saveBox.y);
  expect(Math.min(discardBox.height,saveBox.height)).toBeGreaterThanOrEqual(44);
  const copy=source.getByRole('button',{name:'Copy browser source URL'});
  await expect(copy).toBeEnabled();
  await expect(copy).toHaveAccessibleDescription(/OBS uses saved designs.*same URL/);
  await expect(url).toHaveValue(originalUrl);
  expect(heart.requests.filter(item=>item.path==='/api/live/appearance')).toHaveLength(0);
  await save.click();
  await expect(footer).toBeHidden();
  await expect(source.getByRole('note').filter({hasText:'same URL'})).toHaveCount(0);
  await expect(url).toHaveValue(originalUrl);
});

test('the overlay save footer distinguishes other pending changes and a change to a named design',async({page})=>{
  const heart=await mockHeart(page);
  await page.route(HEART+'/api/live/settings',route=>route.request().method()==='GET'
    ?route.fulfill({json:{...liveSettings,appearances:[{id:'existing',name:'Community style',appearance:defaultAppearance}]}}):route.fallback());
  await page.goto(editor);
  await page.getByRole('tab',{name:'Moderation',exact:true}).click();
  await page.getByLabel('Banned words or phrases',{exact:true}).fill('example');
  await page.getByRole('tab',{name:'Overlay & OBS',exact:true}).click();
  const footer=page.getByRole('complementary',{name:'Save shared alert settings'});
  await expect(footer.getByRole('status')).toHaveText('Unsaved alert settings');
  await page.getByLabel('Edit overlay style').selectOption('existing');
  await page.getByRole('button',{name:/Preview Shiba Mail preset/}).click();
  await page.getByRole('dialog').getByRole('button',{name:/Use this design/}).click();
  await expect(footer.getByRole('status')).toHaveText('Unsaved design and alert settings');
  await footer.getByRole('button',{name:'Save changes'}).click();
  await expect(footer).toBeHidden();
  expect(heart.requests.find(item=>item.path==='/api/live/settings')?.body)
    .toMatchObject({banned_words:['example'],appearances:[{id:'existing',appearance:{avatar:'shiba'}}]});
  expect(heart.requests.filter(item=>item.path==='/api/live/appearance')).toHaveLength(0);
});

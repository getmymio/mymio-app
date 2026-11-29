import {test,expect,type Page} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';
import {mockLiveExtras} from './live-extras-fixture';

const mode=(page:Page,name:'Simple'|'Advanced')=>page.getByRole('group',{name:'Interface view',exact:true}).getByRole('button',{name,exact:true});
const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};

for(const width of[1440,390])test(`overlay keeps its advanced draft while Simple shows everyday controls at ${width}px`,async({page},testInfo)=>{
  const heart=await mockHeart(page);
  await page.setViewportSize({width,height:982});await page.goto('/streamer/?tab=overlay');
  await mode(page,'Advanced').click();
  const gallery=page.getByRole('dialog',{name:'Choose an avatar'});
  await expect(gallery).toBeHidden();
  const embed=page.locator('textarea[aria-label="Overlay HTML CSS and JavaScript"]');
  await expect(embed).toBeHidden();await expect(embed).toHaveValue('');
  await page.getByText('Size and position', {exact:true}).click();
  const size=page.getByRole('spinbutton',{name:'Width (px)',exact:true});
  await size.fill('980');await size.blur();
  await mode(page,'Simple').click();
  await expect(page.getByRole('button',{name:'Voice bar',exact:true})).toBeVisible();
  await expect(page.getByRole('spinbutton',{name:'Text size',exact:true})).toBeVisible();
  const browse=page.getByRole('button',{name:'Choose overlay avatar',exact:true});
  await expect(browse.locator('.reactive-avatar')).toBeVisible();
  await browse.click();await expect(gallery.locator('.overlay-avatar-card')).toHaveCount(17);
  const galleryFits=await gallery.evaluate(element=>element.scrollWidth<=element.clientWidth+1);
  expect(galleryFits).toBe(true);
  expect(await gallery.locator('.overlay-avatar-card .reactive-avatar').evaluateAll(portraits=>portraits.every(node=>node.getBoundingClientRect().width>=48))).toBe(true);
  await gallery.screenshot({path:testInfo.outputPath(`avatar-gallery-${width}.png`)});
  await gallery.getByRole('button',{name:'Close avatar gallery'}).click();
  await expect(page.getByRole('textbox',{name:'Browser source URL',exact:true})).toBeVisible();
  await expect(size).toBeHidden();
  await expect(page.getByRole('textbox',{name:'Overlay HTML CSS and JavaScript',exact:true})).toBeHidden();
  await mode(page,'Advanced').click();await expect(size).toHaveValue('980');
  await browse.click();await expect(gallery).toBeVisible();
  await gallery.getByRole('button',{name:'Close avatar gallery'}).click();
  await page.getByText('HTML file and embed code', {exact:true}).click();
  await expect(page.getByRole('textbox',{name:'Overlay HTML CSS and JavaScript',exact:true})).toBeVisible();
  await expect(embed).toHaveValue(/<!doctype html>/i);
  expect(heart.requests).toEqual([]);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});

test('Simple message filters keep word editing and preserve hidden symbol and regex drafts',async({page})=>{
  const heart=await mockHeart(page);
  await page.route(`${HEART}/api/moderation/preview`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify({text:route.request().postDataJSON().text,changed:false,blocked:false,message:null})});
  });
  await page.goto('/streamer/?tab=moderation');await mode(page,'Advanced').click();
  await page.getByRole('combobox',{name:'Special character policy',exact:true}).selectOption('block_list');
  await page.getByRole('textbox',{name:'Characters to block',exact:true}).fill('<>');
  await page.getByText('Advanced pattern rules',{exact:false}).click();
  const patterns=page.getByLabel(/Blocked patterns/);await patterns.fill('^unsafe');
  await mode(page,'Simple').click();
  await expect(page.getByRole('textbox',{name:'Banned words or phrases',exact:true})).toBeVisible();
  await expect(page.getByRole('textbox',{name:'Message to check',exact:true})).toBeVisible();
  await expect(patterns).toBeHidden();
  await expect(page.getByRole('combobox',{name:'Special character policy',exact:true})).toBeHidden();
  await mode(page,'Advanced').click();await expect(patterns).toHaveValue('^unsafe');
  await expect(page.getByRole('textbox',{name:'Characters to block',exact:true})).toHaveValue('<>');
  expect(heart.requests).toEqual([]);
});

test('Simple queue supports review and approval while saving preserved advanced timing',async({page})=>{
  const heart=await mockLiveExtras(page);
  await page.goto('/streamer/?tab=queue');await mode(page,'Advanced').click();
  const openSettings=page.getByRole('button',{name:/^Queue settings/});
  const closeSettings=page.getByRole('button',{name:'Close queue settings'});
  await openSettings.click();
  const duration=page.getByRole('spinbutton',{name:'Visible duration (seconds)',exact:true});
  await duration.fill('12.5');await closeSettings.click();await mode(page,'Simple').click();
  await page.getByRole('article',{name:'Alert from First viewer',exact:true}).getByRole('button',{name:'Approve alert',exact:true}).click();
  await openSettings.click();
  await expect(duration).toBeHidden();
  await expect(page.getByRole('combobox',{name:'Review mode',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Save queue settings',exact:true}).click();
  await expect.poll(()=>heart.settings.display_seconds).toBe(12.5);
  await expect.poll(()=>heart.items[0].status).toBe('queued');
  await closeSettings.click();await mode(page,'Advanced').click();await openSettings.click();await expect(duration).toHaveValue('12.5');
});

test('Simple AI companion offers guided model selection and keeps a private test draft across modes',async({page})=>{
  await mockLiveExtras(page);await page.goto('/streamer/?tab=chat');
  await mode(page,'Simple').click();
  await expect(page.getByRole('switch',{name:'AI companion',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Choose model',exact:true}).click();
  await expect(page.getByRole('region',{name:'Guided reply model selection'})).toBeVisible();
  await page.getByRole('button',{name:'Close model selection'}).click();
  const openTest=page.getByRole('button',{name:'Test persona',exact:true});
  const closeTest=page.getByRole('button',{name:'Close persona test'});
  await openTest.click();
  const message=page.getByRole('textbox',{name:'Message for AI persona',exact:true});
  await message.fill('Keep this private question in my draft.');
  await closeTest.click();await mode(page,'Advanced').click();
  await expect(page.getByRole('button',{name:'Choose model',exact:true})).toBeVisible();
  await openTest.click();
  await expect(message).toHaveValue('Keep this private question in my draft.');
  await closeTest.click();await mode(page,'Simple').click();await openTest.click();await expect(message).toHaveValue('Keep this private question in my draft.');
});

test('saving a Simple default voice preserves advanced routing rules in the same draft',async({page})=>{
  const heart=await mockHeart(page);
  heart.profiles.push({id:'voice-ready',name:'Everyday narrator',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1});
  await page.goto('/streamer/?tab=voices');await mode(page,'Advanced').click();
  await page.getByRole('button',{name:'Add rule',exact:true}).click();
  const rule=page.getByRole('group',{name:'Voice rule 1',exact:true});
  await rule.getByLabel('Minimum amount',{exact:true}).fill('25');
  await rule.getByLabel('Command',{exact:true}).fill('!special');
  await mode(page,'Simple').click();
  await expect(rule).toBeHidden();
  await page.getByRole('combobox',{name:'Default voice',exact:true}).selectOption('voice-ready');
  await page.getByRole('button',{name:'Save changes',exact:true}).click();
  await expect.poll(()=>heart.requests.find(item=>item.path==='/api/live/settings')?.body).toMatchObject({default_profile_id:'voice-ready',rules:[{min_amount:25,command:'!special',profile_id:null}]});
  await mode(page,'Advanced').click();
  await expect(rule.getByLabel('Minimum amount',{exact:true})).toHaveValue('25');
  await expect(rule.getByLabel('Command',{exact:true})).toHaveValue('!special');
});

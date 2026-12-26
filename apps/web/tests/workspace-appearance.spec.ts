import {test, expect} from '@playwright/test';
import {mockHeart} from './heart-fixture';

const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '';
const picker = 'Change color scheme';

test('appearance can be changed from the header or Settings and follows other open tabs',async({page,context})=>{
  await mockHeart(page,{interfaceMode:'simple'});
  await page.goto(prefix+'/voices/');
  const trigger = page.getByRole('button',{name:picker});
  await trigger.click();
  const options = page.getByRole('group',{name:'Color scheme'});
  await expect(options.getByRole('button',{pressed:true})).toContainText('Audio console');
  await options.getByRole('button',{name:/Warm studio/}).click();
  await expect(trigger).toBeFocused();
  await expect(page.locator('html')).toHaveAttribute('data-yap-theme','warm');
  const other = await context.newPage();
  await mockHeart(other);
  await other.goto(prefix+'/settings/#appearance');
  const choice = other.getByRole('group',{name:'Color scheme'}).getByRole('button',{pressed:true});
  await expect(choice).toContainText('Warm studio');
  await other.getByRole('button',{name:/Light desk/}).click();
  await expect(page.locator('.workspace')).toHaveCSS('color-scheme','light');
  await page.reload();
  await expect(page.locator('.workspace')).toHaveCSS('color-scheme','light');
  await trigger.click();
  await options.getByRole('button',{name:/Audio console/}).click();
  await expect(choice).toContainText('Audio console');
});

test('keyboard search handles missing results, returns focus, and opens a settings section',async({page})=>{
  await mockHeart(page);
  await page.goto(prefix+'/sandbox/');
  const trigger = page.getByRole('button',{name:'Find tools and voices'});
  await trigger.focus();
  await page.keyboard.press('Control+k');
  const search = page.getByRole('searchbox',{name:'Search tools, add-ons and saved voices'});
  await expect(search).toBeFocused();
  await search.fill('noresultxyz');
  await expect(page.getByText(/No matches/)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await trigger.click();
  await search.fill('theme');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading',{name:'Appearance'})).toBeVisible();
  await expect(search).toHaveCount(0);
});

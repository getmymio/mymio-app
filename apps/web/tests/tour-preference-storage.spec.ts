import {expect,test} from '@playwright/test';
import {AUTO_GUIDES_KEY} from '../src/lib/tours/preferences';
import {mockHeart} from './heart-fixture';

const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
for(const blockSession of [false,true]){
  const duration=blockSession?'page':'tab';
  test(`a full browser store keeps the guide setting for this ${duration} and explains the limit`,async({page})=>{
    await mockHeart(page,{automaticGuides:true});
    await page.addInitScript(({key,blockSession})=>{
      if(localStorage.getItem(key)===null)localStorage.setItem(key,'off');
      const nativeSet=Storage.prototype.setItem;
      Storage.prototype.setItem=function(name,value){
        if(this===localStorage&&name===key||blockSession&&this===sessionStorage&&name.endsWith(key)){
          throw new DOMException('Storage quota exceeded','QuotaExceededError');
        }
        return nativeSet.call(this,name,value);
      };
    },{key:AUTO_GUIDES_KEY,blockSession});
    await page.goto(prefix+'/settings/#screen-guides');
    const preference=page.locator('#screen-guides').getByRole('switch',{name:'Show screen guides automatically'});
    await expect(preference).not.toBeChecked();
    // A deliberate replay also lets us return to this settings page after reload.
    await page.getByRole('button',{name:'Show me how',exact:true}).click();
    const guide=page.locator('dialog[aria-labelledby="screen-walkthrough-title"]');
    await guide.getByRole('button',{name:'Close walkthrough'}).click();
    await preference.focus();
    await preference.press('Space');
    await expect(preference).toBeChecked();
    await expect(page.locator('#screen-guides').getByRole('status')).toHaveText(blockSession
      ?'Your browser can keep this choice until you reload this page.'
      :'Your browser can keep this choice until you close this tab.');
    await page.getByRole('button',{name:'Show me how',exact:true}).click();
    await expect(guide.getByRole('switch',{name:'Show screen guides automatically'})).toBeChecked();
    await page.reload();
    await expect(preference).toBeChecked({checked:!blockSession});
    expect(await page.evaluate(key=>localStorage.getItem(key),AUTO_GUIDES_KEY)).toBe('off');
  });
}

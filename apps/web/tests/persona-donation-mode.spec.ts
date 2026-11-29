import {expect,test} from '@playwright/test';
import {HEART} from './heart-fixture';
import {mockLanguageChat} from './live-language-fixture';
import {mockSpeechSandbox} from './speech-sandbox-fixture';
import type {PersonaDonationSettings} from '../src/lib/live-chat';

const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';

test('companion donation settings save the mode and Answerer fallback independently',async({page})=>{
  const fixture=await mockLanguageChat(page);
  const saved: PersonaDonationSettings = {};
  const requests:unknown[]=[];
  await page.route(HEART+'/api/chat/settings/donation-mode',async route=>{
    const request=route.request();
    const headers={'access-control-allow-origin':'*','access-control-allow-methods':'PUT','access-control-allow-headers':'Content-Type'};
    if(request.method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    const body=request.postDataJSON();
    requests.push(body);Object.assign(saved,body);
    await route.fulfill({headers,json:{...fixture.chatSettings,...saved}});
  });
  await page.goto(prefix+'/streamer/?tab=chat');
  const setup=page.getByRole('region',{name:'Chat companion setup'});
  const open=setup.getByRole('button',{name:'Set donation mode'});
  const panel=page.getByRole('dialog',{name:'Persona for donations'});
  await expect(setup).toContainText('Existing action tags');
  await open.click();
  await panel.getByRole('combobox',{name:'Donation mode'}).selectOption('impersonator');
  await expect(panel.getByRole('combobox',{name:'Other donations'})).toHaveCount(0);
  expect(requests).toEqual([]);
  await panel.getByRole('combobox',{name:'Donation mode'}).selectOption('answerer');
  await expect(panel).toContainText('enabled Question tag');
  await panel.getByRole('combobox',{name:'Other donations'}).selectOption('commentator');
  await panel.getByRole('button',{name:'Save donation mode'}).click();
  await expect(setup).toContainText('Answerer · Other donations: Commentator');
  await expect(open).toBeFocused();
  expect(requests).toEqual([{donation_mode:'answerer',donation_fallback:'commentator'}]);
  await open.click();
  await expect(panel.getByRole('combobox',{name:'Donation mode'})).toHaveValue('answerer');
  await expect(panel.getByRole('combobox',{name:'Other donations'})).toHaveValue('commentator');
});

test('the donation sandbox borrows the Live mode and keeps private overrides out of Live',async({page})=>{
  const fixture=await mockSpeechSandbox(page);
  Object.assign(fixture.config.defaults.chat,{enabled:true,donation_mode:'answerer',donation_fallback:'read'});
  await page.goto(prefix+'/sandbox/?tab=persona');
  await page.getByRole('button',{name:'Test persona on a donation'}).click();
  const panel=page.getByRole('dialog',{name:'Private test options'});
  await expect(panel.getByRole('checkbox',{name:'Use a persona in this donation test'})).toBeChecked();
  await expect(panel.getByRole('combobox',{name:'Donation mode'})).toHaveValue('answerer');
  await panel.getByRole('combobox',{name:'Other donations'}).selectOption('commentator');
  await panel.getByRole('button',{name:'Done',exact:true}).click();
  await page.getByRole('textbox',{name:'Sandbox message'}).fill('Great stream today.');
  fixture.control.receipt={donation_route:'commentator',display_text:'Great stream today.',
    spoken_text:'Great stream today. Now that is a compliment.',
    reply:{text:'Now that is a compliment.',model_id:'sandbox-small'}};
  await page.getByRole('button',{name:'Test donation',exact:true}).click();
  const result=page.getByRole('region',{name:'Sandbox test results'});
  await expect(result).toContainText('Donation handling · Commentator');
  await expect(result).toContainText('Persona alert · Now that is a compliment.');
  expect(fixture.requests[0]?.body).toMatchObject({kind:'donation',chat:{enabled:true,settings:{donation_mode:'answerer',donation_fallback:'commentator'}}});
  expect(fixture.liveRequests).toEqual([]);
  await page.getByRole('button',{name:'Test persona behavior'}).click();
  await panel.getByRole('button',{name:'Use saved donation mode'}).click();
  await expect(panel.getByRole('combobox',{name:'Other donations'})).toHaveValue('read');
  await panel.getByRole('combobox',{name:'Donation mode'}).selectOption('commentator');
  await panel.getByRole('button',{name:'Done',exact:true}).click();
  fixture.control.receipt={donation_route:'commentator',display_text:'Great stream today.',
    spoken_text:'Great stream today.',reply:null};
  await page.getByRole('button',{name:'Test donation',exact:true}).click();
  await expect(result).toContainText('Commentator · Standard reading used');
  await expect(result.getByText(/Persona alert/)).toHaveCount(0);
  expect(fixture.liveRequests).toEqual([]);
});

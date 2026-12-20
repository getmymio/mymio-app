import {test,expect} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,OPTIONS'};
const profile={id:'voice-live',name:'Everyday streamer',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1};

test('links the currently chosen Live voice to a private style preview without saving or broadcasting',async({page})=>{
  const heart=await mockHeart(page);heart.profiles.push(profile);
  await page.goto('/streamer/?tab=voices');
  const panel=page.getByRole('region',{name:'Speaking styles for Live',exact:true});
  await expect(panel).toContainText('Choose a default voice');
  await page.getByRole('combobox',{name:'Default voice',exact:true}).selectOption(profile.id);
  await expect(panel).toContainText('Everyday streamer');
  await expect(panel).toContainText('1 recorded style with a transcript');
  await expect(panel.getByRole('link',{name:'Try styles privately',exact:true})).toHaveAttribute('href','/settings/?voice=voice-live#expression-private-preview');
  await panel.getByRole('link',{name:'Try styles privately',exact:true}).click();
  await expect(page.getByRole('combobox',{name:'Delivery preview voice',exact:true})).toHaveValue(profile.id);
  expect(heart.requests).toEqual([]);
});

test('a late Live style response cannot claim readiness after Heart disconnects',async({page})=>{
  const heart=await mockHeart(page);heart.profiles.push(profile);
  let release!:()=>void,entered!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
  await page.route(url=>url.origin===HEART&&url.pathname==='/api/speech-expression/status'&&url.searchParams.get('profile_id')===profile.id,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
    entered();await gate;
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify({enabled:true,available:true,message:null})}).catch(()=>{});
  });
  let online=true;
  await page.route(`${HEART}/api/health`,async route=>{
    if(!online){await route.abort('connectionrefused');return;}
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify({status:'ok',engine_available:true,device:'cpu',training_available:false})});
  });
  await page.goto('/streamer/?tab=voices');
  await page.getByRole('combobox',{name:'Default voice',exact:true}).selectOption(profile.id);
  await started;online=false;
  await page.getByRole('button',{name:'Refresh connection',exact:true}).click();
  await expect(page.locator('.local-pill')).toContainText('Heart offline');
  release();
  const panel=page.getByRole('region',{name:'Speaking styles for Live',exact:true});
  await expect(panel).not.toContainText('Automatic suggestions are on');
  await expect(panel.getByRole('button',{name:'Refresh Live speaking styles',exact:true})).toBeDisabled();
  expect(heart.requests).toEqual([]);
});

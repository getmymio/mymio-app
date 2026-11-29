import {expect,test,type Page} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';

const token='a'.repeat(48);
const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type, Authorization','Access-Control-Allow-Methods':'GET, POST, PUT, OPTIONS'};
async function observeReceipts(page:Page) {
  const observed:{state:string;muted:boolean;sequence:number}[]=[];
  await page.route(HEART+'/api/live/playback/receipts',async route=>{
    if(route.request().method()==='POST'){
      expect(route.request().headers().authorization).toBe('Bearer '+token);
      expect(Object.keys(route.request().postDataJSON()).sort()).toEqual(['alert_id','delivery','instance','muted','sequence','state']);
      observed.push(route.request().postDataJSON());
    }
    await route.fulfill({status:204,headers});
  });
  return observed;
}

test('only the paired source reports actual speech, mute and recovery, and reconnect does not replay an attempt',async({page})=>{
  const heart=await mockHeart(page),receipts=await observeReceipts(page);
  await page.addInitScript(()=>{
    Object.assign(window,{obsstudio:{pluginVersion:'fixture'}});
    const native=HTMLMediaElement.prototype.play;
    let blocked=true;
    HTMLMediaElement.prototype.play=function(){
      if(blocked){blocked=false;return Promise.reject(new DOMException('Browser permission','NotAllowedError'));}
      this.muted=true;
      return native.call(this);
    };
  });
  await page.goto('/overlay/#playback='+token);
  const overlay=page.locator('.obs-overlay');
  await expect(overlay).toHaveAttribute('data-connected','true');
  await overlay.click();
  const donation={id:'receipt-test',user:'Ada',amount:2,text:'Hello',profile_id:'voice',created_at:'2026-11-21T12:00:00Z',delivered_at:'2026-11-21T12:00:02Z'};
  const emit=()=>{
    const socket=heart.sockets.at(-1)!;
    socket.send(JSON.stringify({type:'donation',donation}));
    socket.send(JSON.stringify({type:'donation_audio',id:donation.id,audio_url:'/api/audio/speech-test.wav',playback_confirmation:true}));
  };
  emit();
  await expect.poll(()=>receipts.map(x=>x.state)).toEqual(['blocked']);
  await page.getByRole('button',{name:'Enable overlay audio'}).click();
  await expect.poll(()=>receipts.map(x=>[x.state,x.muted])).toEqual([['blocked',false],['playing',true],['ended',true]]);
  expect(receipts.map(x=>x.sequence)).toEqual([1,2,3]);
  await heart.sockets.at(-1)!.close();
  await expect(overlay).toHaveAttribute('data-connected','false');
  await expect(overlay).toHaveAttribute('data-connected','true');
  emit();
  // A later distinct alert serves as an observable barrier for the duplicate pair.
  heart.sockets.at(-1)!.send(JSON.stringify({type:'donation',donation:{...donation,id:'next',user:'Next'}}));
  await expect(page.locator('.overlay-donor')).toContainText('Next');
  expect(receipts).toHaveLength(3);
});

test('opening a paired URL in a regular browser cannot report OBS playback',async({page})=>{
  const heart=await mockHeart(page),receipts=await observeReceipts(page);
  await page.goto('/overlay/#playback='+token);
  const overlay=page.locator('.obs-overlay');
  await expect(overlay).toHaveAttribute('data-connected','true');
  await overlay.click();
  const donation={id:'private-preview',user:'Private listener',amount:2,text:'Hello',created_at:new Date().toISOString(),delivered_at:new Date().toISOString(),profile_id:'voice'};
  heart.sockets.at(-1)!.send(JSON.stringify({type:'donation',donation}));
  heart.sockets.at(-1)!.send(JSON.stringify({type:'donation_audio',id:donation.id,audio_url:'/api/audio/speech-test.wav',playback_confirmation:true}));
  await expect(page.locator('.overlay-stage')).toHaveClass(/is-speaking/);
  await expect(page.locator('.overlay-stage')).not.toHaveClass(/is-speaking/);
  expect(receipts).toEqual([]);
});

test('a new streamer can pair one direct source in Simple view and open playback activity',async({page})=>{
  await mockHeart(page);
  await page.addInitScript(()=>localStorage.setItem('mymio-interface-mode','simple'));
  let enabled=false;
  await page.route(HEART+'/api/live/playback/source',async route=>{
    if(route.request().method()==='PUT')enabled=route.request().postDataJSON().enabled;
    if(route.request().method()==='OPTIONS')return route.fulfill({headers,status:204});
    return route.fulfill({headers,json:{enabled,source_token:enabled?token:null}});
  });
  await page.goto('/streamer/?tab=overlay');
  await page.getByRole('tab',{name:'Overlay & OBS',exact:true}).click();
  const card=page.getByRole('region',{name:'OBS browser source',exact:true});
  const toggle=card.getByRole('checkbox',{name:'Confirm voice playback from OBS'});
  await expect(toggle).not.toBeChecked();
  await expect(card.getByRole('button',{name:'Copy browser source URL'})).toBeVisible();
  await toggle.check();
  await expect(card.getByLabel('Browser source URL',{exact:true})).toHaveValue(new RegExp('#playback='+token+'$'));
  await page.getByText('Open the live browser source', {exact:true}).click();
  await expect(card.getByRole('link',{name:'Speech Sandbox',exact:true})).toHaveAttribute('href',/\/sandbox\/\?tab=donation$/);
  await expect(card.getByRole('link',{name:'Open source',exact:true})).not.toHaveAttribute('href',/playback/);
  await card.getByRole('link',{name:'Recent queue activity'}).click();
  await expect(page.getByLabel('Queue view')).toHaveValue('all');
});

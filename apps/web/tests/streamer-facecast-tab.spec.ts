import {expect,test} from '@playwright/test';
import {bundledAddons,HEART,mockHeart} from './heart-fixture';

const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX;
test.skip(!livePrefix,'The standalone Facecast camera is packaged with Mymio Live.');

for(const interfaceMode of ['simple','advanced'] as const){
  test(`Streamer keeps Facecast in a dedicated tab in ${interfaceMode} view`,async({page})=>{
    await mockHeart(page,{interfaceMode});
    const streamer=`${livePrefix}/streamer/`;
    const source=`${livePrefix}/facecast/index.html`;
    const facecastRequests:string[]=[];
    page.on('request',request=>{
      if(new URL(request.url()).pathname===source)facecastRequests.push(request.url());
    });
    await page.goto(`${streamer}?tab=overlay`);

    const tabs=page.getByRole('tablist',{name:'Streamer sections',exact:true});
    const overlay=tabs.getByRole('tab',{name:'Overlay & OBS',exact:true});
    const facecast=tabs.getByRole('tab',{name:'Facecast',exact:true});
    const overlayPanel=page.getByRole('tabpanel',{name:'Overlay & OBS',exact:true});
    await expect(overlay).toHaveAttribute('aria-selected','true');
    await expect(overlayPanel).toBeVisible();
    await expect(overlayPanel.locator('a[href*="/facecast/"]')).toHaveCount(0);

    await facecast.click();
    await expect(page).toHaveURL(`${streamer}?tab=facecast`);
    await expect(facecast).toHaveAttribute('aria-selected','true');
    const panel=page.getByRole('tabpanel',{name:'Facecast',exact:true});
    const avatar=panel.getByRole('region',{name:'Avatar studio',exact:true});
    const effects=panel.getByRole('region',{name:'Camera effects',exact:true});
    const openAvatar=avatar.getByRole('link',{name:'Open avatar studio',exact:true});
    const avatarOutput=avatar.getByRole('link',{name:'Avatar OBS output',exact:true});
    const openEffects=effects.getByRole('link',{name:'Open camera effects',exact:true});
    const effectsOutput=effects.getByRole('link',{name:'Effects OBS output',exact:true});
    await expect(openAvatar).toHaveAttribute('href',source);
    await expect(openAvatar).toHaveAttribute('target','_blank');
    await expect(avatarOutput).toHaveAttribute('href',source+'?tab=output');
    await expect(openEffects).toHaveAttribute('href',source+'?workspace=effects');
    await expect(openEffects).toHaveAttribute('target','_blank');
    await expect(effectsOutput).toHaveAttribute('href',source+'?workspace=effects&tab=effects-output');
    const v2=panel.getByRole('region',{name:'Facecast V2',exact:true});
    await expect(v2.getByRole('link',{name:'Open V2 avatar studio'})).toHaveAttribute('href',`${livePrefix}/facecast-v2/index.html?tab=avatar`);
    await expect(v2.getByRole('link',{name:'Open V2 camera effects'})).toHaveAttribute('href',`${livePrefix}/facecast-v2/index.html?workspace=effects`);
    await expect(panel.getByText('Facecast game and scoreboard',{exact:true})).toHaveCount(1);
    await expect(panel.getByRole('textbox',{name:'Facecast output URL'})).toHaveCount(0);
    await expect(panel.getByRole('button',{name:'Copy OBS URL'})).toHaveCount(0);
    await expect(panel.locator('iframe')).toHaveCount(0);

    await page.goBack();
    await expect(overlay).toHaveAttribute('aria-selected','true');
    await expect(overlayPanel.locator('a[href*="/facecast/"]')).toHaveCount(0);
    await page.goto(`${streamer}?tab=facecast`);
    await expect(facecast).toHaveAttribute('aria-selected','true');
    await expect(openAvatar).toBeVisible();
    await expect(openEffects).toBeVisible();
    expect(facecastRequests).toEqual([]);

    const [avatarSource]=await Promise.all([page.waitForEvent('popup'),avatarOutput.click()]);
    await expect(avatarSource.getByRole('tab',{name:'Output',exact:true})).toHaveAttribute('aria-selected','true');
    await avatarSource.close();

    const [effectsSource]=await Promise.all([page.waitForEvent('popup'),effectsOutput.click()]);
    await expect(effectsSource.getByRole('tab',{name:'OBS output',exact:true})).toHaveAttribute('aria-selected','true');
    await expect(effectsSource.getByRole('textbox',{name:'Transparent effects Browser Source URL',exact:true})).toBeVisible();
    await effectsSource.close();
  });
}

test('an unavailable Facecast tool opens its add-on card while an installed version stays usable',async({page})=>{
  await mockHeart(page,{interfaceMode:'simple'});
  const extensions=bundledAddons.map(addon=>addon.id==='facecast-v2'
    ? {...addon,status:'available',open_available:false} : addon);
  await page.route(`${HEART}/api/extensions`,route=>route.fulfill({
    headers:{'Access-Control-Allow-Origin':'*'},json:{extensions},
  }));
  await page.goto(`${livePrefix}/streamer/?tab=facecast`);
  const panel=page.getByRole('tabpanel',{name:'Facecast',exact:true});
  await expect(panel.getByRole('link',{name:'Open avatar studio',exact:true})).toBeVisible();
  const manage=panel.getByRole('link',{name:'Manage Facecast V2',exact:true});
  await expect(manage).toHaveAttribute('href',`${livePrefix}/addons/#extension-facecast-v2`);
  await expect(panel.getByRole('link',{name:'Open V2 avatar studio',exact:true})).toHaveCount(0);
  await manage.click();
  const directory=page.getByRole('region',{name:'Manage add-ons'});
  const card=directory.getByRole('listitem',{name:'Facecast V2',exact:true});
  await expect(card.getByRole('heading',{name:'Facecast V2',exact:true})).toBeFocused();
  await expect(card.getByRole('button',{name:'Install Facecast V2',exact:true})).toBeEnabled();
});

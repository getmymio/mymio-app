import {expect,test} from '@playwright/test';
import {mockHeart} from './heart-fixture';

const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX;
test.skip(!livePrefix,'The standalone Facecast camera is packaged with Mymio Live.');

for(const interfaceMode of ['simple','advanced'] as const){
  test(`Streamer keeps Facecast in a dedicated tab in ${interfaceMode} view`,async({page})=>{
    await mockHeart(page,{interfaceMode});
    const streamer=`${livePrefix}/streamer/`;
    const camera=`${livePrefix}/facecast/index.html`;
    const facecastRequests:string[]=[];
    page.on('request',request=>{
      if(new URL(request.url()).pathname===camera)facecastRequests.push(request.url());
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
    const openCamera=panel.getByRole('link',{name:/^Open Facecast\b/});
    const interactions=panel.getByRole('link',{name:/^Viewer interactions\b/});
    await expect(openCamera).toHaveAttribute('href',camera);
    await expect(openCamera).toHaveAttribute('target','_blank');
    await expect(interactions).toHaveAttribute('href',camera+'?tab=interactions');
    await expect(interactions).toHaveAttribute('target','_blank');
    await expect(panel.getByRole('textbox',{name:'Facecast output URL'})).toHaveCount(0);
    await expect(panel.getByRole('button',{name:'Copy OBS URL'})).toHaveCount(0);
    await expect(panel.getByRole('link',{name:'Output settings'})).toHaveAttribute('href',camera+'?tab=output');
    await expect(panel.locator('iframe')).toHaveCount(0);

    await page.goBack();
    await expect(overlay).toHaveAttribute('aria-selected','true');
    await expect(overlayPanel.locator('a[href*="/facecast/"]')).toHaveCount(0);
    await page.goto(`${streamer}?tab=facecast`);
    await expect(facecast).toHaveAttribute('aria-selected','true');
    await expect(openCamera).toBeVisible();
    expect(facecastRequests).toEqual([]);

    const [output]=await Promise.all([
      page.waitForEvent('popup'),panel.getByRole('link',{name:'Output settings'}).click(),
    ]);
    await expect(output.getByRole('tab',{name:'Output',exact:true})).toHaveAttribute('aria-selected','true');
    await output.close();
  });
}

import {test,expect} from '@playwright/test';
import {overlayFrameReader} from '../src/lib/overlay-artwork';

test('a source restores original image URLs through reconnect, repeated art and a dictionary reset',()=>{
  const read=overlayFrameReader();
  const png='data:image/png;base64,first',gif='data:image/gif;base64,second';
  const delivery={type:'live_delivery',donation:{appearance:{background_asset:'mymio-art:0',custom_assets:['mymio-art:0']}}};
  const connected=read(JSON.stringify({type:'connected',active_delivery:{...delivery,artwork:[png]}}));
  expect(connected.active_delivery.donation.appearance.background_asset).toBe(png);
  expect(read(JSON.stringify(delivery)).donation.appearance.custom_assets).toEqual([png]);
  const next=read(JSON.stringify({type:'appearance',artwork_reset:true,artwork:[gif],appearance:{background_asset:'mymio-art:0'}}));
  expect(next.appearance.background_asset).toBe(gif);
  expect(read(JSON.stringify(delivery)).donation.appearance.custom_assets).toEqual([gif]);
  const fresh=overlayFrameReader();
  expect(fresh(JSON.stringify(delivery)).donation.appearance.background_asset).toBeNull();
  expect(fresh(JSON.stringify({type:'appearance',appearance:{custom_assets:[png]}})).appearance.custom_assets).toEqual([png]);
});

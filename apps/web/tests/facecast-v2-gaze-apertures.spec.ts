import { expect, test } from '@playwright/test';

const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live';

test('Facecast V2 confines gaze to the open eye interiors throughout the bundled gallery', async ({ page }) => {
  await page.goto(prefix + '/facecast-v2/index.html?tab=avatar');
  await expect(page.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', 'HANA');
  const results = await page.evaluate(() => window.eval(`
    (async () => {
      const canvas=document.createElement('canvas');
      canvas.width=canvas.height=1024;
      const drawing=canvas.getContext('2d',{willReadFrequently:true});
      const results=[];
      for (const [id,boxes] of Object.entries(bundledGazeBoxes)) {
        await loadBundledRig(id);
        const y0=bundledEyeAnchors[id][0]-110;
        const parts=pngParts(neutralPose,bundledRig.layers);
        const render=values=>{
          const previous=context;
          try {
            context=drawing;
            context.imageSmoothingEnabled=!bundledPixelResolution(id);
            context.clearRect(0,0,1024,1024);
            drawBundledEyes(parts,{...neutralPose,...values},id,0,0,1024,1024);
            return context.getImageData(256,y0,512,220).data;
          } finally { context=previous; }
        };
        const neutral=render({});
        const glance=render({gazeX:1,gazeY:-1});
        const wink=render({eyes:[1,0]});
        const glanceWhileWinking=render({eyes:[1,0],gazeX:1,gazeY:-1});
        let outside=0,closed=0,visible=0;
        const changed=(a,b,i)=>Math.abs(a[i]-b[i])+Math.abs(a[i+1]-b[i+1])
          +Math.abs(a[i+2]-b[i+2])+Math.abs(a[i+3]-b[i+3])>28;
        for (let row=0;row<220;row++) for (let column=0;column<512;column++) {
          const i=(row*512+column)*4, x=column+256, y=row+y0;
          const inside=boxes.some(([bx,by,w,h])=>x>=bx-2 && x<bx+w+2 && y>=by-2 && y<by+h+2);
          if (!inside && changed(neutral,glance,i)) outside++;
          if (x<512 && changed(wink,glanceWhileWinking,i)) closed++;
          if (x>=512 && changed(wink,glanceWhileWinking,i)) visible++;
        }
        results.push({id,outside,closed,visible});
      }
      return results;
    })()
  `)) as { id: string; outside: number; closed: number; visible: number }[];
  expect(results).toHaveLength(18);
  for (const result of results) {
    expect(result.outside, result.id).toBe(0);
    expect(result.closed, result.id).toBe(0);
    expect(result.visible, result.id).toBeGreaterThan(50);
  }
});

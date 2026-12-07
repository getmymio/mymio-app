import { expect, test } from '@playwright/test';
import { styleRegistryV2 } from '../../live/facecast-v2/styleRegistryV2';

const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live';

test('an asymmetrically cropped palm stays attached to the wrist as the fingers bend', async ({ page }) => {
  await page.goto(prefix + '/facecast-v2/index.html?tab=avatar');
  const centres = await page.evaluate(() => window.eval(`
    (() => {
      const sprite=document.createElement('canvas');
      sprite.width=124; sprite.height=88;
      const artPaint=sprite.getContext('2d');
      artPaint.fillStyle='#d99470';
      artPaint.fillRect(13,2,30,62);
      artPaint.fillRect(40,30,77,29);
      artPaint.fillStyle='#13b144';
      artPaint.fillRect(17,59,24,22);
      const art=new Map([['handLeft',{bitmap:sprite}]]);
      const sample=document.createElement('canvas');
      sample.width=sample.height=240;
      const paint=sample.getContext('2d',{willReadFrequently:true});
      const previous=context;
      const hand={side:'left',x:0,y:.5,angle:0,openness:1,pinch:0,opacity:1,thumbRight:false,fingers:[1,1,1,1,1]};
      const point={...hand,openness:.4,fingers:[.2,.97,.15,.15,.15]};
      function wrist(pose) {
        paint.resetTransform();
        paint.clearRect(0,0,240,240);
        paint.translate(120,120);
        context=paint;
        drawFacecastHands([pose],'#d99470',1,art,'#13b144','custom');
        const rgba=paint.getImageData(0,0,240,240).data;
        let count=0,x=0,y=0;
        for (let i=0;i<rgba.length;i+=4) {
          if (rgba[i+3]<240 || rgba[i+1]<rgba[i]+55 || rgba[i+1]<rgba[i+2]+55) continue;
          const pixel=i/4;
          count++;
          x+=pixel%240-119.5;
          y+=Math.floor(pixel/240)-119.5;
        }
        return {count,x:x/count,y:y/count};
      }
      try {
        return [[wrist(hand),wrist(point)], [wrist({...hand,angle:.9,thumbRight:true}),wrist({...point,angle:.9,thumbRight:true})]];
      } finally { context=previous; }
    })()
  `)) as Array<[{ count: number; x: number; y: number }, { count: number; x: number; y: number }]>;

  for (const [open, pointed] of centres) {
    expect(open.count).toBeGreaterThan(65);
    expect(pointed.count).toBeGreaterThan(65);
    expect(Math.hypot(open.x - pointed.x, open.y - pointed.y)).toBeLessThan(5);
  }
});

test('V2 bundled hands mirror their silhouette and share fingertip geometry with interactions', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('mymio.facecast.settings.v2', JSON.stringify({ art: 'bundled-HANA', idle: 0 }));
  });
  await page.goto(prefix + '/facecast-v2/index.html?tab=avatar');
  await expect(page.locator('#facecast-canvas')).toHaveAttribute('data-bundled-avatar', 'HANA');
  const result = await page.evaluate(() => window.eval(`
    (() => {
      const art=avatarPngLayers(activeDesign);
      const sample=document.createElement('canvas');
      sample.width=1280; sample.height=720;
      const paint=sample.getContext('2d',{willReadFrequently:true});
      const previous=context;
      const base={side:'left',x:0,y:.5,angle:0,openness:1,pinch:0,opacity:1,thumbRight:false,fingers:[1,1,1,1,1]};
      function render(hand,size=1) {
        paint.setTransform(1,0,0,1,0,0);
        paint.clearRect(0,0,1280,720);
        paint.setTransform(size,0,0,size,640,360);
        context=paint;
        drawFacecastHands([hand],'#f2ad92',size,art);
        const pixels=paint.getImageData(0,0,1280,720).data;
        let hash=0,count=0,edge=0,left=1280,right=0;
        for (let y=0;y<720;y++) for (let x=0;x<1280;x++) {
          const alpha=pixels[(y*1280+x)*4+3];
          if (alpha<24) continue;
          if (x===0 || x===1279 || y===0 || y===719) edge++;
          left=Math.min(left,x);right=Math.max(right,x);
          count++;
          hash=(Math.imul(hash,31)+x+5*y+alpha)|0;
        }
        const tip=facecastHandTip(hand,size);
        const thumb=facecastThumbTip(hand,size);
        const hit=paint.getImageData(Math.round(640+tip.x*size),Math.round(360+tip.y*size),1,1).data[3];
        const palm=paint.getImageData(640,355,1,1).data[3];
        return {hash,count,edge,left,right,tip,hit,palm,tipSeparation:Math.hypot(tip.x-thumb.x,tip.y-thumb.y)};
      }
      try {
        const open=render(base);
        const flipped=render({...base,thumbRight:true});
        const point=render({...base,openness:.4,fingers:[.2,.97,.15,.15,.15]});
        const fist=render({...base,openness:.12,fingers:[.15,.12,.1,.11,.08]});
        const pinch=render({...base,pinch:.98,openness:.4,fingers:[.9,.98,.18,.18,.2]});
        const blending={...base,openness:.725,fingers:[.725,.725,.725,.725,.725]};
        const mid=render(blending);
        const fadedMid=render({...blending,opacity:.5});
        const fadedFist=render({...base,opacity:.5,openness:.12,fingers:[.15,.12,.1,.11,.08]});
        const extreme=render({...base,x:4,y:-3,angle:-.62},1.35);
        return {open,flipped,point,fist,pinch,mid,fadedMid,fadedFist,extreme};
      } finally { context=previous; }
    })()
  `) as Record<string,{hash:number,count:number,edge:number,left:number,right:number,tip:{x:number},hit:number,palm:number,tipSeparation:number}>);

  const { open, flipped, point, fist, pinch, mid, fadedMid, fadedFist, extreme } = result;
  expect(open.count).toBeGreaterThan(1_000);
  expect(open.tip.x).toBeLessThan(-10);
  expect(flipped.tip.x).toBeCloseTo(-open.tip.x, 1);
  expect(flipped.left).toBeCloseTo(1279-open.right, 0);
  expect(new Set([open.hash, flipped.hash, point.hash, fist.hash, pinch.hash]).size).toBe(5);
  expect(point.hit).toBeGreaterThan(190);
  expect(pinch.hit).toBeGreaterThan(190);
  expect(pinch.tipSeparation).toBeLessThan(2);
  expect(mid.palm).toBeGreaterThan(250);
  for (const {palm} of [fadedMid,fadedFist]) {
    expect(palm).toBeGreaterThanOrEqual(126);
    expect(palm).toBeLessThanOrEqual(129);
  }
  expect(extreme.edge).toBe(0);
});

test('V2 gesture previews use the bundled hand material while leaving the running avatar untouched', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('mymio.facecast.settings.v2', JSON.stringify({ art: 'bundled-MOCHI', idle: 0 }));
  });
  await page.goto(prefix + '/facecast-v2/index.html?tab=avatar');
  const stage = page.locator('#facecast-canvas');
  await expect(stage).toHaveAttribute('data-bundled-avatar', 'MOCHI');
  const result = await page.evaluate(() => window.eval(`
    (() => {
      const stage=document.getElementById('facecast-canvas');
      const baseline=stage.toDataURL();
      const preview=document.createElement('canvas');
      preview.width=1280;preview.height=720;
      const pose={hands:[{side:'right',x:.74,y:.5,angle:0,openness:1,pinch:0,opacity:1,thumbRight:false,fingers:[1,1,1,1,1]}]};
      window.MymioFacecastV2.paintExpressionPreview(pose,preview);
      const open=preview.toDataURL();
      pose.hands[0].fingers=[.1,.1,.1,.1,.1];
      window.MymioFacecastV2.paintExpressionPreview(pose,preview);
      return {changed:open!==preview.toDataURL(),isolated:baseline===stage.toDataURL()};
    })()
  `) as {changed:boolean,isolated:boolean});
  expect(result).toEqual({ changed: true, isolated: true });
});

test('V2 designed avatars carry their style and custom palette into articulated gestures', async ({ page }) => {
  await page.goto(prefix + '/facecast-v2/index.html?tab=avatar');
  const result = await page.evaluate(() => window.eval(`
    (() => {
      const canvas=document.createElement('canvas');
      canvas.width=1280;
      canvas.height=720;
      const brush=canvas.getContext('2d',{willReadFrequently:true});
      const palette={primary:'#a76e55',secondary:'#297573',accent:'#ffdf93'};
      const pose={...neutralPose,hands:[{side:'right',x:1.12,y:.57,angle:0,openness:.4,pinch:0,
        opacity:1,thumbRight:false,fingers:[.3,1,.17,.13,.12]}]};
      function gesture(style,colors=palette) {
        brush.clearRect(0,0,1280,720);
        const design=normalizeStudioAppearance({name:'Test avatar',style,parts:{body:'female'},colors});
        paintAvatar(brush,design,pose,1,false,'expression-preview');
        // Sample the hand alone. Broad canvas treatments for the face and
        // background cannot make identical hand artwork pass this check.
        const pixels=brush.getImageData(1060,310,170,145).data;
        let hash=2166136261,opaque=0,red=0,green=0,blue=0;
        for(let i=0;i<pixels.length;i+=4){
          for(let channel=0;channel<4;channel++) hash=Math.imul(hash^pixels[i+channel],16777619);
          if(pixels[i+3]<245) continue;
          opaque++;
          red+=pixels[i]; green+=pixels[i+1]; blue+=pixels[i+2];
        }
        return {hash,opaque,mean:[red/opaque,green/opaque,blue/opaque]};
      }
      return {
        styles:Object.keys(studioAppearanceStyles).map(style=>gesture(style)),
        original:gesture('KAWAII_JAPANESE'),
        recoloured:gesture('KAWAII_JAPANESE',{...palette,primary:'#52749a',secondary:'#d2753f'})
      };
    })()
  `) as { styles:{hash:number;opaque:number}[]; original:{mean:number[]}; recoloured:{mean:number[]} });
  expect(result.styles).toHaveLength(styleRegistryV2.length);
  expect(result.styles.every(style=>style.opaque>900)).toBe(true);
  expect(new Set(result.styles.map(style=>style.hash)).size).toBe(result.styles.length);
  expect(result.recoloured.mean[0]).toBeLessThan(result.original.mean[0]-10);
  expect(result.recoloured.mean[2]).toBeGreaterThan(result.original.mean[2]+18);
});

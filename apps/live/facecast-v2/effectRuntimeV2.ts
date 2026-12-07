import {EffectAssetCacheV2} from './EffectAssetCacheV2.js';
import {renderBundledAvatarV2} from './bundledAvatarArtV2.js';
import {renderAvatarColourV2, type AvatarColourV2} from './avatarColourV2.js';
import type {AppearanceArtV2} from './appearancePresetsV2.js';
import {installEffectPackV2} from './effectsPackV2.js';
import {
  effectMotionV2, effectStyleRegistryV2, effectWearableV2, isEffectStyleId,
} from './effectStyleRegistryV2.js';
import type {EffectAssetId} from './effectPromptBuilderV2.js';
import type {StyleId} from './styleRegistryV2.js';

const initialStyle: StyleId = 'ANIME_LIVE2D';
const preferenceKey = 'mymio.facecast.effect-style.v2';
const endpoint = '/api/facecast/v2/effects-style';
const clip = (n: number, min=0, max=1) => Math.min(max,Math.max(min,n));
type Brush = CanvasRenderingContext2D;

function puffPath(brush: Brush, x: number, y: number, r: number) {
  brush.beginPath();
  brush.moveTo(x - r * .92, y + r * .34);
  brush.bezierCurveTo(x - r * 1.44, y + r * .05, x - r * 1.13, y - r * .51, x - r * .64, y - r * .48);
  brush.bezierCurveTo(x - r * .57, y - r * 1.12, x + r * .41, y - r * 1.24, x + r * .56, y - r * .46);
  brush.bezierCurveTo(x + r * 1.12, y - r * .62, x + r * 1.39, y + r * .07, x + r * .96, y + r * .38);
  brush.bezierCurveTo(x + r * .58, y + r * .72, x - r * .53, y + r * .72, x - r * .92, y + r * .34);
  brush.closePath();
}

interface Bridge {
  getEffectStyle(): StyleId;
  setEffectStyle(style: StyleId): Promise<void>;
  installEffectRenderer(renderer: EffectRendererV2): void;
  requestEffectRepaint(): void;
}

class EffectRendererV2 {
  private style = initialStyle;
  private preferenceRevision = 0;
  private override: StyleId | undefined;
  private colors = new Map<string,string>();
  private sprites = new WeakMap<ImageBitmap, HTMLCanvasElement>();
  private reduced = matchMedia('(prefers-reduced-motion: reduce)');

  readonly cache:EffectAssetCacheV2;

  constructor(private readonly bridge:Bridge) {
    try {
      const saved=localStorage.getItem(preferenceKey);
      if (isEffectStyleId(saved)) this.style=saved;
    } catch {}
    let petAtlas: ImageBitmap | undefined;
    this.cache=new EffectAssetCacheV2(asset=>{
      const sprite=asset && this.style==='MASCOT_BADGE' && this.cache.get(asset);
      if (sprite && !sprite.bundled) this.outline(sprite.image);
      bridge.requestEffectRepaint();
      const currentAtlas=this.cache.get('pet_cat')?.image;
      const newAtlas=currentAtlas && currentAtlas!==petAtlas;
      petAtlas=currentAtlas;
      if (newAtlas || (asset?.startsWith('pet_') && this.cache.get(asset))) {
        window.dispatchEvent(new Event('facecast-v2-pet-art-ready'));
      }
    });
    document.documentElement.dataset.effectStyle=this.style;
    void this.cache.setStyle(this.style);
    void this.reload();
  }

  getStyle() { return this.style; }
  private get profile() { return effectStyleRegistryV2[this.override??this.style]; }

  preview(style:StyleId, paint:()=>void) {
    const previous=this.override;
    this.override=style;
    try { paint(); } finally { this.override=previous; }
  }

  private use(style:StyleId) {
    if (style===this.style) return;
    this.style=style;
    document.documentElement.dataset.effectStyle=style;
    try { localStorage.setItem(preferenceKey,style); } catch {}
    void this.cache.setStyle(style);
    this.bridge.requestEffectRepaint();
    window.dispatchEvent(new CustomEvent('facecast-v2-effect-style',{detail:style}));
  }

  async setStyle(style:StyleId) {
    if (!isEffectStyleId(style)) return;
    const revision=++this.preferenceRevision;
    // Built-in styling remains usable even if a separately opened page has no Heart.
    if (!/^https?:$/.test(location.protocol) || !location.pathname.startsWith('/live/facecast-v2/')) {
      this.use(style);
      return;
    }
    let response:Response;
    try {
      response=await fetch(endpoint,{method:'PUT',headers:{'Content-Type':'application/json','X-Mymio-Launchpad':'1'},
        body:JSON.stringify({style}),signal:AbortSignal.timeout(7000)});
    } catch {
      if (this.preferenceRevision===revision) this.use(style);
      throw new Error('Style applied here. Open Mymio and select it again to share it with OBS.');
    }
    if (!response.ok) {
      if (this.preferenceRevision===revision) this.use(style);
      const error:{detail?:unknown}=await response.json().catch(()=>({}));
      if (response.status===404 || response.status===422) {
        throw new Error('Style applied here. Restart Mymio and select it again to share it with OBS.');
      }
      throw new Error(typeof error.detail==='string' && error.detail ||
        'Style applied here. Mymio could not save it for OBS.');
    }
    if (this.preferenceRevision===revision) this.use(style);
  }

  async reload() {
    if (!/^https?:$/.test(location.protocol) || !location.pathname.startsWith('/live/facecast-v2/')) return;
    const revision=this.preferenceRevision;
    try {
      const response=await fetch(endpoint,{cache:'no-store',signal:AbortSignal.timeout(5000)});
      if (!response.ok) return;
      const {style}=await response.json();
      if (revision===this.preferenceRevision && isEffectStyleId(style)) this.use(style);
    } catch {}
  }

  handleEvent(event:{type?:string;style?:unknown}) {
    if (event.type==='facecast_effect_style_changed' && isEffectStyleId(event.style)) {
      ++this.preferenceRevision;
      this.use(event.style);
    } else if (event.type==='facecast_effect_assets_changed' && event.style===this.style) {
      void this.cache.refresh();
    } else if (event.type==='connected') {
      void this.reload();
      void this.cache.refresh();
    }
  }

  filter(brush:Brush, soften=false) {
    const {saturation,contrast,fps}=this.profile;
    if (fps) brush.imageSmoothingEnabled=false;
    if ('filter' in brush) {
      brush.filter='saturate('+saturation+') contrast('+contrast+')'+(soften&&this.profile.trail==='glow'?' brightness(1.045)':'');
    }
  }

  avatar(brush:Brush, paint:(target:Brush)=>void, style?:StyleId, art?:AppearanceArtV2) {
    renderBundledAvatarV2(style??this.override??this.style,brush,paint,art);
  }

  avatarColour(brush:Brush, colour:AvatarColourV2, paint:(target:Brush)=>void, surface:string) {
    renderAvatarColourV2(brush,colour,paint,surface);
  }

  /** Keep brightness differences, transparency and readable text contrast. */
  color(value:string) {
    const {palette,saturation,contrast}=this.profile;
    const id=this.override??this.style;
    const key=id+value;
    const cached=this.colors.get(key);
    if (cached) return cached;
    if (!/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(value)) return value;
    const channels=[1,3,5].map(offset=>Number.parseInt(value.slice(offset,offset+2),16));
    const luma=.2126*channels[0]+.7152*channels[1]+.0722*channels[2];
    // Bias the original fill towards the chosen art palette without losing its identity.
    const tint=palette[luma>160?0:luma>85?1:3];
    const amount=id==='MANGA_INK'?.22:id==='MANHWA_WEBTOON'?.17:id==='MASCOT_BADGE'?.15:.09;
    const result='#'+channels.map((channel,index)=>{
      const ramp=Number.parseInt(tint.slice(index*2+1,index*2+3),16);
      const tone=(luma+(channel-luma)*saturation-128)*contrast+128;
      const mixed=tone*(1-amount)+ramp*amount;
      const stepped=id==='CHIBI_PIXEL'?Math.round(mixed/17)*17:mixed;
      return Math.round(clip(stepped,0,255)).toString(16).padStart(2,'0');
    }).join('')+value.slice(7);
    if (this.colors.size<1600) this.colors.set(key,result);
    return result;
  }

  lineWidth(width:number) {
    const {outline,trail}=this.profile;
    if (trail==='sticker') return width+1.5;
    if (trail==='smear') return width+1.1;
    if (trail==='ink-lines') return width+outline*.27;
    return width;
  }

  edge() { return this.profile.trail==='sticker'?'#fff9e7':null; }

  flight(progress:number, elapsed:number, arc:number) {
    const profile=this.profile;
    const motion=effectMotionV2(profile,progress,elapsed);
    const t=motion.progress;
    const rise=profile.flight==='gravity'?4*t*(1-t):Math.sin(Math.PI*t);
    return {...motion,rise:arc*rise};
  }

  gear(progress:number) {
    return this.reduced.matches?progress:effectWearableV2(this.profile,progress);
  }

  recoil() { return this.reduced.matches?1:this.profile.recoil; }
  snowfall() { return {colors:this.profile.palette, pixel:Boolean(this.profile.fps)}; }

  private outline(source:ImageBitmap) {
    const saved=this.sprites.get(source);
    if (saved) return saved;
    const pad=9;
    const target=document.createElement('canvas');
    target.width=source.width+pad*2;target.height=source.height+pad*2;
    const ctx=target.getContext('2d')!;
    for (let i=0;i<12;i++) {
      const turn=i/12*Math.PI*2;
      ctx.drawImage(source,pad+Math.cos(turn)*pad,pad+Math.sin(turn)*pad);
    }
    ctx.globalCompositeOperation='source-in';
    ctx.fillStyle='#fff9e7';ctx.fillRect(0,0,target.width,target.height);
    ctx.globalCompositeOperation='source-over';
    ctx.drawImage(source,pad,pad);
    this.sprites.set(source,target);
    return target;
  }

  spriteSource(id:EffectAssetId) {
    return !this.override || this.override===this.style ? this.cache.get(id) : undefined;
  }

  sprite(brush:Brush, id:EffectAssetId, x:number, y:number, width:number, height:number, rotation=0) {
    const sprite=this.spriteSource(id);
    if (!sprite) return false;
    const {fps,glow,accent,trail}=this.profile;
    const ratio=Math.min(width/sprite.width,height/sprite.height);
    const w=sprite.width*ratio,h=sprite.height*ratio;
    brush.save();
    brush.translate(x,y);
    if (rotation) brush.rotate(rotation);
    brush.imageSmoothingEnabled=!fps;
    if (glow) {
      brush.shadowColor=accent+'80';
      brush.shadowBlur=glow*.55;
    }
    const outlined=trail==='sticker' && !sprite.bundled && this.sprites.get(sprite.image);
    if (outlined) {
      const pad=(outlined.width-sprite.width)*ratio;
      brush.drawImage(outlined,-(w+pad)/2,-(h+pad)/2,w+pad,h+pad);
    } else brush.drawImage(sprite.image,sprite.x,sprite.y,sprite.width,sprite.height,-w/2,-h/2,w,h);
    brush.restore();
    return true;
  }

  trail(brush:Brush,x:number,y:number,direction:number,t:number) {
    if (this.reduced.matches) return;
    const {trail,accent,palette,glow}=this.profile;
    brush.save();
    brush.globalAlpha*=Math.min(.78,.3+t*.5);
    brush.strokeStyle=brush.fillStyle=accent;
    brush.lineCap='round';
    if (trail==='glow' || trail==='motion-blur' || trail==='depth') {
      brush.shadowColor=palette[1];
      brush.shadowBlur=glow+5;
    }
    for (let n=0;n<3;n++) {
      const start=20+n*12,length=(trail==='smear'?66:42)+n*8;
      brush.fillStyle=palette[n];
      brush.strokeStyle=palette[n];
      if (trail==='pixels' || trail==='sticker') {
        brush.fillRect(Math.round((x-direction*(start+18))/5)*5,Math.round((y+n*7-7)/5)*5,12-n*2,6);
      } else if (trail==='dots') {
        brush.beginPath();
        brush.ellipse(x-direction*(start+n*13),y+n*6-7,7-n*1.5,4-n*.65,0,0,Math.PI*2);
        brush.fill();
      } else {
        brush.beginPath();
        brush.moveTo(x-direction*start,y+n*9-9);
        brush.lineTo(x-direction*(start+length),y+n*12-10);
        brush.lineWidth=trail==='ink-lines'?n+2:6-n;
        brush.stroke();
      }
    }
    brush.restore();
  }

  settledShadow(brush:Brush,x:number,y:number,scale:number) {
    if (this.profile.trail!=='depth' && this.profile.trail!=='motion-blur') return;
    brush.save();
    brush.translate(x,y+21); brush.scale(1,.34);
    // Create a proportionate contact shadow without adding opaque pixels.
    const fill=brush.createRadialGradient(0,0,0,0,0,46*scale);
    fill.addColorStop(0,'#08111f58');fill.addColorStop(1,'#08111f00');
    brush.fillStyle=fill;
    brush.fillRect(-46*scale,-46*scale,92*scale,92*scale);
    brush.restore();
  }

  particle(brush:Brush,x:number,y:number,r:number,index:number) {
    const {palette,particle,ink,glow}=this.profile;
    brush.save();
    brush.translate(x,y);
    brush.fillStyle=palette[index%palette.length];
    if (particle==='pixel') brush.fillRect(-r,-r,Math.ceil(r/2)*4,Math.ceil(r/2)*4);
    else if (particle==='heart') {
      brush.rotate((index%3-1)*.24);
      brush.beginPath();
      brush.moveTo(0,r);
      brush.bezierCurveTo(-2*r,-.34*r,-.85*r,-1.64*r,0,-.68*r);
      brush.bezierCurveTo(.85*r,-1.64*r,2*r,-.34*r,0,r);
      brush.closePath();
      brush.strokeStyle=ink+'aa';
      brush.lineWidth=1.1;
      brush.stroke();
      brush.fill();
    } else if (particle==='puff') {
      puffPath(brush,0,0,r*.9);
      brush.strokeStyle=ink+'96';brush.lineWidth=1.3;
      brush.fill();brush.stroke();
    } else if (particle==='sparkle' || particle==='badge' || particle==='ink') {
      brush.beginPath();
      const points=particle==='badge'?5:4;
      for (let step=0;step<points*2;step++) {
        const angle=step/(points*2)*Math.PI*2;
        const radius=r*(step%2?.38:1.52);
        const px=Math.cos(angle)*radius,py=Math.sin(angle)*radius;
        if (step) brush.lineTo(px,py);
        else brush.moveTo(px,py);
      }
      brush.closePath();
      if (particle==='badge') { brush.strokeStyle='#fff8e6';brush.lineWidth=2;brush.stroke(); }
      if (particle==='ink') { brush.strokeStyle=ink;brush.lineWidth=1.4;brush.stroke(); }
      brush.fill();
    } else {
      if (glow) { brush.shadowColor=palette[index%palette.length];brush.shadowBlur=glow*.52; }
      brush.beginPath();
      brush.arc(0,0,r*(particle==='cloud'?1.35:1),0,Math.PI*2);
      brush.fill();
      if (particle==='orb' || particle==='gloss') {
        brush.fillStyle='#ffffffb0';brush.beginPath();
        brush.arc(-r*.28,-r*.31,r*.27,0,Math.PI*2);brush.fill();
      }
    }
    brush.restore();
  }

  impact(brush:Brush,x:number,y:number,t:number) {
    const {impact,ink,palette,accent}=this.profile;
    const still=this.reduced.matches;
    const progress=still?.3:t;
    brush.save();
    brush.globalAlpha*=1-progress*.94;
    if (impact==='ink-strobe') {
      // A small two-frame burst leaves the camera feed and the gameplay clock intact.
      const radius=44+38*progress;
      brush.strokeStyle=ink;brush.fillStyle=progress<.085||still?palette[0]:'#fffaf03c';
      brush.lineWidth=5;
      brush.beginPath();
      for (let i=0;i<24;i++) {
        const angle=i/24*Math.PI*2,r=radius*(i%2?.57:1.22);
        const px=x+Math.cos(angle)*r,py=y+Math.sin(angle)*r;
        if(i) brush.lineTo(px,py);else brush.moveTo(px,py);
      }
      brush.closePath();brush.fill();brush.stroke();
      if (progress>=.085 || still) {
        brush.save();
        brush.clip();
        brush.globalAlpha*=.31;
        brush.fillStyle=ink;
        brush.beginPath();
        for (let row=-4;row<=4;row++) {
          for (let col=-4;col<=4;col++) {
            const px=x+col*11+row%2*5,py=y+row*10;
            brush.moveTo(px+1.25,py);brush.arc(px,py,1.25,0,Math.PI*2);
          }
        }
        brush.fill();
        brush.restore();
      }
      brush.fillStyle=ink;brush.font='800 27px system-ui, sans-serif';brush.textAlign='center';
      brush.fillText('ドン',x,y+9);
    } else if (impact==='blossom') {
      const size=6+22*progress;
      brush.save();
      brush.translate(x,y);
      brush.rotate(progress*.7);
      brush.fillStyle=palette[1];
      for (let petal=0;petal<5;petal++) {
        const turn=petal*Math.PI*2/5;
        brush.beginPath();
        brush.ellipse(Math.cos(turn)*size,Math.sin(turn)*size,size*.96,size*.64,turn,0,Math.PI*2);
        brush.fill();
      }
      brush.fillStyle=palette[0];
      brush.beginPath();
      brush.arc(0,0,size*.58,0,Math.PI*2);
      brush.fill();
      brush.restore();
    } else if (impact==='puff') {
      const size=18+22*progress;
      puffPath(brush,x,y+size*.08,size*1.04);
      brush.fillStyle=palette[2];brush.fill();
      puffPath(brush,x,y,size);
      brush.fillStyle=palette[0];brush.strokeStyle=ink+'a6';brush.lineWidth=2;
      brush.fill();brush.stroke();
    } else if (impact==='lens-flare' || impact==='gloss-fade' || impact==='volumetric') {
      const radius=39+64*progress;
      const light=brush.createRadialGradient(x,y,0,x,y,radius);
      light.addColorStop(0,palette[0]+'af');light.addColorStop(.37,accent+'65');light.addColorStop(1,accent+'00');
      brush.fillStyle=light;brush.fillRect(x-radius,y-radius,radius*2,radius*2);
    }
    for (let n=0;n<9;n++) {
      const angle=n/9*Math.PI*2;
      const distance=30+67*progress;
      this.particle(brush,x+distance*Math.cos(angle),y+distance*Math.sin(angle),4+2*(n%3),n);
    }
    brush.restore();
  }
}

const bridge=(window as Window & {MymioFacecastV2?:Bridge}).MymioFacecastV2;
if (bridge && document.documentElement.dataset.facecastVersion==='2') {
  const renderer=new EffectRendererV2(bridge);
  bridge.installEffectRenderer(renderer);
  if (!new URLSearchParams(location.search).has('view')) installEffectPackV2(bridge);
}

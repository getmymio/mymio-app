import type {CSSProperties, ReactElement, ReactNode} from 'react';
import {
  ArrowRight, ArrowUp, AudioLines, Check, CheckCircle2, Circle, Clipboard,
  Crop, Eye, Globe, Layers3, Maximize2, Monitor, MousePointer2, Move, Plus, Save, Volume2,
} from 'lucide-react';
import type {StreamerBeat, StreamerScene} from '@/lib/tours/streamer-story';
import {overlayTemplates} from '@/lib/overlay-templates';
import {Avatar} from '../avatars';
import {OverlayTemplateThumbnail} from '../overlay-template-thumbnail';
import './streamer-overlay-illustration.css';

const message='Thank you for the stream!';
const longMessage='Thanks for explaining the last round. That helped a lot!';
const sourceAddress='…/live/overlay/';
const artwork = new Map(overlayTemplates.map(template=>[template.id,template]));
const shelf=['night-frequency','shiba-mail','clear-caption','golden-hour'];

function PointerCue() {
  return <span className="oi-pointer" aria-hidden="true"><i/><MousePointer2 size={17} fill="currentColor"/></span>;
}

// One fictional game scene makes scale and possible collisions comparable in every shot.
function GamePicture() {
  return <svg className="oi-game" viewBox="0 0 640 310" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <rect width="640" height="310" fill="#c6e4e9"/>
    <circle cx="493" cy="66" r="38" fill="#fff2c5"/>
    <path fill="#f5f9ee" d="M28 70h22V58h35V47h31v12h32v13h17v8H28zm185-36h18V22h38v6h25v15h-81zm295 46h21V65h27V54h41v12h28v14h15v9H508z"/>
    <path fill="#a0b8d3" d="M0 158l78-53 35 17L211 57l72 56 64-50 110 89L565 81l75 44v74H0z"/>
    <path fill="#7c99b2" d="M0 171l85-36 60 12 73-46 72 48 80-48 58 43 63-33 68 43 81-30v87H0z"/>
    <path fill="#44777e" d="M0 170l63-18 73 16 93-27 96 20 65-13 84 13 89-27 77 17v55H0z"/>
    <g fill="#295c63">
      {[28,55,85,201,241,262,400,422,567,602,624].map((x,i)=><path key={x} transform={'translate('+x+' '+(156+(i%3)*9)+')'} d="M0-33l-10 20h5l-10 15h13v10h5V2h12L4-13h5z"/>)}
    </g>
    <path fill="#64918a" d="M0 183q98-8 202 7t207-7q124-17 231-2v129H0z"/>
    <path fill="#84b4b1" d="M0 217q112-24 243-6t222-4q89-10 175 0v103H0z"/>
    <path fill="#c6d4ac" d="M0 310v-34q100-16 197-4t181-1q138-22 262-6v45z"/>
    <g fill="#e7f5eb" opacity=".65"><rect x="51" y="230" width="47" height="3"/><rect x="371" y="223" width="30" height="3"/><rect x="485" y="249" width="66" height="3"/></g>
    <path fill="#88695d" d="M157 221h224v8H157zm11 8h8v19h-8zm193 0h8v19h-8z"/>
    <path fill="#4c6474" d="M297 218h8v4h-13v-18h7zM312 209h8v13h-12v-5h5z"/>
    <path fill="#d98535" d="M295 179h12v6h9v18h-10v7h-11v-11h-8v-14h8z"/><path fill="#edb990" d="M300 166h16v13h-16z"/>
    <path fill="#463749" d="M295 162h18v4h6v4h-18v8h-6z"/><path fill="#f5cf55" d="M310 182h14v5h-10v6h-7v-9z"/>
    <g fill="#f6c75b" stroke="#946b37" strokeWidth="2">{[350,374,398].map((x,i)=><path key={x} transform={'translate('+x+' '+(185-i*4)+')'} d="M0-7l6 7-6 7-6-7z"/>)}</g>
  </svg>;
}

type BadgeMode='caption'|'shiba'|'frequency';
function SampleAlert({mode,children,amount=false}:{mode:BadgeMode;children:ReactNode;amount?:boolean}) {
  return <div className={'oi-alert oi-alert-'+mode}>
    {mode==='shiba'&&<Avatar id="shiba" reducedMotion/>}
    {mode==='frequency'&&<AudioLines aria-hidden="true" size={22}/>}
    <div><b>Nova{amount?' · £15':''}</b><span>{children}</span></div>
  </div>;
}
function MonitorFrame({title,status,children,footer,accent=false}:{title:string;status?:string;children:ReactNode;footer?:ReactNode;accent?:boolean}) {
  return <section className="oi-monitor" data-accent={accent}>
    <header><Monitor size={15} aria-hidden="true"/><strong>{title}</strong>{status&&<small>{status}</small>}</header>
    <div className="oi-viewport">{children}</div>
    {footer&&<footer>{footer}</footer>}
  </section>;
}
function CaptionRibbon({children,good=false}:{children:ReactNode;good?:boolean}) {
  return <span className="oi-ribbon" data-good={good}>{good?<CheckCircle2 size={14}/>:<Circle size={12}/>} {children}</span>;
}
function TemplateEditor({index}:{index:number}) {
  const chosen=index===0?'clear-caption':'shiba-mail';
  return <div className="oi-layout oi-edit" data-illustration="template-editor">
    <aside className="oi-inspector" data-panel="controls">
      <h4><Layers3 size={16}/>Browse templates</h4>
      <div className="oi-shelf">{shelf.map(id=>{
        const template=artwork.get(id);
        return template&&<div key={id} className="oi-template" data-chosen={chosen===id}>
          <OverlayTemplateThumbnail template={template}/><span className="oi-template-title">{template.name}</span>{chosen===id&&<Check size={12}/>}
          {index===1&&chosen===id&&<PointerCue/>}
        </div>;
      })}</div>
      <span className="oi-command" data-current={index===2}><Plus size={14}/>Use this design in draft{index===2&&<PointerCue/>}</span>
    </aside>
    <div data-panel="preview"><MonitorFrame title={index===2?'Editor draft':'Private template preview'}
      status={index===2?'Unsaved draft':'Private sample'}
      footer={<><CaptionRibbon good={index===2}>{index===2?'Applied to editor':'Preview only'}</CaptionRibbon><span>1920 × 1080</span></>}>
      <GamePicture/><div className="oi-screen-overlay" data-template={chosen} data-character={chosen==='shiba-mail'}>
        <SampleAlert mode={chosen==='shiba-mail'?'shiba':'caption'}>{message}</SampleAlert>
      </div>
    </MonitorFrame></div>
  </div>;
}
function Publication({index}:{index:number}) {
  return <div className="oi-publication" data-illustration="draft-publication" data-saving={index===1} data-done={index===2}>
    <div data-panel="draft"><MonitorFrame title="Editor draft" status="Private preview" accent
      footer={<CaptionRibbon good={index===2}>{index===2?'Design saved':'Shiba Mail draft'}</CaptionRibbon>}>
      <GamePicture/><div className="oi-screen-overlay" data-template="shiba-mail"><SampleAlert mode="shiba">{message}</SampleAlert></div>
    </MonitorFrame></div>
    <div className="oi-publication-link"><div className="oi-cable"><i/></div><span><Save size={14}/>Save changes</span><ArrowRight size={20}/></div>
    <div data-panel="saved"><MonitorFrame title="OBS Browser Source" status="Example alert"
      footer={<><Globe size={14}/><code>{sourceAddress}</code><span>Same URL</span></>}>
      <GamePicture/><div className="oi-screen-overlay" data-template={index===2?'shiba-mail':'clear-caption'}>
        <SampleAlert mode={index===2?'shiba':'caption'}>{message}</SampleAlert></div>
    </MonitorFrame></div>
  </div>;
}
function BrowserSource({index}:{index:number}) {
  return <div className="oi-layout oi-obs" data-illustration="obs-handoff">
    <aside className="oi-inspector" data-panel="mymio">
      <h4><Globe size={16}/>Your browser source</h4>
      <div className="oi-url"><code>{sourceAddress}</code><Clipboard size={14}/></div>
      <div className="oi-dimensions"><div>Width<b>1920 px</b></div><div>Height<b>1080 px</b></div></div>
      <div className="oi-check" data-checked={index>=2}><span>{index>=2&&<Check size={11}/>}</span>I added this saved source in OBS</div>
      <span className="oi-command" data-current={index===3}><Eye size={14}/>Check a test alert</span>
    </aside>
    <div data-panel="obs"><MonitorFrame title="OBS scene" status="Off-air example"
      footer={<><Volume2 size={14}/><span>Audio mixer</span><i className="oi-mixer" data-audio={index===3}/></>}>
      <GamePicture/>
      {index<3?<div className="oi-source-sheet"><b>{index===0?'Sources':'Browser Source properties'}</b>
        {index===0?<span><Plus size={12}/>Add a Browser Source</span>:<>
          <span><Globe size={12}/>{sourceAddress}</span><span>1920 × 1080</span>
          <span className="oi-check" data-checked={index===2}><span>{index===2&&<Check size={11}/>}</span>Control audio via OBS</span>
        </>}
      </div>:<div className="oi-screen-overlay"><SampleAlert mode="shiba">{message}</SampleAlert></div>}
    </MonitorFrame></div>
  </div>;
}

function BlockOrder({index}:{index:number}) {
  const moved=index>0;
  const rows=moved?['Supporter and amount','Amount badge','Spoken message']:['Supporter and amount','Spoken message','Amount badge'];
  return <div className="oi-layout oi-blocks" data-illustration="block-compositor" data-swap={index===1}>
    <aside className="oi-inspector" data-panel="order">
      <h4><Layers3 size={16}/>Blocks in this design</h4>
      <ol>{rows.map((label,i)=><li className="story-row oi-block-row" key={label} data-move={label==='Spoken message'?'down':label==='Amount badge'?'up':undefined} data-selected={label==='Amount badge'}>
        <span>{i+1}</span><strong>{label}</strong>{label==='Amount badge'&&<Move size={13}/>}
      </li>)}</ol>
      <span className="oi-command" data-current>{index===2?<><Check size={14}/>Done</>:index===1?<><ArrowUp size={14}/>Up</>:<><Plus size={14}/>Add a block</>}<PointerCue/></span>
    </aside>
    <div data-panel="example"><MonitorFrame title={index===2?'Editor draft':'Live block layout preview'} status="Donation sample" footer={<><Layers3 size={14}/>Stacked layout</>}>
      <GamePicture/>
      <div className="oi-block-card">
        <b>Nova</b>
        {rows.slice(1).map(label=>label==='Amount badge'?<div className="oi-canvas-row" key={label} data-move="up"><span className="oi-ticket">£15</span></div>:
          <div className="oi-canvas-row" key={label} data-move="down">{message}</div>)}
      </div>
    </MonitorFrame></div>
  </div>;
}
function SideLayout({index}:{index:number}) {
  const narrow=index>0;
  return <div className="oi-layout" data-illustration="adaptive-blocks">
    <aside className="oi-inspector" data-panel="controls">
      <h4><Layers3 size={16}/>Layout and blocks</h4>
      <div className="oi-input">Layout<b>Graphic on left</b></div>
      <div className="oi-input">Card width<b>{narrow?'390':'600'} px</b></div>
      {index===2&&<div className="oi-command" data-current><Check size={14}/>Restore Supporter initials</div>}
    </aside>
    <div data-panel="example"><MonitorFrame title="Alert card" status={narrow?'Stacked at this width':'Side by side'} footer={<><Maximize2 size={14}/>Graphic and message stack below 420 px</>}>
      <GamePicture/><div className="oi-responsive-card" data-narrow={narrow} data-restoring={index===2}><span>N</span><div><b>Nova</b><p>{message}</p></div></div>
    </MonitorFrame></div>
  </div>;
}

function Placement({index}:{index:number}) {
  return <div className="oi-layout" data-illustration="caption-clearance" data-placing={index===1} data-positioned={index>0}>
    <aside className="oi-inspector" data-panel="controls">
      <h4><Move size={16}/>Size and position</h4>
      <div className="oi-input">Vertical position<b>{index===0?'92%':'72%'}</b><i className="oi-slider" style={{'--setting':index===0?'.92':'.72'} as CSSProperties}/></div>
      <div className="oi-input">Preview message<b>{longMessage}</b></div>
      <span className="oi-command"><Maximize2 size={14}/>{index===2?'Show overlay detail':'Show full canvas'}</span>
    </aside>
    <div data-panel="canvas"><MonitorFrame title={index===2?'Overlay detail':'Full 1920 × 1080 canvas'}
      footer={<CaptionRibbon good={index>0}>{index===0?'Alert covers the game display':'Game display is visible'}</CaptionRibbon>}>
      <GamePicture/><div className="oi-game-hud"><span>Health</span><i/><span>3 / 3</span></div>
      <div className="oi-positioned-alert" data-template="night-frequency"><SampleAlert mode="frequency">{longMessage}</SampleAlert></div>
    </MonitorFrame></div>
  </div>;
}

// The shape of this silent rehearsal is shared by the envelope and the mouth.
// A syllable starts small, reaches a peak, then releases into a real gap.
const syllables = [
  {at:.22, width:.16, height:.52}, {at:.56, width:.15, height:1}, {at:.83, width:.1, height:.64},
];
function envelopeAt(time:number) {
  return Math.max(0,...syllables.map(s=>s.height*Math.max(0,1-Math.abs(time-s.at)/s.width)));
}
const envelopeOutline = Array.from({length:101},(_,i)=>[i*3.2,envelopeAt(i/100)] as const);
const envelopePath = 'M'+envelopeOutline.map(([x,level])=>x.toFixed(1)+' '+(48-level*37).toFixed(1)).join(' L')+' L320 50 L0 50 Z';
const currentVolume = 'max('+syllables.map(s=>
  'max(0, min((var(--oi-time) - '+(s.at-s.width).toFixed(3)+') / '+s.width+', ('+(s.at+s.width).toFixed(3)+' - var(--oi-time)) / '+s.width+')) * '+s.height
).join(', ')+')';

function VoiceScope({idle,level}:{idle:boolean;level:number}) {
  return <div className="oi-scope">
    <div className="oi-scope-title"><AudioLines size={14}/><b>Example voice level</b><small>Silent rehearsal</small></div>
    <svg viewBox="0 0 320 58" preserveAspectRatio="none" aria-hidden="true">
      <path className="oi-scope-grid" d="M0 9h320M0 28h320M0 48h320M80 2v49m80-49v49m80-49v49"/>
      <path className="oi-envelope" d={envelopePath} style={{transform:'scaleY('+(idle?0:level)+')'}}/>
    </svg>
    <i className="oi-scope-playhead"/>
    <div className="oi-scope-axis"><span>Quiet</span><span>Strongest syllable</span><span>Quiet</span></div>
  </div>;
}
function ReactivePortrait({framing,badCrop=false}:{framing:boolean;badCrop?:boolean}) {
  return <div className="oi-pose-monitor" data-panel="portrait" data-kind="portrait" data-framing={framing} data-clipped={badCrop}>
    <i className="oi-frame-notch n-tl"/><i className="oi-frame-notch n-tr"/><i className="oi-frame-notch n-bl"/><i className="oi-frame-notch n-br"/>
    <div className="oi-pose-frame"><div className="oi-sprite-stack" aria-hidden="true">
      <div className="oi-sprite-idle"><Avatar id="everyday-woman" reducedMotion/></div>
      <div className="oi-sprite-talk"><Avatar id="everyday-woman" talking amplitude={.75} reducedMotion/></div>
    </div></div>
    <span className="oi-nameplate">Everyday Lena</span>
  </div>;
}
function HeadStudio({index,framing}:{index:number;framing:boolean}) {
  const idle=index===0;
  const level=framing?1:[0,.43,1,.72][index]??1;
  const pose=framing?(index===2?'Emphatic':'Idle'):['Idle','Quiet','Emphatic','Normal'][index];
  const badCrop=framing&&index===0;
  return <div className="oi-head-studio" data-illustration={framing?'portrait-framing':'speech-pose-rehearsal'} data-idle={idle}
    style={{'--oi-gain':idle?0:level,'--oi-signal':currentVolume} as CSSProperties}>
    <aside className="oi-inspector" data-panel="controls">
      <h4>{framing?<Crop size={16}/>:<AudioLines size={16}/>}Edit talking head</h4>
      {framing?<><div className="oi-input">Head frame<b>Circle crop</b></div>
        <div className="oi-input">Portrait zoom<b>{badCrop?'165%':'110%'}</b><i className="oi-slider" style={{'--setting':badCrop?'.76':'.4'} as CSSProperties}/></div>
        <div className="oi-input">Portrait vertical offset<b>{badCrop?'30%':'0%'}</b><i className="oi-slider" style={{'--setting':badCrop?'.8':'.5'} as CSSProperties}/></div>
      </>:<><div className="oi-input">Preview talking level<b>{pose}</b></div>
        <div className="oi-pose-strip">{['Idle','Quiet','Normal','Emphatic'].map(item=><span key={item} data-selected={item===pose}>{item}</span>)}</div>
        <div className="oi-input">Voice sensitivity<b>100%</b></div></>}
      <span className="oi-command" data-current={index>0}>{framing&&index===2||!framing&&index===3?<><Check size={14}/>Apply head changes</>:<><AudioLines size={14}/>Preview speech motion</>}</span>
    </aside>
    <section className="oi-head-bench">
      <ReactivePortrait framing={framing} badCrop={badCrop}/>
      <VoiceScope idle={idle} level={level}/>
      <div className="oi-head-result">{framing?<CaptionRibbon good={!badCrop}>{badCrop?'Mouth falls outside the crop':'Eyes and mouth fit in the crop'}</CaptionRibbon>:
        <><span className="oi-level-indicator"><i/></span><span>{idle?'The resting pose stays closed.':'The mouth closes between syllables.'}</span></>}</div>
    </section>
  </div>;
}

/** Illustrations use the tour clock's inherited CSS variables and only example data. */
export function renderOverlayIllustration(scene:StreamerScene,beat:StreamerBeat):ReactElement|null {
  const index=scene.beats.indexOf(beat);
  switch(scene.id){
    case 'choose-a-design':return <TemplateEditor index={index}/>;
    case 'save-the-design':return <Publication index={index}/>;
    case 'add-the-browser-source':return <BrowserSource index={index}/>;
    case 'reorder-the-card':return <BlockOrder index={index}/>;
    case 'side-graphic':return <SideLayout index={index}/>;
    case 'check-placement':return <Placement index={index}/>;
    case 'speech-poses':return <HeadStudio index={index} framing={false}/>;
    case 'fit-the-face':return <HeadStudio index={index} framing/>;
    default:return null;
  }
}

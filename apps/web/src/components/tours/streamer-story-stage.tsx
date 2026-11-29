import type {CSSProperties, Ref} from 'react';
import {ArrowRight, AudioLines, Captions, Check, CirclePause, Image, List, Monitor, Radio, Settings2, ShieldAlert, Wallet} from 'lucide-react';
import {Avatar, avatars} from '../avatars';
import {OverlayTemplateThumbnail} from '../overlay-template-thumbnail';
import {overlayTemplates} from '@/lib/overlay-templates';
import type {StreamerBeat, StreamerPanel, StreamerScene} from '@/lib/tours/streamer-story';
import {renderAudioIllustration} from './streamer-audio-illustration';
import {streamerContentIllustration} from './streamer-content-illustration';
import {hasLiveWorkflowIllustration,LiveWorkflowIllustration} from './streamer-live-illustration';
import {renderOverlayIllustration} from './streamer-overlay-illustration';
import './streamer-story-stage.css';

const panelIcons = {list:List, form:Settings2, card:Wallet, overlay:Image, portrait:Radio,
  wave:AudioLines, meter:AudioLines, text:Captions, screen:Monitor};
const statusIcons = {active:Radio, good:Check, wait:CirclePause, stop:ShieldAlert};
const positions = {'Lower thirds':'bottom','Character cards':'left',Spotlights:'center',Captions:'bottom',Broadcast:'right'} as const;
const poseLevels:Record<string,number> = {idle:0,quiet:23,normal:53,emphatic:88};
const signal = [8,19,35,12,26,75,56,18,34,48,91,53,30,16,8,38,65,95,59,29,14,21,47,69,43,25,12,8];

function Wave({level, previous, playhead=false}:{level:number; previous:number; playhead?:boolean}) {
  return <div className="story-wave" aria-hidden="true" style={{'--level':level/100,'--previous-level':previous/100} as CSSProperties}>
    <svg viewBox="0 0 280 64" preserveAspectRatio="none">
      <path d="M0 32h280" stroke="currentColor" opacity=".25"/>
      <g>{signal.map((size,i)=><rect key={i} x={3+i*10} y={32-size*.3} width="5" height={size*.6} rx="2"/>)}</g>
    </svg>
    {playhead&&<i className="story-playhead"/>}
  </div>;
}

function StreamLandscape() {
  return <svg className="story-landscape" viewBox="0 0 480 250" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <path d="M0 132 L110 64 L172 112 L260 39 L336 96 L419 61 L480 100 V250 H0Z" fill="#b7c9e4"/>
    <path d="M0 170 L77 107 L181 154 L276 89 L363 132 L448 106 L480 121 V250 H0Z" fill="#8fa9cd"/>
    <path d="M0 179 Q98 155 181 185T337 169T480 179V250H0Z" fill="#557d97"/>
    <path d="M214 198 C290 178 371 179 480 198V250H18Z" fill="#8ab9c4"/>
    <path d="M214 214h66 M273 228h40 M356 215h86 M17 225h59" fill="none" stroke="#d4e6e4" strokeWidth="2" opacity=".75"/>
    <circle cx="389" cy="48" r="24" fill="#fff8df"/>
    <path d="M20 31V20H33 M447 20h13v11 M20 219v11h13 M447 230h13v-11" fill="none" stroke="white" strokeWidth="2" opacity=".72"/>
  </svg>;
}

function TextChange({before,after}:{before:string;after:string}) {
  let start=0,end=0;
  while(start<after.length&&before[start]===after[start])start++;
  while(end<before.length-start&&end<after.length-start&&before.at(-1-end)===after.at(-1-end))end++;
  const change=after.slice(start,after.length-end);
  if(!change)return after;
  return <>{after.slice(0,start)}<mark aria-label={change===' '?'Inserted space':undefined}>{change===' '?'\u00a0':change}</mark>{after.slice(after.length-end)}</>;
}

function Rows({panel,previous,compare}:{panel:StreamerPanel;previous?:StreamerPanel;compare?:StreamerPanel}) {
  return <div className="story-rows">{panel.items.map(([label,value,tone],index)=>{
    const oldIndex=previous?.items.findIndex(row=>row[0]===label)??-1;
    const old=oldIndex<0?undefined:previous?.items[oldIndex];
    const Status=tone&&statusIcons[tone];
    const earlier=panel.kind==='text'?(compare?.items[index]?.[1]??old?.[1]):undefined;
    return <div className="story-row" data-tone={tone} key={label+'-'+index}
      data-changed={!old||old[1]!==value||old[2]!==tone} style={{'--row-offset':oldIndex<0?0:oldIndex-index} as CSSProperties}>
      <span>{label}</span><strong>{earlier&&earlier!==value?<TextChange before={earlier} after={value}/>:value}</strong>{Status&&<Status size={15} aria-hidden="true"/>}
    </div>;
  })}</div>;
}

function StreamPanel({panel,previous}:{panel:StreamerPanel;previous?:StreamerPanel}) {
  const template=overlayTemplates.find(item=>item.id===panel.art);
  const design=template?.design;
  const variant=panel.variant;
  const wordEffect=variant==='word-reveal'||variant==='highlight'||variant==='typewriter';
  const position=variant==='top'||variant==='bottom'||variant==='center'?variant:(template?positions[template.format]:'bottom');
  const variantColor=variant==='lagoon'?'#0e514e':undefined;
  const message=wordEffect?panel.items.at(-1)?.[1]??'':'';
  const words=variant==='typewriter'?Array.from(message):message.split(' ');
  const highlighted=Math.min(words.length-1,Math.floor((panel.level??0)/100*words.length));
  const visibleItems=wordEffect?panel.items.slice(0,-1):panel.items;
  return <div className="story-stream" data-template={template?.id} data-position={position} data-variant={variant}
    style={{'--sample-ink':design?.caption_color??'#fff','--sample-bg':variantColor??design?.background_color??'#192947',
      '--sample-accent':variantColor?'#97ffdf':design?.accent??'#bde4ff'} as CSSProperties}>
    <StreamLandscape/>
    {variant!=='blank'&&<div className="story-stream-alert" data-arriving={!previous||previous.variant==='blank'||previous.art!==panel.art}>
      {variant==='gif'&&<svg className="story-stars" viewBox="0 0 180 70" aria-hidden="true" style={{opacity:(panel.level??62)/100}}><path d="M30 6l3 8 8 3-8 3-3 8-3-8-8-3 8-3z M133 30l3 7 8 3-8 3-3 7-3-7-8-3 8-3z M159 6l3 6 6 2-6 2-3 6-3-6-6-2 6-2z M8 51l2 5 6 2-6 2-2 5-2-5-6-2 6-2z" fill="currentColor"/></svg>}
      {design?.visualizer==='avatar'&&<Avatar id={design.avatar} talking={(panel.level??0)>0} amplitude={(panel.level??0)/100} reducedMotion/>}
      {design?.visualizer&&design.visualizer!=='avatar'&&design.visualizer!=='none'&&<Wave level={panel.level??65} previous={previous?.level??0}/>}
      <div><Rows panel={{...panel,items:visibleItems}} previous={previous}/>
        {wordEffect&&<p className="story-caption-words">
          <span className="sr-only">{message}</span>
          {words.map((word,index)=><span key={index} aria-hidden="true" style={{'--word-position':index/Math.max(1,words.length-1)} as CSSProperties}
            data-highlight={variant==='highlight'&&index===highlighted} data-pending={variant==='word-reveal'&&index>highlighted}>{word}{variant==='typewriter'?'':' '}</span>)}
        </p>}
      </div>
    </div>}
    {variant==='blank'&&panel.items.length>0&&<div className="story-stream-idle"><Rows panel={panel} previous={previous}/></div>}
  </div>;
}

function StoryPanel({panel,previous,compare,shift}:{panel:StreamerPanel;previous?:StreamerPanel;compare?:StreamerPanel;shift:number}) {
  const Icon=panelIcons[panel.kind];
  const level=panel.level??poseLevels[panel.variant??'']??(panel.kind==='wave'?65:0);
  const oldLevel=previous?.level??poseLevels[previous?.variant??'']??0;
  const motionStyle={'--panel-offset':shift,'--level':level/100,'--previous-level':oldLevel/100} as CSSProperties;
  const portrait=avatars.find(item=>item.id===panel.art);
  return <section className="story-panel" data-panel={panel.id} data-kind={panel.kind} data-new={!previous} data-variant={panel.variant}
    style={motionStyle} aria-label={panel.title}>
    <h4><Icon size={18} aria-hidden="true"/>{panel.title}</h4>
    {(panel.kind==='overlay'||panel.kind==='screen'&&(panel.art||panel.variant==='blank'))?<StreamPanel panel={panel} previous={previous}/>:
      <div className="story-panel-content">
        {panel.templates&&<div className="story-template-shelf">{panel.templates.map(id=>{
          const template=overlayTemplates.find(item=>item.id===id);
          return template&&<div className="story-template" key={id} data-selected={id===panel.art}>
            <OverlayTemplateThumbnail template={template}/><strong>{template.name}</strong>
          </div>;
        })}</div>}
        {panel.kind==='portrait'&&<div className="story-head" data-pose={panel.variant} data-level={level}>
          {portrait?<Avatar id={portrait.id} talking={level>0} amplitude={level/100} reducedMotion/>:
            <svg viewBox="0 0 110 110" role="img" aria-label="Sample uploaded portrait"><rect x="7" y="7" width="96" height="96" rx="16" fill="#e2ecfb"/><path d="M24 91q31-42 62 0" fill="#657cb1"/><circle cx="55" cy="46" r="22" fill="#ae684f"/><path d="M36 44q6-13 28-15l11 14q-1-27-20-27T36 44" fill="#273249"/><path d={level>20?'M48 55q7-7 14 0q-7 11-14 0':'M48 55q7 6 14 0'} fill={level>20?'#4c1b20':'none'} stroke="#4c1b20" strokeWidth="2"/></svg>}
          <Wave level={level} previous={oldLevel}/>
        </div>}
        {panel.kind==='wave'&&<Wave level={level} previous={oldLevel} playhead/>}
        {panel.kind==='meter'&&<div className="story-level" aria-hidden="true"><i/></div>}
        <Rows panel={panel} previous={previous} compare={compare}/>
      </div>}
  </section>;
}

export function StreamerStoryStage({scene,beat,previous,frameRef}:{scene:StreamerScene;beat:StreamerBeat;previous?:StreamerBeat;frameRef:Ref<HTMLDivElement>}) {
  const illustration=renderAudioIllustration(scene,beat)??renderOverlayIllustration(scene,beat)??streamerContentIllustration(scene,beat)??
    (hasLiveWorkflowIllustration(scene.id)?<LiveWorkflowIllustration scene={scene} beat={beat}/>:null);
  return <div className="streamer-story-stage" ref={frameRef} data-scene={scene.id} data-visual={scene.visual}
    data-beat={scene.beats.indexOf(beat)} data-illustrated={Boolean(illustration)} lang="en" translate="no">
    {illustration?<>
      {illustration}
      <div className="sr-only" aria-label="Illustrated screen state">
        {beat.panels.map(panel=><p key={panel.id}>{panel.title}. {panel.items.map(([label,value])=>`${label}: ${value}`).join('. ')}</p>)}
      </div>
    </>:<div className="streamer-story-panels" data-count={beat.panels.length}>
      {beat.panels.map((panel,index)=>{
        const previousIndex=previous?.panels.findIndex(item=>item.id===panel.id)??-1;
        return <div className="story-panel-slot" key={panel.id}>
          {scene.visual==='route'&&index>0&&<ArrowRight className="story-route-arrow" aria-hidden="true" size={20}/>}
          <StoryPanel panel={panel} previous={previous?.panels[previousIndex]}
            compare={panel.id==='prepared'?beat.panels.find(item=>item.id==='original'):undefined} shift={previousIndex<0?0:previousIndex-index}/>
        </div>;
      })}
    </div>}
  </div>;
}

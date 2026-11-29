'use client';
import {useEffect,useMemo,useRef,useState,type ReactNode} from 'react';
import {ArrowLeft,Check,ChevronRight,Dices,Grid2X2,Play,RotateCcw,Search,SlidersHorizontal} from 'lucide-react';
import type {Appearance,Donation} from '@/lib/api';
import {createTemplateDesign,originalVariation,overlayPresetNameTaken,overlayTemplates,palettes,suggestedPresetName,templateFormats,type OverlayTemplate,type Variation} from '@/lib/overlay-templates';
import {avatars} from './avatars';
import {blockNames} from '@/lib/overlay-blocks';
import {ChatDialog} from './chat-dialog';
import './overlay-design-library.css';
import {OverlayTemplateThumbnail} from './overlay-template-thumbnail';
export {OverlayTemplateThumbnail} from './overlay-template-thumbnail';

const sample:Donation={id:'template-preview',user:'Nova',amount:25,currency:'GBP',text:'That last round was incredible. Thanks for the stream!',profile_id:null,created_at:'2026-01-01T00:00:00Z'};
type Page='browse'|'preview'|'build';
type Props={
  initial:'browse'|'build'; initialTemplateId?:string; current:Appearance; target:string; close:()=>void;
  canAddPreset:boolean; presetNames:readonly string[]; apply:(design:Appearance,name:string,newPreset:boolean)=>void;
  renderPreview:(design:Appearance,donation:Donation,full:boolean,exiting:boolean)=>ReactNode;
};

function pick<T,>(items:readonly T[]):T{return items[Math.floor(Math.random()*items.length)];}
function searchKey(value:string){return value.trim().toLowerCase().normalize('NFD').replace(/\p{M}/gu,'').replace(/ł/g,'l');}

const shelfPicks=new Set(['night-frequency','arcade-ticket','pit-wall','first-class','cat-cafe','from-plock','shiba-mail',
  'dragon-keeper','golden-hour','encore','gift-receipt','quest-complete','clear-caption','open-subtitles','reading-ribbon',
  'silent-cinema','open-mic','after-hours','newswire','sideline-reporter']);
const templateSearch=new Map(overlayTemplates.map(t=>{
  const d=t.design,blocks=d.block_order??[];
  const graphic=blocks.includes('visual')?(d.visualizer==='avatar'?'Talking head '+(avatars.find(a=>a.id===d.avatar)?.name??''):d.visualizer):'';
  const palette=Object.values(palettes).find(p=>p.accent===d.accent)?.name;
  return [t.id,searchKey([t.name,t.format,t.description,graphic,palette,d.font_family,d.text_animation,...blocks.map(b=>blockNames[b])].join(' '))];
}));

export function OverlayDesignLibrary({initial,initialTemplateId,current,target,canAddPreset,presetNames,close,apply,renderPreview}:Props){
  const startingTemplate=overlayTemplates.find(t=>t.id===initialTemplateId);
  const [page,setPage]=useState<Page>(startingTemplate?'preview':initial);
  const [category,setCategory]=useState('All'),[search,setSearch]=useState('');
  const draftTemplate={id:'draft',name:target,format:null,description:'Your current overlay draft.',design:current};
  const [selectedId,setSelectedId]=useState(startingTemplate?.id??'draft');
  const selected=selectedId==='draft'?draftTemplate:overlayTemplates.find(item=>item.id===selectedId)!;
  const [variations,setVariations]=useState<Record<string,Variation>>({});
  const variation=variations[selectedId]??originalVariation;
  const customized=Object.values(variation).some(value=>value!=='original');
  const [keepArt,setKeepArt]=useState(true),[full,setFull]=useState(false);
  const [sampleText,setSampleText]=useState(sample.text),[play,setPlay]=useState(0);
  const [ending,setEnding]=useState(0);
  const [previewText,setPreviewText]=useState(false);
  const [newPreset,setNewPreset]=useState(false),[presetName,setPresetName]=useState<string|null>(null);
  const lastPage=useRef(page);
  const lastCard=useRef(startingTemplate?.id);
  useEffect(()=>{
    if(lastPage.current===page)return;
    lastPage.current=page;
    if(page==='browse'&&lastCard.current){
      const card=document.getElementById('template-card-'+lastCard.current);
      if(card){card.focus({preventScroll:true});card.scrollIntoView({block:'nearest'});return;}
    }
    const heading=document.getElementById('overlay-design-library-title');
    heading?.closest('dialog')?.scrollTo(0,0);heading?.focus({preventScroll:true});
  },[page]);
  const hasArt=Boolean(current.custom_assets.length||current.background_asset||current.sticker_asset);
  const design=createTemplateDesign(selected,variation,current,keepArt);
  useEffect(()=>{
    if(!play)return;
    const leave=setTimeout(()=>setEnding(play),3000);
    const reset=setTimeout(()=>setPlay(0),3000+(design.exit_animation==='none'?0:design.exit_ms));
    return ()=>{clearTimeout(leave);clearTimeout(reset);};
  },[play,design.exit_ms,design.exit_animation]);
  const donation=useMemo(()=>({...sample,text:sampleText.trim()||sample.text,...(play?{id:'template-'+play,delivered_at:new Date(play).toISOString(),display_seconds:3}:{})}),[play,sampleText]);
  const query=searchKey(search);
  const filtered=overlayTemplates.filter(t=>(category==='All'||t.format===category)&&
    query.split(/\s+/).every(word=>templateSearch.get(t.id)?.includes(word)));
  const shelves=category==='All'&&!query;
  function show(template:OverlayTemplate){
    lastCard.current=template.id;
    setSelectedId(template.id);setPage('preview');setFull(false);setPlay(0);
  }
  function changeStartingTemplate(id:string){
    // Carry the current combination to a fresh template. Revisiting a template
    // restores the adjustments the streamer already tried on that design.
    setVariations(existing=>existing[id]?existing:{...existing,[id]:variation});
    lastCard.current=id==='draft'?undefined:id;
    setSelectedId(id);setPlay(0);
  }
  function openShelf(format:string){
    setCategory(format);
    requestAnimationFrame(()=>document.getElementById('template-category-'+format.replaceAll(' ','-'))?.focus());
  }
  function cards(templates:OverlayTemplate[],categorized:boolean){
    return <div className="template-grid">{templates.map(template=><button type="button" key={template.id} id={'template-card-'+template.id} aria-label={'Preview '+template.name} onClick={()=>show(template)}>
      <OverlayTemplateThumbnail template={template}/><span className="template-card-label"><span>{!categorized&&<small>{template.format}</small>}<strong>{template.name}</strong></span><ChevronRight size={15}/></span>
    </button>)}</div>;
  }
  function changeVariation(patch:Partial<Variation>){
    setVariations(existing=>({...existing,[selectedId]:{...(existing[selectedId]??originalVariation),...patch}}));
    setPlay(0);
  }
  function remix(){
    const palette=pick(Object.keys(palettes) as (keyof typeof palettes)[]);
    changeVariation({format:pick(templateFormats),palette,energy:pick(['quiet','rhythmic','punchy','still'] as const),graphic:pick(['avatar','bars','waveform','circle','text'] as const)});
  }
  const name=customized||selectedId==='draft'?`${selected.name} variation`:selected.name;
  const displayName=presetName??suggestedPresetName(name,presetNames);
  const duplicate=newPreset&&overlayPresetNameTaken(displayName,presetNames);
  return <ChatDialog id="overlay-design-library" eyebrow="OVERLAY DESIGN" title={page==='browse'?'Template library':page==='build'?'Remix this design':selected.name} closeLabel="Close design library" onClose={close}>
    {page==='browse'?<>
      <div className="template-search" data-guide-navigation="template-browse"><label><Search size={16}/> <span className="sr-only">Search overlay templates</span><input id="overlay-template-search" type="search" value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search templates"/></label>
        <button type="button" className="button" onClick={()=>setPage('build')}><SlidersHorizontal size={15}/>Remix this design</button></div>
      <div className="template-categories" data-guide-navigation="template-categories" role="group" aria-label="Template categories">{['All',...templateFormats].map(format=>
        <button type="button" key={format} id={'template-category-'+format.replaceAll(' ','-')} aria-pressed={category===format} onClick={()=>setCategory(format)}>{format}</button>)}</div>
      {shelves?templateFormats.map(format=>{
        const group=filtered.filter(t=>t.format===format);
        return <section className="template-shelf" key={format} aria-label={format+' templates'}>
          <div className="template-shelf-heading"><h3>{format}</h3>
            <button className="text-button" type="button" aria-label={'See all '+group.length+' '+format.toLowerCase()+' templates'} onClick={()=>openShelf(format)}>See all {group.length}<ChevronRight size={14}/></button></div>
          {cards(group.filter(t=>shelfPicks.has(t.id)),true)}
        </section>;
      }):<>
        {filtered.length>0&&<p className="template-count" role="status">{filtered.length} {filtered.length===1?'template':'templates'}{category==='All'?'':' · '+category}</p>}
        {cards(filtered,category!=='All')}
      </>}
      {!filtered.length&&<p className="template-no-results" role="status">No matching templates. <button type="button" className="text-button" onClick={()=>{setCategory('All');setSearch('');document.getElementById('overlay-template-search')?.focus();}}>Show all templates</button></p>}
    </>:<>
      <div className="template-detail-nav" data-guide-navigation={`template-${page}`}><button type="button" className="text-button" onClick={()=>{setPlay(0);setPage('browse');}}><ArrowLeft size={15}/>All templates</button>
        {page==='build'?<button type="button" className="text-button" onClick={()=>setPage('preview')}><Grid2X2 size={15}/>View full preview</button>:
          <button type="button" className="button" onClick={()=>setPage('build')}><SlidersHorizontal size={15}/>Customize</button>}</div>
      {page==='preview'&&!customized&&<p className="template-description">{selected.description}</p>}
      <div className={page==='build'?'template-workbench is-customizing':'template-workbench'}>
        <section className="template-live-proof" aria-label="Private template preview">
          <h3>{customized?'Private preview with your adjustments':'Private preview'}</h3>
          <div className="checker-canvas template-design-canvas">{renderPreview(design,donation,full,play>0&&ending===play)}</div>
          <div className="template-preview-actions">
            <button type="button" className="text-button" onClick={()=>setPlay(Date.now())}><Play size={14}/>Replay motion</button>
            <button type="button" className="text-button" aria-pressed={full} onClick={()=>setFull(f=>!f)}><Grid2X2 size={14}/>{full?'Show detail':'Show on canvas'}</button>
            <button type="button" className="text-button" aria-expanded={previewText} onClick={()=>setPreviewText(v=>!v)}>Sample message</button>
          </div>
          {previewText&&<label className="template-sample">Preview message<input value={sampleText} maxLength={500} onChange={e=>setSampleText(e.target.value)}/></label>}
        </section>
      {page==='build'&&<div className="variation-controls">
        <label className="variation-start">Starting template<select value={selected.id} onChange={e=>changeStartingTemplate(e.target.value)}><option value="draft">Current draft · {target}</option>{templateFormats.map(format=><optgroup key={format} label={format}>{overlayTemplates.filter(t=>t.format===format).map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</optgroup>)}</select></label>
        <label>Layout<select value={variation.format} onChange={e=>changeVariation({format:e.target.value as Variation['format']})}><option value="original">From template</option>{templateFormats.map(f=><option key={f}>{f}</option>)}</select></label>
        <label><span id="variation-palette-label" className="variation-palette-label">Color palette<span className="variation-palette-colors" aria-hidden="true">{[design.background_color,design.accent,design.caption_color??'#ffffff'].map((color,index)=><i key={index} style={{backgroundColor:color}}/>)}</span></span><select aria-labelledby="variation-palette-label" value={variation.palette} onChange={e=>changeVariation({palette:e.target.value as Variation['palette']})}><option value="original">From template</option>{Object.entries(palettes).map(([id,p])=><option key={id} value={id}>{p.name}</option>)}</select></label>
        <label>Motion style<select value={variation.energy} onChange={e=>changeVariation({energy:e.target.value as Variation['energy']})}><option value="original">From template</option><option value="quiet">Gentle</option><option value="rhythmic">Rhythmic</option><option value="punchy">Punchy</option><option value="still">Still</option></select></label>
        <label>Graphic<select value={variation.graphic} onChange={e=>changeVariation({graphic:e.target.value as Variation['graphic']})}><option value="original">From template</option><option value="avatar">Talking head</option><option value="bars">Voice bars</option><option value="circle">Pulse circle</option><option value="waveform">Frequency spectrum</option><option value="text">Text only</option></select></label>
        <div className="variation-actions"><button type="button" className="button" onClick={remix}><Dices size={15}/>Try a combination</button>
          <button type="button" className="text-button" disabled={!customized} onClick={()=>changeVariation(originalVariation)}><RotateCcw size={14}/>Reset adjustments</button></div>
      </div>}
      </div>
      {hasArt&&<div className="template-art-option"><label><input type="checkbox" checked={keepArt} onChange={e=>setKeepArt(e.target.checked)}/>Keep my uploaded artwork</label></div>}
      <div className="template-transfer"><div className="template-destination">
        <label>Apply design to<select value={newPreset?'new':'current'} onChange={e=>setNewPreset(e.target.value==='new')}><option value="current">{target} · current draft</option><option value="new" disabled={!canAddPreset}>{canAddPreset?'New named preset':'Preset library full (20)'}</option></select></label>
        {newPreset&&<div><label>New preset name<input maxLength={80} value={displayName} aria-invalid={duplicate||undefined} aria-describedby={duplicate?'overlay-preset-name-error':undefined} onChange={e=>setPresetName(e.target.value)}/></label>
          {duplicate&&<small id="overlay-preset-name-error" role="status">This name is already used. Choose a different name so you can find this preset in Voice rules.</small>}</div>}
      </div>
      <div className="template-apply"><span id="template-publish-help">Choose <strong>Save changes</strong> in the editor when you’re ready to publish.</span>
        <button type="button" className="button primary" aria-describedby="template-publish-help" disabled={newPreset&&(!canAddPreset||!displayName.trim()||duplicate)} onClick={()=>apply(design,newPreset?displayName.trim():name,newPreset)}><Check size={15}/>{newPreset?'Create preset in draft':'Use this design in draft'}</button>
      </div></div>
    </>}
  </ChatDialog>;
}

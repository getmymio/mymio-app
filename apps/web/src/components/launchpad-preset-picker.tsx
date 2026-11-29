'use client';

import {useEffect,useRef,useState,type RefObject} from 'react';
import {ArrowLeft,AudioLines,Plus,Search,Settings2,X} from 'lucide-react';
import {LaunchpadDialog} from './launchpad-device';
import {LarynxCycleFields,LarynxPresetOptions,LarynxTargetFields} from './launchpad-larynx-fields';
import {buildLarynxControlKit,larynxKitControls,padPresets,padPresetCategories,type LarynxKitControl,type PadPreset,type PadPresetCategory,type PadPresetStarter} from './launchpad-presets';
import {tileColor,tileIcon} from './launchpad-tiles';
import {padError,padId,type PadCommand,type PadState,type PadTile} from './launchpad-types';
import './launchpad-preset-picker.css';

const kitName='Larynx-FX control kit';
const kitDescription='Set up next, previous, enable and bypass buttons together for one input and filter.';
const searchText=(text:string)=>text.toLowerCase().normalize('NFKD').replace(/\p{M}/gu,'').replace(/[^\p{L}\p{N}]+/gu,' ').trim();

export function LaunchpadPresetPicker({state,boardName,compact,unavailable,availableSlots,command,onClose,onAdd,onAddMany,onCustomize}:{
  state:PadState;boardName:string;compact:boolean;unavailable?:string;availableSlots:number;command:PadCommand;
  onClose:()=>void;onAdd:(tile:PadTile)=>Promise<void>;onAddMany:(tiles:PadTile[])=>Promise<void>;onCustomize:(starter?:PadPresetStarter)=>void;
}){
  const [query,setQuery]=useState('');
  const [category,setCategory]=useState<PadPresetCategory|null>(null);
  const [showingKit,setShowingKit]=useState(false);
  const [adding,setAdding]=useState<string|null>(null);
  const [error,setError]=useState('');
  const search=useRef<HTMLInputElement>(null);
  const backFromKit=useRef<HTMLButtonElement>(null);
  const sending=useRef(false);
  const available=padPresets.filter(preset=>(!preset.available||preset.available(state))&&(!preset.larynx||state.larynx_fx_controls)
    &&(!preset.advancedBehavior||state.toggle_positions!==undefined||preset.liveToggle&&state.live_state_buttons)
    &&(!preset.inputBehavior||state.input_buttons));
  const categories=padPresetCategories.filter(group=>available.some(preset=>preset.category===group));
  const normalized=searchText(query);
  const words=normalized.split(' ').filter(Boolean);
  function matchesSearch(text:string){
    const searchable=searchText(text);
    const fused=searchable.replaceAll(' ','');
    return words.every(word=>searchable.includes(word)||fused.includes(word));
  }
  const supportsKit=Boolean(state.larynx_fx_controls);
  const showKitCard=supportsKit&&(!category||category==='Larynx-FX')&&matchesSearch(kitName+' '+kitDescription+' voice effects rotation clean');
  const matches=available.filter(preset=>{
    if(category&&preset.category!==category)return false;
    return matchesSearch([preset.name,preset.description,preset.category,...(preset.terms??[])].join(' '));
  });
  function relevance(name:string){
    const value=searchText(name);
    return value===normalized?0:value.startsWith(normalized)?1:value.includes(normalized)?2:3;
  }
  if(normalized)matches.sort((a,b)=>relevance(a.name)-relevance(b.name));
  const count=matches.length+Number(showKitCard);

  useEffect(()=>{search.current?.closest('.lp-dialog-body')?.scrollTo({top:0});},[query,category]);

  async function save(id:string,action:()=>Promise<void>){
    if(sending.current||unavailable)return;
    sending.current=true;
    setAdding(id);
    setError('');
    try{await action();}
    catch(reason){setError(padError(reason));}
    finally{sending.current=false;setAdding(null);}
  }

  async function choose(preset:PadPreset){
    if(sending.current||unavailable)return;
    setError('');
    if(preset.setup){
      onCustomize({tile:{...preset.build(state),id:padId()},instruction:preset.setup,sharedTarget:preset.sharedTarget});
      return;
    }
    await save(preset.id,()=>onAdd({...preset.build(state),id:padId()}));
  }

  const blocked=Boolean(adding||unavailable);
  const kitOpen=showingKit&&supportsKit;
  const initialFocus=kitOpen?backFromKit:compact?undefined:search;
  return <LaunchpadDialog title={kitOpen?kitName:'Add button'} compact={compact} closeDisabled={Boolean(adding)} initialFocus={initialFocus} onClose={onClose}>
    {kitOpen?<LarynxKitSetup state={state} command={command} availableSlots={availableSlots} boardName={boardName} blocked={blocked}
      adding={adding==='larynx-kit'} error={error||unavailable} backButton={backFromKit} onBack={()=>{setError('');setShowingKit(false);}}
      onAdd={tiles=>void save('larynx-kit',()=>onAddMany(tiles))}/>:<div className="lp-presets">
      <div className="lp-presets-top">
        <p>Choose a button for <strong>{boardName}</strong>.</p>
        <button type="button" className="lp-button" disabled={blocked} onClick={()=>onCustomize()}><Plus size={17}/>Blank button</button>
      </div>
      <div className="lp-presets-filters">
        <div className="lp-presets-search">
          <Search size={17} aria-hidden="true"/>
          <input type="search" aria-label="Search presets" placeholder="Search presets" value={query} ref={search}
            onChange={event=>setQuery(event.target.value)}/>
          {query&&<button type="button" className="lp-icon" aria-label="Clear search" onClick={()=>{setQuery('');search.current?.focus();}}><X size={16}/></button>}
        </div>
        <div className="lp-presets-categories" role="group" aria-label="Preset categories">
          <button type="button" aria-pressed={category===null} onClick={()=>setCategory(null)}>All</button>
          {categories.map(group=><button type="button" key={group} aria-pressed={group===category} onClick={()=>setCategory(group)}>{group}</button>)}
        </div>
      </div>
      {unavailable&&<p role="status" className="lp-notice">{unavailable}</p>}
      {error&&<p role="alert" className="lp-error">{error}</p>}
      <p role="status" className="lp-presets-count">{count===0?'No presets match.':`${count} ${showKitCard?'results':count===1?'preset':'presets'}`}</p>
      {showKitCard&&<div className="lp-preset-kit-card">
        <span className="lp-preset-icon" style={{color:tileColor('violet')}} aria-hidden="true"><AudioLines size={20}/></span>
        <div className="lp-preset-copy"><strong>{kitName}</strong><p>{kitDescription}</p></div>
        <button type="button" className="lp-button" aria-label={'Set up '+kitName} disabled={blocked}
          onClick={()=>{setError('');setShowingKit(true);}}><Settings2 size={15}/>Set up kit</button>
      </div>}
      {matches.length>0&&<div className="lp-presets-results" role="region" aria-label="Button presets">
        {categories.map(group=>{
          const presets=matches.filter(preset=>preset.category===group);
          if(!presets.length)return null;
          return <section key={group} className="lp-presets-section" aria-label={group}>
            {category===null&&<h3>{group}</h3>}
            {(group==='OBS'||group==='Larynx-FX')&&state.obs.status!=='connected'&&
              <p className="lp-presets-prerequisite">Connect OBS in Streamer before using these buttons.</p>}
            <ul>{presets.map(preset=>{
              const Icon=tileIcon(preset.icon);
              const verb=preset.setup?'Set up':'Add';
              const readiness=preset.readiness?.(state);
              return <li key={preset.id}>
                <span className="lp-preset-icon" style={{color:tileColor(preset.color)}} aria-hidden="true"><Icon size={20}/></span>
                <div className="lp-preset-copy"><strong>{preset.name}</strong><p>{preset.description}</p>
                  {readiness&&<p className="lp-presets-prerequisite">{readiness}</p>}
                </div>
                <button type="button" className="lp-button" disabled={blocked} aria-label={`${verb} ${preset.name}`}
                  aria-busy={adding===preset.id||undefined} onClick={()=>void choose(preset)}>
                  {preset.setup?<Settings2 size={15}/>:<Plus size={15}/>} {adding===preset.id?'Adding…':verb}
                </button>
              </li>;
            })}</ul>
          </section>;
        })}
      </div>}
      {count===0&&<button type="button" className="lp-link" onClick={()=>{setQuery('');setCategory(null);search.current?.focus();}}>Clear filters</button>}
    </div>}
  </LaunchpadDialog>;
}

function LarynxKitSetup({state,command,availableSlots,boardName,blocked,adding,error,backButton,onBack,onAdd}:{
  state:PadState;command:PadCommand;availableSlots:number;boardName:string;blocked:boolean;adding:boolean;error?:string;
  backButton:RefObject<HTMLButtonElement|null>;onBack:()=>void;onAdd:(tiles:PadTile[])=>void;
}){
  const [target,setTarget]=useState({source:'',filterName:''});
  const [validTarget,setValidTarget]=useState(false);
  const [presets,setPresets]=useState<number[]>([]);
  const [favorite,setFavorite]=useState(1);
  const [controls,setControls]=useState<LarynxKitControl[]>(()=>larynxKitControls.filter(control=>control.initial).slice(0,availableSlots).map(control=>control.id));
  const rotationSelected=controls.includes('next')||controls.includes('previous');
  const invalidCount=!controls.length||controls.length>availableSlots;
  const addLabel=controls.length?`Add ${controls.length} ${controls.length===1?'button':'buttons'}`:'Add buttons';
  function toggleControl(id:LarynxKitControl){
    setControls(previous=>previous.includes(id)?previous.filter(value=>value!==id):[...previous,id]);
  }
  return <form className="lp-preset-kit lp-editor" onSubmit={event=>{
    event.preventDefault();
    if(blocked||invalidCount||!validTarget||state.obs.status!=='connected')return;
    onAdd(buildLarynxControlKit({...target,presets,favorite,controls}).map(tile=>({...tile,id:padId()})));
  }}>
    <button type="button" className="lp-link" ref={backButton} disabled={adding} onClick={onBack}><ArrowLeft size={15}/>Back to presets</button>
    <p>Choose one OBS filter for the buttons you want on <strong>{boardName}</strong>. You can edit them separately after adding them.</p>
    <LarynxTargetFields {...target} onChange={(source,filterName)=>setTarget({source,filterName})} state={state} command={command}
      requireDetected onValidityChange={setValidTarget}/>
    <fieldset className="lp-preset-kit-options" aria-describedby="lp-kit-slots" disabled={adding}>
      <legend>Buttons to add</legend>
      <p id="lp-kit-slots" role="status">{controls.length} selected, {availableSlots} open {availableSlots===1?'slot':'slots'}</p>
      <div className="lp-preset-kit-checks">{larynxKitControls.filter(control=>control.id!=='hold-bypass'||state.toggle_positions!==undefined).map(control=>{
        const chosen=controls.includes(control.id);
        return <label key={control.id}><input type="checkbox" checked={chosen} disabled={!chosen&&controls.length>=availableSlots}
          onChange={()=>toggleControl(control.id)}/><span><strong>{control.label}</strong><small>{control.description}</small></span></label>;
      })}</div>
    </fieldset>
    {rotationSelected&&<fieldset className="lp-preset-kit-options" disabled={adding}>
      <legend>Shared rotation</legend>
      <LarynxCycleFields step={{action:'obs_larynx_cycle',source:target.source,filter_name:target.filterName,direction:'next',presets}}
        showDirection={false} change={step=>setPresets(step.presets)}/>
    </fieldset>}
    {controls.includes('favorite')&&<label>Favourite effect<select value={favorite} disabled={adding} onChange={event=>setFavorite(Number(event.target.value))}>
      <LarynxPresetOptions/>
    </select></label>}
    {error&&<p role="alert" className="lp-error">{error}</p>}
    <footer className="lp-actions"><button type="submit" className="lp-primary" disabled={blocked||invalidCount||!validTarget||state.obs.status!=='connected'}>
      <Plus size={16}/>{adding?'Adding…':addLabel}
    </button></footer>
  </form>;
}

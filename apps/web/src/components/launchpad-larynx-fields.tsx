import {useEffect,useId,useState} from 'react';
import {ArrowDown,ArrowUp,Plus,Trash2} from 'lucide-react';
import {defaultLarynxFilter,larynxPresets} from './larynx-presets';
import {padError,type PadCommand,type PadState,type PadStep} from './launchpad-types';

type NameLookup={names:string[];error?:string};

export function LarynxTargetFields({source,filterName,onChange,state,command,onValidityChange,requireDetected=false}:{
  source:string;filterName:string;onChange:(source:string,filterName:string)=>void;
  state:PadState;command:PadCommand;onValidityChange?:(valid:boolean)=>void;requireDetected?:boolean;
}){
  const id=useId();
  const connected=state.obs.status==='connected';
  const [inputs,setInputs]=useState<NameLookup|null>(null);
  const [filters,setFilters]=useState<(NameLookup&{source:string})|null>(null);
  const [refresh,setRefresh]=useState(0);
  useEffect(()=>{
    setInputs(null);setFilters(null);
    if(!connected)return;
    let current=true;
    command<{inputs?:string[]}>('obs_targets',{}).then(result=>{
      if(current)setInputs({names:result.inputs??[]});
    }).catch(error=>{if(current)setInputs({names:[],error:padError(error)});});
    return()=>{current=false;};
  },[command,connected,refresh]);

  const readFilters=connected&&source&&(!inputs||inputs.error||inputs.names.includes(source));
  useEffect(()=>{
    if(!readFilters||!state.larynx_fx_controls)return;
    let current=true;
    const timer=setTimeout(()=>{
      command<{filters:string[]}>('obs_larynx_filters',{source}).then(result=>{
        if(current)setFilters({source,names:result.filters});
      }).catch(error=>{if(current)setFilters({source,names:[],error:padError(error)});});
    },200);
    return()=>{current=false;clearTimeout(timer);};
  },[command,readFilters,refresh,source,state.larynx_fx_controls]);

  const selected=readFilters&&filters?.source===source?filters:null;
  const onlyFilter=selected?.names.length===1?selected.names[0]:null;
  useEffect(()=>{
    if(onlyFilter&&onlyFilter!==filterName&&(!filterName||filterName===defaultLarynxFilter))onChange(source,onlyFilter);
  },[filterName,onlyFilter,onChange,source]);
  const valid=Boolean(source.trim()&&filterName.trim()&&(!requireDetected||connected&&selected?.names.includes(filterName)));
  useEffect(()=>{onValidityChange?.(valid);},[onValidityChange,valid]);

  const note=!connected?'Connect OBS in Streamer to discover audio inputs and effects.':inputs?.error||selected?.error||
    (inputs&&!inputs.names.length?'Create an audio input in OBS first.':
      source&&inputs&&!inputs.names.includes(source)?'Choose an audio input from OBS.':
      selected&&!selected.names.length?'Add a Larynx-FX filter to this input in OBS, then refresh.':
      selected&&filterName&&!selected.names.includes(filterName)?'Choose the filter name shown in OBS.':null);
  return <div className="lp-larynx-target">
    {requireDetected?<>
      <label>Audio input<select required disabled={!inputs?.names.length} value={source} onChange={event=>onChange(event.target.value,'')}>
        <option value="">{connected&&!inputs?'Reading OBS inputs…':'Choose your OBS microphone'}</option>
        {inputs?.names.map(name=><option key={name} value={name}>{name}</option>)}
      </select></label>
      <label>OBS filter name<select required disabled={!selected?.names.length} value={filterName} onChange={event=>onChange(source,event.target.value)}>
        <option value="">{readFilters&&!selected?'Reading filters…':'Choose a Larynx-FX filter'}</option>
        {selected?.names.map(name=><option key={name} value={name}>{name}</option>)}
      </select></label>
    </>:<>
      <label>Audio input<input list={id+'-inputs'} required value={source} placeholder="Choose your OBS microphone" onChange={event=>onChange(event.target.value,filterName)}/></label>
      <datalist id={id+'-inputs'}>{inputs?.names.map(name=><option key={name} value={name}/>)}</datalist>
      {!source&&inputs?.names.length===1&&<button type="button" className="lp-link" onClick={()=>onChange(inputs.names[0],filterName)}>Use {inputs.names[0]}</button>}
      <label>OBS filter name<input list={id+'-filters'} required value={filterName} placeholder="Choose a Larynx-FX filter" onChange={event=>onChange(source,event.target.value)}/></label>
      <datalist id={id+'-filters'}>{selected?.names.map(name=><option key={name} value={name}/>)}</datalist>
    </>}
    {note&&<p role="status">{note}</p>}
    {connected&&(inputs?.error||inputs?.names.length===0||selected?.error||selected?.names.length===0)&&<button type="button" className="lp-link" onClick={()=>setRefresh(value=>value+1)}>Refresh OBS targets</button>}
  </div>;
}

const families=[['Clean voice',0,1],['Robots and sci-fi',1,9],['Fantasy characters',9,17],['Radio and speakers',17,25],
  ['Character voices',25,33],['Spaces and distance',33,38],['Special effects',38,larynxPresets.length]] as const;

export function LarynxPresetOptions({selected=[],current}:{selected?:number[];current?:number}){
  return families.map(([family,first,end])=><optgroup key={family} label={family}>
    {larynxPresets.slice(first,end).map((name,offset)=>{
      const index=first+offset;
      return <option value={index} key={index} disabled={index!==current&&selected.includes(index)}>{name}</option>;
    })}
  </optgroup>);
}

type CycleStep=Extract<PadStep,{action:'obs_larynx_cycle'}>;

export function LarynxCycleFields({step,change,showDirection=true}:{step:CycleStep;change:(step:CycleStep)=>void;showDirection?:boolean}){
  const {presets,direction}=step;
  const custom=presets.length>0;
  const nextAvailable=larynxPresets.findIndex((_,i)=>!presets.includes(i));
  function move(index:number,by:number){
    const ordered=presets.slice();
    const to=index+by;
    [ordered[index],ordered[to]]=[ordered[to],ordered[index]];
    change({...step,presets:ordered});
  }

  return <>
    <div className="lp-editor-grid">
      <label>Effect order<select value={custom?'custom':'all'} onChange={event=>change({...step,presets:event.target.value==='custom'?[1,2]:[]})}>
        <option value="all">All built-in effects</option><option value="custom">Custom order</option>
      </select></label>
      {showDirection&&<label>Direction<select value={direction} onChange={event=>change({...step,direction:event.target.value==='previous'?'previous':'next'})}>
        <option value="next">Next effect</option><option value="previous">Previous effect</option>
      </select></label>}
    </div>
    {custom&&<div className="lp-larynx-order">
      {presets.map((preset,index)=><div key={index} className="lp-larynx-effect">
        <label>Effect {index+1}<select value={preset} onChange={event=>change({...step,presets:presets.map((value,i)=>i===index?Number(event.target.value):value)})}>
          <LarynxPresetOptions selected={presets} current={preset}/>
        </select></label>
        <div className="lp-editor-option-tools">
          <button type="button" className="lp-icon" aria-label={`Move effect ${index+1} earlier`} disabled={index===0} onClick={()=>move(index,-1)}><ArrowUp size={16}/></button>
          <button type="button" className="lp-icon" aria-label={`Move effect ${index+1} later`} disabled={index===presets.length-1} onClick={()=>move(index,1)}><ArrowDown size={16}/></button>
          <button type="button" className="lp-icon" aria-label={`Remove effect ${index+1}`} disabled={presets.length<=2} onClick={()=>change({...step,presets:presets.filter((_,i)=>i!==index)})}><Trash2 size={16}/></button>
        </div>
      </div>)}
      {nextAvailable!==-1&&<button type="button" className="lp-button" onClick={()=>change({...step,presets:[...presets,nextAvailable]})}><Plus size={16}/>Add effect</button>}
    </div>}
    <p>Starts from the effect selected in OBS and wraps around. Selecting an effect turns it on.</p>
  </>;
}

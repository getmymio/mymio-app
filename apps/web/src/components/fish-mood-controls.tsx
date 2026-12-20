'use client';

import {useId} from 'react';
import {DEFAULT_FISH_MOOD_INTENSITY,FISH_MOODS,fishMoodSummary,isFishMood,type FishMoodSettings} from '@/lib/speech-expression';
import './fish-mood-controls.css';

type Props={
  value:FishMoodSettings;
  onChange:(value:FishMoodSettings)=>void;
  allowInherit?:boolean;
  inherited?:FishMoodSettings|null;
  disabled?:boolean;
};

export function FishMoodControls({value,onChange,allowInherit=false,inherited,disabled}:Props){
  const descriptionId=useId();
  const mood=value.mood??(allowInherit?'':'balanced');
  const intensity=value.mood_intensity??inherited?.mood_intensity??DEFAULT_FISH_MOOD_INTENSITY;
  return <div className="fish-mood-controls">
    <div className="fish-mood-fields">
      <label>{allowInherit?'Test mood':'Current mood'}<select value={mood} disabled={disabled} aria-describedby={descriptionId} onChange={event=>{
        const selected=event.target.value;
        onChange(isFishMood(selected)?{mood:selected,mood_intensity:intensity}:{mood:undefined,mood_intensity:undefined});
      }}>
        {allowInherit&&<option value="">Use current mood{inherited?` · ${fishMoodSummary(inherited)}`:''}</option>}
        {Object.entries(FISH_MOODS).map(([id,label])=><option key={id} value={id}>{label}</option>)}
      </select></label>
      {mood&&mood!=='balanced'&&<label><span>Mood strength <span className="fish-mood-percent" aria-hidden="true">{intensity}%</span></span>
        <input type="range" min={0} max={100} step={1} value={intensity} disabled={disabled} aria-label="Mood strength" aria-valuetext={intensity===0?'0%, mood off':`${intensity}%`} onChange={event=>onChange({mood,mood_intensity:Number(event.target.value)})}/>
      </label>}
    </div>
    <p id={descriptionId} className="muted">{allowInherit?'Shape the vocal tone and energy for this private test. Applies to Fish Audio voices.':'Shape the vocal tone and energy in new alerts and persona replies using Fish Audio voices.'}</p>
  </div>;
}

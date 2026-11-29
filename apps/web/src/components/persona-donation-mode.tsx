'use client';

import {useId} from 'react';
import {personaDonationLabels,type PersonaDonationFallback,type PersonaDonationMode,type PersonaDonationSettings} from '@/lib/live-chat';
import './persona-donation-mode.css';

const modes:PersonaDonationMode[]=['impersonator','commentator','answerer'];
const fallbacks:PersonaDonationFallback[]=['read','impersonator','commentator'];
const descriptions:Record<PersonaDonationMode,string>={
  impersonator:'The persona retells each donation in character, keeping the viewer’s meaning.',
  commentator:'Mymio reads the donation, then adds a separate in-character comment.',
  answerer:'The persona answers donations that begin with an enabled Question tag, such as [q].',
};

export function PersonaDonationModeFields({value,onChange,disabled=false}:{value:PersonaDonationSettings;onChange:(patch:PersonaDonationSettings)=>void;disabled?:boolean}){
  const help=useId();
  const mode=value.donation_mode??null;
  return <div className="persona-donation-fields">
    <label>Donation mode
      <select value={mode??''} disabled={disabled} aria-describedby={help} onChange={event=>onChange({donation_mode:event.currentTarget.value as PersonaDonationMode})}>
        {!mode&&<option value="" disabled>Choose a donation mode</option>}
        {modes.map(item=><option key={item} value={item}>{personaDonationLabels[item]}</option>)}
      </select>
    </label>
    <p id={help}>{mode?descriptions[mode]:'Your existing action tags handle donations until you choose a mode.'}</p>
    {mode==='answerer'&&<label>Other donations
      <select value={value.donation_fallback??'read'} disabled={disabled} onChange={event=>onChange({donation_fallback:event.currentTarget.value as PersonaDonationFallback})}>
        {fallbacks.map(item=><option key={item} value={item}>{personaDonationLabels[item]}</option>)}
      </select>
    </label>}
  </div>;
}

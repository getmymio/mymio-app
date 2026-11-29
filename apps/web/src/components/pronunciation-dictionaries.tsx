'use client';

import {Plus,Trash2} from 'lucide-react';
import {analysisLanguages,type AnalysisSettings,type PronunciationBank,type AnalysisLanguage} from '@/lib/donation-analysis';
import './pronunciation-dictionaries.css';

const examples:Record<string,Array<{find:string;replace:string}>>={
  en:[{find:'xQc',replace:'ex queue see'},{find:'LoL',replace:'League of Legends'},{find:'GG',replace:'good game'}],
  pl:[{find:'xQc',replace:'iks kju si'},{find:'LoL',replace:'Liga Legend'},{find:'GG',replace:'dobra gra'}],
  de:[{find:'xQc',replace:'iks kju si'},{find:'LoL',replace:'League of Legends'},{find:'GG',replace:'gutes Spiel'}],
  fr:[{find:'xQc',replace:'iks kiou si'},{find:'LoL',replace:'League of Legends'},{find:'GG',replace:'bien joué'}],
  it:[{find:'xQc',replace:'ics chiù si'},{find:'LoL',replace:'League of Legends'},{find:'GG',replace:'bella partita'}],
  sv:[{find:'xQc',replace:'ex kju si'},{find:'LoL',replace:'League of Legends'},{find:'GG',replace:'bra spelat'}],
  es:[{find:'xQc',replace:'equis kiu si'},{find:'LoL',replace:'League of Legends'},{find:'GG',replace:'buena partida'}],
};

export function PronunciationDictionaries({value,onChange,disabled=false,scope,language}:{value:AnalysisSettings;onChange:(patch:Partial<AnalysisSettings>)=>void;disabled?:boolean;scope:'Live'|'Sandbox'|'Sandbox quick'|'Preset';language?:AnalysisLanguage}){
  const banks=value.pronunciation_banks??[];
  const updateBank=(id:string,patch:Partial<PronunciationBank>)=>onChange({pronunciation_banks:banks.map(bank=>bank.id===id?{...bank,...patch}:bank)});
  const addBank=()=>{
    const selected=language&&language!=='auto'?language:value.language==='auto'?'en':value.language;
    onChange({pronunciation_banks:[...banks,{id:crypto.randomUUID(),name:'Names & game terms',language:selected,enabled:true,entries:[]}]});
  };
  return <fieldset className="pronunciation-dictionaries" disabled={disabled} aria-label={`${scope} pronunciation dictionaries`}>
    <legend>Names, amounts & times</legend>
    <p>These rules run locally without an AI call. Only the spoken message changes. They are included when you save a processing preset.</p>
    <div className="pronunciation-reading-choices">
      <label className="check-label"><input aria-label={`${scope} read currency amounts`} type="checkbox" checked={value.currency_mode==='speak'} onChange={event=>onChange({currency_mode:event.target.checked?'speak':'preserve'})}/>Read currency amounts naturally</label>
      <small>For example: 12.50 USD or 12,50 zł. Supports EUR, PLN, USD, GBP and SEK; $ means USD. Ambiguous “kr” is read as SEK only in Swedish.</small>
      <label className="check-label"><input aria-label={`${scope} read clock times`} type="checkbox" checked={value.time_mode==='speak'} onChange={event=>onChange({time_mode:event.target.checked?'speak':'preserve'})}/>Read explicit clock times</label>
      <small>For example: 18:30, at 3:05 pm, or kl. 18.30. Scores such as 3:2, dates, versions and video timestamps stay as written.</small>
    </div>
    <details data-advanced className="pronunciation-language-banks"><summary>Language dictionaries <span>{banks.length}/20</span></summary>
      <p>A dictionary applies only when its language matches the selected voice or message language. Global custom rules take priority, then matching enabled dictionaries in this order. Try the result in the private preview before saving.</p>
      {banks.length===0&&<p className="muted">Add a dictionary for names, game terms or recurring phrases.</p>}
      <ul>{banks.map((bank,index)=><li key={bank.id}>
        <div className="pronunciation-bank-heading"><label className="check-label"><input aria-label={`Use pronunciation dictionary ${index+1}`} type="checkbox" checked={bank.enabled} onChange={event=>updateBank(bank.id,{enabled:event.target.checked})}/>Use this dictionary</label><button type="button" className="icon-button" aria-label={`Remove pronunciation dictionary ${index+1}`} onClick={()=>onChange({pronunciation_banks:banks.filter(row=>row.id!==bank.id)})}><Trash2 size={15}/></button></div>
        <div className="pronunciation-bank-fields"><label>Dictionary name<input aria-label={`Pronunciation dictionary ${index+1} name`} value={bank.name} maxLength={80} onChange={event=>updateBank(bank.id,{name:event.target.value})}/></label><label>Language<select aria-label={`Pronunciation dictionary ${index+1} language`} value={bank.language} onChange={event=>updateBank(bank.id,{language:event.target.value as PronunciationBank['language']})}>{analysisLanguages.filter(row=>row.id!=='auto').map(row=><option value={row.id} key={row.id}>{row.name}</option>)}</select></label></div>
        <div className="pronunciation-bank-entries">{bank.entries.map((entry,at)=><div key={at}><label>Written phrase<input aria-label={`Dictionary ${index+1} written phrase ${at+1}`} value={entry.find} maxLength={100} onChange={event=>updateBank(bank.id,{entries:bank.entries.map((row,key)=>key===at?{...row,find:event.target.value}:row)})}/></label><label>Say instead<input aria-label={`Dictionary ${index+1} spoken phrase ${at+1}`} value={entry.replace} maxLength={200} onChange={event=>updateBank(bank.id,{entries:bank.entries.map((row,key)=>key===at?{...row,replace:event.target.value}:row)})}/></label><button type="button" className="icon-button" aria-label={`Remove dictionary ${index+1} phrase ${at+1}`} onClick={()=>updateBank(bank.id,{entries:bank.entries.filter((_,key)=>key!==at)})}><Trash2 size={14}/></button></div>)}</div>
        <div className="pronunciation-bank-actions"><button type="button" className="button small" disabled={bank.entries.length>=100} onClick={()=>updateBank(bank.id,{entries:[...bank.entries,{find:'',replace:''}]})}><Plus size={14}/>Add phrase</button><button type="button" className="text-button" disabled={bank.entries.length>97} onClick={()=>{const used=new Set(bank.entries.map(row=>row.find));updateBank(bank.id,{entries:[...bank.entries,...examples[bank.language].filter(row=>!used.has(row.find))]});}}>Add editable name & game examples</button></div>
      </li>)}</ul>
      <button type="button" className="button small" disabled={banks.length>=20} onClick={addBank}><Plus size={14}/>Add language dictionary</button>
      <p className="muted">Matches are literal and case-sensitive, with whole-word boundaries. Replacements are not applied recursively. URL, mention and model-control content is kept literal.</p>
    </details>
  </fieldset>;
}

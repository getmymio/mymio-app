'use client';
import {useState} from 'react';
import Link from '@/components/app-link';
import type {DeliveryPlan} from '@/lib/speech-expression';
import {emotionName,speechTypeName} from '@/lib/voice-samples';
import {keepReplyPreview} from '@/lib/speaking-preview';

export function DeliveryPlanSummary({plan}:{plan:DeliveryPlan}){
  const [error,setError]=useState('');
  return <details className="live-chat-note" aria-label="AI reply delivery plan"><summary>{plan.source==='llm'?'Suggested vocal delivery':plan.source==='manual'?'Chosen speaking styles':plan.source==='punctuation'?'Speaking hints from punctuation':plan.source==='natural'?'Everyday vocal delivery':plan.source==='off'?'Automatic vocal delivery is off':'Neutral vocal delivery fallback'}</summary>
    {plan.reason&&<p>{plan.reason}</p>}
    {(plan.source==='llm'||plan.source==='manual'||plan.source==='punctuation')&&<><p>{plan.source==='llm'?'The local model suggested these delivery styles. Matching voice recordings are selected when this reply enters the speech queue.':plan.source==='punctuation'?'These hints use punctuation. The message is unchanged.':'These sections use your chosen delivery styles.'}</p><ol>{plan.segments.map(segment=><li key={segment.index}><strong>{emotionName(segment.emotion)} · {speechTypeName(segment.speech_type)}{segment.pace&&segment.pace!=='normal'?` · ${segment.pace==='slow'?'Slower':'Brisk'} pace`:''}</strong><p>{segment.text}</p></li>)}</ol></>}
    <p><Link href="/settings/?preview=reply#expression-private-preview" onClick={event=>{try{keepReplyPreview(plan);setError('');}catch(failure){event.preventDefault();setError(failure instanceof Error?failure.message:'This browser could not keep the private preview. Your reply is kept here.');}}}>Try this reply privately</Link> · <Link href="/voices/">Add a speaking style</Link></p>
    <small>A private preview lets you choose a voice and listen before sending anything to your stream.</small>{error&&<p role="alert">{error}</p>}
  </details>;
}

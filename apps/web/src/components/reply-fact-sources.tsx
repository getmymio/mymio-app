import type {ChannelFactMatch,ChatRuntime,ReplyFacts,ReplyNewsProvider} from '@/lib/live-chat';
import './reply-fact-sources.css';

export function newsLookupDisclosure(runtime:ChatRuntime){
  const {current_facts_provider:provider,live_current_facts_provider:liveProvider,live_current_facts_fallbacks:liveFallbacks,
    current_facts_public_references:publicReferences,current_facts_video_search:videoSearch,current_facts_wikipedia:wikipedia}=runtime;
  const search=liveProvider==='bing_news'
    ?'Private tests and on-air replies search Bing News first, with Google News as a fallback.'
    :provider==='bing_news'
      ?'Private tests send a short search to Bing News, with Google News as a fallback.'
      :'Mymio sends a short search to Google News.';
  const liveYouTube=liveFallbacks?.includes('youtube'),liveWikipedia=liveFallbacks?.includes('wikipedia');
  let fallback='';
  if(videoSearch===true)fallback=` If news searches return no results, ${liveYouTube?'private tests and on-air replies':'private tests'} check YouTube titles and available descriptions.`;
  if(videoSearch===false)fallback=` Install the local analysis tools from My Voices → Add a voice → YouTube / media to enable YouTube fallback in ${liveYouTube?'private tests and on-air replies':'private tests'}.`;
  const background=wikipedia?` For background questions, ${liveWikipedia?'private tests and on-air replies':'private tests'} can search Wikipedia.`:'';
  const wikipediaFallback=liveWikipedia?(liveYouTube&&videoSearch===true
    ?' If YouTube also comes up empty, Wikipedia can add background.'
    :' Wikipedia can provide background when news searches return no results.'):'';
  const delivery=provider==='bing_news'&&liveProvider!=='bing_news'?' On-air replies search Google News.':'';
  const tip=publicReferences?' Paste a public YouTube video, Short, or X post link for context in a private test.':'';
  return `${search}${fallback}${wikipediaFallback}${background}${delivery} No API key is needed. Persona answers and viewer notes stay local.${tip}`;
}

const providerNames:Record<ReplyNewsProvider,string>={bing_news:'Bing News',google_news:'Google News',youtube:'YouTube',x:'X',wikipedia:'Wikipedia'};
const providerReplyLabels:Record<ReplyNewsProvider,string>={
  bing_news:'Bing News results',google_news:'Google News headlines',youtube:'YouTube source context',x:'X post context',wikipedia:'Wikipedia',
};

export function newsReplyLabel(facts?:ReplyFacts|null){
  if(facts?.status==='matched')return providerReplyLabels[facts.provider??'google_news'];
  return facts?.kind==='background'?'Wikipedia lookup':'News lookup';
}

export function personaReplyLabel(facts?:ReplyFacts|null){
  if(facts?.answer_method==='persona_grounded')return usesWikipediaBackground(facts)?'Wikipedia background':'Persona reply with sources';
  if(facts?.answer_method==='persona_reaction')return 'In-character reaction';
  return null;
}

function usesWikipediaBackground(facts:ReplyFacts){
  return facts.provider==='wikipedia'&&facts.kind!=='background';
}

function referenceProvider(value?:ReplyNewsProvider|null){
  return value==='youtube'||value==='x';
}

function isNewsSource(value:string,provider?:ReplyNewsProvider|null){
  try{
    const url=new URL(value);
    if(url.protocol!=='https:'||url.port||url.username||url.password)return false;
    if(provider==='bing_news'){
      const domain=url.hostname.replace(/\.$/,'');
      return /\.[a-z]{2,}$/i.test(domain)&&!/(?:^|\.)(?:localhost|local|internal|invalid|test)$/i.test(domain);
    }
    if(provider==='youtube'){
      const video=url.searchParams.get('v')??'';
      return url.hostname==='www.youtube.com'&&url.pathname==='/watch'&&/^[A-Za-z0-9_-]{11}$/.test(video);
    }
    if(provider==='x')return url.hostname==='x.com'&&/^\/[A-Za-z0-9_]{1,15}\/status\/\d{5,22}$/.test(url.pathname);
    if(provider==='wikipedia')return /^(?:en|pl|de|fr|it|sv|es)\.wikipedia\.org$/.test(url.hostname)&&
      /^\/wiki\/[^/]/.test(url.pathname)&&!url.search&&!url.hash;
    return url.host==='news.google.com'&&/^\/rss\/articles\/[\w-]+$/.test(url.pathname);
  }catch{}
  return false;
}

function displayDate(value?:string|null){
  if(!value)return null;
  const date=new Date(value);
  return Number.isFinite(date.getTime())?new Intl.DateTimeFormat(undefined,{dateStyle:'medium'}).format(date):null;
}

const replyMethods={
  persona_grounded:'The persona used the selected sources for factual context.',
  persona_reaction:'The persona used the question as the basis for this reaction.',
  source_selection:'The local model selected excerpts for this reply.',
  headline_digest:'The reply uses dated headlines and available excerpts.',
  no_evidence:'The lookup found no evidence that could support an answer.',
};

export function ReplyFactSources({facts,channelKnowledge,savedChannelAnswer,showUnrequested=false}:{facts?:ReplyFacts|null;channelKnowledge?:ChannelFactMatch[];savedChannelAnswer?:boolean;showUnrequested?:boolean}){
  if(channelKnowledge?.length)return <small className="reply-fact-note">{savedChannelAnswer?'Saved channel answer used':'Channel facts supplied'} · {channelKnowledge.map(card=>card.title).join(', ')}</small>;
  if(!facts||(!showUnrequested&&facts.status==='not_requested'))return null;
  const entries=facts.sources.map((item,index)=>({...item,index,provider:item.provider??facts.provider}))
    .filter(item=>isNewsSource(item.url,item.provider));
  const providers=facts.attempted_providers?.map(provider=>providerNames[provider]).filter(Boolean).join(', then ');
  const checkedReference=facts.attempted_providers?.some(referenceProvider);
  const background=facts.kind==='background'||facts.provider==='wikipedia';
  const mixedWikipedia=facts.attempted_providers?.includes('wikipedia')&&facts.attempted_providers.some(provider=>provider!=='wikipedia');
  const reaction=facts.answer_method==='persona_reaction';
  const hasReferences=background||entries.some(item=>referenceProvider(item.provider));
  const checked=displayDate(facts.checked_at);
  const elapsed=typeof facts.lookup_ms==='number'&&Number.isFinite(facts.lookup_ms)&&facts.lookup_ms>=0?
    `Lookup took ${(facts.lookup_ms/1000).toFixed(2)} s.`:null;
  const note=facts.status==='not_requested'?'No news search was run for this question.':
    facts.status==='off'?'Online fact lookup is off.':facts.status==='skipped'?'This question was kept local.':
    facts.status==='unavailable'?(mixedWikipedia?'The source lookup is unavailable.':background?'Wikipedia is unavailable.':'The news lookup is unavailable.'):
    entries.length&&(reaction||facts.answer_method==='no_evidence')?(background?'The Wikipedia results did not support an answer.':'News sources were found, but they did not support an answer.'):
    !entries.length?(mixedWikipedia?'No matching sources were found.':background?'No matching Wikipedia article was found.':'No matching news sources were found.'):null;
  const method=usesWikipediaBackground(facts)&&facts.answer_method==='persona_grounded'?'The persona used Wikipedia for background on the topic.':
    facts.answer_method==='headline_digest'&&background?'The reply uses a short Wikipedia excerpt.':facts.answer_method&&replyMethods[facts.answer_method];
  const lookupLabel=mixedWikipedia?'Source lookup':newsReplyLabel(facts);
  const showDetails=entries.length>0||Boolean(providers);
  return <>
    {note&&!reaction&&<small className="reply-fact-note">{note}</small>}
    {showDetails&&<details className="reply-fact-sources">
      <summary>{entries.length?`${hasReferences?'Sources':'News sources'} checked (${entries.length})`:`${lookupLabel} details`}</summary>
      {providers&&<p>{checkedReference?'Checked':'Searched'} {providers}.</p>}
      {(checked||elapsed)&&<p>{checked?`Checked ${checked}. `:''}{elapsed}</p>}
      {note&&reaction&&<p>{note}</p>}
      {method&&<p>{method}</p>}
      {(facts.answer_method==='source_selection'||facts.answer_method==='persona_grounded')&&facts.analysis_model_id&&<p>Local model · {facts.analysis_model_id}</p>}
      {entries.length>0&&<ul>{entries.map(({url,title,published_at,publisher,provider,excerpt,index})=>{
        const published=displayDate(published_at);
        return <li key={url}>
          <strong>{provider==='x'?'Public X post':title}</strong>
          <span>{publisher||providerNames[provider??'google_news']}{published?` · Published ${published}`:''}</span>
          {facts.sources_used?.includes(index)&&<span className="reply-fact-used">Used in reply</span>}
          {provider!=='x'&&excerpt&&<p className="reply-fact-excerpt">{excerpt}</p>}
        </li>;
      })}</ul>}
    </details>}
  </>;
}

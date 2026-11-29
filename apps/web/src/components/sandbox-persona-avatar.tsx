'use client';

import type {CSSProperties, ReactNode} from 'react';
import './sandbox-persona-avatar.css';

type Portrait = {
  name:string; skin:string; hair:string; shirt:string; accent:string;
  style:'receding'|'waves'|'fringe'|'cap'|'short'|'nut'|'crop'|'curls'|'spikes'|'locs'|'swept'|'beanie'|'ginger'|'long'|'bucket'|'tousled';
  beard?:'long'|'short'|'ginger'; glasses?:boolean;
};

// Original, simplified illustrations. These are fictional preset characters,
// not photographs, traced artwork, channel logos or real-person identity assets.
const portraits:Record<string,Portrait> = {
  asmongold:{name:'BaldPossum',skin:'#e2b99d',hair:'#634836',shirt:'#3c4244',accent:'#b7bb91',style:'receding',beard:'long'},
  pokimane:{name:'GildedGirlScout',skin:'#dcb497',hair:'#694032',shirt:'#617b62',accent:'#e8c17a',style:'waves'},
  emiru:{name:'PixelDoll',skin:'#edc8b5',hair:'#342b39',shirt:'#7e536b',accent:'#edb6d4',style:'fringe'},
  sketch:{name:'FirstDownDoodle',skin:'#e5b79d',hair:'#78573e',shirt:'#517a99',accent:'#e9b677',style:'cap',glasses:true},
  caedrel:{name:'RatProfessor',skin:'#dfb99d',hair:'#574538',shirt:'#5c6b70',accent:'#b7c899',style:'short',glasses:true},
  'bottom-flasher':{name:'Bottom Flasher',skin:'#deb99f',hair:'#3e3938',shirt:'#48576a',accent:'#c3b383',style:'crop',glasses:true},
  theburntpeanut:{name:'ExtraCrispyNut',skin:'#d3a16a',hair:'#775334',shirt:'#80633e',accent:'#e4a37e',style:'nut'},
  jynxzi:{name:'SiegeGoblin',skin:'#e2b398',hair:'#76563e',shirt:'#5f786a',accent:'#b8d29a',style:'crop'},
  caseoh:{name:'SnackRaidBoss',skin:'#edbc9c',hair:'#aa5f35',shirt:'#526b79',accent:'#8fc7cf',style:'curls',beard:'ginger'},
  ishowspeed:{name:'TurboBark',skin:'#9a6247',hair:'#302a29',shirt:'#9d514e',accent:'#ecc56f',style:'spikes'},
  kaicenat:{name:'SubathonSpark',skin:'#98634a',hair:'#302b2a',shirt:'#65669b',accent:'#d7b36e',style:'locs'},
  lacy:{name:'ClipGremlin',skin:'#e1b69a',hair:'#76523b',shirt:'#887496',accent:'#c6b4df',style:'curls'},
  jasontheween:{name:'RizzLobby',skin:'#d9ac8b',hair:'#342c29',shirt:'#596b8c',accent:'#e7acb6',style:'swept'},
  payo:{name:'LilLootGoblin',skin:'#d8af90',hair:'#76533c',shirt:'#777459',accent:'#cfbc78',style:'beanie',beard:'short'},
  angryginge13:{name:'GingerVAR',skin:'#e9bc9d',hair:'#b46536',shirt:'#56796d',accent:'#e6cc83',style:'ginger'},
  valkyrae:{name:'ChaosValkyrie',skin:'#cba080',hair:'#382e2b',shirt:'#775565',accent:'#d5a6ba',style:'long'},
  mammon:{name:'PlocekPrime',skin:'#dcaf91',hair:'#5c4537',shirt:'#607589',accent:'#c46c64',style:'bucket',beard:'short'},
  davidjasper:{name:'JasperSideQuest',skin:'#dfb497',hair:'#483b32',shirt:'#42494b',accent:'#d4bd91',style:'crop',beard:'short'},
  'bad-hair-foxy':{name:'Bad Hair Foxy',skin:'#e1ad91',hair:'#5c393c',shirt:'#7f4d65',accent:'#f0c993',style:'tousled'},
};

export const sandboxPersonaAvatarCatalog=Object.freeze(Object.entries(portraits).map(([id,{name,skin,hair,shirt,accent}])=>
  Object.freeze({id,name,skin,hair,shirt,accent})));
export const sandboxPersonaAvatarIds=Object.freeze(sandboxPersonaAvatarCatalog.map(portrait=>portrait.id));

function Hair({portrait:p}:{portrait:Portrait}){
  if(p.style==='tousled')return <>
    <path d="M42 51 Q32 42 42 29 Q51 16 63 20 Q61 10 69 8 Q75 14 84 18 Q102 11 117 27 Q130 36 124 56 Q135 75 123 91 Q137 109 122 125 L105 128 Q109 108 101 100 Q110 87 106 67 L99 47 Q80 52 60 59 Q49 73 51 87 Q58 100 49 111 L49 126 Q24 115 34 95 Q24 75 42 51Z" fill={p.hair}/>
    <path d="M44 57 Q60 36 84 31 Q97 28 104 23 Q98 42 73 47 Q59 51 49 60 M116 63 Q122 77 115 88 Q110 98 120 108" fill="none" stroke="#d88763" strokeWidth="4" strokeLinecap="round"/>
  </>;
  if(p.style==='receding')return <><path d="M42 62 Q39 30 61 27 L59 49 L48 66 L45 103 L36 110Z M118 62 Q121 30 99 27 L101 49 L112 66 L115 103 L124 110Z" fill={p.hair}/><path d="M60 31 Q80 24 100 31" stroke={p.hair} strokeWidth="2" fill="none" opacity=".45"/></>;
  if(p.style==='waves'||p.style==='long')return <><path d="M39 81 Q22 63 39 40 Q32 19 66 18 Q103 8 119 32 Q136 43 122 70 Q137 92 120 116 L100 124 L99 58 L59 54 L59 126 L37 116 Q28 98 39 81Z" fill={p.hair}/><path d="M48 39 Q53 24 78 28 Q107 17 118 49 L113 64 L99 43 Q68 59 46 66Z" fill={p.hair}/></>;
  if(p.style==='fringe')return <><path d="M39 66 Q35 15 80 19 Q126 12 122 67 L125 126 L106 129 L103 53 L57 53 L54 129 L35 124Z" fill={p.hair}/><path d="M43 59 L47 29 L112 30 L118 61 L99 59 L96 45 L91 61 L69 59 L66 43 L62 60Z" fill={p.hair}/></>;
  if(p.style==='curls')return <g fill={p.hair}>{[44,57,71,85,99,113].map((x,i)=><circle key={x} cx={x} cy={i%2?31:37} r={p.name==='SnackRaidBoss'?12:14}/>)}<path d="M38 46 L44 67 L51 50 L111 49 L117 67 L124 45Z"/></g>;
  if(p.style==='spikes')return <path d="M40 63 L34 39 L45 41 L42 21 L55 31 L59 14 L70 27 L79 11 L86 27 L99 15 L102 32 L117 25 L117 43 L128 40 L119 65 L108 46 L52 46Z" fill={p.hair}/>;
  if(p.style==='locs')return <g fill={p.hair}>{[42,55,68,81,94,107,120].map((x,i)=><rect key={x} x={x-5} y={i%2?18:24} width="12" height={i%2?34:43} rx="6" transform={`rotate(${(i-3)*5} ${x} 42)`}/>)}<path d="M40 43 Q79 31 120 43 L119 57 Q80 46 41 57Z" fill="#4a4142"/></g>;
  if(p.style==='swept')return <path d="M40 67 L38 42 Q41 16 77 17 Q116 11 123 43 L119 70 L108 49 L98 64 L101 42 Q72 66 48 59 L45 75Z" fill={p.hair}/>;
  if(p.style==='ginger')return <path d="M41 65 L40 43 L46 28 L60 30 L66 20 L78 27 L88 20 L98 30 L110 27 L120 43 L117 65 L107 50 L54 48Z" fill={p.hair}/>;
  if(p.style==='crop')return <path d="M42 64 L41 44 Q49 24 80 25 Q111 23 119 46 L117 64 L108 48 L52 49Z" fill={p.hair}/>;
  if(['cap','beanie','bucket','nut'].includes(p.style))return null;
  return <path d="M41 65 L40 45 Q44 20 78 19 Q114 14 121 44 L117 65 L109 48 Q79 57 57 43 L48 66Z" fill={p.hair}/>;
}

function Headwear({portrait:p}:{portrait:Portrait}){
  if(p.style==='cap')return <><path d="M39 47 Q42 18 80 18 Q116 18 119 47 L104 57 L52 56Z" fill="#41617a"/><path d="M41 45 Q83 35 119 48 L130 59 L111 64 Q78 48 38 57Z" fill="#a3b7c2"/><path d="M68 29 L84 25 L94 33 L79 39Z" fill={p.accent}/></>;
  if(p.style==='beanie')return <><path d="M39 49 Q39 18 80 17 Q121 18 121 50Z" fill="#77786b"/><path d="M38 47 Q81 36 122 47 L122 62 Q79 51 38 63Z" fill="#9a9a87"/><path d="M50 34 L53 24 M64 30 L65 21 M95 28 L94 21 M110 35 L106 25" stroke="#5d635b" strokeWidth="2"/></>;
  if(p.style==='bucket')return <>
    <path d="M42 45 L49 23 Q78 9 110 23 L118 45Z" fill="#56616b" stroke="#333e48" strokeWidth="2"/>
    <path d="M45 38 Q81 26 115 38 L117 46 Q79 36 43 46Z" fill="#788896"/>
    <path d="M40 44 Q80 34 121 44 L129 58 Q82 48 31 59Z" fill="#3b4651" stroke="#323b46" strokeWidth="2"/>
    <path d="M40 50 Q80 40 122 50" fill="none" stroke="#798793" strokeWidth="1.5"/>
    <path d="M74 27 L82 23 L90 29 L81 36Z" fill={p.accent}/>
  </>;
  return null;
}

function Emblem({id,color}:{id:string;color:string}){
  const base:Record<string,ReactNode>={
    pokimane:<><circle cx="80" cy="135" r="10" fill="#d9aa68" stroke="#f4d69b" strokeWidth="2"/>{[[76,131],[84,133],[79,139]].map(([x,y])=><circle key={`${x}-${y}`} cx={x} cy={y} r="1.5" fill="#77503c"/>)}</>,
    emiru:<path d="M69 127 L77 127 L80 131 L83 127 L91 127 L91 135 L80 145 L69 135Z" fill={color}/>,
    sketch:<><path d="M67 136 Q80 123 93 136 Q80 148 67 136Z" fill={color}/><path d="M74 136 L86 136 M78 132 L78 140 M83 132 L83 140" stroke="#596576" strokeWidth="1.7"/></>,
    caedrel:<><path d="M68 127 L79 130 L79 145 L68 142Z M81 130 L93 127 L93 142 L81 145Z" fill={color}/><path d="M72 132 L76 134 M85 133 L89 131" stroke="#697662" strokeWidth="1.5"/></>,
    'bottom-flasher':<><rect x="101" y="128" width="17" height="13" rx="2" fill="#334353" stroke={color} strokeWidth="1.5"/><path d="M102 132 H117 M102 136 H117 M108 129 V140" stroke={color} strokeWidth="1.2"/></>,
    jynxzi:<><path d="M67 130 Q68 126 75 128 L85 128 Q92 126 94 133 L93 143 L87 143 L84 138 L76 138 L72 143 L66 142Z" fill={color}/><path d="M73 130 L73 136 M70 133 L76 133" stroke="#536658" strokeWidth="1.6"/><circle cx="87" cy="132" r="1.6" fill="#536658"/></>,
    caseoh:<><path d="M70 129 L88 129 L91 144 L68 144Z" fill={color}/><path d="M73 132 L72 140 M79 132 L79 140 M85 132 L86 140" stroke="#587c87" strokeWidth="2"/></>,
    ishowspeed:<path d="M80 125 L70 137 L79 137 L75 147 L92 132 L83 132 L87 125Z" fill={color}/>,
    kaicenat:<path d="M80 125 L84 132 L93 133 L86 138 L88 146 L80 142 L72 146 L74 138 L67 133 L76 132Z" fill={color}/>,
    lacy:<><rect x="67" y="127" width="26" height="19" rx="3" fill={color}/><path d="M68 131 L92 131 M72 128 L75 131 M80 128 L83 131 M88 128 L91 131" stroke="#7c688d" strokeWidth="2"/><path d="M77 135 L84 139 L77 143Z" fill="#7c688d"/></>,
    jasontheween:<><path d="M66 129 L92 129 L92 140 L82 140 L76 146 L76 140 L66 140Z" fill={color}/><path d="M72 133 L75 133 M80 133 L86 133" stroke="#6b708c" strokeWidth="2"/></>,
    payo:<><path d="M68 134 Q68 125 80 125 Q93 125 93 134 L93 144 L68 144Z" fill={color}/><path d="M68 134 L93 134 M80 132 L80 139" stroke="#826e42" strokeWidth="2"/><rect x="77" y="133" width="6" height="7" rx="1" fill="#f0da96"/></>,
    angryginge13:<><circle cx="80" cy="136" r="11" fill={color}/><path d="M80 129 L86 133 L84 140 L76 140 L74 133Z" fill="#69826e"/><path d="M80 129 L80 125 M86 133 L90 132 M84 140 L87 144 M76 140 L73 144 M74 133 L70 132" stroke="#69826e" strokeWidth="1.5"/></>,
    valkyrae:<><path d="M79 134 L65 125 L68 135 L76 142 M81 134 L95 125 L92 135 L84 142" fill={color}/><path d="M80 129 L85 137 L80 147 L75 137Z" fill="#ebccd9"/></>,
    mammon:<><path d="M65 123 L80 131 L95 123 L101 130 L89 138 L80 133 L71 138 L59 130Z" fill="#a4b1b9"/><path d="M72 137 L70 146 M89 137 L91 146" stroke="#ced7de" strokeWidth="2"/><path d="M104 132 H117 V139 L110.5 144 L104 139Z" fill={color} stroke="#f1dbbf" strokeWidth="1.2"/><path d="M106 139 H115 M107 139 V136 M111 139 V134 M114 139 V136" fill="none" stroke="#f1dbbf" strokeWidth="1.1"/></>,
    davidjasper:<><circle cx="80" cy="136" r="11" fill="#9aab9f" stroke={color} strokeWidth="2"/><path d="M76 140 L80 128 L84 132 L80 144Z" fill={color}/><path d="M75 129 L85 143" stroke="#576b62" strokeWidth="1.7"/></>,
    'bad-hair-foxy':<><path d="M70 128 L78 131 L84 131 L92 128 L90 138 Q81 149 72 138Z" fill={color}/><path d="M74 137 L81 142 L88 137 L86 141 L81 145 L76 141Z" fill="#fff1dc"/><path d="M80 141 H82" stroke="#4d3441" strokeWidth="1.6" strokeLinecap="round"/></>,
  };
  return base[id]??null;
}

type PersonaAvatarProps={
  id:string;talking?:boolean;amplitude?:number;reducedMotion?:boolean;className?:string;label?:string;
  skinColor?:string|null;hairColor?:string|null;shirtColor?:string|null;motionScale?:number;
};

export function SandboxPersonaAvatar({id,talking=false,amplitude=0,reducedMotion=false,className='',label,
  skinColor,hairColor,shirtColor,motionScale=1}:PersonaAvatarProps){
  const base=portraits[id];
  const p=base&&(skinColor||hairColor||shirtColor?{...base,skin:skinColor??base.skin,hair:hairColor??base.hair,shirt:shirtColor??base.shirt}:base);
  const level=Number.isFinite(amplitude)?Math.min(1,Math.max(0,amplitude)):0;
  const motion=reducedMotion?0:level*motionScale;
  const style={'--persona-accent':p?.accent??'#c5b59b','--persona-rise':`${-motion*5}px`,'--persona-scale':String(1+motion*.045)} as CSSProperties;
  if(!p)return <svg viewBox="0 0 160 160" className={`sandbox-persona-avatar ${className}`} role="img" aria-label={`${label??'Fictional sandbox character'}, ${talking?'talking':'idle'}`} data-state={talking?'talking':'idle'} data-reduced-motion={reducedMotion} style={style}><circle cx="80" cy="80" r="70" fill="#30383f"/><circle cx="80" cy="63" r="24" fill="#b8b2a5"/><path d="M37 136 Q39 95 80 95 Q121 95 123 136" fill="#929c99"/><path d="M73 75 Q80 81 87 75" stroke="#3b454a" strokeWidth="3" fill="none"/></svg>;
  const isNut=p.style==='nut';
  const headset=['sketch','bottom-flasher','jynxzi','caseoh','ishowspeed','kaicenat','lacy','mammon','davidjasper','bad-hair-foxy'].includes(id);
  const headsetColor=id==='davidjasper'||id==='mammon'?'#9aaaba':p.accent;
  const name=label??p.name;
  const squaredGlasses=id==='sketch'||id==='bottom-flasher';
  return <svg viewBox="0 0 160 160" className={`sandbox-persona-avatar sandbox-persona-avatar-${id} ${className}`} role="img" aria-label={`${name}, fictional avatar, ${talking?'talking':'idle'}`} data-persona-avatar={id} data-state={talking?'talking':'idle'} data-reduced-motion={reducedMotion} style={style}>
    <circle cx="80" cy="80" r="75" fill={p.accent} opacity=".09"/>
    <path d="M21 48 L29 48 M25 44 L25 52 M133 112 L141 112 M137 108 L137 116" stroke={p.accent} strokeWidth="2" opacity=".5"/>
    <ellipse className="sandbox-persona-shadow" cx="80" cy="149" rx="47" ry="5" fill={p.accent} opacity=".16"/>
    <g className="sandbox-persona-bob">
      <path d={id==='mammon'?'M22 148 Q24 123 60 114 H100 Q136 123 138 148Z':'M27 148 Q28 122 61 114 L99 114 Q132 122 133 148Z'} fill={p.shirt}/>
      {id==='bottom-flasher'&&<>
        <path d="M38 135 Q80 131 123 135 M31 144 Q80 140 130 144 M46 125 L47 148 M58 118 L61 148 M101 118 L99 148 M114 125 L113 148" fill="none" stroke="#a8a6a0" strokeWidth="1" opacity=".55"/>
        <path d="M62 114 L56 128 L66 129 L62 135 L77 148 M98 114 L104 128 L94 129 L98 135 L84 148" stroke="#303d4b" strokeWidth="2" fill="none"/>
      </>}
      {id==='mammon'&&<path d="M30 133 Q46 126 60 124 M130 133 Q114 126 101 124 M80 135 V148" fill="none" stroke="#354b60" strokeWidth="3"/>}
      {id==='bad-hair-foxy'&&<path d="M55 118 L64 126 L80 130 L98 125 L105 117 M57 132 L53 145 M103 132 L107 145" fill="none" stroke="#ba8194" strokeWidth="2.3" strokeLinecap="round"/>}
      {isNut?<>
        <path d="M51 44 Q38 21 63 18 Q80 10 99 20 Q124 21 111 45 Q124 63 111 81 Q129 111 106 123 Q80 139 54 121 Q33 108 48 82 Q34 63 51 44Z" fill={p.skin} stroke="#8c643e" strokeWidth="2"/>
        <path d="M56 46 L60 61 L53 75 M103 47 L99 62 L108 75 M57 94 L60 108 M102 93 L100 108" fill="none" stroke="#ad7b4d" strokeWidth="3" strokeLinecap="round"/>
        <path d="M43 46 Q42 11 81 10 Q119 12 120 47Z" fill="#a45f42"/>
        <path d="M44 44 Q79 34 120 44 L120 56 Q80 46 43 57Z" fill={p.accent}/>
        <path d="M78 15 L79 37 M66 17 L62 38 M92 17 L98 38" stroke="#f0d1a2" strokeWidth="4"/>
        <path d="M67 120 L75 130 L90 129 L100 119 L103 128 L91 138 L72 137 L59 128Z" fill="#83a7a2"/>
      </>:<>
        <path d="M66 101 L64 120 Q80 132 97 120 L94 101" fill={p.skin}/>
        <ellipse cx="44" cy="77" rx="8" ry="12" fill={p.skin}/><ellipse cx="116" cy="77" rx="8" ry="12" fill={p.skin}/>
        <path d={id==='caseoh'||id==='mammon'?'M44 54 Q44 26 80 25 Q117 26 117 56 L118 87 Q114 117 80 121 Q45 116 42 88Z':'M45 55 Q45 26 80 25 Q116 26 116 56 L113 89 Q108 113 80 118 Q51 113 47 89Z'} fill={p.skin}/>
        <Hair portrait={p}/>
        <Headwear portrait={p}/>
        {p.beard&&<path d={p.beard==='long'?'M48 83 L58 92 L70 93 L80 89 L91 94 L103 92 L112 83 L108 106 L99 121 L81 130 L62 119 L51 105Z':'M48 86 L59 94 L70 94 L80 90 L91 94 L103 93 L112 85 L108 106 Q81 128 53 105Z'} fill={p.hair} opacity={id==='davidjasper'?.28:.95}/>}
      </>}
      {headset&&<><path d="M35 68 Q30 20 80 20 Q130 20 125 68" stroke="#39434a" strokeWidth="7" fill="none"/><rect x="32" y="62" width="12" height="29" rx="5" fill={headsetColor}/><rect x="116" y="62" width="12" height="29" rx="5" fill={headsetColor}/><path d="M123 87 Q124 104 98 105" stroke="#39434a" strokeWidth="3" fill="none"/><rect x="93" y="101" width="11" height="7" rx="3" fill="#39434a"/></>}
      <path d={id==='jynxzi'||id==='ishowspeed'?'M54 66 L70 69 M91 69 L106 65':'M55 66 Q63 62 71 66 M90 66 Q98 62 106 66'} stroke={p.hair} strokeWidth="3" strokeLinecap="round" fill="none"/>
      <g className="sandbox-persona-eyes"><ellipse cx="63" cy="78" rx="3.5" ry="4.5" fill="#302b2e"/><ellipse cx="98" cy="78" rx="3.5" ry="4.5" fill="#302b2e"/><circle cx="64" cy="77" r="1" fill="#fff4df"/><circle cx="99" cy="77" r="1" fill="#fff4df"/></g>
      {p.glasses&&<><rect x="49" y="69" width="29" height="20" rx={squaredGlasses?4:8} fill="none" stroke="#3d4143" strokeWidth="3"/><rect x="84" y="69" width="29" height="20" rx={squaredGlasses?4:8} fill="none" stroke="#3d4143" strokeWidth="3"/><path d="M78 76 L84 76" stroke="#3d4143" strokeWidth="2"/></>}
      <path d="M80 80 L76 90 Q79 94 85 90" stroke={isNut?'#936b42':'#9b7059'} strokeWidth="2" fill="none" strokeLinecap="round"/>
      <path className="sandbox-persona-mouth-idle" d={id==='asmongold'?'M72 103 L88 101':'M72 101 Q80 108 89 101'} stroke="#70483e" strokeWidth="3" fill="none" strokeLinecap="round"/>
      <g className="sandbox-persona-mouth-talking"><ellipse cx="80" cy="103" rx="9" ry={6+level*5} fill="#573b39"/><path d="M74 99 L86 99" stroke="#f0d8c7" strokeWidth="2" strokeLinecap="round"/><path d="M77 107 Q80 104 84 107" stroke="#b87974" strokeWidth="2" strokeLinecap="round"/></g>
      {id==='angryginge13'&&<g fill="#b57951" opacity=".7">{[[53,89],[59,91],[54,95],[101,91],[108,89],[106,95]].map(([x,y])=><circle key={`${x}-${y}`} cx={x} cy={y} r="1.3"/>)}</g>}
      {id==='emiru'&&<><path d="M42 37 L24 28 L25 48 L43 43 M118 37 L136 28 L135 48 L117 43" fill={p.accent}/><circle cx="42" cy="40" r="5" fill="#f5d5e4"/><circle cx="118" cy="40" r="5" fill="#f5d5e4"/></>}
      {id==='valkyrae'&&<><path d="M41 48 L27 38 L31 54 L44 58 M119 48 L133 38 L129 54 L116 58" fill={p.accent}/><path d="M35 47 L42 51 M125 47 L118 51" stroke="#f1d0dc" strokeWidth="2"/></>}
      {id==='bad-hair-foxy'&&<><path d="M47 42 L37 22 L61 34 M120 44 L125 23 L105 33" fill="#d88763" stroke="#593844" strokeWidth="2" strokeLinejoin="round"/><path d="M44 31 L51 38 L48 40Z M121 32 L114 37 L118 39Z" fill={p.accent}/><path d="M54 87 L57 90 M104 89 L109 86" stroke="#b76563" strokeWidth="2" strokeLinecap="round"/></>}
      {id==='jasontheween'&&<><circle cx="43" cy="91" r="3" fill={p.accent}/><circle cx="117" cy="91" r="3" fill={p.accent}/></>}
      <Emblem id={id} color={p.accent}/>
      {id==='asmongold'&&<g className="sandbox-persona-prop"><path d="M21 133 Q11 118 24 111 Q35 104 44 116 L49 138Z" fill="#9a9c94"/><path d="M23 113 L20 104 L31 109 M35 111 L42 105 L41 117" fill="#a9aaa1"/><path d="M28 120 L43 123 L32 129Z" fill="#e5d9c2"/><circle cx="28" cy="118" r="2" fill="#303436"/><circle cx="42" cy="124" r="2.5" fill="#bd9292"/><path d="M18 135 Q3 137 10 145 Q19 149 28 144" stroke="#bb9b94" strokeWidth="3" fill="none" strokeLinecap="round"/></g>}
      {id==='caedrel'&&<g className="sandbox-persona-prop"><path d="M116 136 Q106 120 119 115 Q130 111 137 126 L135 141Z" fill="#9a9d9b"/><circle cx="117" cy="116" r="6" fill="#aeb3ae"/><circle cx="119" cy="116" r="3" fill="#d0b4ac"/><path d="M123 121 L140 127 L128 132Z" fill="#d2d0bd"/><circle cx="127" cy="123" r="1.8" fill="#343a39"/><path d="M114 137 Q103 146 119 148" stroke="#b9a69b" strokeWidth="3" fill="none" strokeLinecap="round"/></g>}
    </g>
  </svg>;
}

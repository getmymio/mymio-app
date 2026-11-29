'use client';
import {SandboxPersonaAvatar,sandboxPersonaAvatarCatalog} from './sandbox-persona-avatar';

const personaPortraits = new Map(sandboxPersonaAvatarCatalog.map(persona=>[`persona-${persona.id}`,persona]));
const plocekPortrait = sandboxPersonaAvatarCatalog.find(persona=>persona.id==='mammon');
if(plocekPortrait)personaPortraits.set('plocek',plocekPortrait);

export const avatars = [
  { id:'cyberpunk',name:'Neotokyo Cyberpunk',category:'Human',color:'#d799ef',kind:'human' },{id:'gamer',name:'Retro Arcade Gamer',category:'Human',color:'#a9d591',kind:'human'},{id:'idol',name:'VTuber Idol',category:'Human',color:'#f5a7bc',kind:'human'},{id:'dj',name:'Synthwave DJ',category:'Human',color:'#a3a9f0',kind:'human'},
  {id:'elf',name:'Elven Mage',category:'Fantasy',color:'#92d5c3',kind:'human'},{id:'goblin',name:'Pixel Goblin',category:'Fantasy',color:'#afd57c',kind:'goblin'},{id:'dragon',name:'Neon Dragon',category:'Fantasy',color:'#bd8beb',kind:'dragon'},{id:'specter',name:'Abyssal Specter',category:'Fantasy',color:'#8faee8',kind:'ghost'},
  {id:'shiba',name:'Chibi Shiba Inu',category:'Companions',color:'#edb37b',kind:'dog'},{id:'raccoon',name:'Cybernetic Raccoon',category:'Companions',color:'#a5bbca',kind:'raccoon'},{id:'cat',name:'Mecha Cat',category:'Companions',color:'#eb9b91',kind:'cat'},{id:'owl',name:'Holographic Owl',category:'Companions',color:'#9acfd2',kind:'owl'},
  {id:'plocek',name:'Plocek',category:'Human',color:'#8e9da7',kind:'portrait'},{id:'everyday-man',name:'Everyday Adam',category:'Human',color:'#9fbcc6',kind:'portrait'},{id:'everyday-woman',name:'Everyday Lena',category:'Human',color:'#cf9e9b',kind:'portrait'},{id:'everyday-curly',name:'Everyday Alex',category:'Human',color:'#b0bb9c',kind:'portrait'},{id:'everyday-silver',name:'Everyday Robin',category:'Human',color:'#b5acc5',kind:'portrait'},
  ...sandboxPersonaAvatarCatalog.map(persona=>({id:`persona-${persona.id}`,name:persona.name,category:'Personas',color:persona.accent,kind:'persona'})),
];
export function avatarPalette(a:typeof avatars[number]){
  const persona=personaPortraits.get(a.id);
  if(persona)return {main:persona.shirt,skin:persona.skin,hair:persona.hair};
  const portrait=a.kind==='portrait';
  return {main:a.color, skin:!portrait?'#edc9b0':a.id==='everyday-curly'?'#b98464':a.id==='everyday-woman'?'#e2b59c':a.id==='everyday-silver'?'#d8b59d':'#d8aa8b',
    hair:!portrait?a.color:a.id==='everyday-silver'?'#c6c4bf':a.id==='everyday-woman'?'#6b4333':a.id==='everyday-curly'?'#392c28':'#4d3930'};
}
export function Avatar({id='cat',talking=false,amplitude=0,custom=[],reducedMotion=false,motionScale=1,mainColor,hairColor,skinColor}:{id?:string;talking?:boolean;amplitude?:number;custom?:string[];reducedMotion?:boolean;motionScale?:number;mainColor?:string|null;hairColor?:string|null;skinColor?:string|null}) {
  const a=avatars.find(a=>a.id===id)??avatars[10]; const color=mainColor??a.color; const animal=['dog','raccoon','cat','owl','dragon','goblin'].includes(a.kind);
  const motion=reducedMotion?0:amplitude*motionScale;
  const mouth = !talking || custom.length < 2 ? 0 : custom.length === 2 ? 1 : Math.min(custom.length - 1, amplitude > .65 ? 3 : amplitude > .32 ? 2 : 1);
  const state = reducedMotion && custom[mouth]?.startsWith('data:image/gif;') ? custom.findIndex(asset=>!asset.startsWith('data:image/gif;')) : mouth;
  if(custom[state])return <img className="reactive-avatar custom-avatar" data-state={state?'talking':'idle'} data-talk-level={state} data-asset-mode={custom.length>2?'multi-state':custom.length>1?'two-state':'single-image'} src={custom[state]} alt="Custom reactive avatar" style={{transform:`translateY(${-motion*10}px) scale(${1+motion*.12})`,filter:`drop-shadow(0 0 ${motion*25}px ${color})`}}/>;
  const persona=personaPortraits.get(a.id);
  if(persona)return <SandboxPersonaAvatar id={persona.id} label={a.name} className={`reactive-avatar avatar-${a.id} portrait-avatar`}
    talking={talking} amplitude={amplitude} motionScale={motionScale} reducedMotion={reducedMotion}
    shirtColor={mainColor} hairColor={hairColor} skinColor={skinColor}/>;
  const palette=avatarPalette(a),skin=skinColor??palette.skin,hair=hairColor??(a.kind==='portrait'?palette.hair:color);
  if(a.kind==='portrait') {
    return <svg viewBox="0 0 160 160" className={`reactive-avatar avatar-${a.id} portrait-avatar`} role="img" aria-label={`${a.name}, ${talking?'talking':'idle'}`} data-state={talking?'talking':'idle'} style={{transform:`translateY(${-motion*6}px) scale(${1+motion*.05})`}}>
      <ellipse cx="80" cy="145" rx="47" ry="7" fill={color} opacity=".15"/><path d="M29 148 Q29 119 60 112 L100 112 Q131 119 131 148" fill={color}/>
      {a.id==='everyday-woman'&&<path d="M42 89 L39 52 Q40 16 81 17 Q123 17 122 57 L120 119 L98 128 L58 126Z" fill={hair}/>}
      <path d="M66 99 L65 120 Q80 132 96 120 L94 99" fill={skin}/><ellipse cx="45" cy="75" rx="8" ry="12" fill={skin}/><ellipse cx="115" cy="75" rx="8" ry="12" fill={skin}/>
      <path d="M45 57 Q44 24 81 23 Q117 24 116 58 L113 88 Q109 112 80 117 Q51 111 47 89Z" fill={skin}/>
      {a.id==='everyday-curly'?<>{[43,55,68,82,96,109,118].map((x,i)=><circle key={x} cx={x} cy={i%2?32:39} r="13" fill={hair}/>)}</>:<path d="M44 62 L44 41 Q51 17 84 20 Q117 22 118 53 L109 62 L103 40 Q75 57 54 47 L51 63Z" fill={hair}/>}
      <path d="M57 65 Q65 61 72 65 M89 65 Q97 61 105 65" stroke={hair} strokeWidth="3" fill="none" strokeLinecap="round"/><ellipse cx="64" cy="75" rx="3.3" ry={talking?4.5:3.8} fill="#29292b"/><ellipse cx="97" cy="75" rx="3.3" ry={talking?4.5:3.8} fill="#29292b"/>
      <path d="M79 78 L75 89 Q79 93 84 89" stroke="#996e58" strokeWidth="2" fill="none" strokeLinecap="round"/>
      {talking?<ellipse cx="80" cy="101" rx="8" ry={6+amplitude*5} fill="#533b38"/>:<path d="M72 100 Q80 105 88 100" stroke="#69453e" strokeWidth="2.8" fill="none" strokeLinecap="round"/>}
      {a.id==='everyday-silver'&&<><rect x="52" y="68" width="24" height="17" rx="5" fill="none" stroke="#35383c" strokeWidth="2.8"/><rect x="85" y="68" width="24" height="17" rx="5" fill="none" stroke="#35383c" strokeWidth="2.8"/><path d="M76 74 L85 74" stroke="#35383c" strokeWidth="2.8"/></>}
      {a.id==='everyday-woman'&&<><circle cx="44" cy="91" r="4" fill="#e6c58d"/><circle cx="116" cy="91" r="4" fill="#e6c58d"/></>}
    </svg>;
  }
  return <svg viewBox="0 0 160 160" className={`reactive-avatar avatar-${a.id}`} role="img" aria-label={`${a.name}, ${talking?'talking':'idle'}`} data-state={talking?'talking':'idle'} style={{transform:`translateY(${-motion*8}px) scale(${1+motion*.08})`}}>
    {a.id==='dragon'&&<><path d="M46 103 L5 77 L13 117 L39 131 M114 103 L155 77 L147 117 L121 131" fill={color} opacity=".55"/><path d="M20 98 L37 113 M140 98 L123 113" stroke="#f5d39a" strokeWidth="2"/></>}
    {a.id==='specter'&&<><path d="M30 70 Q7 86 22 104 M132 70 Q154 90 137 112" fill="none" stroke={color} strokeWidth="4" opacity=".4"/><circle cx="18" cy="62" r="4" fill={color} opacity=".7"/><circle cx="142" cy="49" r="3" fill={color}/></>}
    <ellipse cx="80" cy="143" rx="41" ry="6" fill={color} opacity=".13"/><path d="M40 137 Q42 106 80 106 Q118 106 120 137" fill={color} opacity=".5"/>
    {animal&&<><path d={a.kind==='dog'?'M38 67 L38 23 L67 43':'M35 65 L28 20 L65 42'} fill={color}/><path d={a.kind==='dog'?'M122 67 L122 23 L93 43':'M125 65 L132 20 L95 42'} fill={color}/><path d="M41 48 L37 31 L54 45 M119 48 L123 31 L106 45" fill="#21242d"/></>}
    {a.kind==='human'&&<path d="M36 79 Q27 24 80 20 Q133 24 124 79 L105 106 L54 105Z" fill={hair}/>}
    <path d={a.kind==='ghost'?'M38 120 L38 70 Q38 29 80 29 Q122 29 122 70 L122 128 L108 118 L94 132 L80 119 L66 132 L52 118Z':'M37 74 Q35 35 80 35 Q125 35 123 74 L120 98 Q110 125 80 126 Q50 125 40 98Z'} fill={color}/>
    {a.kind==='human'&&<><path d="M47 70 Q48 43 80 43 Q112 43 113 70 L110 94 Q105 116 80 117 Q55 116 50 94Z" fill={skin}/><path d={a.id==='idol'?'M43 66 L49 35 L108 38 L120 66 L88 53 L80 68 L67 53Z':'M40 64 L46 30 L104 30 L121 60 L93 49 L83 64 L72 47 L60 61Z'} fill={hair}/></>}
    {a.kind==='raccoon'&&<path d="M40 68 Q59 56 80 71 Q101 56 120 68 L115 94 L88 90 L80 83 L72 90 L45 94Z" fill="#303844"/>}
    {a.kind==='owl'&&<><circle cx="59" cy="76" r="23" fill="#e6f3eb"/><circle cx="101" cy="76" r="23" fill="#e6f3eb"/></>}
    {a.kind==='dragon'&&<><path d="M44 41 L48 11 L64 37 M116 41 L112 11 L96 37" fill="#f2cf94"/><path d="M72 35 L80 15 L88 35" fill="#f2cf94"/></>}
    {a.kind==='goblin'&&<><path d="M38 65 L8 49 L22 86 L43 91 M122 65 L152 49 L138 86 L117 91" fill={color}/></>}
    {a.id==='elf'&&<><path d="M47 70 L21 55 L35 89 L50 91 M113 70 L139 55 L125 89 L110 91" fill={skin}/><path d="M45 54 L80 8 L115 54Z" fill="#4e706c"/><path d="M72 33 L80 21 L88 33 L80 40Z" fill="#c4f6df"/><path d="M126 139 L131 93" stroke="#d1b88a" strokeWidth="4"/><circle cx="132" cy="87" r="7" fill="#c7fae8"/></>}
    {['cyberpunk','dj','cat','raccoon'].includes(a.id)&&<><rect x="31" y="61" width="12" height="32" rx="5" fill="#363441"/><rect x="117" y="61" width="12" height="32" rx="5" fill="#363441"/><path d="M35 63 Q34 24 80 24 Q126 24 125 63" fill="none" stroke="#363441" strokeWidth="7"/></>}
    {a.id==='gamer'?<rect x="46" y="67" width="68" height="21" rx="5" fill="#323044"/>:<><ellipse cx="60" cy="77" rx="4.5" ry={talking?6:5} fill="#23232c"/><ellipse cx="100" cy="77" rx="4.5" ry={talking?6:5} fill="#23232c"/><circle cx="61" cy="75" r="1.5" fill="white"/><circle cx="101" cy="75" r="1.5" fill="white"/></>}
    {animal&&a.kind!=='owl'&&<path d="M74 89 Q80 85 86 89 L80 95Z" fill="#44363e"/>}
    {a.kind==='owl'?<>{talking?<><path d="M73 92 L87 92 L80 98Z M74 105 L86 105 L80 99Z" fill="#d79a62"/><ellipse cx="80" cy="99" rx="5" ry="4" fill="#423039"/></>:<path d="M75 93 L85 93 L80 104Z" fill="#d79a62"/>}<path d="M58 118 L63 124 L68 118 M76 121 L81 127 L86 121 M94 118 L99 124 L104 118" fill="none" stroke="#d6faf2" strokeWidth="2"/></>:talking?<ellipse cx="80" cy="103" rx="9" ry="10" fill="#423039"/>:<path d="M72 101 Q80 108 88 101" fill="none" stroke="#423039" strokeWidth="3" strokeLinecap="round"/>}
    <ellipse cx="49" cy="94" rx="7" ry="3" fill="#e38d91" opacity=".6"/><ellipse cx="111" cy="94" rx="7" ry="3" fill="#e38d91" opacity=".6"/>
    {a.id==='cyberpunk'&&<path d="M88 72 L112 72 L110 84 L89 84Z" fill="#99f4dd" opacity=".8"/>}{a.kind==='ghost'&&<path d="M43 121 L46 131 M115 123 L118 136" stroke={color} strokeWidth="3"/>}
    {a.id==='idol'&&<><path d="M40 39 L18 27 L20 52 L42 46 M120 39 L142 27 L140 52 L118 46" fill="#fff1f7"/><circle cx="40" cy="43" r="6" fill="#ed688f"/><circle cx="120" cy="43" r="6" fill="#ed688f"/><path d="M72 131 L80 123 L88 131 L80 141Z" fill="#fff1f7"/></>}
    {a.id==='dj'&&<><path d="M45 74 L72 74 M88 74 L115 74" stroke="#ef9df0" strokeWidth="5"/><path d="M51 128 L109 128 L114 143 L46 143Z" fill="#35374b"/><circle cx="63" cy="136" r="5" fill="#f4addd"/><circle cx="98" cy="136" r="5" fill="#bce6e8"/></>}
    {a.id==='gamer'&&<><rect x="49" y="70" width="24" height="7" rx="1" fill="#a4e5ac"/><rect x="87" y="70" width="23" height="7" rx="1" fill="#a4e5ac"/><path d="M54 132 L104 132 L110 144 L50 144Z" fill="#353a3c"/><path d="M63 135 L63 142 M60 139 L66 139" stroke="#a4e5ac" strokeWidth="2"/><circle cx="98" cy="138" r="2" fill="#e3b0d2"/></>}
    {a.id==='goblin'&&talking&&<path d="M73 97 L77 97 L77 102 L73 102Z M83 97 L87 97 L87 102 L83 102Z" fill="#f8efd1"/>}
    {a.id==='shiba'&&<><path d="M46 83 Q59 88 68 106 M114 83 Q101 88 92 106" fill="none" stroke="#fff0d0" strokeWidth="7"/><path d="M67 130 L80 141 L93 130" fill="#c35e57"/></>}
    {a.id==='cat'&&<><path d="M43 102 L56 103 L60 112 M117 102 L104 103 L100 112" fill="none" stroke="#e8edf0" strokeWidth="2"/><rect x="70" y="128" width="20" height="9" rx="2" fill="#444c53"/><circle cx="80" cy="132" r="2" fill="#9af0d8"/></>}
    {a.id==='raccoon'&&<><path d="M38 124 Q18 118 19 138 Q22 151 48 138" fill="#a5bbca"/><path d="M22 125 L23 140 M32 124 L33 142" stroke="#36404a" strokeWidth="5"/><path d="M100 46 L106 54 L116 51" fill="none" stroke="#b8f0fa" strokeWidth="3"/></>}
  </svg>;
}

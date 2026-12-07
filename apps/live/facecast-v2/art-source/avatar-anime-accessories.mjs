// The palm faces the camera. All lighting stays within the opaque silhouette
// so sleeve and pet sprites composite over a capture of any colour.

const themes = {
  ANIME_LIVE2D:{
    ink:'#25304b',skin:['#ffe9d0','#efb093','#bf7470'],shade:'#bb727e',light:'#fff0ce',
    sleeve:['#546a9d','#2b4078','#202c55'],trim:'#d8b379',
    fur:['#79abb6','#487e97','#273e62'],furShade:'#344d74',furLight:'#a8c8cd',
    belly:['#ffecdd','#c6c8cc','#8e9aab'],ear:'#c28c95',iris:['#fbdb82','#c98c4f','#7e503d'],
  },
  RHEA:{
    ink:'#37273f',skin:['#f1bd92','#bc7a59','#824050'],shade:'#7b4754',light:'#ffcf9e',
    sleeve:['#af697a','#764665','#46304e'],trim:'#f3cf89',
    fur:['#b9c2d7','#8291b7','#505d83'],furShade:'#596189',furLight:'#e1deeb',
    belly:['#ffeede','#d8c9d1','#a68fa7'],ear:'#d49ba5',iris:['#f9da83','#bd8553','#824961'],
  },
  HANA:{
    ink:'#523148',skin:['#ffe9d9','#ffc3b0','#c47d85'],shade:'#be7989',light:'#fff0de',
    sleeve:['#fff0d7','#e2aec3','#9e748f'],trim:'#e9c48c',
    fur:['#fff5e1','#dca9a8','#926481'],furShade:'#ad7591',furLight:'#fff0db',
    belly:['#fffaf0','#f9dfcb','#cca1a1'],ear:'#db8c98',iris:['#ffdbad','#d37e84','#7e4e72'],
  },
  REN:{
    ink:'#291e37',skin:['#ffe2b5','#f2aa80','#a96066'],shade:'#9a5760',light:'#ffefbb',
    sleeve:['#f07150','#b92939','#661e38'],trim:'#f6bb63',
    fur:['#77728f','#494261','#282438'],furShade:'#3d324e',furLight:'#aaa0b3',
    belly:['#fff0d9','#bdadba','#827285'],ear:'#c88a93',iris:['#e5f59c','#8cbd79','#3d6d5e'],
  },
};

const path=(d,fill,stroke='none',width=1,extra='') =>
  `<path d="${d}" fill="${fill}" stroke="${stroke}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" ${extra}/>`;
const oval=(cx,cy,rx,ry,fill,stroke='none',width=1) =>
  `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="${fill}" stroke="${stroke}" stroke-width="${width}"/>`;
const ink=(d,color,width,extra='')=>path(d,'none',color,width,extra);
const group=(art,props)=>`<g ${props}>${art}</g>`;

const palmOutline = 'M91 191Q85 183 78 168L61 145Q57 137 62 131Q69 124 76 130L91 145L84 103Q82 91 89 88Q97 84 102 94L113 124L112 76Q112 63 121 62Q133 61 135 73L140 117L148 82Q150 69 160 71Q170 72 170 85L167 121L181 98Q188 90 196 95Q201 99 198 110L185 151Q185 183 168 197L164 216H103L99 201Z';
const catOutline = 'M47 176Q42 168 48 153Q47 145 49 139L49 112Q53 105 59 111L71 129Q80 126 93 129L111 107Q118 102 119 111L119 141Q130 146 136 157Q148 151 156 151Q170 151 179 158Q189 172 201 171Q211 169 212 153Q213 145 222 145Q229 146 228 155Q227 175 217 183Q207 192 190 187Q176 202 151 202L74 203Q52 199 47 176Z';

function gradient(id, colors, radial=false) {
  const marks=colors.map((color,index)=>`<stop offset="${index/(colors.length-1)}" stop-color="${color}"/>`).join('');
  return radial ? `<radialGradient id="${id}" cx="35%" cy="20%" r="83%">${marks}</radialGradient>`
    : `<linearGradient id="${id}" x1=".14" y1=".06" x2=".84" y2=".96">${marks}</linearGradient>`;
}

function hand(theme, mirror) {
  const {ink:edge,light,shade,trim}=theme;
  const relief=path('M83 95Q89 89 93 97L108 143L101 147L96 131ZM113 71Q120 61 125 71L131 129L122 134L121 119ZM150 78L154 78Q160 78 160 85L154 132L145 139ZM187 102Q195 94 194 105L179 148L171 150Z',light,'none',1,'opacity=".51"');
  const planes=path('M76 129L94 145L106 154Q113 163 107 173L96 188Q84 184 80 173L72 159L63 146Q58 138 65 132ZM94 151L105 143L114 139L128 144L136 153L128 161L115 152L105 156ZM131 144L140 129L147 122L156 127L167 123L177 119L175 136L164 151L151 154L143 164L134 157ZM165 160Q181 151 185 140L191 154Q188 180 170 195L157 209H141L145 189L157 183Z',shade,'none',1,'opacity=".52"');
  const contours=ink('M93 116L98 114M97 129L103 127M118 93L127 91M121 108L130 105M152 101L161 104M149 114L159 117M181 121L188 124M176 131L185 134',shade,1.15)
    + ink('M96 152Q112 143 127 152Q134 158 133 172M130 160Q147 150 161 154M104 176Q108 170 115 170M133 183Q150 187 158 180M71 135L81 145M84 149L93 159',shade,1.68)
    + ink('M91 100L93 108M120 75L121 86M155 82L154 92M190 106L187 114M107 155Q114 151 122 154M139 177L149 175',light,1.17,'opacity=".93"');
  const cuff=path('M99 195Q133 204 172 191L167 216Q153 224 130 225Q111 224 101 218Z','url(#anime-hand-sleeve)',edge,2.05)
    + path('M101 196Q132 205 171 193L170 198Q134 211 102 203Z',trim,edge,.81)
    + ink('M105 212Q133 219 165 208M108 216Q133 223 160 214','#a297b3',.91,'opacity=".65"')
    + path('M146 211L152 208L157 210L156 214L150 215Z',trim,edge,.76)
    + ink('M148 211L154 210',light,.62);
  const art=path(palmOutline,'url(#anime-hand-skin)',edge,2.7)
    + group(planes+relief+contours,'clip-path="url(#anime-hand-boundary)"')+cuff;
  return mirror ? group(art,'transform="translate(256 0) scale(-1 1)"') : art;
}

function companion(theme) {
  const {ink:edge,furShade,furLight,ear,trim}=theme;
  const bodyPlanes=path('M117 152Q130 162 135 178Q146 173 156 173Q170 174 175 183Q187 184 191 190L179 200L113 205L96 188ZM201 173Q216 171 219 150Q224 151 224 158Q223 175 213 180Q203 183 190 178Z',furShade)
    + path('M124 163Q144 153 158 154Q172 154 182 169Q172 164 157 165Q149 164 140 167L146 163Z',furLight,'none',1,'opacity=".84"')
    + ink('M137 161Q155 155 170 162M209 175Q216 168 220 155',furLight,1.3,'opacity=".9"');
  const ears=path('M54 117L67 133L53 141Z',ear,edge,.95)
    + path('M114 114L114 140L101 133Z',ear,edge,.95)
    + path('M54 119L60 131L54 135ZM112 118L112 135L107 131Z','#f6b3b2')
    + ink('M63 130L58 136M105 133L110 137',furLight,.98);
  const facePlanes=path('M48 170Q52 163 60 162Q64 167 73 170Q80 172 84 180Q90 172 98 170Q107 168 111 162Q120 165 122 175Q124 189 105 193Q89 203 70 197Q49 194 48 170Z','url(#anime-cat-belly)')
    + path('M52 148Q66 132 84 135Q95 134 112 144Q101 138 93 139Q81 140 75 148L78 140Q63 141 52 148Z',furLight,'none',1,'opacity=".68"')
    + ink('M60 143L64 141M68 139L72 138M96 139L101 141M108 145L112 146M54 157L57 156M118 156L121 158',furLight,.9,'opacity=".76"')
    + path('M70 135Q78 136 81 143L76 147L75 143ZM91 136L98 137L94 144L90 148L92 140Z',furShade,'none',1,'opacity=".76"');
  const pawLeft=path('M68 192Q79 186 94 189L111 192Q114 195 108 201H69Q65 199 68 192Z','url(#anime-cat-belly)',edge,1.12);
  const pawRight=path('M128 193Q139 181 155 186Q165 185 174 191Q177 196 170 202H130Q125 200 128 193Z','url(#anime-cat-belly)',edge,1.18);
  const whiskers=ink('M55 171L43 167M55 176L39 175M57 180L43 184M111 171L123 167M111 176L127 175M108 181L124 185',edge,.88)
    + ink('M77 196L76 200M83 196L82 200M138 197L137 200M144 196L143 200',furShade,.81);
  const muzzle=path('M78 175Q83 173 88 175L90 177L85 182L82 182L77 178Z',edge)
    + path('M80 175L87 175L85 177L81 177Z',ear)
    + ink('M83 181Q82 187 76 186M83 181Q86 187 92 185M93 184L96 182',edge,1.11)
    + oval(67,180,1.03,.87,furShade)+oval(70,181,.94,.89,furShade)
    + oval(99,180,1.03,.86,furShade)+oval(96,182,.89,.84,furShade);
  const eyes=[66,100].map(x=>group(
    path('M-8 0Q-4-9 1-8Q7-6 8 0Q5 6 .4 7Q-5 6-8 0Z','#f1d8b4',edge,1.13)
      + oval(.15,-.25,4.8,5.65,'url(#anime-cat-iris)',edge,.68)
      + oval(.2,-.26,1.95,4.36,edge)
      + path('M-3 2Q.6 5 3 1.8L2.45 3.45Q0 5.9-3 2Z','#f3d898')
      + oval(-1.28,-3.31,1.53,1.25,'#fff7df')
      + oval(2.46,2.88,.65,.62,'#ffefd3'),
    `transform="translate(${x} 158)"`)).join('');
  const collar=path('M64 192Q83 199 106 190L106 194Q88 202 66 198Z',trim,edge,1.26)
    + path('M99 193L103 197L100 202L95 199Z','#f6d994',edge,.74)
    + ink('M101 197L99 199','#a97d54',.55);
  return path(catOutline,'url(#anime-cat-fur)',edge,2.75)
    + group(bodyPlanes+ears+facePlanes,'clip-path="url(#anime-cat-boundary)"')
    + eyes+muzzle+collar+pawLeft+pawRight+whiskers;
}

export function animeAccessoryRig(id) {
  const theme=themes[id];
  if (!theme) return null;
  const defs=[
    gradient('anime-hand-skin',theme.skin,true),gradient('anime-hand-sleeve',theme.sleeve),
    gradient('anime-cat-fur',theme.fur,true),gradient('anime-cat-belly',theme.belly,true),
    gradient('anime-cat-iris',theme.iris),
    `<clipPath id="anime-hand-boundary">${path(palmOutline,'white')}</clipPath>`,
    `<clipPath id="anime-cat-boundary">${path(catOutline,'white')}</clipPath>`,
  ].join('');
  return {defs,layers:{handLeft:hand(theme,false),handRight:hand(theme,true),pet:companion(theme)}};
}

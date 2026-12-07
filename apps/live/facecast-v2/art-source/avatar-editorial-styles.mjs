// Artwork on the shared Facecast rig plane. These cuts preserve matching face
// layer positions while giving each portrait its own silhouette and technique.

function face(style, paint, {shape, oval, group}, details, options={}) {
  const {ink, line, skinShade, accent} = style;
  const ear = x => oval(x, 111, options.earSize ?? 9, 12, paint.skin, ink, line*.78)
    + shape(`M${x-2} 105q7-3 6 4q-5 0-4 6`, 'none', skinShade, line*.62);
  const earring = options.earring ?? shape('M182 117q7 6 2 12q-4 3-6-2', 'none', accent, 1.6);
  return ear(options.leftEar ?? 76) + ear(options.rightEar ?? 180) + earring
    + shape(style.face, paint.skin, ink, line)
    + group(details, 'clip-path="url(#faceOutline)"');
}

function twinEyes(style, {shape, group}, closed, outline, pupil) {
  const [eyeY, inset] = style.eye;
  const eye = side => closed
    ? outline[side].brow + shape(outline[side].blink, 'none', style.ink, style.line*.88)
    : outline[side].brow + pupil(outline[side], side === 1);
  return group(eye(0), `transform="translate(${128-inset} ${eyeY})"`)
    + group(eye(1), `transform="translate(${128+inset} ${eyeY}) scale(-1 1)"`);
}

function mouthStages(style, {shape, oval}, state, treatment) {
  const {ink, skinShade, line} = style;
  const [left, right] = treatment.edges;
  const lip = treatment.lip ?? '#d4787b';
  if (state === 'mouthClosed') return shape(treatment.rest, 'none', treatment.stroke ?? ink, Math.max(1.2,line*.65))
    + (treatment.restLight ? shape(treatment.restLight, 'none', skinShade, line*.44) : '');
  if (state === 'mouthRound') return oval(129,141,treatment.roundWidth,8.3,ink)
    + shape('M124 144Q129 141 134 144L132 148H126Z', lip);
  if (state === 'mouthSmile') return shape(treatment.grin, ink)
    + shape(treatment.grinTeeth, '#fff3e1');
  const opening = shape(`M${left} 135Q128 141 ${right} 133Q139 155 128 155Q116 155 ${left} 135Z`, ink);
  const teeth = shape(`M${left+3} 136Q128 140 ${right-3} 135Q136 143 128 142Q119 142 ${left+3} 136Z`, '#fff6e7');
  const tongue = shape(state === 'mouthTongue' ? 'M121 146Q129 142 137 147L138 155Q136 162 129 162Q123 161 120 155Z'
    : 'M121 151Q128 145 137 151Q131 155 127 154Z', lip, state === 'mouthTongue' ? ink : 'none', 1);
  return opening + teeth + tongue;
}

function animeHead(s, p, t) {
  const {shape, oval} = t;
  const sideLock = shape('M72 69Q66 91 73 111Q78 127 81 137L86 128L84 153L92 150L96 165Q78 160 66 144Q50 123 58 89ZM183 61Q202 76 204 108Q203 132 189 159L181 169Q185 149 181 137L176 150L174 128L185 96Z', p.hair, s.ink, s.line)
    + shape('M67 89Q61 121 78 142M192 76Q207 107 188 145', 'none', s.hairLight, 1.45);
  const planes = shape('M174 66Q184 105 173 130Q159 155 128 169L149 145Q160 127 156 116L166 101L160 90Z', s.skinShade, 'none', 1, 'opacity=".65"')
    + shape('M80 82Q104 62 120 64Q106 70 99 83L91 106L80 111Z', s.skinLight, 'none', 1, 'opacity=".79"')
    + oval(98,125,12,4,'#e88485') + oval(159,124,12,4,'#e88485')
    + shape('M126 113L122 125L133 126', 'none', s.skinShade, 1.35)
    + shape('M126 116L125 122', 'none', s.skinLight, 1);
  const hair = shape(s.hairCut, p.hair, s.ink, s.line)
    + shape('M61 84Q73 52 104 39Q123 32 140 37Q104 43 99 72L81 95L88 73ZM140 35Q163 36 177 46L190 72L172 60L160 60Z', s.hairShade)
    + shape(s.lock,s.hairLight)
    + shape('M67 69Q94 39 132 31M88 66Q108 50 141 45M151 34Q174 40 188 58', 'none', '#9dcbd5', 1.5, 'opacity=".76"')
    + shape('M76 59Q91 40 115 34M84 63Q107 46 122 41M123 56Q116 65 110 70M148 44Q164 49 174 58M164 53L184 69', 'none', '#e4f2ea', .64, 'opacity=".76"')
    + shape('M70 90Q69 108 80 123M190 88Q200 110 183 139M185 96Q190 111 179 127', 'none', '#4c7993', .88, 'opacity=".9"')
    + shape('M172 77L180 69L185 70L177 81Z','#fff2bc',s.ink,1)
    + shape('M177 84L186 75L190 76L181 87Z',s.accent,s.ink,1);
  return sideLock + face(s,p,t,planes,{leftEar:74,rightEar:182}) + hair;
}

function animeBase(s,p,{shape,group}) {
  return shape('M105 154H150L151 178L128 194L105 179Z',p.skin,s.ink,s.line)
    + shape('M105 164Q126 171 150 161L151 171Q129 180 105 172Z',s.skinShade)
    + shape(s.clothes,p.cloth,s.ink,s.line) + group(
      shape('M46 220Q58 195 92 185L110 179L122 198L128 231H34ZM209 219Q201 197 165 185L145 180L132 199L128 230H226Z',s.clothShade)
      + shape('M100 173L122 194L112 205L88 187ZM149 173L137 194L146 205L169 186Z','#f3eddf',s.ink,1.85)
      + shape('M122 191L128 195L136 191L139 202L129 207L121 201ZM127 206L134 206L136 228L130 232L125 226Z','#b36475',s.ink,1.8)
      + shape('M45 220L59 202L83 194M209 219L198 203L175 195', 'none', s.clothLight, 2)
      + shape('M40 226Q54 216 55 208M63 226L74 218L76 213M83 223L95 213M212 225Q197 216 198 209M183 220L179 214', 'none', '#a5aac1', 1.05, 'opacity=".65"')
      + shape('M43 229Q54 222 63 223L78 216L74 222L91 218L80 228L60 232ZM210 229L200 225L189 225L178 217L171 216L180 228Z', '#252744', 'none', 1, 'opacity=".75"')
      + shape('M161 203L173 201L174 212L167 218L161 213Z',s.accent,s.ink,1.25)
      + shape('M164 208L168 205L170 207L167 212Z','#fff4dc'),
      'clip-path="url(#coatOutline)"');
}

const animeEyes = (style, paint, t, closed) => {
  const {shape, oval} = t;
  const brow = shape('M-12-13Q-6-17 4-16L11-13Q1-14-10-11Z',style.hairShade);
  const lid = {brow, blink:'M-13-1Q-5 5 7 3L12 0'};
  return twinEyes(style,t,closed,[lid,lid],(_, mirrored) => shape('M-13 1Q-8-9 1-9Q9-8 13-1Q8 7 0 7Q-8 7-13 1Z','#fff8eb',style.ink,.92)
    + shape('M-12 .45Q-7-7.5 1-8Q8-7.5 11-2L10 .2Q6-4 1-4.5Q-6-4.7-11 2Z','#d1bac0')
    + oval(0,-.8,5.65,7.15,paint.iris,style.ink,.75)
    + shape('M-4.2 .8Q0 3.8 4.2-.1Q4.7 2.6 2.4 4.7Q-1 6.8-4.3 3.3Z','#e5a452')
    + shape('M-3.5 3.5Q-1.5 5.4 1.2 4.9L3.6 3.12L2.6 4.9Q-.7 6.7-3.5 3.5Z','#fee498')
    + oval(0,-1.2,2.5,4.19,'#252736')
    + shape('M-4 .8l1.2 .7l-.4 1.5M3 1l.8 .6','none','#f8d774',.5)
    + oval(mirrored ? 2.25 : -2.25,-3.8,1.88,1.48,'#fff8e7')
    + oval(mirrored ? -3.12 : 3.12,2.1,.85,.72,'#fff3d5')
    + shape('M-15-.35Q-10-5.9-8-7.2Q3-13 11-4.2L13-1.6L12-.31Q8-5.4 2-6.7Q-7-7.8-12 1.25Z',style.ink));
};

function webtoonHead(s,p,t) {
  const {shape, oval} = t;
  const grad = `<defs><linearGradient id="webtoon-face-shade" x1="0" x2=".98" y1="0" y2=".51">
    <stop stop-color="${s.skinShade}" stop-opacity=".03"/><stop offset=".64" stop-color="${s.skinShade}" stop-opacity=".52"/>
    <stop offset="1" stop-color="#925e73" stop-opacity=".62"/>
  </linearGradient><radialGradient id="webtoon-cheek"><stop stop-color="#ecaa96" stop-opacity=".46"/><stop offset="1" stop-color="#ecaa96" stop-opacity="0"/></radialGradient></defs>`;
  const skin = shape('M144 44Q180 59 179 91Q177 127 163 149Q145 162 129 168Q143 149 150 135Q159 119 153 107Q146 98 145 89Z','url(#webtoon-face-shade)')
    + oval(100,120,15.4,9,'url(#webtoon-cheek)')
    + oval(161,125,14,9,'url(#webtoon-cheek)')
    + shape('M87 89Q79 118 96 144M86 97Q81 115 91 128','none','#fff1d4',1.7,'opacity=".69"')
    + shape('M127 108Q130 117 125 124Q128 128 138 124M119 123Q116 125 117 126','none',s.skinShade,1.35)
    + shape('M128 108L126 123','none','#fff3df',1.7)
    + shape('M177 105Q176 124 166 143Q158 154 144 160','none','#ffccba',1.12,'opacity=".8"')
    + shape('M87 102Q92 99 99 100M158 100Q166 98 173 103','none','#b7767e',.91,'opacity=".45"')
    + oval(168,123,1.1,.9,'#7d5059');
  return grad + face(s,p,t,skin,{leftEar:77,rightEar:179,earSize:7,earring:oval(181,121,1.9,2.1,s.accent)})
    + shape(s.hairCut,p.hair,s.hairShade,1.4)
    + shape('M74 78C81 47 108 32 138 37Q125 42 111 50L100 63L105 51Q89 60 74 78ZM155 39Q182 46 189 62L191 77Q182 59 171 57Z',s.hairShade)
    + shape(s.lock,s.hairLight,'none',1,'opacity=".72"')
    + shape('M77 66Q90 45 113 40Q127 35 141 36M81 70Q105 51 129 45M144 35Q175 37 187 58M172 53Q182 59 189 73','none','#9daebf',.92,'opacity=".67"')
    + shape('M81 55Q102 37 125 34M94 48Q107 40 129 37M146 33Q164 32 177 41M167 41Q180 48 184 53','none','#d3dbe2',.64,'opacity=".56"')
    + shape('M72 71Q72 44 94 35M190 67Q197 59 183 44','none','#b3a6a3',.82,'opacity=".78"');
}

function webtoonBase(s,p,{shape,group,oval}) {
  return shape('M106 153H148L149 183L128 190L106 181Z',p.skin,s.ink,s.line)
    + shape('M107 164Q129 174 148 162L148 175L108 177Z',s.skinShade,'none',1,'opacity=".75"')
    + shape(s.clothes,p.cloth,s.ink,s.line)
    + group(shape('M103 174Q128 180 151 173L164 230H92Z','#2c2b39',s.ink,1.2)
      + shape('M104 178Q128 184 151 177M104 182Q128 189 151 181M103 186Q128 192 153 185','none','#625b6a',.7)
      + shape('M98 177L112 190L91 209L97 224L86 232H25L42 204Q56 195 98 177ZM158 177L144 190L166 209L159 226L169 231H232L215 206Q199 197 158 177Z','#d4beb4',s.ink,1.2)
      + shape('M93 182L104 190L86 205L80 230H28L44 211L60 205ZM163 182L152 190L170 206L176 230H229L212 211L195 203Z','#9b8590')
      + shape('M50 209Q75 199 92 190M207 208Q181 197 164 188M49 214Q57 211 74 215M197 216L207 218','none','#e8cfc1',1.12)
      + shape('M176 210L194 214L193 219L174 216Z','#524e62')
      + oval(99,217,1.7,1.9,s.accent),
      'clip-path="url(#coatOutline)"');
}

const webtoonEyes = (style, paint, t, closed) => {
  const {shape,oval} = t;
  const brow=shape('M-13-11Q-6-15 6-12L11-9Q-1-12-12-8Z',style.hairShade);
  const lid = {brow, blink:'M-13 0Q-2 4 11 1'};
  return twinEyes(style,t,closed,[lid,lid],(_,mirrored)=>shape('M-12 1Q-5-5.9 2-5.2Q6-5 11 .6Q3 4.8-5 3.9Z','#f6e7e1',style.ink,.64)
    + oval(.06,-.33,3.66,4.24,paint.iris) + oval(.06,-.66,1.58,2.55,style.ink)
    + oval(mirrored ? .82 : -.82,-2.04,1.09,.81,'#fff3e6')
    + shape('M-15 .14Q-5-7.87 2-6.42Q7-5.55 11-.2L10 1Q5-4.6 1-4.54Q-5-4.95-12 2Z',style.ink)
    + shape('M-11 3.6Q-5 6.1 6 4.3','none',style.skinShade,.7));
};

function cartoonHead(s,p,t) {
  const {shape, oval} = t;
  const cheek = shape('M68 107Q75 145 109 153L145 155Q176 147 187 121L180 156L157 165L125 171L97 169L75 154Z','#db7d67')
    + oval(94,123,14,6.5,'#ee7f72') + oval(162,124,13,7,'#ee7f72')
    + oval(92,122,1.5,1.8,s.ink) + oval(99,123,1.4,1.6,s.ink)
    + shape('M120 124Q120 118 127 115Q138 116 137 123Q135 130 124 127Z','#f9c598',s.ink,1.7)
    + shape('M126 120L131 119','none','#ffe7bb',2);
  return face(s,p,t,cheek,{leftEar:70,rightEar:185,earSize:12,earring:oval(191,119,2.2,2.1,s.accent)})
    + shape(s.hairCut,p.hair,s.ink,s.line)
    + shape(s.lock,s.hairLight)
    + shape('M59 80Q72 81 82 76Q83 89 77 95L70 105ZM161 71Q188 70 192 59Q205 71 193 91L187 99L180 89Z',s.hairShade)
    + shape('M74 47Q89 43 99 48M99 39Q112 38 118 44M154 45Q170 40 183 53','none','#aff1a2',2.8);
}

function cartoonBase(s,p,{shape,oval,group}) {
  return shape('M106 151H150L151 179L126 192L106 180Z',p.skin,s.ink,s.line)
    + shape(s.clothes,p.cloth,s.ink,s.line)
    + group(shape('M26 226Q35 208 60 197L104 182L126 195L151 182L192 195Q222 206 229 230Z',s.clothShade)
      + shape('M36 229Q43 206 77 200L109 189L129 201L152 189L178 197Q214 204 220 230Z','#f4ab5d')
      + shape('M95 179Q108 173 123 180Q129 183 133 182Q143 176 156 177Q163 182 160 187Q155 201 139 201L130 200L119 201Q99 199 95 179Z','#ffd074',s.ink,3.3)
      + shape('M98 185Q109 194 123 194M158 182Q153 192 140 195','none','#fff0b0',2.3)
      + shape('M119 196Q120 213 115 225M142 196Q137 209 142 224','none',s.ink,2.25)
      + oval(115,225,2.8,2.1,s.accent,s.ink,1.2) + oval(141,224,2.8,2.1,s.accent,s.ink,1.2)
      + shape('M168 205H192V218H169Z','#ffdb8c',s.ink,2.4)
      + shape('M170 211Q175 207 181 212Q186 207 191 211','none',s.accent,1.8),
      'clip-path="url(#coatOutline)"');
}

const cartoonEyes = (style, paint, t, closed) => {
  const {shape, oval} = t;
  const brows = [
    {brow:shape('M-10-15Q-4-19 8-18L9-14Q-3-15-8-12Z',style.ink), blink:'M-11 2Q-3 6 10 1'},
    {brow:shape('M-10-14Q-4-18 8-17L9-13Q-3-14-8-11Z',style.ink), blink:'M-10 1Q-4 5 10 1'},
  ];
  return twinEyes(style,t,closed,brows,(_,mirrored)=>oval(0,0,9.9,10.75,'#fff7df',style.ink,3.2)
    + oval(0,.6,4.6,5.8,style.ink)
    + oval(mirrored ? 1.05 : -1.05,-1.2,1.72,1.93,'#fff8e7'));
};

function mascotHead(s,p,t) {
  const {shape, oval} = t;
  const geometry=shape('M72 92L89 78L93 123L107 144L128 157L151 146L168 123L175 80L184 92L179 128L159 153L128 170L102 155L85 138L77 121Z',s.skinShade)
    + shape('M92 93L104 84L119 86L109 99L96 104ZM161 87L171 93L168 109L158 112L153 100Z',s.skinLight)
    + shape('M128 106L121 123L126 128L138 123L131 121Z','#ab685e')
    + shape('M129 111L126 120L132 120Z','#f3bf8e')
    + shape('M83 119L96 128L94 130L83 125ZM161 127L172 117L173 122L162 132Z','#ad6b68');
  return face(s,p,t,geometry,{leftEar:74,rightEar:182,earSize:8,earring:oval(183,125,2,3,s.accent)})
    + shape(s.hairCut,p.hair,s.ink,s.line)
    + shape('M72 64L102 42L139 35L150 42L106 61L85 83L96 62ZM158 40L178 46L194 63L192 80L176 57Z',s.hairLight)
    + shape(s.lock,'#9edeb2')
    + shape('M67 81L90 74L120 58L118 70L145 54L155 67L166 63L187 85L178 104L172 86L161 76L149 84L153 70L137 81L113 84L123 74L94 89L72 102Z',s.hairShade)
    + shape('M63 78L72 60L93 42L120 34L115 38L99 44L81 61L68 81ZM171 40L188 51L197 66L194 68L183 56L171 46Z','#9edeb2');
}

function mascotBase(s,p,{shape,group}) {
  return shape('M106 153H151L152 181L127 188L104 180Z',p.skin,s.ink,s.line)
    + shape(s.clothes,p.cloth,s.ink,s.line)
    + group(shape('M29 229L46 209L94 183L108 180L128 193L149 180L163 183L209 207L228 229Z',s.clothShade)
      + shape('M33 225L52 206L87 189L109 182L124 195L98 205L71 210L58 228ZM223 225L204 206L169 189L147 182L132 195L157 205L185 210L199 228Z','#62a48b')
      + shape('M27 223L54 204L78 195L61 210L45 228ZM229 223L202 204L178 195L195 210L211 228Z','#afd09d')
      + shape('M109 178L128 191L148 178L151 186L128 205L105 186Z',s.accent,s.ink,2)
      + shape('M128 204L137 210L143 206L138 222L128 228L118 222L113 206L119 210Z','#f7d884',s.ink,1.7)
      + shape('M119 214L127 217L138 214L128 224Z','#4c6c60'),
      'clip-path="url(#coatOutline)"');
}

const mascotEyes = (style, paint, t, closed) => {
  const {shape, oval} = t;
  const lids = {brow:shape('M-13-14L-7-15L10-10L9-7L-8-11L-13-10Z',style.ink),blink:'M-13 0L-6 3L9 1'};
  return twinEyes(style,t,closed,[lids,lids],(_,mirrored)=>shape('M-13-1L-6-6L4-5L11-1L6 5L-3 6L-10 3Z','#fff0cd',style.ink,2.57)
    + oval(0,-.35,3.67,4.33,style.iris,style.ink,.83)
    + oval(0,-.58,1.72,2.9,style.ink)
    + oval(mirrored ? .91 : -.91,-2.15,1.12,.83,'#fff4de'));
};

function drawMap(base,head,eyes,mouthTreatment) {
  const shapes = {base,head,eyesOpen:(s,p,t)=>eyes(s,p,t,false),eyesClosed:(s,p,t)=>eyes(s,p,t,true)};
  for (const name of ['mouthOpen','mouthClosed','mouthSmile','mouthRound','mouthTongue']) {
    shapes[name]=(s,p,t)=>mouthStages(s,t,name,mouthTreatment);
  }
  return shapes;
}

export const editorialStyles = {
  ANIME_LIVE2D: {
    line:2.15, cloth:'#596088', clothLight:'#93b0c7', clothShade:'#292d53',
    eye:[107.5, 33],
    face:'M73 96Q72 64 97 51Q114 41 132 44Q166 44 181 67Q187 78 183 104L174 126Q166 150 128 169Q100 156 85 139L77 119Z',
    hairCut:'M60 107Q54 70 74 45Q84 31 99 25Q111 20 128 23L121 18Q155 16 180 36Q196 48 200 67L198 100L184 122L181 85L171 66L165 83L157 62Q143 81 128 90L137 65Q122 83 101 92L112 72L94 83L86 96L79 105L70 121Z',
    lock:'M71 69Q99 32 141 30L139 35Q112 41 97 62L102 48L89 58L77 76ZM151 36Q175 43 191 63L186 62L178 54L167 50L170 52Z',
    clothes:'M25 231Q28 211 46 199L97 180L104 172L127 180L150 172L158 180L207 199Q226 210 231 231Z',
    draw:drawMap(animeBase,animeHead,animeEyes,{
      edges:[110,147],rest:'M115 136Q128 142 142 134',restLight:'M123 143Q128 145 135 142',roundWidth:8,
      grin:'M109 133Q127 141 148 132Q140 150 129 151Q117 149 109 133Z',
      grinTeeth:'M113 135Q128 141 144 134Q138 141 129 143Q120 142 113 135Z',
    }),
  },
  MANHWA_WEBTOON: {
    ink:'#3b313b', skin:'#d8a18b', skinLight:'#ffe6d1', skinShade:'#9f656c', hair:'#41475a', hairLight:'#8190a2', hairShade:'#25252f',
    eye:[109, 32],
    face:'M79 85Q79 60 99 49Q120 40 142 45Q168 48 177 66Q183 79 179 104L172 130Q162 151 140 161Q132 168 128 168Q123 167 115 163L97 150L86 135Q78 114 79 85Z',
    hairCut:'M73 106Q63 82 68 63C71 39 87 25 114 22Q131 20 143 26Q172 23 185 43Q196 61 190 87L180 113L176 105L178 78Q169 69 164 61Q154 49 145 48Q129 61 114 63Q96 66 88 75L85 93L77 108Z',
    lock:'M78 65Q94 35 133 34L143 35Q114 40 101 50L95 59L97 51L87 60ZM152 34Q179 38 188 59Q168 45 155 42Z',
    clothes:'M24 231Q28 207 47 199L84 185L103 174L128 178L151 174L171 184L209 199Q227 208 231 231Z',
    draw:drawMap(webtoonBase,webtoonHead,webtoonEyes,{
      edges:[114,142],rest:'M116 136Q126 136 130 137L141 134',restLight:'M122 141L134 141',roundWidth:6.4,
      grin:'M112 134Q128 138 144 132Q137 143 128 142Q119 141 112 134Z',
      grinTeeth:'M116 135Q127 138 140 134L136 137Q126 140 116 135Z',stroke:'#82555a',lip:'#a86673',
    }),
  },
  CARTOON_EMOTE: {
    ink:'#44313b', hair:'#447b64', hairLight:'#83b97d', hairShade:'#2d5b56', line:3.9,
    eye:[107, 36],
    face:'M65 97Q59 69 79 53Q97 39 125 43Q155 37 177 54Q191 66 193 93L190 125Q185 151 169 164Q144 178 114 170Q92 174 75 156Q62 141 63 123Z',
    hairCut:'M61 112Q50 102 53 86Q47 72 54 64Q49 48 67 44Q73 29 91 31Q99 18 114 28Q134 16 149 29Q171 23 181 39Q201 40 203 55Q214 70 198 85Q204 98 187 112L181 93L170 78Q152 87 142 73Q126 90 112 83Q97 94 86 82Q82 98 67 100Z',
    lock:'M62 62Q64 50 79 50Q85 38 99 37Q107 32 119 36Q110 38 106 47Q93 43 85 55Q73 53 62 62ZM144 36Q158 31 177 43Q168 45 162 42L151 44Z',
    clothes:'M30 231Q37 208 50 199Q74 189 101 176L126 181L155 176Q180 185 204 197Q221 205 227 231Z',
    draw:drawMap(cartoonBase,cartoonHead,cartoonEyes,{
      edges:[104,150],rest:'M108 135Q112 138 123 139Q137 138 145 133',restLight:'M121 145Q127 146 133 144',roundWidth:9,
      grin:'M102 131Q112 140 128 139Q143 138 153 130Q149 146 135 152Q117 156 108 143Z',
      grinTeeth:'M107 133Q126 142 149 132Q146 142 132 144Q116 144 107 133Z',
    }),
  },
  MASCOT_BADGE: {
    hair:'#2b5b59', hairLight:'#67a88b', hairShade:'#203747', line:4.5,
    eye:[107, 33],
    face:'M69 91L81 63L103 49L130 43L157 49L177 63L187 90L180 120L173 140L150 159L128 171L105 160L82 141L75 123Z',
    hairCut:'M63 112L57 76L64 57L82 36L112 27L123 22L151 25L164 29L188 43L200 64L196 89L185 116L176 101L181 76L164 58L151 65L139 57L110 74L90 77L77 91L74 108Z',
    lock:'M77 60L98 44L125 36L132 37L116 43L96 52L85 60ZM164 39L182 47L190 59L181 54Z',
    clothes:'M25 231L33 207L65 188L101 174L129 181L153 174L183 187L222 208L231 231Z',
    draw:drawMap(mascotBase,mascotHead,mascotEyes,{
      edges:[108,147],rest:'M111 137L121 140L139 137L146 133',restLight:'M124 144L134 143',roundWidth:7.7,
      grin:'M106 135L124 139L149 132L138 147L124 150L114 145Z',
      grinTeeth:'M112 136L124 140L143 135L136 141L124 144L116 142Z',
    }),
  },
};

import {expandedPortraits, expandedProfiles} from './avatar-expanded-characters.mjs';
import {animeAccessoryRig} from './avatar-anime-accessories.mjs';

// Modular illustrations in a 256-unit square. The neck joint is shared at
// (128, 169), and every feature remains on the same plane through all poses.

const noFill = 'none';
const path = (d, fill, stroke=noFill, width=1, props='') =>
  `<path d="${d}" fill="${fill}" stroke="${stroke}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" ${props}/>`;
const oval = (cx,cy,rx,ry,fill,stroke=noFill,width=1) =>
  `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="${fill}" stroke="${stroke}" stroke-width="${width}"/>`;
const rect = (x,y,w,h,rx,fill,stroke=noFill,width=1) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${fill}" stroke="${stroke}" stroke-width="${width}"/>`;
const group = (content,props) => `<g ${props}>${content}</g>`;
const tint = (id,start,mid,end) => `<linearGradient id="${id}" x1=".21" y1="0" x2=".78" y2="1"><stop stop-color="${start}"/><stop offset=".48" stop-color="${mid}"/><stop offset="1" stop-color="${end}"/></linearGradient>`;
const glow = (id,start,mid,end) => `<radialGradient id="${id}" cx="36%" cy="23%" r="83%"><stop stop-color="${start}"/><stop offset=".68" stop-color="${mid}"/><stop offset="1" stop-color="${end}"/></radialGradient>`;

const profiles = {
  RHEA:{eyeY:104,eyeInset:34,mouthY:138,ink:'#2f253c',skin:'#ba7559',light:'#e7a97c',shade:'#8f4c51',accent:'#ffd187',coat:'#9b535f',iris:'#b56d48',eyelid:'#9f5359',style:'anime'},
  BRAM:{eyeY:109,eyeInset:30,mouthY:142,ink:'#43343b',skin:'#cc9178',light:'#f0c09a',shade:'#9f615b',accent:'#d6ad75',coat:'#596a72',iris:'#526a66',eyelid:'#9a645a',style:'portrait'},
  SORREL:{eyeY:108,eyeInset:32,mouthY:140,ink:'#352a2b',skin:'#dd8647',light:'#ffd088',shade:'#ac4c31',accent:'#e6c466',coat:'#435b55',iris:'#7f532d',eyelid:'#9e4f32',style:'mascot'},
  NORI:{eyeY:107,eyeInset:32,mouthY:137,ink:'#294450',skin:'#9ec8c0',light:'#e3efda',shade:'#3a7883',accent:'#87e5cd',coat:'#45858a',iris:'#a9f7da',eyelid:'#6eafad',style:'robot'},
  ...expandedProfiles,
};

function rheaBody(s) {
  return path('M108 150L148 150L150 178L129 190L105 177Z','url(#skin)',s.ink,2.4)
    + path('M107 160Q127 172 149 161L149 169L106 173Z',s.shade)
    + path('M23 232Q26 210 47 198L96 178L110 174L128 183L148 174L160 179L210 198Q229 212 233 232Z','url(#coat)',s.ink,2.9)
    + path('M29 228L48 204L99 184L117 190L106 200L76 209L58 231ZM227 228L204 203L157 184L140 191L150 202L177 210L197 231Z','#db9a83')
    + path('M39 226L55 209L92 195L108 185M216 226L201 209L167 195L148 185',noFill,'#f3cba6',2.1)
    + path('M102 179Q126 187 153 179L145 190L136 196H120L111 190Z','#3b304b',s.ink,1.5)
    + path('M111 186Q129 194 147 185M116 189Q129 196 142 190',noFill,'#a87e85',.85)
    + path('M127 197L129 231M130 205L135 209L132 212L128 207Z',noFill,s.accent,1.6)
    + path('M176 205L184 208L183 216L175 218L171 214L172 208Z','#ffd187',s.ink,1.1)
    + path('M175 211L179 208L181 212L177 215Z','#9b535f')
    + path('M64 221L70 228M192 220L186 228M99 212L95 227M154 215L157 229',noFill,'#583e58',1.2)
    + path('M104 198L99 204M151 198L156 204',noFill,'#d8a2a0',.85);
}

function rheaHead(s) {
  const braidLeft = 'M80 71Q56 100 64 121Q52 128 58 137L49 149L54 158L49 171L60 173L62 166L69 162L68 151L77 140L73 133Q86 122 78 112L94 77Z';
  const braidRight = 'M171 67Q192 80 193 106L202 116L196 125L205 135L202 144L211 156L204 164L208 177L198 183L193 174L195 166L186 157L192 148L184 136L187 124L176 116L181 104L167 94Z';
  return path(braidLeft,'url(#hair)',s.ink,2.6) + path(braidRight,'url(#hair)',s.ink,2.6)
    + path('M64 115L77 121L64 128L71 136L58 141L65 149L55 157L61 163M186 105L194 114L185 120L196 128L190 136L199 144L194 152L203 159L198 168',noFill,'#ab6d95',1.55)
    + path('M52 165L60 168M197 173L205 170',noFill,s.accent,2.7)
    + oval(77,109,9,13,'url(#skin)',s.ink,1.85)+oval(180,109,9,14,'url(#skin)',s.ink,1.85)
    + path('M80 84Q86 51 113 47Q141 41 168 60Q177 70 179 97L174 124Q167 146 147 161L127 169Q107 162 92 146Q81 132 78 113Z','url(#skin)',s.ink,2.4)
    + path('M162 64Q182 81 174 120Q165 153 132 167L146 148Q161 129 157 114L162 97L153 83Z','#9d5558',noFill,1,'opacity=".63"')
    + path('M88 92Q95 81 108 79L111 86L100 91L92 103ZM126 110L124 121L127 124',noFill,'#f6be89',1.25)
    + path('M126 106Q131 111 125 120Q124 124 131 125L137 121',noFill,'#85494a',1.45)
    + oval(100,123,10.4,4.8,'#bd6865')+oval(156,123,10.6,4.8,'#bd6865')
    + oval(91,121,1.2,1.1,'#795063')+oval(94,119,1.02,.93,'#795063')+oval(162,122,1.05,.96,'#795063')
    + path('M76 107Q62 86 75 61Q88 35 129 31Q159 30 183 49Q192 63 190 87L179 109L175 90Q158 72 157 61Q147 83 130 86L137 74Q123 88 99 90L104 85L92 88L83 109Z','url(#hair)',s.ink,2.65)
    + path('M74 75Q84 48 115 42Q131 38 145 43Q122 47 107 58Q96 69 85 82L92 65ZM150 42Q173 45 183 62L180 67Q168 53 150 42Z','#97638d')
    + path('M82 62Q98 44 132 39M101 62Q119 45 140 42M148 46Q170 51 180 63M87 73Q102 63 114 61M171 74L180 83',noFill,'#d296a5',.95,'opacity=".76"')
    + path('M170 55L179 51L182 53L174 59ZM174 61L183 56L186 58L178 64Z',s.accent,s.ink,.9)
    + oval(183,124,4,5.5,noFill,s.accent,1.86)+oval(183,128,1.7,2.14,s.accent);
}

function bramBody(s) {
  return path('M104 151H151L154 179Q142 193 126 192L104 178Z','url(#skin)',s.ink,2)
    + path('M104 159Q130 172 152 160L152 169L105 171Z',s.shade)
    + path('M22 232Q27 210 44 199L94 176L104 173L129 178L152 172L169 184L213 199Q231 213 234 232Z','url(#coat)',s.ink,2.42)
    + path('M102 172Q125 179 155 172L164 232H90Z','#986e4a',s.ink,1.3)
    + path('M102 175Q130 180 154 175L156 184Q130 189 100 183Z','#b58b60')
    + path('M104 177Q127 183 153 177M103 180Q127 185 154 180M107 191L101 232M114 192L111 232M120 193L118 231M129 193L129 232M137 193L139 232M145 191L148 232M151 190L157 230',noFill,'#735844',1.15,'opacity=".76"')
    + path('M90 179L101 173L107 193L96 211L101 231H75L82 210L71 202ZM165 183L153 173L149 192L158 211L153 232H182L173 210L184 201Z','#3b4855',s.ink,1.48)
    + path('M93 182L102 178L104 188L97 201M163 184L154 176L152 190L159 201M40 214L68 199M215 216L192 204',noFill,'#87939b',.95)
    + path('M186 211L210 217L208 224L185 218Z','#343c46',s.ink,1.2)
    + path('M190 214L201 217L209 217L205 220L192 218Z','#d9b67f')
    + path('M45 220L59 210M50 226L62 216M214 230L196 216',noFill,'#707783',.74);
}

function bramHead(s) {
  return oval(77,114,10,14,'url(#skin)',s.ink,1.15)+oval(181,114,9,14,'url(#skin)',s.ink,1.15)
    + path('M76 109Q83 110 77 121M181 109Q176 113 183 120',noFill,'#a16f64',1.32)
    + path('M81 91Q81 57 106 47Q137 39 158 52Q181 64 181 97L176 130Q167 151 151 161L130 170Q115 170 99 157L87 143Q74 125 81 91Z','url(#skin)',s.ink,1.8)
    + path('M87 100Q90 89 101 85Q118 80 129 85Q108 87 97 100ZM171 81Q177 94 171 116L166 130L152 149L161 126Q163 111 158 104Z','#a86660',noFill,1,'opacity=".51"')
    + path('M124 110L121 125Q120 129 125 131Q129 134 138 129M127 110Q129 118 127 124',noFill,s.shade,1.4)
    + path('M126 111L124 126M132 126L134 128',noFill,'#f3c79d',1.22)
    + path('M87 119Q91 123 96 123M97 118L101 120M168 119L159 122M103 130L99 134M162 132L158 137',noFill,'#a15e5b',.85,'opacity=".82"')
    + path('M81 118L93 129L105 136L115 134Q128 130 140 135L150 138L165 128L175 118L171 143L159 158L130 172L112 166L94 155L84 143Z','url(#beard)',s.ink,1.42)
    + path('M90 136L105 148M91 141L104 153M95 149L111 159M101 150L117 164M111 150L120 166M120 151L126 167M136 151L134 165M146 149L139 163M157 146L147 157M166 138L157 149',noFill,'#b9aba4',.9,'opacity=".82"')
    + path('M108 136Q120 128 128 134Q136 130 148 137L144 141L135 139L128 140L121 139L111 141Z','#4f464a')
    + path('M75 114L70 91Q69 71 79 59Q87 43 109 35Q136 24 157 36L174 47Q188 57 189 81L183 111L176 102L175 88Q173 76 165 69Q154 70 144 69Q134 62 132 54Q114 70 96 77Q83 83 81 104Z','url(#hair)',s.ink,1.65)
    + path('M74 86Q79 59 107 47Q120 42 133 43Q119 49 103 61Q87 75 83 92ZM148 43Q174 47 185 73L183 91Q180 61 153 53Z','#d7c8ad',noFill,1,'opacity=".77"')
    + path('M76 82Q83 56 112 47M78 86Q88 59 122 47M80 91Q89 65 128 47M85 86Q105 68 128 58M90 83Q113 68 134 57M143 43Q161 48 173 61M151 50Q168 55 179 71M161 56Q173 65 180 81',noFill,'#ece2cd',.78,'opacity=".85"')
    + path('M70 89L75 106M73 83L78 105M81 88L78 106M180 84L181 105M183 83L181 107',noFill,'#9c958e',.8);
}

function sorrelBody(s) {
  return path('M104 150H153L154 175L129 192L102 176Z','url(#skin)',s.ink,3.3)
    + path('M24 232L37 204L65 190L104 174L127 183L152 174L190 189L219 204L231 232Z','url(#coat)',s.ink,4.5)
    + path('M31 231L50 205L80 193L108 179L122 195L107 213L70 208L53 231ZM225 231L205 205L175 194L149 178L134 195L148 211L183 208L205 231Z','#678577')
    + path('M38 227L56 210L82 197M217 228L199 209L176 197',noFill,'#a5a986',2.35)
    + path('M103 172L128 180L154 172L162 186L149 198L128 197L108 200L95 187Z','#be6b41',s.ink,2.4)
    + path('M105 180L128 186L150 179M109 185L129 191L148 185',noFill,'#f4a061',1.4)
    + path('M139 194L153 188L164 218L155 231L144 223Z','#ad5837',s.ink,2.2)
    + path('M146 198L152 194L159 219L155 225L150 220Z','#e38b55')
    + path('M108 206L121 213L117 221L106 218L100 213Z',s.accent,s.ink,1.45)
    + path('M105 212L110 211L115 215L111 216Z','#635944');
}

function sorrelHead(s) {
  const ears = path('M85 113L65 104L51 70L51 40L62 24L91 44L108 77L112 94M168 112L191 105L205 70L204 40L194 24L166 43L148 77L144 94Z','url(#skin)',s.ink,4.45)
    + path('M54 42L62 30L89 49L102 76L88 70L64 59ZM201 42L194 30L167 49L154 74L169 70L191 59Z','#563633')
    + path('M63 49L85 59L99 83L84 88L69 77ZM193 49L171 59L158 83L173 87L188 77Z','#da9075',s.ink,1.87)
    + path('M69 55L90 70L95 81L83 81ZM187 55L166 69L162 80L172 81Z','#ffcc9f');
  return ears + path('M72 95L83 71L101 61L120 63L133 54L142 63L155 61L173 71L184 94L180 113L197 112L183 127L193 134L175 143L153 161L127 170L102 161L79 143L61 134L72 124L61 113L77 113Z','url(#skin)',s.ink,3.8)
    + path('M71 114L91 123L103 122L119 112L129 116L139 112L151 122L165 123L184 114L177 132L186 135L171 144L151 161L127 168L103 160L82 143L68 135L78 132Z','#ffe0af',s.ink,1.05)
    + path('M91 131L104 129L116 134L125 143L129 157L120 159L99 148ZM161 130L148 130L139 134L130 142L130 158L144 156L158 145Z','#efb88a')
    + path('M110 125L121 121L134 121L145 125L136 133L129 136L122 134Z','#483336',s.ink,1.6)
    + path('M118 125L128 123L136 124L130 127L124 128Z','#9b7671')
    + path('M86 90L93 84L102 82L115 88L109 91L99 89L90 94ZM170 90L163 84L154 82L141 88L147 91L157 89L166 94Z','#ffcf87')
    + path('M119 65L129 63L141 68L133 80L127 85L116 80L122 73Z','#fbad5e')
    + path('M83 95L78 108L84 113L85 106ZM173 95L178 108L173 113L171 106Z','#a64d35')
    + oval(105,133,1.27,1.3,'#8c594d')+oval(109,136,1.12,1.12,'#8c594d')+oval(151,134,1.27,1.24,'#8c594d')+oval(147,137,1.02,1.07,'#8c594d');
}

function noriBody(s) {
  return path('M106 149H150L155 177L144 185H112L101 177Z','url(#ceramic)',s.ink,2.15)
    + path('M105 155L151 156L152 164L105 163Z','#4f8e93')
    + path('M103 169L154 169L154 173L103 173Z','#315865')
    + path('M25 232Q28 215 42 203Q57 192 83 184L101 176Q116 182 128 182Q141 182 155 176L173 184Q202 193 215 204Q228 215 231 232Z','url(#ceramic)',s.ink,2.7)
    + path('M55 197L84 187Q94 200 104 205L102 233H43Q37 212 55 197ZM201 197L173 187Q163 200 151 205L154 233H214Q220 212 201 197Z','url(#coat)',s.ink,1.47)
    + shapePanel('M38 225L54 208L78 200Q68 212 67 232H36Z',s)
    + shapePanel('M218 225L202 208L178 200Q188 212 189 232H220Z',s)
    + path('M91 192Q129 211 165 191L160 198Q129 218 96 200Z','#356572',s.ink,1.05)
    + rect(118,210,21,16,3,'#244755',s.ink,1.05)+rect(122,214,13,8,2,'url(#lamp)')
    + path('M124 218H128L130 215L133 221',noFill,'#ddfff4',.9)
    + path('M79 207L75 224M177 207L182 225',noFill,'#7db0a5',1.13);
}

function shapePanel(d,s) {
  return path(d,'url(#ceramic)',s.ink,1.2);
}

function noriHead(s) {
  return path('M88 67L71 52L72 40L59 35',noFill,'#456f78',4.1)
    + oval(58,34,6.1,5.7,'url(#lamp)',s.ink,1.6)
    + rect(58,87,29,42,9,'url(#ceramic)',s.ink,2.6)+rect(169,86,29,43,9,'url(#ceramic)',s.ink,2.6)
    + rect(63,95,13,25,5,'url(#coat)',s.ink,1.18)+rect(180,95,13,25,5,'url(#coat)',s.ink,1.18)
    + path('M79 83Q85 47 122 45Q159 40 176 66Q183 78 183 103L178 128Q176 146 157 160Q143 169 128 168Q109 168 91 156Q77 146 75 127Z','url(#ceramic)',s.ink,2.85)
    + path('M85 81Q94 55 121 52Q148 49 165 65L171 73Q153 57 124 59Q99 60 88 82L84 97Z','#f7f4df',noFill,1,'opacity=".74"')
    + path('M83 94Q92 76 128 76Q164 76 174 95L177 114Q174 126 162 137L145 152Q130 160 112 152L96 141Q81 130 78 114Z','url(#visor)',s.ink,2.8)
    + path('M87 95Q100 84 122 84L147 84Q117 85 100 91L89 101Z','#77b3b4',noFill,1,'opacity=".61"')
    + path('M87 126Q105 146 119 151M169 127Q158 142 140 152',noFill,'#3c6f76',.91)
    + path('M80 139Q97 160 114 162M176 139Q163 156 153 159',noFill,'#f4f0d8',1.7)
    + oval(82,78,2.5,2.1,'#3d807f')+oval(176,79,2.5,2.1,'#3d807f')
    + oval(90,126,1.07,1.08,'#76d9c0')+oval(93,130,1.01,1.06,'#76d9c0')
    + oval(166,126,1.07,1.08,'#76d9c0')+oval(163,130,1.01,1.06,'#76d9c0');
}

function pair(s,paint) {
  return group(paint(false),`transform="translate(${128-s.eyeInset} ${s.eyeY})"`)
    + group(paint(true),`transform="translate(${128+s.eyeInset} ${s.eyeY}) scale(-1 1)"`);
}

function characterEyes(s,closed) {
  return pair(s, mirrored => {
    if (s.style==='pixel') {
      return closed ? path('M-12 0H-8V4H8V0H12V4H8V8H-8V4H-12Z',s.ink)
        : path('M-12-4H-8V-8H8V-4H12V8H8V12H-8V8H-12Z',s.ink)
          + rect(-8,-4,16,12,0,'#f3dec7')+rect(-4,-4,8,12,0,s.iris)
          + rect(0,0,4,8,0,'#42314f')+rect(mirrored?0:-4,-4,4,4,0,'#fff0d1');
    }
    if (s.style==='robot') {
      return closed ? path('M-10 0Q0 4.2 10 0',noFill,'#5bcbb5',2.3)
        : rect(-8.6,-5.4,17.2,10.8,4,'#348c8e')
          + rect(-6.1,-4.05,12.2,8.1,3.3,'url(#lamp)')
          + oval(mirrored ? 2.25 : -2.25,-1.8,1.3,1.05,'#e6fff3');
    }
    if (closed) {
      if (s.style==='ink') return path('M-13-1L-6 3L4 4L12 1L11 3L4 6L-6 5Z',s.ink)
        + path('M-11 4L-6 7L2 8L9 6',noFill,s.eyelid,.62);
      return path('M-11-1Q0 4.4 11 .5',noFill,s.ink,s.style==='mascot'?2.05:1.42)
        + path('M-9 3.5Q0 5.75 8 3.55',noFill,s.eyelid,.73);
    }
    if (s.style==='cartoon') return oval(0,0,9.4,10.35,'#fff5dc',s.ink,2.6)
      + oval(0,.2,4.3,5.9,s.ink)+oval(mirrored?1.2:-1.2,-1.35,1.55,1.61,'#fff6dc');
    if (s.style==='ink') return path('M-13-2L-5-7L5-7L13-2L7 4L-4 5L-10 2Z','#fff5e7',s.ink,.87)
      + oval(.08,-1,4.05,4.44,s.iris,s.ink,.78)+oval(.08,-1.2,1.95,2.97,s.ink)
      + oval(mirrored?1.23:-1.23,-3.15,1.08,1.2,'#fff7e8')
      + path('M-14-1L-6-7L5-8L14-2L6-5L-4-5L-12 1Z',s.ink);
    if (s.style==='webtoon') return path('M-12 1Q-6-5.4 1-5.2Q7-5.3 11.4 .6Q4 5-4 4.2Z','#fce8dd',s.ink,.62)
      + oval(0,-.52,3.67,4.44,'url(#iris)',s.ink,.48)+oval(0,-.76,1.7,2.68,s.ink)
      + oval(mirrored?1.03:-1.03,-2.2,1.26,.95,'#fff2e3')
      + path('M-14 .2Q-5-8 2-6.45Q7-5.5 12-.7L11 .68Q5-5.11 1-4.93Q-6-4.64-12 2Z',s.ink)
      + path('M-11 4.8Q-3 6.6 7 4.6',noFill,s.eyelid,.65);
    const edge = s.style==='anime' ? 'M-13 .8Q-8-9 0-8Q8-8 12-1Q9 6.3 .4 6.2Q-6 7-13 .8Z'
      : s.style==='mascot' ? 'M-12-.8L-6-6L5-5L12-.3L6 5L-4 6L-10 3Z'
        : 'M-12 .1Q-5-5 1-4.8Q7-4.7 11 .7Q5 4.85-2 4.35Q-8 4-12 .1Z';
    const irisHeight = s.style==='anime' ? 5.7 : s.style==='mascot' ? 4.6 : 3.8;
    return path(edge,'#fff0d9',s.ink,s.style==='mascot'?1.8:.83)
      + oval(0,-.55,irisHeight*.78,irisHeight,'url(#iris)',s.ink,.61)
      + oval(0,-.82,irisHeight*.42,irisHeight*.68,s.ink)
      + oval(mirrored ? 1.44 : -1.44,-2.35,irisHeight*.28,irisHeight*.19,'#fff4df')
      + path('M-13 .1Q-8-6-.9-5.3',noFill,s.ink,s.style==='portrait'?.62:1.05)
      + (s.style==='portrait' ? path('M-12-2Q-8-7-2-6.2M-10 6Q-3 8 4 6.1',noFill,s.eyelid,.69) : '');
  });
}

function characterBrows(s) {
  return pair(s, () => {
    if (s.style==='robot') return path('M-8-11Q-.2-13 8-10.2',noFill,'#5bcab7',1.24);
    if (s.style==='mascot') return path('M-13-12L-6-15L10-12L9-8L-6-11L-12-9Z','#654037');
    if (s.style==='portrait') return path('M-12-11Q-4-15 10-11L10-8Q-5-12-12-8Z','#62565a')
      + path('M-11-10L-8-12M-7-9L-5-12M-3-9L-.4-12M1-9L4-11M4-8L7-10',noFill,'#a29794',.63);
    if (s.style==='pixel') return path('M-12-16H-4V-20H8V-16H12V-12H-4V-12H-12Z',s.ink);
    if (s.style==='ink') return path('M-13-12L-5-16L5-14L11-10L2-11L-7-12L-13-9Z',s.ink);
    if (s.style==='webtoon') return path('M-12-11Q-5-15 6-12L11-9Q0-12-11-9Z','#594359');
    if (s.style==='cartoon') return path('M-11-14Q-5-20 8-17L10-13Q-3-15-9-10Z','#794a38');
    return path('M-12-12Q-5-16 6-14L11-11L10-9Q-2-12-11-9Z','#4b354f');
  });
}

function characterMouth(s, state) {
  const atMouth = content => group(content,`transform="translate(128 ${s.mouthY})"`);
  if (s.style==='robot') {
    const led = '#74e8ce';
    const curves = {
      mouthClosed:'M-10 0Q0 1.75 10 0',
      mouthSmile:'M-13-2Q0 11 13-2',
      mouthFrown:'M-11 4Q0-4 11 4',
      mouthOpen:'M-11-1Q0 2 11-1Q7 7 0 7Q-7 7-11-1Z',
      mouthRound:'M-6 0Q0-6 6 0Q7 6 .3 8Q-6 7-6 0Z',
      mouthTongue:'M-10-1Q0 2 10-1Q7 4 4.8 4.4L3.8 8Q0 13-4 8L-4.5 5Q-8 4-10-1Z',
    };
    const line=path(curves[state],noFill,'#2b7881',4.25);
    return atMouth(line+path(curves[state],noFill,led,1.82));
  }
  if (s.style==='pixel') {
    const grid = {
      mouthClosed:'M-12-2H-4V2H8V-2H12V2H8V6H-4V2H-12Z',
      mouthSmile:'M-16-2H-8V2H8V-2H16V6H12V10H-12V6H-16Z',
      mouthFrown:'M-12 6H-8V2H-4V-2H8V2H12V6H16V10H8V6H-8V10H-12Z',
      mouthOpen:'M-16-2H16V6H12V10H8V14H-8V10H-12V6H-16Z',
      mouthRound:'M-8 2H-4V-2H4V2H8V10H4V14H-4V10H-8Z',
      mouthTongue:'M-12-2H12V6H8V14H-8V6H-12Z',
    };
    const fleck = state==='mouthTongue' ? rect(-4,6,8,8,0,'#d89696')
      : state==='mouthOpen'||state==='mouthSmile' ? rect(-8,2,16,4,0,'#f2e2cc') : '';
    return atMouth(path(grid[state],s.ink)+fleck);
  }
  const corners = s.style==='portrait'?10:13;
  let drawing;
  if (state==='mouthClosed') {
    drawing=path(`M${-corners}-.7Q0 3 ${corners}-1.4`,noFill,s.ink,1.5)
      + (s.style==='anime' ? path('M-4 4Q0 5.2 4 4.1',noFill,s.shade,.92) : '');
  } else if (state==='mouthFrown') {
    drawing=path(`M${-corners} 3.3Q0-3.5 ${corners} 3.5`,noFill,s.ink,1.67)
      + path('M-5 4.1Q0 2.3 4.7 4.7',noFill,s.shade,.96);
  } else if (state==='mouthRound') {
    drawing=oval(0,2,s.style==='portrait'?5.8:7.5,7.1,s.ink)
      + path('M-4 5.3Q0 2.1 4.2 5.3Q.3 9-4 5.3Z','#ca7780');
  } else {
    const height = state==='mouthSmile'?7:11;
    drawing=path(`M${-corners}-2Q0 1.6 ${corners}-2Q8 ${height} 0 ${height}Q-8 ${height} ${-corners}-2Z`,s.ink)
      + path(`M${-corners+2}-1.3Q0 2.2 ${corners-2}-1.1Q7 3.4 0 3.2Q-6 3.9 ${-corners+2}-1.3Z`,'#fff0db');
    if (state==='mouthTongue') drawing+=path('M-5 7Q0 3 5.5 7L5.2 12.4Q.2 18-5.1 12.2Z','#e98f92',s.ink,.75)
      + path('M0 7.5V11.5',noFill,'#bd6b78',.69);
    else if (state==='mouthOpen') drawing+=path('M-5.7 8.1Q.15 5.18 5.8 8.1Q.3 11.65-5.7 8.1Z','#d18b84');
  }
  return atMouth(drawing);
}

function characterHand(s,mirrored) {
  let art;
  if (s.style==='pixel') {
    art=path('M94 192V164H82V142H75V120H84V111H98V127H106V100H102V73H116V68H124V96H128V57H145V65H149V95H157V73H173V88H176V116H184V101H199V109H207V130H200V162H191V190H182V220H102V209H94Z','#897eaa',s.ink,4.6)
      + path('M109 139V100H121V135H126V83H140V132H149V99H166V136H180V120H192V151H184V168H169V188H117V174H105V149Z','#afa3c0')
      + path('M115 151H127V143H147V150H164V164H153V174H125V169H115Z','#49496e')
      + path('M108 190H127V194H169V189H182V220H104V209H108Z','#5c6292',s.ink,2.5)
      + rect(125,201,19,9,1,'#e2b78d');
  } else if (s.style==='robot') {
    art=path('M89 138L93 102Q95 91 104 94L114 112L112 73Q113 59 127 60Q139 62 140 74L142 105L154 81Q164 74 175 80L177 117L187 103Q197 95 202 105L198 140L191 178L174 218L116 219L99 196Z','url(#ceramic)',s.ink,4.7)
      + path('M100 111L109 118L112 143L105 157L98 142ZM117 75L132 74L135 120L121 130ZM155 96L169 91L168 130L155 137ZM183 117L195 111L193 141L180 154Z','url(#coat)',s.ink,2)
      + path('M113 152L130 132L154 135L175 162L173 185L145 206L117 193Z','url(#visor)',s.ink,2)
      + oval(145,172,13,13,'url(#lamp)',s.ink,1.5);
  } else if (s.style==='mascot') {
    art=path('M93 200Q74 164 76 141Q59 118 70 104Q80 96 92 117L90 81Q92 66 106 73L115 98Q114 59 128 58Q146 61 147 102L156 77Q169 69 177 82L175 117Q191 95 201 111Q213 127 193 145Q188 184 173 212L114 220Z','url(#skin)',s.ink,5.1)
      + path('M94 193L114 218L171 216L181 196L163 201L136 196L113 202Z',s.coat,s.ink,2.25)
      + oval(122,158,17,24,'#e3a07e',s.ink,1.8)+oval(99,127,8,13,'#b86a51')
      + oval(116,114,7.5,13,'#b86a51')+oval(145,112,8,13,'#b86a51')+oval(174,128,8.5,12.5,'#b86a51');
  } else {
    art=path('M95 188Q85 171 77 151L70 130Q70 119 80 120L98 145L92 100Q89 84 101 82Q112 83 116 103L125 130L122 70Q123 57 134 56Q146 57 146 76L150 129L159 91Q165 75 175 82Q183 86 178 104L174 140L188 115Q196 108 203 117Q207 129 195 149Q191 187 174 219L112 221Z','url(#skin)',s.ink,3.6)
      + path('M100 149Q117 143 132 157Q139 167 131 179M133 156Q154 145 169 149M119 184Q138 194 162 185M108 133L112 129M153 136L160 132',noFill,s.shade,2.4)
      + path('M109 200Q143 211 180 198L173 224L113 227Z','url(#coat)',s.ink,2.85)
      + path('M114 207Q145 218 175 206',noFill,s.accent,2.4);
  }
  return mirrored?group(art,'transform="translate(256 0) scale(-1 1)"'):art;
}

function rheaCat(s) {
  return path('M53 182L43 155L47 133L61 138L69 149L83 147L94 129L104 135L108 153L122 166Q145 148 170 159L186 174Q209 177 216 154Q221 144 228 153Q226 183 207 190L178 192L169 200H76Z','#7b8ba7',s.ink,3.65)
    + path('M50 140L61 148L56 154ZM92 138L98 137L101 152L91 149Z','#bd8d9c')
    + path('M61 175Q76 169 89 177L97 192L74 194Z','#dcd2cf')
    + oval(62,166,4.2,5.1,'#e1c38e',s.ink,1)+oval(87,166,4.2,5.2,'#e1c38e',s.ink,1)
    + oval(63,166,1.35,3.2,s.ink)+oval(87,166,1.35,3.2,s.ink)
    + path('M73 177L77 174L82 177L78 181ZM67 183Q73 186 78 181Q83 186 88 182',s.ink,s.ink,.85)
    + path('M53 178L42 177M56 183L45 186M94 179L106 177M96 185L109 185',noFill,s.ink,1.08)
    + path('M73 192Q85 199 98 190L101 195Q86 207 70 197Z',s.accent,s.ink,1.05)
    + path('M111 193Q119 183 135 186L141 200H112ZM148 191Q158 183 174 187L169 200H150Z','#c4bfca',s.ink,1.65);
}

function bramBeagle(s) {
  return path('M48 179Q41 166 51 151Q67 135 96 143L113 158Q131 150 157 157Q174 161 185 171Q198 169 200 152Q201 143 208 146Q216 151 211 165Q205 181 183 188L175 201H65Z','#c8996c',s.ink,3.65)
    + path('M55 159Q36 149 40 172Q43 185 59 183L63 170ZM98 148Q112 150 113 169Q110 184 98 180L91 164Z','#674845',s.ink,1.9)
    + path('M70 160Q80 153 87 166L91 173Q98 180 92 191L81 195L65 190Q56 184 63 174Z','#edd2b1')
    + oval(65,166,3.7,4.45,'#493538')+oval(90,165,3.7,4.45,'#493538')
    + oval(76,177,6,4.1,s.ink)+path('M66 185Q70 189 76 183Q81 189 89 183',noFill,s.ink,1.24)
    + path('M117 158Q144 155 157 162L159 177L144 188L121 184L109 173Z','#634b4a')
    + path('M111 190Q127 183 135 189L141 201H112ZM152 190Q166 184 176 190L173 201H152Z','#efd4b9',s.ink,1.27);
}

function sorrelMouse(s) {
  return path('M50 187Q31 183 49 164Q59 156 67 154Q64 136 84 136Q97 135 99 150Q118 150 126 165Q146 154 169 167Q181 175 183 184Q199 196 215 186L223 176L232 181Q231 200 211 204Q196 203 179 198L79 198Z','#a58c7b',s.ink,3)
    + oval(81,148,11,10,'#b49885',s.ink,1.4)+oval(81,149,6,6,'#e8a78e')
    + oval(65,170,3.6,4.2,s.ink)+path('M51 181L44 180L47 185L56 185Z','#dca097',s.ink,.8)
    + path('M53 177L40 171M56 182L38 183M57 187L44 192',noFill,s.ink,1.08)
    + path('M65 188Q73 179 87 185L99 197L76 199Z','#e5bda1')
    + path('M91 181L99 185L103 198H98L93 191Z',s.accent,s.ink,1.02)
    + path('M142 190Q153 183 164 190L169 198H142ZM115 193Q125 188 134 192L136 198H115Z','#c6a185',s.ink,1.2);
}

function noriOrb(s) {
  return path('M51 163Q54 140 80 133Q105 119 135 130Q160 128 179 145Q201 141 206 153Q213 168 192 179L174 183Q156 203 130 202Q97 205 76 190Q45 184 51 163Z','url(#ceramic)',s.ink,3.35)
    + oval(128,169,45,24,'url(#visor)',s.ink,2.8)
    + path('M86 156Q116 144 155 151M95 187Q129 200 155 186',noFill,'#6facb2',1.59)
    + rect(106,163,13,9,3,'url(#lamp)')+rect(139,163,13,9,3,'url(#lamp)')
    + path('M122 176Q128 180 135 176',noFill,'#9be9d6',1.59)
    + path('M55 169L68 160L77 165L71 177ZM178 165L189 154L199 155L193 167Z','url(#coat)',s.ink,1)
    + path('M122 195L128 197L134 195L133 205L128 210L123 205Z','url(#lamp)',s.ink,1.05);
}

const portraits = {
  RHEA:[rheaBody,rheaHead,rheaCat,['#9d709f','#624862','#342b4b']],
  BRAM:[bramBody,bramHead,bramBeagle,['#d1c6b4','#8c827c','#574d50']],
  SORREL:[sorrelBody,sorrelHead,sorrelMouse,['#faaa6b','#d87946','#934532']],
  NORI:[noriBody,noriHead,noriOrb,['#b9e6d8','#74b9b3','#326777']],
  ...expandedPortraits({path,oval,rect,group,noFill}),
};

export function originalCharacterRigs() {
  return Object.entries(portraits).map(([id, [base, head, pet, hair]]) => {
    const s=profiles[id];
    const accessories=animeAccessoryRig(id);
    const materials = [
      glow('skin',s.light,s.skin,s.shade),
      tint('hair',...hair),
      tint('coat',id==='RHEA'?'#df9b8e':id==='BRAM'?'#7c888b':'#7fa99a',s.coat,s.ink),
      tint('iris',s.ink,s.iris,s.accent),
      tint('beard','#b0a9a0','#827576','#544e54'),
      glow('ceramic','#fff8e9','#b5d9cf','#618f98'),
      glow('visor','#466875','#253e4c','#203240'),
      glow('lamp','#e5ffef','#91ecd3','#4fb8ad'),
    ];
    if (id==='KAI') materials.push('<pattern id="kai-hatch" width="3.3" height="3.3" patternUnits="userSpaceOnUse" patternTransform="rotate(34)"><path d="M0 0V3.3" stroke="#584b5e" stroke-width=".58"/></pattern>');
    if (id==='YUNA') materials.push(
      tint('yuna-silk','#eee0d7','#c7aab5','#786080'),
      '<radialGradient id="yuna-rouge"><stop stop-color="#ce8190" stop-opacity=".49"/><stop offset="1" stop-color="#ce8190" stop-opacity="0"/></radialGradient>',
    );
    const layers = {
      base:base(s),head:head(s),eyesOpen:characterEyes(s,false),eyesClosed:characterEyes(s,true),
      brows:characterBrows(s),
      handLeft:accessories?.layers.handLeft ?? characterHand(s,false),
      handRight:accessories?.layers.handRight ?? characterHand(s,true),
      pet:accessories?.layers.pet ?? pet(s),
    };
    for (const pose of ['mouthClosed','mouthOpen','mouthSmile','mouthRound','mouthTongue','mouthFrown']) {
      layers[pose]=characterMouth(s,pose);
    }
    return {id,layers,defs:materials.join('')+(accessories?.defs ?? ''),pixel:s.style==='pixel'};
  });
}

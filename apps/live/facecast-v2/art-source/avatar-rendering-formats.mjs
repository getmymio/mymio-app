// Illustration profiles for pixel art, 3D, and the painted rigs? companion pieces. The neck pivot and layer canvas
// match the other bundled rigs, but each portrait has its own drawing method.

const eyeLayers = draw => ({
  eyesOpen: (style, paint, tools) => pair(style, paint, tools, draw, false),
  eyesClosed: (style, paint, tools) => pair(style, paint, tools, draw, true),
});

function pair(style, paint, tools, draw, closed) {
  const [y, inset] = style.eye;
  const art = draw(style, paint, tools, closed);
  return tools.group(art, `transform="translate(${128 - inset} ${y})"`)
    + tools.group(art, `transform="translate(${128 + inset} ${y}) scale(-1 1)"`);
}

function toyEyes(style, _, {shape, oval, noFill}, closed) {
  const brow = shape('M-12-12Q-4-17 11-12L11-9Q-5-14-12-9Z', '#663e2b');
  const crease = shape('M-11 7Q-1 10 10 7', noFill, '#b57155', .76, 'opacity=".47"');
  if (closed) return brow + oval(0, 1, 12.6, 5.4, '#e9a47b')
    + shape('M-12-1Q-2 6 12-1', noFill, '#623d38', 1.85) + crease;
  const outline = 'M-12 1C-11-4-5-7 0-7C6-7 11-4 12 1C11 5 5 7 0 7C-6 7-11 5-12 1Z';
  return brow + shape(outline, '#fff6df', '#ac705b', 1.25)
    + shape('M-11 .5Q-5-6 1-6Q8-5.2 10.8-.4Q6.6-3.3 .4-3Q-5.6-3-10 .9Z', '#e7c6a8')
    + oval(0,-.17,5.16,5.48,'#b27b43','#795438',.7)
    + shape('M-4.2 1.5Q.5 5.5 4.2 1.5L3.3 3.88Q0 6.11-3.08 4Z','#d8a870')
    + oval(0,-.7,2.55,3.53,'#352a32')
    + oval(-1.42,-2.46,1.37,1.02,'#fff7e4') + oval(2.27,2.2,.65,.52,'#f9dea7')
    + shape('M-11-.5Q-3-8 8-4.6L11.4-.47',noFill,'#513237',1.06) + crease;
}

function toyHead(style, _, {shape, oval, group, noFill}) {
  const defs = `<defs>
    <radialGradient id="toy-skin" cx="36%" cy="32%" r="75%"><stop stop-color="#ffe5b4"/><stop offset=".54" stop-color="#edaa79"/><stop offset="1" stop-color="#a7634c"/></radialGradient>
    <radialGradient id="toy-nose" cx="33%" cy="23%" r="85%"><stop stop-color="#ffe6b3"/><stop offset=".67" stop-color="#e4a472"/><stop offset="1" stop-color="#ac6d55"/></radialGradient>
    <radialGradient id="toy-rouge"><stop stop-color="#e27b6a" stop-opacity=".72"/><stop offset="1" stop-color="#df886b" stop-opacity="0"/></radialGradient>
    <radialGradient id="toy-bounce"><stop stop-color="#ffe1b8" stop-opacity=".49"/><stop offset="1" stop-color="#f4bc9b" stop-opacity="0"/></radialGradient>
    <linearGradient id="toy-quiff" x1="12%" x2="88%" y1="0%" y2="100%"><stop stop-color="#e9be78"/><stop offset=".42" stop-color="#b47b45"/><stop offset="1" stop-color="#693c2c"/></linearGradient>
  </defs>`;
  const ears = oval(69, 113, 13.8, 19.3, 'url(#toy-skin)', '#b77b5d', .88)
    + oval(187, 114, 13.8, 19.3, 'url(#toy-skin)', '#ad7056', .88)
    + oval(67, 116, 5.6, 10.1, '#dc976d') + oval(189, 116, 5.6, 10.1, '#cc8866');
  const skin = shape(style.face, 'url(#toy-skin)', '#be835e', 1.1)
    + group(oval(89, 128, 22, 13, 'url(#toy-rouge)') + oval(169, 130, 23, 15, 'url(#toy-rouge)')
      + oval(156, 151, 28, 14, 'url(#toy-bounce)') + oval(98, 89, 27, 19, 'url(#toy-bounce)')
      + shape('M73 90C80 65 98 54 128 52Q107 57 93 69Q82 82 75 111Z', '#fff1c4', noFill, 1, 'opacity=".42"')
      + shape('M146 161Q176 156 188 132L183 142Q174 160 149 167Z', '#fbc6a8', noFill, 1, 'opacity=".62"')
      + oval(128, 122, 8.4, 6.9, 'url(#toy-nose)')
      + oval(126.4, 120.3, 2.4, 1.25, '#ffe3ba')
      + shape('M122 125Q128 130 135 125', noFill, '#a46250', .72), 'clip-path="url(#faceOutline)"');
  const hair = shape(style.hairCut, 'url(#toy-quiff)', '#8c5737', 1.15)
    + shape('M72 75C63 56 77 40 96 33Q108 27 118 31C94 35 81 51 87 65Z', '#e1a76a')
    + shape('M86 62C88 38 116 21 142 24C160 26 176 35 180 51C161 37 145 33 126 38C107 43 101 54 96 65Z', '#e6af72')
    + shape('M113 55C123 30 162 29 186 49C198 59 194 76 180 83C186 65 180 54 163 50Q130 44 116 65Z', 'url(#toy-quiff)')
    + shape('M132 53C149 46 172 48 178 61C184 71 174 77 165 74Q169 70 165 67Q152 60 135 62Z', '#c58c50')
    + shape('M91 58Q100 36 136 32M123 48Q146 32 173 46M159 55Q175 56 179 68', noFill, '#f5ce94', 1.7, 'opacity=".73"');
  return defs + ears + skin + hair;
}

function toyHoodie(style, _, {shape, group, oval, noFill}) {
  const defs = `<defs>
    <radialGradient id="toy-fleece" cx="35%" cy="15%" r="78%"><stop stop-color="#a8bdab"/><stop offset=".44" stop-color="#5f978e"/><stop offset="1" stop-color="#2e5b68"/></radialGradient>
    <linearGradient id="toy-collar" x2=".8" y2="1"><stop stop-color="#496e70"/><stop offset="1" stop-color="#2e4c55"/></linearGradient>
    <linearGradient id="toy-metal" x1="0" x2=".94" y1="0" y2="1"><stop stop-color="#ffefc0"/><stop offset=".4" stop-color="#cd9a58"/><stop offset=".61" stop-color="#a87f49"/><stop offset="1" stop-color="#f9d999"/></linearGradient>
    <pattern id="toy-knit" width="2.5" height="2.4" patternUnits="userSpaceOnUse">
      <path d="M-.8 1.6L.2 1L1.2 1.6L2.1 1L3.1 1.6" fill="none" stroke="#90b7a5" stroke-width=".34"/>
    </pattern>
  </defs>`;
  return defs + shape('M107 155H149L153 180L145 188H109L103 178Z', '#cf8b66', '#ac725b', 1)
    + shape('M108 161Q128 171 150 158L150 166Q130 180 107 169Z', '#ae6c54')
    + shape(style.clothes, 'url(#toy-fleece)', '#4a7180', 1.25)
    + group(shape('M36 226C42 204 65 196 84 194Q66 207 66 231H36ZM224 230C216 214 205 201 183 195Q201 210 194 232Z', '#31646d', noFill, 1, 'opacity=".68"')
      + shape('M83 186Q88 169 111 174L128 182L146 173Q166 170 173 187Q167 200 146 203L128 200L109 201Q90 200 83 186Z', 'url(#toy-collar)')
      + shape('M87 186Q90 178 107 178L128 187L148 177Q162 174 170 185M93 190Q110 200 128 195Q142 200 161 192', noFill, '#b7c7a9', 1.4)
      + shape('M112 194Q113 209 111 220M145 194L149 216', noFill, '#f5d699', 2.7)
      + oval(112,193,3.25,2.7,'url(#toy-metal)','#42706c',.69) + oval(145,193,3.25,2.7,'url(#toy-metal)','#42706c',.69)
      + oval(112,193,1.28,1.08,'#416b66') + oval(145,193,1.28,1.08,'#416b66')
      + shape('M40 213Q61 199 87 193L99 203L101 230H33ZM168 201L177 193Q199 199 219 213L225 230H157Z','url(#toy-knit)',noFill,1,'opacity=".46"')
      + shape('M101 231Q107 216 126 216H137Q152 218 159 231Z', '#729e90')
      + shape('M101 231Q107 217 124 217H136Q151 218 159 231', noFill, '#a3b9a2', .96), 'clip-path="url(#coatOutline)"');
}

function pixelEyes(style, _, {shape, rect}, closed) {
  const brow = rect(-12,-12,20,4,'#352643') + rect(-12,-8,4,4,'#5c4863');
  if (closed) {
    return brow + shape('M-12 0H-8V4H8V0H12V4H8V8H-8V4H-12Z',style.ink);
  }
  return brow + shape('M-12-4H-8V-8H8V-4H12V8H8V12H-8V8H-12Z',style.ink)
    + rect(-8,-4,16,12,'#ffedcc') + rect(-4,-4,8,12,'#705858')
    + rect(0,0,4,8,'#3b2543') + rect(-4,-4,4,4,'#fff1d6');
}

function pixelHead(style, _, {shape, rect, group}) {
  const ink = style.ink;
  const art = shape('M62 102H77V114H84V129H75V135H65V126H60V106ZM194 102H180V114H172V129H181V135H192V126H197V106Z', ink)
    + rect(64, 108, 15, 18, '#e79d76') + rect(177, 108, 15, 18, '#d28a6f')
    + shape(style.face, '#f5bd83', ink, 4)
    + shape('M70 100H79V126H88V142H100V151H116V160H140V154H156V146H166V134H176V100H185V132H177V148H165V158H147V167H110V159H94V151H80V140H70Z', '#cd826d')
    + shape('M86 100H95V118H90V124H102V128H88V123H83V106H86ZM156 121H167V128H153V124H156Z', '#e59676')
    + shape('M126 114H133V119H137V124H128V127H122V123H126Z', '#c47b62')
    + rect(126, 118, 5, 4, '#ffe3a4')
    + shape(style.hairCut, '#554774', ink, 4)
    + shape('M64 76H72V67H80V56H92V48H108V43H134V47H150V53H160V58H139V54H119V59H103V66H89V75H78V82H64Z', '#777393')
    + shape('M79 66H91V57H109V52H124V56H114V61H103V66H91V71H79ZM126 47H141V52H126Z', '#b9abc0')
    + shape('M161 56H175V64H183V75H190V104H183V91H176V81H170V74H161ZM70 84H83V91H78V101H69Z', '#43365d')
    + shape('M173 62H182V67H176V72H167V67H173Z', '#edc57d');
  return group(art,'transform="translate(128 0) scale(1.10 1) translate(-128 0)"');
}

function pixelCrew(style, _, {shape, rect}) {
  return shape('M108 156H148V177L141 188H115L106 178Z', '#d5906d', style.ink, 4)
    + shape(style.clothes, '#645785', style.ink, 4)
    + shape('M35 226V211H46V201H64V194H82V189H95V205H89V217H80V231H38ZM219 226V211H208V201H192V194H176V189H161V205H169V217H178V231H216Z', '#3c405f')
    + shape('M80 192H94V187H104V192H114V201H142V192H152V187H162V192H176V201H163V208H150V214H106V208H93V201H80Z', '#8aa09b')
    + shape('M94 190H103V196H109V218H102V229H92V215H97V197H94ZM152 190H161V196H165V214H171V227H160V218H155V197H152Z', '#d6aa72')
    + rect(104, 218, 6, 8, '#66526b') + rect(155, 218, 6, 8, '#66526b')
    + shape('M127 207H133V213H139V219H133V225H127V219H121V213H127Z', '#f2cd7f')
    + rect(128, 214, 4, 4, '#fbedd4');
}

export const extraStyles = {
  MANGA_INK: {ink: '#211e25', cloth: '#3c3741', skin: '#e7dfd9'},
  SEMI_REALISTIC: {ink: '#4c3934', cloth: '#575341', skin: '#b37756'},
  STYLIZED_3D: {
    ink: '#664233', hair: '#a36943', hairShade: '#693c2c', hairLight: '#e6ad70', skin: '#edaa79', cloth: '#61978b', iris: '#aa7439', eye: [109, 33, 13, 8],
    face: 'M66 101C64 69 84 49 118 46C157 40 185 56 188 88C193 119 185 147 164 161C144 174 116 179 92 164C73 153 66 128 66 101Z',
    hairCut: 'M64 111C53 99 50 80 58 62C62 48 67 47 72 41C72 31 89 25 102 27C113 17 135 16 154 23C166 18 183 29 189 40C203 46 207 65 200 78C202 91 192 99 187 107L179 104L183 79Q177 71 164 69L145 67Q141 73 132 75Q129 70 129 64L110 72Q105 72 101 68L90 78L78 87L74 104Z',
    clothes: 'M26 231C30 212 47 197 63 193L90 185L103 173L128 182L153 173L166 184L201 194Q223 204 231 231Z',
    draw: {head: toyHead, base: toyHoodie, ...eyeLayers(toyEyes)},
  },
  CHIBI_PIXEL: {
    ink: '#352940', eye: [108, 32, 12, 7], hair: '#5d4a79', hairLight: '#a394b5', hairShade: '#46375f', cloth: '#66517e', iris: '#675251',
    face: 'M68 83H76V66H88V57H106V53H148V57H164V66H176V82H186V130H178V146H167V154H151V163H137V169H118V164H103V158H88V149H79V139H68Z',
    hairCut: 'M62 108V79H66V66H73V55H82V49H92V41H105V34H133V38H154V45H168V49H180V58H190V68H195V95H191V108H183V100H176V90H171V81H162V72H148V68H134V74H119V79H103V85H92V90H81V98H74V108Z',
    clothes: 'M31 231V213H39V205H50V198H65V193H83V188H98V180H109V185H145V180H158V188H174V193H192V198H205V206H217V214H225V231Z',
    draw: {head: pixelHead, base: pixelCrew, ...eyeLayers(pixelEyes)},
  },
};

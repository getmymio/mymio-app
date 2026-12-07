const color = {
  ink: '#2c1c2b', hairDark: '#1e554d', hair: '#21825f', hairLight: '#65c675',
  skin: '#ffc47f', skinDark: '#e7855c', skinLight: '#ffe4a8',
  coral: '#ef775e', tongue: '#ff8b86', cream: '#fff6d1',
  honey: '#ffbf46', orange: '#e68937', apron: '#ffe27a', moss: '#287d68',
};

const { ink, hairDark, hair, hairLight, skin, skinDark, skinLight, coral, tongue,
  cream, honey, orange, apron, moss } = color;

function path(d, fill, width = 0, stroke = ink) {
  const line = width ? ` stroke="${stroke}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"` : '';
  return `<path d="${d}" fill="${fill}"${line}/>`;
}

function oval(x, y, rx, ry, fill, width = 0) {
  const line = width ? ` stroke="${ink}" stroke-width="${width}"` : '';
  return `<ellipse cx="${x}" cy="${y}" rx="${rx}" ry="${ry}" fill="${fill}"${line}/>`;
}

function reflect(art) {
  return `<g transform="translate(256 0) scale(-1 1)">${art}</g>`;
}

function sweatshirt() {
  return path('M100 153H157V196Q142 207 127 206Q109 207 100 196Z', skinDark, 9)
    + path('M108 157H149L146 177L108 186Z', skin)
    + path('M31 233C35 206 58 192 91 186L105 183Q127 196 152 183L172 187C201 194 218 207 225 233Z', honey, 10)
    + path('M163 189L190 197Q211 207 219 228H163L152 209Z', orange)
    + path('M50 225L62 208L88 199L73 221Z', apron)
    + path('M82 189Q95 181 105 183Q114 191 127 193Q142 191 152 183Q166 185 174 191L158 209Q145 212 128 204Q108 214 96 206Z', apron, 6)
    + path('M109 197L107 219M145 197L150 219', 'none', 5)
    + path('M179 210H197L202 219L180 221Z', moss, 4)
    + path('M183 214L194 213', 'none', 3, cream);
}

function head() {
  return oval(48, 123, 20, 24, skinDark, 9)
    + oval(207, 123, 20, 24, skinDark, 9)
    + path('M52 126L43 123M204 125L213 121', 'none', 5)
    + path('M53 86C58 59 84 42 125 41C167 39 196 58 204 92L199 130Q199 156 178 170Q156 185 127 185Q97 184 76 171Q56 160 54 135Z', skin, 10)
    + path('M58 126L84 151L119 165L156 160L198 130Q196 155 175 169Q152 181 127 181Q99 180 77 166Q60 155 58 133Z', skinDark)
    + path('M63 112L79 85L109 80L92 96L77 113Z', skinLight)
    + oval(70, 134, 11, 6, coral)
    + oval(185, 133, 11, 6, coral)
    + path('M116 124Q121 115 130 116Q137 116 142 125Q140 133 129 133Q119 133 116 124Z', skinDark)
    + path('M120 123Q122 117 129 117Q135 117 138 122L134 126Z', skinLight)
    + path('M121 129Q129 134 138 129', 'none', 4)
    + path('M56 111C43 106 33 93 37 79Q25 62 37 47Q45 35 60 35Q65 19 88 16Q105 13 118 23Q137 10 157 17Q171 19 179 30Q201 27 213 43Q226 58 219 72Q226 93 201 111L199 86Q188 82 184 69Q169 84 151 81L139 67Q128 82 111 86Q100 84 91 75Q77 89 64 85Z', hair, 10)
    + path('M42 69L58 82L83 71L91 75Q100 84 111 86Q129 80 139 67L151 81Q169 83 184 69Q188 82 199 86L201 107Q218 91 216 78L206 62L189 60L178 48L159 56L141 48L113 65L95 58L69 67Z', hairDark)
    + path('M46 55L63 42L78 42L87 30L108 31L119 38L99 40L86 50L66 52L53 62Z', hairLight)
    + path('M134 32L146 25L161 31L172 44L158 40L143 42Z', hairLight)
    + path('M189 43L201 45L208 56L198 54Z', hairLight);
}

function eyes() {
  const left = path('M65 105Q67 88 84 88Q102 88 106 107Q106 124 87 126Q69 125 65 105Z', cream, 7)
    + oval(87, 108, 10, 13, ink)
    + oval(83, 103, 3.8, 4.2, cream);
  const blink = path('M68 109Q84 92 103 109', 'none', 8)
    + path('M70 120L89 118L98 120L88 123Z', skinDark);
  const brow = path('M69 83Q85 72 103 81', 'none', 8);
  return { eyesOpen: left + reflect(left), eyesClosed: blink + reflect(blink), brows: brow + reflect(brow) };
}

const mouth = {
  mouthClosed: path('M104 143Q128 157 152 142', 'none', 7),
  mouthOpen: path('M97 141Q126 132 159 140Q155 170 128 173Q101 170 97 141Z', ink, 5)
    + path('M108 142Q126 137 149 141L144 147H113Z', cream)
    + path('M108 159Q126 151 148 159Q140 168 128 169Q115 168 108 159Z', coral),
  mouthSmile: path('M91 135Q127 151 165 135Q157 166 128 170Q102 166 91 135Z', ink, 6)
    + path('M101 141Q128 149 155 141L149 150Q129 157 107 150Z', cream)
    + path('M112 160Q130 154 146 161Q137 167 127 167Z', coral),
  mouthFrown: path('M104 153Q128 136 152 152', 'none', 8)
    + path('M119 159Q129 155 137 159', 'none', 3, skinDark),
  mouthRound: oval(128, 151, 14, 18, ink, 4)
    + path('M118 157Q128 153 139 158Q134 165 128 165Q124 165 118 157Z', coral),
  mouthTongue: path('M95 137Q128 148 160 137Q155 161 128 165Q105 161 95 137Z', ink, 6)
    + path('M107 143Q127 148 149 142L145 149H111Z', cream)
    + path('M113 151Q129 155 143 150L143 165Q141 178 129 179Q115 178 113 165Z', tongue, 5)
    + path('M129 157V169', 'none', 4, coral),
};

function hand() {
  return path('M83 206Q87 196 76 179L57 150Q50 137 57 129Q65 123 76 134L89 148L79 90Q77 76 85 72Q94 68 100 80L113 128L112 62Q114 48 124 49Q135 50 136 64L139 126L146 71Q150 59 160 62Q171 65 169 79L163 135L177 109Q184 97 194 104Q203 110 197 123L178 170Q170 190 162 205Z', skin, 10)
    + path('M60 137L86 150L102 149L129 161L163 147L193 115L183 140L166 172L157 208L91 207Q88 191 74 169Z', skinDark)
    + path('M88 160Q107 149 131 163M128 172Q143 161 160 161', 'none', 6)
    + path('M86 193Q122 208 166 193L164 222H85Z', honey, 9)
    + path('M93 207Q125 214 157 208', 'none', 6, orange);
}

function cat() {
  return path('M42 168Q29 143 46 123L42 87Q43 78 51 84L76 108L99 107L123 84Q129 81 129 90L128 120Q145 128 150 145Q172 129 192 137Q207 144 207 155Q221 154 221 136Q222 124 231 129Q243 147 226 165L209 172Q204 194 174 195L78 195Q51 195 42 168Z', honey, 10)
    + path('M48 93L66 112L53 117Z', coral)
    + path('M121 94L106 111L120 115Z', coral)
    + path('M145 155L163 143Q183 140 197 152L185 155L162 170L168 188H116L112 177Z', orange)
    + oval(67, 141, 10, 13, cream, 5)
    + oval(106, 141, 10, 13, cream, 5)
    + oval(69, 142, 5, 7, ink)
    + oval(104, 142, 5, 7, ink)
    + path('M63 167Q71 153 86 157Q102 153 111 166Q105 180 87 180Q71 180 63 167Z', cream)
    + path('M80 160Q87 157 95 160L87 167Z', ink)
    + path('M74 169Q81 174 87 167Q92 174 101 168', 'none', 4)
    + path('M54 179Q88 190 116 175L114 186Q88 199 57 190Z', moss, 5)
    + oval(88, 189, 8, 7, apron, 4);
}

export function warmEmoteLayers() {
  return { base: sweatshirt(), head: head(), ...eyes(), ...mouth, handLeft: hand(), pet: cat() };
}

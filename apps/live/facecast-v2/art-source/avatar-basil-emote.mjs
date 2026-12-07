const colour = Object.freeze({
  ink: '#2a202b', spice: '#783832', copper: '#b95833', ginger: '#df7940', gold: '#f7aa62',
  skin: '#ffc78a', skinShade: '#e49369', skinLight: '#ffe0a1', rose: '#eb815f',
  clay: '#88474a', mouth: '#532b3a', tongue: '#ed8290', cream: '#fff4dc',
  pine: '#3c5050', sage: '#6b8870', mint: '#9ba883', honey: '#f6bf59', oat: '#ffdf8b',
  slate: '#6b647c', mist: '#a9a2ae', pearl: '#eee0cb', pink: '#ca8293',
});

function shape(path, fill, width = 0, stroke = colour.ink) {
  return `<path d="${path}" fill="${fill}" stroke="${width ? stroke : 'none'}" stroke-width="${width}" stroke-linejoin="round" stroke-linecap="round"/>`;
}

function oval(cx, cy, rx, ry, fill, width = 0) {
  return `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="${fill}" stroke="${width ? colour.ink : 'none'}" stroke-width="${width}"/>`;
}

function base() {
  return shape('M109 151H147L151 187L138 199H117L105 188Z', colour.skin)
    + shape('M109 155H148L150 181L139 189L125 174L110 172Z', colour.skinShade)
    + shape('M18 242Q27 217 53 199Q75 184 103 177L111 187L128 190L145 186L153 176Q183 185 206 201Q230 218 238 242Z', colour.sage, 9)
    + shape('M20 240Q29 218 49 204L80 203L68 223L65 241Z', colour.pine)
    + shape('M159 185Q222 206 235 239H198L192 220L174 212L155 203Z', colour.pine)
    + shape('M50 209L72 196L81 193L76 205L57 214Z', colour.mint)
    + shape('M102 178Q112 184 127 186Q143 185 153 175L155 189L141 202H116L101 190Z', colour.pine, 5)
    + shape('M109 185L120 191H135L148 182', 'none', 3.5, colour.mint)
    + shape('M75 192L91 184L105 219L90 229Z', colour.honey, 5)
    + shape('M164 183L180 192L166 230L151 221Z', colour.honey, 5)
    + shape('M86 215Q128 210 170 215L179 242H77Z', colour.oat, 6)
    + shape('M87 231L117 229L153 215L172 216L178 241H79Z', colour.honey)
    + shape('M112 223Q128 226 144 223L142 237H114Z', colour.copper, 3.5)
    + shape('M120 229Q127 223 136 229L131 230L126 234Z', colour.cream)
    + oval(95, 218, 4, 4, colour.cream, 2.5)
    + oval(161, 218, 4, 4, colour.cream, 2.5);
}

function head() {
  return shape('M65 87Q44 83 43 105Q43 125 61 136L76 119Z', colour.skin, 7)
    + shape('M191 87Q212 83 213 105Q213 125 195 136L180 119Z', colour.skin, 7)
    + shape('M48 109L57 105L67 115L58 125Q54 123 48 109Z', colour.rose)
    + shape('M208 109L199 105L189 115L198 125Q202 123 208 109Z', colour.rose)
    + shape('M58 88Q64 54 101 45Q130 38 155 46Q190 58 198 92L200 113Q200 140 180 154Q161 168 128 172Q97 170 77 155Q55 140 55 114Z', colour.skin, 8.5)
    + shape('M58 104L72 118L88 137L117 147L153 144L178 131L195 111Q196 138 176 151Q161 165 128 168Q98 166 80 152Q62 137 58 120Z', colour.skinShade)
    + shape('M76 91Q89 67 108 63L133 64L114 77L88 97Z', colour.skinLight)
    + shape('M106 156L120 151L145 154L151 161L126 165Z', colour.skin)
    + shape('M46 92Q38 86 39 74Q30 62 38 52Q35 39 48 32Q45 20 63 16Q72 12 87 19Q98 7 115 11Q125 10 133 17Q144 8 158 13Q170 13 175 23Q195 22 202 34Q218 44 215 58Q222 68 213 78Q215 89 199 100L188 85Q178 87 168 78Q159 86 149 84Q139 92 127 84Q114 98 104 90Q91 87 88 78Q77 92 70 85Q64 97 54 100Z', colour.copper, 8.5)
    + shape('M44 57Q44 43 55 40Q61 29 74 32Q91 41 99 25Q112 16 128 26Q140 17 153 23L160 32Q178 29 190 38L196 50L185 56L176 52L163 60L151 50L135 61L121 52L110 62L94 56L79 67L66 59L55 69Z', colour.ginger)
    + shape('M55 42Q65 33 78 37L88 44L72 43L58 49Z', colour.gold)
    + shape('M104 27Q116 23 128 31L130 38L114 33L104 39Z', colour.gold)
    + shape('M148 29L160 27L176 37L163 37L151 40Z', colour.gold)
    + shape('M49 72L66 77L83 69L89 78Q79 91 69 85L59 96L51 88Z', colour.spice)
    + shape('M93 76L111 83L129 70L140 79L128 85Q113 94 104 89Z', colour.spice)
    + shape('M147 72L166 67L179 74L197 68L210 68Q212 88 199 95L190 82L178 84L168 77Q159 83 148 82Z', colour.spice)
    + oval(77, 126, 11, 6, colour.rose)
    + oval(179, 126, 11, 6, colour.rose)
    + oval(74, 124, 1.9, 1.9, colour.clay)
    + oval(80, 125, 1.75, 1.75, colour.clay)
    + oval(77, 129, 1.5, 1.5, colour.clay)
    + oval(176, 125, 1.75, 1.75, colour.clay)
    + oval(182, 124, 1.9, 1.9, colour.clay)
    + oval(179, 129, 1.5, 1.5, colour.clay)
    + shape('M117 121Q121 114 129 114Q137 114 140 123Q140 128 130 130Q117 130 117 121Z', colour.skinShade, 3, colour.clay)
    + shape('M122 119Q126 116 132 117L134 119L123 121Z', colour.skinLight);
}

function eyePair(drawing) {
  return `<g transform="translate(92 104)">${drawing}</g><g transform="translate(164 104)">${drawing}</g>`;
}

function brows() {
  const brow = shape('M-15-13Q-7-21 6-20Q13-20 15-15L12-12Q1-17-13-10Z', colour.spice);
  return `<g transform="translate(92 104)">${brow}</g><g transform="translate(164 104) scale(-1 1)">${brow}</g>`;
}

function eyesOpen() {
  return eyePair(shape('M-16 0Q-13-13 0-14Q13-14 16 0Q13 13 0 14Q-13 13-16 0Z', colour.cream, 4.8)
    + shape('M-13-3Q-7-12 0-12Q8-12 13-5L10-2Q0-6-11-1Z', colour.oat)
    + oval(1, 1, 8.5, 10.5, colour.spice)
    + shape('M-6 2Q0 8 9 3Q6 11 1 12Q-4 11-6 2Z', colour.ginger)
    + oval(1, 0, 5.8, 7.6, colour.ink)
    + oval(-2, -4, 3.4, 3.1, colour.cream)
    + oval(6, 6, 1.6, 1.5, colour.oat));
}

function eyesClosed() {
  return eyePair(shape('M-15 0Q-7 8 0 8Q8 8 15 0', 'none', 5.4)
    + shape('M-14 1L-17-1M14 1L17-1', 'none', 2.8)
    + shape('M-8 12Q0 15 8 12', 'none', 2.3, colour.clay));
}

function hand() {
  // The palm faces the viewer and the thumb points to the viewer's right.
  return shape('M88 162Q74 153 71 139L66 99Q64 90 70 87Q78 83 83 92L88 108L85 73Q84 65 92 62Q101 60 105 69L112 96L112 60Q112 50 121 49Q132 49 133 58L137 93L142 67Q143 58 152 59Q161 60 162 70L162 113L172 101Q180 94 188 99Q196 106 190 116L175 133Q168 155 159 161L156 183H96Z', colour.skin, 8)
    + shape('M87 115L94 121L102 118L117 120L138 115L162 115L153 142L132 154L103 154L90 141Z', colour.skinLight)
    + shape('M84 124L105 143L136 145L163 133L169 137Q161 157 154 161L153 180H99L96 160L88 151Z', colour.skinShade)
    + shape('M101 132Q118 125 137 130M113 153L137 152L148 146', 'none', 4.0, colour.clay)
    + shape('M90 165L157 164L160 194H94Z', colour.sage, 7)
    + shape('M97 173H155L156 188H97Z', colour.pine)
    + shape('M103 173L146 172L145 177H102Z', colour.honey);
}

function possum() {
  return shape('M172 169Q193 189 219 177Q235 169 230 153Q227 144 217 149Q225 150 219 159Q213 166 199 162L176 153', 'none', 17)
    + shape('M172 169Q194 187 218 176Q233 169 229 153Q227 146 220 148', 'none', 9, colour.pink)
    + shape('M83 115Q105 96 147 103Q169 106 181 127Q192 147 185 172Q175 196 139 202Q102 202 81 185Q62 163 67 138Z', colour.slate, 9)
    + shape('M124 119Q161 116 177 138L181 159L172 181L144 194L104 188L102 175Z', colour.mist)
    + shape('M149 145L178 141L181 159L163 179L137 186Z', colour.slate)
    + shape('M94 175Q94 189 83 194Q67 195 66 183L77 172ZM128 181Q133 193 119 198Q103 202 99 191L108 178ZM168 170Q183 170 182 181Q176 192 164 188L155 180Z', colour.pink, 5)
    + oval(72, 111, 16, 18, colour.slate, 6)
    + oval(112, 107, 17, 18, colour.slate, 6)
    + oval(70, 113, 8, 10, colour.pink)
    + oval(114, 109, 9, 10, colour.pink)
    + shape('M77 116Q92 109 108 115Q126 121 132 143Q132 157 118 171L88 184L60 176Q47 173 47 165Q48 154 57 150L60 139L68 126Z', colour.pearl, 8)
    + shape('M57 160L72 154L93 157L119 145L128 149Q123 164 114 170L87 180L59 174L51 168Z', colour.mist)
    + shape('M69 139L83 130L91 133L81 147L71 149ZM105 131L114 135L119 146L110 145L99 138Z', colour.slate)
    + oval(79, 141, 5.6, 4.7, colour.ink)
    + oval(110, 140, 5.3, 4.7, colour.ink)
    + oval(78, 140, 1.5, 1.3, colour.cream)
    + oval(109, 139, 1.4, 1.3, colour.cream)
    + shape('M47 161Q54 155 63 159Q65 167 58 171Q49 170 47 161Z', colour.pink, 4)
    + shape('M65 168Q71 174 78 168', 'none', 3.8)
    + shape('M63 153L56 149M65 174L55 178M85 157L97 155', 'none', 2.8, colour.clay);
}

export function basilEmoteLayers() {
  return {
    base: base(),
    head: head(),
    eyesOpen: eyesOpen(),
    eyesClosed: eyesClosed(),
    brows: brows(),
    mouthClosed: shape('M113 137Q126 145 143 137', 'none', 5.4)
      + shape('M121 147Q128 149 135 147', 'none', 2.7, colour.clay),
    mouthOpen: shape('M110 135Q127 130 146 135L144 150Q141 164 128 164Q115 164 112 152Z', colour.mouth, 6)
      + shape('M115 137Q128 134 141 137L140 143Q128 146 116 143Z', colour.cream)
      + shape('M119 155Q128 149 138 154Q135 160 128 160Z', colour.tongue),
    mouthSmile: shape('M95 130Q125 147 162 130Q155 159 128 160Q105 159 95 130Z', colour.mouth, 6)
      + shape('M103 136Q128 148 153 136L148 145Q128 153 109 145Z', colour.cream)
      + shape('M117 153Q128 148 139 152Q131 157 123 156Z', colour.tongue),
    mouthFrown: shape('M104 151Q111 133 128 133Q143 133 152 151', 'none', 8)
      + shape('M121 154Q128 150 136 154', 'none', 3.5, colour.clay),
    mouthRound: shape('M117 139Q117 131 128 130Q139 130 140 140Q139 151 130 153Q118 153 117 139Z', colour.mouth, 5.5)
      + shape('M122 146Q129 141 135 145Q134 150 128 150Z', colour.tongue),
    mouthTongue: shape('M107 135Q124 142 148 135Q145 152 128 153Q111 152 107 135Z', colour.mouth, 5.5)
      + shape('M119 145Q127 140 137 144L136 155Q134 163 126 163Q121 161 121 155Z', colour.tongue, 3.5)
      + shape('M128 147L130 156', 'none', 2.4, colour.clay),
    handLeft: hand(),
    pet: possum(),
  };
}

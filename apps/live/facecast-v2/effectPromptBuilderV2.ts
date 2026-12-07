import { effectStyleRegistryV2, isEffectStyleId } from './effectStyleRegistryV2.js';
import type { StyleId } from './styleRegistryV2.js';

export const effectAssetGroupsV2 = {
  throws: 'Throws and catches',
  toys: 'Toy shots',
  seasonal: 'Christmas and After Dark',
  wearables: 'Accessories',
  wardrobe: 'Outfits and gesture props',
  care: 'Care and gestures',
  visual: 'Notes and reactions',
  pets: 'Pet companions',
} as const;

export type EffectAssetGroup = keyof typeof effectAssetGroupsV2;

const orientations = {
  PROJECTILE_FLYING: 'One airborne object in a dynamic front three-quarter view. Keep the silhouette readable from either side of the stage. Do not bake in speed lines, motion trails or impacts. Facecast animates motion separately.',
  IMPACT_DECAL: 'One front-facing impact with a readable central contact point and clean alpha edges. Keep it concentric and flat so it can attach to the existing target point.',
  PERSISTENT_PROP: 'One landed, intact prop in a slight three-quarter view. Show its supporting edge or wheels with no floor, shadow or environment. The runtime owns its landing and placement.',
  WEARABLE_ACCESSORY: 'One straight-on wearable at 0° yaw. Center it on the symmetry line and preserve transparent interior openings through which the avatar’s face and eyes remain visible. Remove the head and mannequin.',
  WARDROBE_OVERLAY: 'One straight-on chest-up garment with symmetrical shoulders and an open, transparent neck collar. Leave the avatar’s head, skin, hands and worn headgear out. Keep the outer silhouette close to the shoulders so it overlays the existing torso.',
  REACTION_PROP: 'One front-facing prop centered on the transparent plane. Keep the requested silhouette isolated and leave space for live text, gesture guides or particles where applicable.',
  PET: 'One full-body companion facing forward with its feet at the same height. Keep all paws, ears and tail in frame. Leave space around the silhouette for pointer or tracked-hand movement.',
} as const;

interface EffectAssetDefinition {
  label: string;
  category: keyof typeof orientations;
  group: EffectAssetGroup;
  description: string;
  avatarOnly?: boolean;
}

function asset(
  label: string,
  group: EffectAssetGroup,
  category: EffectAssetDefinition['category'],
  description: string,
): EffectAssetDefinition {
  return {
    label, group, category, description,
    avatarOnly: group === 'wearables' || group === 'wardrobe' || group === 'pets',
  };
}

export const effectAssetCatalogV2 = Object.freeze({
  tomato: asset('Tomato', 'throws', 'PROJECTILE_FLYING', 'A ripe red tomato with a prominent green calyx and rounded juicy silhouette. Keep the fruit intact for the flying state.'),
  tomato_splat: asset('Tomato splat', 'throws', 'IMPACT_DECAL', 'A flattened tomato splat with a dense red center, torn skin, two or three seeds and separate pulp droplets. No intact fruit.'),
  bottle: asset('Bottle', 'throws', 'PROJECTILE_FLYING', 'A sealed, empty-looking glass soda bottle angled diagonally, with a simple unlettered label and wide highlights. Keep it intact.'),
  chair: asset('Chair', 'throws', 'PROJECTILE_FLYING', 'A recognisable wooden side chair in a gentle tumble. Four legs and a slatted back make the shape clear at small scale.'),
  wheelchair: asset('Flying wheelchair', 'throws', 'PROJECTILE_FLYING', 'A whole unoccupied manual wheelchair seen from the front three-quarter angle, with two large push wheels, two casters, footrests and simple frame. Keep it intact.'),
  landed_wheelchair: asset('Landed wheelchair', 'throws', 'PERSISTENT_PROP', 'An intact unoccupied manual wheelchair, upright and parked on its four wheels. Match the separate flying wheelchair’s proportions and materials.'),
  banana: asset('Banana peel', 'throws', 'PROJECTILE_FLYING', 'An empty, folded yellow banana peel with three clear flaps. Make the compact silhouette readable while it spins.'),
  beachball: asset('Beach ball', 'throws', 'REACTION_PROP', 'A single round inflatable beach ball with bright separated panels and a small inflation plug. Leave room for a generated catch ring around it.'),
  splashgun: asset('Splash Gun', 'toys', 'PROJECTILE_FLYING', 'A compact clearly toy-like water blaster with a chunky water tank, bright colour blocks and an orange nozzle. Paint no spray.'),
  water_droplets: asset('Water droplets', 'care', 'IMPACT_DECAL', 'A clear blue cluster of water beads with varied small droplet sizes and specular edge highlights. Leave generous fully transparent space between droplets and around the center.'),
  foamdart: asset('Foam Dart', 'toys', 'PROJECTILE_FLYING', 'One soft foam dart with a harmless rounded orange rubber tip, simple blue foam tube and a clear diagonal angle.'),
  paintsplat: asset('Paint Splat', 'toys', 'PROJECTILE_FLYING', 'A compact cherry-pink paint blob with one thick central body and two or three close satellite marks. Keep the perimeter clearly readable.'),
  slimeball: asset('Slime Ball', 'toys', 'PROJECTILE_FLYING', 'One lime-green gummy slime sphere with a thick wobbling edge and small trapped bubbles. Keep its globular flying shape.'),
  paperplane: asset('Paper Plane', 'toys', 'PROJECTILE_FLYING', 'An empty folded paper aeroplane with a clear leading fold and two sharp wings. Leave the paper unmarked.'),
  sockball: asset('Sock Ball', 'toys', 'PROJECTILE_FLYING', 'A rolled fabric sock ball with a clearly visible stripe, rolled cuff and slight diagonal tumble.'),
  snowball: asset('Snowball', 'seasonal', 'PROJECTILE_FLYING', 'A single compact rounded snowball with a bright powder surface and a soft blue lower edge.'),
  'candy-cane': asset('Candy cane', 'seasonal', 'PROJECTILE_FLYING', 'A hooked peppermint candy cane with clean red and cream stripes shown diagonal for a spinning throw.'),
  eggnog: asset('Eggnog mug', 'seasonal', 'PROJECTILE_FLYING', 'A tipped festive mug filled with thick cream-coloured eggnog. Leave the handle and warm rim clearly visible. Keep droplets close to the rim.'),
  eggnog_splat: asset('Eggnog splash', 'seasonal', 'IMPACT_DECAL', 'A cluster of cream-coloured eggnog droplets and a soft central splash. Leave fully transparent space between the drops.'),
  'snowball-barrage': asset('Barrage snowball', 'seasonal', 'PROJECTILE_FLYING', 'One packed cartoon snowball with a distinct blue shadow and icy granular highlights. It will be drawn more than once to make an on-screen barrage.'),
  coal: asset('Lump of coal', 'seasonal', 'PROJECTILE_FLYING', 'A compact dark charcoal lump with an irregular silhouette and just enough edge light to read against gameplay. No smoke.'),
  soot_puff: asset('Soot puff', 'seasonal', 'IMPACT_DECAL', 'A small soot cloud with dusty dark puffs and charcoal specks. Keep it compact with fully transparent edges.'),
  gift: asset('Wrapped gift', 'seasonal', 'REACTION_PROP', 'An upright open festive present with a clearly separated lid, folded paper and a broad bow. Leave the opening visibly empty so live confetti can play from it.'),
  'belsnickel-verdict': asset('Verdict stamp', 'seasonal', 'REACTION_PROP', 'A theatrical rubber stamp with a broad wooden handle and a plain rectangular stamp base. The renderer will place the verdict text separately.'),
  glasses: asset('Glasses', 'wearables', 'WEARABLE_ACCESSORY', 'A symmetrical pair of unmistakable glasses with clean empty lens openings. Keep the bridge recognizable and the interior fully transparent.'),
  headphones: asset('Headphones', 'wearables', 'WEARABLE_ACCESSORY', 'Over-ear streaming headphones with soft earcups and curved headband. Leave the entire face and ear gaps transparent and omit any microphone arm.'),
  crown: asset('Crown', 'wearables', 'WEARABLE_ACCESSORY', 'A small royal gold crown with three prominent peaks and simple ruby accents. Flat bottom rests on the head, all material stays above it.'),
  partyhat: asset('Party hat', 'wearables', 'WEARABLE_ACCESSORY', 'A bright conical paper party hat with a single pompom and simple dots. Omit any visible face or head and keep the base opening clear.'),
  mustache: asset('Fake moustache', 'wearables', 'WEARABLE_ACCESSORY', 'One broad gently curled fake moustache with clear cheek tips. A transparent narrow gap under the center leaves the mouth visible.'),
  trucker: asset('Trucker outfit', 'wardrobe', 'WARDROBE_OVERLAY', 'A denim trucker vest layered over a simple work shirt, with bold seams, two pockets and an empty collar. Leave the separate horn cord and cap out.'),
  horn_cord: asset('Trucker horn cord', 'wardrobe', 'REACTION_PROP', 'A short vertical pull cord with a thick clearly visible hand grip, isolated for the downward sweep gesture.'),
  maid: asset('Maid outfit', 'wardrobe', 'WARDROBE_OVERLAY', 'A black housekeeping dress bodice with a white ruffled apron front and shoulder trim. Keep the neck cutout visible and leave out the separate cleaning prop.'),
  duster: asset('Maid duster', 'wardrobe', 'REACTION_PROP', 'A feather duster with a short visible handle and layered feather head, held horizontally by the runtime. No hand or cleaning streaks.'),
  rockstar: asset('Rockstar outfit', 'wardrobe', 'WARDROBE_OVERLAY', 'An 1980s glam rock jacket with broad lapels, textured sleeves and graphic trim. Leave the guitar, hair and hands out.'),
  guitar: asset('Rockstar guitar', 'wardrobe', 'REACTION_PROP', 'A single angular stage electric guitar with a clearly visible bridge, strings and neck. Tilt the neck slightly upward. Leave hands and strap out.'),
  business: asset('Business suit', 'wardrobe', 'WARDROBE_OVERLAY', 'A clean business suit jacket with a shirt front, narrow tie and sharply cut lapels. No face, name tag or visible neck.'),
  nerd: asset('Nerd outfit', 'wardrobe', 'WARDROBE_OVERLAY', 'A checked sweater vest, button-down shirt and pocket pen. Keep the neckline empty and leave the separate glasses and scan graphic out.'),
  nerd_scanner: asset('Nerd scan graphic', 'wardrobe', 'REACTION_PROP', 'A compact square scan mark made of four corners and an empty center. Keep it readable and omit letters, numbers and screens.'),
  dinosaur: asset('Dinosaur onesie', 'wardrobe', 'WARDROBE_OVERLAY', 'A plush green dinosaur onesie torso with belly panel, rounded shoulders and simple green texture. The head and hood are separate.'),
  water: asset('Drink water splash', 'care', 'IMPACT_DECAL', 'A single tight curved sheet of clear water spray, made of a smooth centerpiece and a few droplets. It should look light and readable over a camera feed.'),
  water_bottle: asset('Drink water bottle', 'care', 'REACTION_PROP', 'A clear short water bottle with an uncapped, visibly open nozzle and broad middle grip. Draw it in an upright orientation. The renderer rotates it when pouring.'),
  towel: asset('Towel', 'care', 'REACTION_PROP', 'A soft folded hand towel with a thick terry cloth fold and rounded edges. No hand or visible water.'),
  pettreat: asset('Pet treat', 'pets', 'REACTION_PROP', 'A small biscuit treat with two rounded lobes and soft baked texture, isolated for delivery to a companion.'),
  heart: asset('Heart', 'visual', 'REACTION_PROP', 'One symmetrical soft pink health heart with a clean edge and readable interior highlight. No numbers or decorative bursts.'),
  shield: asset('Shield', 'visual', 'REACTION_PROP', 'A translucent blue protection shield with a strong rim and a mostly transparent face so the target remains visible behind it.'),
  note: asset('Viewer Note frame', 'visual', 'REACTION_PROP', 'A horizontal rectangular parchment or card with quiet, light, completely blank center large enough for live viewer text. All exterior pixels transparent. No labels, handwriting or decoration over the writing area.'),
  applause: asset('Applause hands', 'visual', 'REACTION_PROP', 'A pair of open clapping palms in a readable mid-clap pose, with cropped wrists and no arms beyond them. No speed lines.'),
  boop: asset('Boop finger', 'visual', 'REACTION_PROP', 'An isolated hand with index finger extended horizontally and pointing left to touch a nose. Other fingers comfortably curled and wrist short.'),
  confetti: asset('Confetti', 'visual', 'REACTION_PROP', 'A tiny dispersed cluster of colourful square and curled party paper pieces. Keep the spaces between individual pieces fully transparent.'),
  bubble: asset('Bubble', 'visual', 'REACTION_PROP', 'One round translucent soap bubble with a fine pearly rim and a visible eye-shaped reflection. Most of the interior remains transparent.'),
  spotlight: asset('Spotlight', 'visual', 'REACTION_PROP', 'A cropped, soft translucent cone of warm stage light from a small neutral fixture. Fade the bottom and separate beam from full transparency. No silhouettes, scenery or stage floor.'),
  rainbow: asset('Rainbow', 'visual', 'REACTION_PROP', 'A simple arch of bright coloured rainbow bands with a clear transparent area below. No clouds, lettering or sky.'),
  fireworks: asset('Firework burst', 'visual', 'REACTION_PROP', 'One tight radial firework bloom with layered sparks and a clear bright center. Leave the outer edge and gaps completely transparent.'),
  pet_possum: asset('Possum', 'pets', 'PET', 'A friendly little possum with a pale tapered face, dark rounded ears, scruffy grey fur and an intact curling tail.'),
  pet_rat: asset('Rat', 'pets', 'PET', 'A friendly round-eared pet rat with visible whiskers, close little feet and a long pink tail.'),
  pet_cat: asset('Cat', 'pets', 'PET', 'A little domestic cat sitting upright, with broad readable ears, curved tail and curious face.'),
  pet_dog: asset('Dog', 'pets', 'PET', 'A small friendly floppy-eared dog in a compact sit with a visible tail and broad front paws.'),
  'pet_shelf-elf': asset('Shelf elf', 'pets', 'PET', 'A tiny original holiday shelf elf in a floppy red hat, pointed shoes and a compact seated pose. Keep its hands and feet visible.'),
  pet_reindeer: asset('Reindeer', 'pets', 'PET', 'A small friendly reindeer in a forward-facing rest pose with a complete branching antler silhouette.'),
  pet_snowman: asset('Snowman', 'pets', 'PET', 'A tiny two-ball snowman with twig arms, coal eyes, a small carrot nose and a folded scarf.'),
  'pet_coal-sprite': asset('Coal sprite', 'pets', 'PET', 'An original friendly charcoal pebble creature with wide eyes, small feet and three asymmetrical rocky facets. No smoke backdrop.'),
});

export type EffectAssetId = keyof typeof effectAssetCatalogV2;
export const effectAssetIdsV2 = Object.keys(effectAssetCatalogV2) as EffectAssetId[];

export function buildEffectPromptV2(style: StyleId, assetId: EffectAssetId, accent?: string): string {
  if (!isEffectStyleId(style) || !Object.hasOwn(effectAssetCatalogV2, assetId)) {
    throw new Error('Select a valid Facecast style and effect asset.');
  }
  const profile = effectStyleRegistryV2[style];
  const entry = effectAssetCatalogV2[assetId];
  const trim = typeof accent === 'string' && /^#[0-9a-f]{6}$/i.test(accent) ? accent.toLowerCase() : profile.accent;
  return `SYSTEM DIRECTIVE: MYMIO FACECAST V2 — STYLE-SYNCHRONIZED INTERACTION & PROP ASSET GENERATOR

Prepare one game-ready stream overlay sprite before packaging Mymio Facecast. Bundle the complete effect set for every style so Interactions can play locally as soon as the app opens.

[1. CANVAS, TRANSPARENCY & ANCHOR SPEC]
- Canvas: 1024x1024px (1:1 square), centered with 15% safety margin on all edges.
- Background: Pure transparent alpha channel (alpha = 0) outside the artwork. No scenery, studio floors, solid backdrop, mock checkerboard, watermarks or detached cast shadows.
- Asset Category & Orientation: ${entry.category}.
- ${orientations[entry.category]}

[2. ART STYLE SPECIFICATION: ${style}]
${profile.description}
- Visual Cohesion Rule: Use the same line weight, shading, highlight treatment and surface finish as the selected Facecast art style. Leave motion, contact effects and timing to the renderer.
- Readability Rule: Keep a high-contrast silhouette and crisp edges at 1280x720. Omit baked words or captions. The renderer supplies readable live text.

[3. SUBJECT & COLOUR BINDING]
- Asset ID: ${assetId}
- Item Description: ${entry.description}
- Accent Sync: Use ${trim} for modest rim light or trim where relevant. Retain the object’s recognisable colours and materials within the selected style.`;
}

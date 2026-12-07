import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';

const live=fileURLToPath(new URL('../',import.meta.url));
const source=resolve(live,'facecast-v2');
const destination=resolve(live,'public/facecast-v2');
const program=ts.createProgram([
  resolve(source,'avatarStylesV2.ts'),
  resolve(source,'expressionPreviewV2.ts'),
  resolve(source,'effectRuntimeV2.ts'),
  resolve(source,'snowStyleV2.ts'),
],{
  target:ts.ScriptTarget.ES2022,
  module:ts.ModuleKind.ES2022,
  moduleResolution:ts.ModuleResolutionKind.Bundler,
  lib:['lib.es2022.d.ts','lib.dom.d.ts','lib.dom.iterable.d.ts'],
  strict:true,
  noEmitOnError:true,
  skipLibCheck:true,
  rootDir:source,
  outDir:resolve(destination,'modules'),
});
const result=program.emit();
if(result.emitSkipped){
  const diagnostics=ts.getPreEmitDiagnostics(program);
  throw new Error(ts.formatDiagnosticsWithColorAndContext(diagnostics,{
    getCanonicalFileName:path=>path,getCurrentDirectory:()=>live,getNewLine:()=>'\n',
  }));
}

const shell=await readFile(resolve(live,'public/facecast/index.html'),'utf8');
const characters=JSON.parse(await readFile(resolve(source,'bundledCharacters.json'),'utf8'));
const appearanceStyles=JSON.parse(await readFile(resolve(source,'appearanceStyleOptionsV2.json'),'utf8'));
const replacements=[
  ['<html lang="en">','<html lang="en" data-facecast-version="2">'],
  ['<title>Mymio Facecast</title>','<title>Mymio Facecast V2</title>\n  <link rel="stylesheet" href="./studio.css">'],
  ['<h1>Facecast</h1>','<h1>Facecast V2</h1>'],
  ['/* V2 bundled character catalog */ []',JSON.stringify(characters).replaceAll('<','\\u003c')],
  ['/* V2 appearance style options */ {}',JSON.stringify(appearanceStyles).replaceAll('<','\\u003c')],
  ['<script src="./snow.js"></script>','<script src="../facecast/snow.js"></script>'],
  ['</body>','  <script type="module" src="./modules/effectRuntimeV2.js"></script>\n  <script type="module" src="./modules/avatarStylesV2.js"></script>\n  <script type="module" src="./modules/expressionPreviewV2.js"></script>\n</body>'],
];
let page=shell;
for(const [before,after] of replacements){
  if(!page.includes(before))throw new Error('Could not locate a Facecast shell insertion point.');
  page=page.replace(before,after);
}
await mkdir(destination,{recursive:true});
await writeFile(resolve(destination,'index.html'),page);

const snowfall=await readFile(resolve(live,'public/facecast/snow.html'),'utf8');
const styledSnow=snowfall
  .replace('./snow.js','../facecast/snow.js')
  .replace('density, wind);','density, wind, window.MymioFacecastSnowLook);')
  .replace("    size();","    window.addEventListener('facecast-snow-art', sync);\n    size();")
  .replace('</body>','  <script type="module" src="./modules/snowStyleV2.js"></script>\n</body>');
await writeFile(resolve(destination,'snow.html'),styledSnow);

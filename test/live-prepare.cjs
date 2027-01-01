// Connector exports have a text-size limit. Prepare the production layers and
// download their bytes with Figma's asset API, then use assemble-live-export.cjs.
const fs = require("node:fs");
const source = fs.readFileSync(require("node:path").join(__dirname,"..","code.js"),"utf8");
const library = source.slice(source.indexOf("const SUPPORTED_TYPES"),source.indexOf('figma.on("selectionchange"'));
process.stdout.write(`
await figma.setCurrentPageAsync(await figma.getNodeByIdAsync("0:1"));
const source = await figma.getNodeByIdAsync(TARGET_NODE_ID);
const originals = figma.currentPage.children.map(n=>n.id);
const ${"fonts"} = new Map();
if ("findAllWithCriteria" in source) source.findAllWithCriteria({types:["TEXT"]}).forEach(n=>n.getStyledTextSegments(["fontName"]).forEach(s=>fonts.set(JSON.stringify(s.fontName),s.fontName)));
const fontFailures=[];
await Promise.all(Array.from(fonts.values()).map(async f=>{try{await figma.loadFontAsync(f);}catch(e){fontFailures.push(f);}}));
${library}
const createdNodes=[];
let wrapper;
try {
  wrapper=createExportFrame(source.width,source.height,{r:0,g:0,b:0},source.name);
  if(source.type==="SLICE") {
    const bounds=source.absoluteBoundingBox;
    const sources=figma.currentPage.children.filter(n=>n!==wrapper && n.type!=="SLICE" && n.visible!==false && renderBoundsOrBoundingBox(n) && intersects(bounds,renderBoundsOrBoundingBox(n)));
    for(const n of sources) {
      if(n.type==="SECTION") await appendSectionVisual(n,wrapper,bounds,createdNodes);
      else {const transform=n.absoluteTransform;const clone=n.clone();createdNodes.push(clone);wrapper.appendChild(clone);clone.relativeTransform=transformWithinBounds(transform,bounds);}
    }
  }
  else if(source.type==="SECTION") await appendSectionVisual(source,wrapper,source.absoluteBoundingBox,createdNodes);
  else {const clone=source.clone();createdNodes.push(clone);wrapper.appendChild(clone);clone.relativeTransform=[[1,0,0],[0,1,0]];}
  const analysis=analyzeEffectLayers(wrapper);
  const regions=plannedEffectRegions(analysis);
  let candidates=filterWritableForegroundCandidates(foregroundCandidatesForRegions(analysis,regions));
  const overlay=await createForegroundOverlay(wrapper,candidates,createdNodes);
  if(!overlay)candidates=[];
  if(overlay) {overlay.visible=true;overlay.exportSettings=[{format:"PDF",contentsOnly:true,colorProfile:"DOCUMENT"}];}
  const reference=wrapper.clone();reference.name="_PDF QA Reference";reference.y+=wrapper.height+TEMP_OFFSET;createdNodes.push(reference);
  reference.exportSettings=[{format:"PNG",constraint:{type:"SCALE",value:1},contentsOnly:true,colorProfile:"DOCUMENT"}];
  const native=wrapper.clone();native.name="_PDF QA Native";native.y+=2*(wrapper.height+TEMP_OFFSET);createdNodes.push(native);
  neutralizeEffectHits(analyzeEffectLayers(native).hits);
  native.exportSettings=[{format:"PDF",contentsOnly:true,colorProfile:"DOCUMENT"}];
  setForegroundOpacity(candidates,0);
  const tiles=plannedSnapshotBatches(regions).map(({region,clips},index)=>{const slice=figma.createSlice();createdNodes.push(slice);slice.name="_PDF QA Snapshot "+index;
    slice.resize(region.width,region.height);slice.x=analysis.wrapperBounds.x+region.x;slice.y=analysis.wrapperBounds.y+region.y;
    slice.exportSettings=[{format:"PNG",constraint:{type:"SCALE",value:rasterScaleForRegion(region)},contentsOnly:false,colorProfile:"DOCUMENT"}];
    return {id:slice.id,region:{x:region.x,y:region.y,width:region.width,height:region.height},
      clips:clips.map(r=>({x:r.x,y:r.y,width:r.width,height:r.height})),scale:rasterScaleForRegion(region)};});
  const roots=figma.currentPage.children.filter(n=>originals.indexOf(n.id)===-1);
  const createdNodeIds=[];function collect(n){createdNodeIds.push(n.id);if("children" in n)n.children.forEach(collect);}roots.forEach(collect);
  return {sourceId:source.id,name:source.name,width:wrapper.width,height:wrapper.height,cleanupIds:roots.map(n=>n.id),
    referenceId:reference.id,nativeId:native.id,foregroundId:overlay?overlay.id:null,tiles,fontFailures,
    stats:{regions:analysis.hits.length,foreground:candidates.length,tiles:tiles.length,nodes:analysis.entries.length},
    createdNodeIds};
} catch(e) {
  for(const n of figma.currentPage.children.slice())if(originals.indexOf(n.id)===-1)n.remove();
  throw e;
}
`);

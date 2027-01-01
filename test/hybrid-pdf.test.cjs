const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {PDFDocument,PDFName,StandardFonts,rgb,decodePDFRawStream} = require("pdf-lib");
const upng=require("node:module").createRequire(require.resolve("pdf-lib"))("@pdf-lib/upng").default;
const {composeHybridPdf,subtractRegion,plannedSnapshotBatches}=require("./hybrid-test-api.cjs");

async function testPdfCompositing() {
  const source=await PDFDocument.create();
  const page=source.addPage([200,200]);
  page.drawRectangle({x:0,y:0,width:200,height:200,color:rgb(0.2,0.2,0.2)});
  const font=await source.embedFont(StandardFonts.Helvetica);
  page.drawText("Native vector",{x:8,y:178,font,size:12,color:rgb(1,1,1)});
  // This deliberately hostile native object must never bleed through the tile.
  page.drawRectangle({x:50,y:50,width:100,height:100,color:rgb(1,0,0),opacity:0.5});
  const foreground=await PDFDocument.create();
  const front=foreground.addPage([200,200]);
  const frontFont=await foreground.embedFont(StandardFonts.Helvetica);
  front.drawText("Vector on glass",{x:60,y:110,font:frontFont,size:10,color:rgb(1,1,1)});
  // A half-transparent shape crosses the patch edge. Only its inside portion
  // should be drawn, exactly once. Anything outside belongs to native content.
  front.drawRectangle({x:20,y:60,width:160,height:20,color:rgb(1,1,1),opacity:0.5});
  const rgba=new Uint8Array([0,80,160,255]);
  const png=new Uint8Array(upng.encode([rgba.buffer],1,1,0));
  const snapshots=[{region:{x:50,y:50,width:100,height:100},pngBytes:png}];
  const bytes=await composeHybridPdf(await source.save(),{snapshots},await foreground.save(),{width:200,height:200});
  const pdf=await PDFDocument.load(bytes);
  const resources=pdf.getPages()[0].node.Resources();
  assert.ok(resources.lookup(PDFName.of("Font")).keys().length>0,"native fonts survive");
  let images=0,forms=0;
  for(const [,object] of pdf.context.enumerateIndirectObjects()) {
    if(!object.dict)continue;
    if(String(object.dict.get(PDFName.of("Subtype")))==="/Image") {
      images++; assert.equal(object.dict.has(PDFName.of("SMask")),false,"tiles must be opaque in FINAL PDF");
    }
    if(String(object.dict.get(PDFName.of("Subtype")))==="/Form")forms++;
  }
  assert.equal(images,1);assert.equal(forms,1);
  const contents=pdf.getPages()[0].node.Contents();
  const streams=[];
  for(let i=0;i<contents.size();i++) streams.push(Buffer.from(decodePDFRawStream(pdf.context.lookup(contents.get(i))).decode()).toString());
  const operators=streams.join("\n");
  assert.ok((operators.match(/\bW\b/g)||[]).length>=3,"native, raster and vector passes are clipped");
  assert.equal(operators.includes("W*"),false,"overlapping patches require nonzero union clipping");
  const directory=path.join(__dirname,"..","tmp","pdfs");fs.mkdirSync(directory,{recursive:true});
  fs.writeFileSync(path.join(directory,"hybrid-regression.pdf"),bytes);
}

function testRectangleDifference() {
  const cuts=[{x:20,y:20,width:40,height:40},{x:40,y:40,width:40,height:40}];
  let parts=[{x:0,y:0,width:100,height:100}];
  for(const cut of cuts)parts=parts.flatMap(p=>subtractRegion(p,cut));
  assert.equal(parts.reduce((area,p)=>area+p.width*p.height,0),7200);
  assert.equal(subtractRegion({x:0,y:0,width:100,height:100},{x:0,y:0,width:100,height:100}).length,0);
}

async function testBatchedClipsAndImageReuse() {
  const source = await PDFDocument.create();
  const page = source.addPage([200,100]);
  page.drawText("Gap stays vector", { x:60, y:45, size:10 });
  const png=new Uint8Array(upng.encode([new Uint8Array([0,80,160,255]).buffer],1,1,0));
  const left={x:10,y:10,width:30,height:30};
  const right={x:150,y:10,width:30,height:30};
  const progress=[];
  const bytes=await composeHybridPdf(await source.save(),{snapshots:[
    {region:{x:10,y:10,width:170,height:30},clips:[left,right],pngBytes:png},
    {region:{x:10,y:60,width:30,height:30},pngBytes:png.slice()}
  ]},null,{width:200,height:100},p=>progress.push(p));
  const result=await PDFDocument.load(bytes);
  const images=result.context.enumerateIndirectObjects().filter(([,o])=>o.dict && String(o.dict.get(PDFName.of("Subtype")))==="/Image");
  assert.equal(images.length,1,"identical PNG bytes must reuse one PDF image");
  assert.equal(progress.filter(p=>p.stage==="pdf-images").at(-1).uniqueImages,1);
  const contents=result.getPages()[0].node.Contents();
  const operators=Array.from({length:contents.size()},(_,i)=>Buffer.from(decodePDFRawStream(result.context.lookup(contents.get(i))).decode()).toString()).join("\n");
  assert.ok(operators.includes("10 60 30 30 re\n150 60 30 30 re\nW"),"shared capture is clipped to the ORIGINAL two patches");
}

function testSmallCapturePlanning() {
  const regions=[0,100].map(x=>({x,y:0,width:20,height:20,rasterScale:2}));
  const batches=plannedSnapshotBatches(regions);
  assert.equal(batches.length,1);
  assert.equal(batches[0].clips.length,2);
  assert.deepEqual(batches[0].clips,regions);
  assert.equal(plannedSnapshotBatches([regions[0],{...regions[1],x:100.1}]).length,2,"different pixel grids must not merge");
  assert.equal(plannedSnapshotBatches([regions[0],{...regions[1],rasterScale:1}]).length,2,"different resolutions must not merge");
  assert.equal(plannedSnapshotBatches([regions[0],{...regions[1],x:5000}]).length,2,"large gaps must not merge");
}
testRectangleDifference();
testSmallCapturePlanning();
testPdfCompositing().then(testBatchedClipsAndImageReuse).then(()=>console.log("Final PDF opacity, clipping, vector, batching and image reuse checks passed.")).catch(e=>{console.error(e);process.exitCode=1;});

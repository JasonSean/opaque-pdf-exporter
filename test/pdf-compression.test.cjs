const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {buildSync}=require("esbuild");
const pdfLib=require("pdf-lib");
const {PDFDocument,PDFName,PDFRawStream,PDFNumber,rgb}=pdfLib;
const bundle=buildSync({entryPoints:[path.join(__dirname,"../pdf-optimizer.js")],bundle:true,format:"cjs",platform:"node",external:["pdf-lib"],write:false});
const mod={exports:{}};new Function("require","module","exports",bundle.outputFiles[0].text)(require,mod,mod.exports);
const {optimizePdfBytes,vectorSignature,compressionMode,eligibleImage}=mod.exports;
const N=PDFName.of;
const upng=require("node:module").createRequire(require.resolve("pdf-lib"))("@pdf-lib/upng").default;

async function main(){
  const pdf=await PDFDocument.create();const page=pdf.addPage([840,500]);
  page.drawRectangle({x:0,y:0,width:840,height:500,color:rgb(1,1,1)});
  page.drawText("Vector text stays selectable at every level",{x:30,y:460,size:20});
  const width=2600,height=1400,rgba=new Uint8Array(width*height*4);
  let seed=7;
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;const noise=(seed>>>24)%25;
    const i=(y*width+x)*4;
    rgba[i]=Math.min(255,x/width*210+noise);rgba[i+1]=Math.min(255,y/height*205+noise);rgba[i+2]=125+noise;rgba[i+3]=255;
  }
  const png=new Uint8Array(upng.encode([rgba.buffer],width,height,0));
  const photo=await pdf.embedPng(png);page.drawImage(photo,{x:30,y:80,width:780,height:350});
  page.drawLine({start:{x:30,y:55},end:{x:810,y:55},thickness:1,color:rgb(.1,.4,.8)});
  // A separate soft-masked image exercises transparency preservation.
  const translucent=await pdf.embedPng(new Uint8Array(upng.encode([new Uint8Array([255,20,20,128]).buffer],1,1,0)));
  page.drawImage(translucent,{x:600,y:100,width:100,height:100});
  await pdf.flush();
  const stream=pdf.context.lookup(photo.ref);
  const duplicate=pdf.context.register(PDFRawStream.of(stream.dict.clone(pdf.context),stream.contents.slice()));
  page.node.Resources().lookup(N("XObject")).set(N("DuplicatePhoto"),duplicate);
  const different=stream.dict.clone(pdf.context);different.set(N("Decode"),pdf.context.obj([1,0,0,1,0,1]));
  const differentRef=pdf.context.register(PDFRawStream.of(different,stream.contents.slice()));
  page.node.Resources().lookup(N("XObject")).set(N("DifferentColorParameters"),differentRef);
  // Unreferenced junk must be removed, unlike masked/clipped resources.
  pdf.context.register(pdf.context.stream(new Uint8Array(50000).fill(71)));
  const baseline=await pdf.save({useObjectStreams:false});
  const events=[];
  const optimized=await optimizePdfBytes(baseline,"fidelity",p=>events.push(p));
  const original=await PDFDocument.load(baseline),result=await PDFDocument.load(optimized);
  assert.ok(optimized.length<baseline.length);
  assert.equal(vectorSignature(result),vectorSignature(original));
  const resources=result.getPages()[0].node.Resources().lookup(N("XObject"));
  const photos=resources.entries().filter(([key])=>String(key).startsWith("/Image"));
  assert.ok(photos.some(([,ref])=>ref===resources.get(N("DuplicatePhoto"))));
  assert.notEqual(resources.get(N("DuplicatePhoto")),resources.get(N("DifferentColorParameters")),"different color/decode parameters must not deduplicate");
  const afterImage=result.context.lookup(resources.get(N("DuplicatePhoto")));
  assert.equal(afterImage.dict.lookup(N("Width")).asNumber(),width);
  assert.deepEqual(afterImage.contents,stream.contents,"fidelity leaves encoded image bytes unchanged");
  assert.equal(eligibleImage(stream,new Set([photo.ref.toString()]),photo.ref),false,"mask resources must not be lossy");
  for(const key of ["SMask","Mask","DecodeParms"]){
    const dict=stream.dict.clone(pdf.context);dict.set(N(key),PDFNumber.of(1));
    assert.equal(eligibleImage(PDFRawStream.of(dict,stream.contents),new Set(),photo.ref),false);
  }
  const exotic=stream.dict.clone(pdf.context);exotic.set(N("ColorSpace"),N("DeviceCMYK"));
  assert.equal(eligibleImage(PDFRawStream.of(exotic,stream.contents),new Set(),photo.ref),false);
  assert.equal(compressionMode("invalid"),"fidelity");
  // Equal RGB bytes do not mean equal appearance when their masks differ;
  // distinct flattened backdrop pixels must likewise remain separate.
  const maskDoc=await PDFDocument.create(),maskPage=maskDoc.addPage([100,100]);
  maskPage.drawText("Mask safety",{x:5,y:50,size:10});
  const maskContext=maskDoc.context;
  const mask1=maskContext.register(maskContext.stream(new Uint8Array([128]),{Type:"XObject",Subtype:"Image",Width:1,Height:1,BitsPerComponent:8,ColorSpace:"DeviceGray"}));
  const mask2=maskContext.register(maskContext.stream(new Uint8Array([255]),{Type:"XObject",Subtype:"Image",Width:1,Height:1,BitsPerComponent:8,ColorSpace:"DeviceGray"}));
  const xobjects=maskContext.obj({});maskPage.node.Resources().set(N("XObject"),xobjects);
  for(const [label,mask,pixels] of [["A",mask1,[20,50,80]],["B",mask2,[20,50,80]],["C",mask2,[30,60,90]]]){
    const ref=maskContext.register(maskContext.stream(new Uint8Array(pixels),{Type:"XObject",Subtype:"Image",Width:1,Height:1,BitsPerComponent:8,ColorSpace:"DeviceRGB",SMask:mask}));
    xobjects.set(N(label),ref);
  }
  const maskOutput=await PDFDocument.load(await optimizePdfBytes(await maskDoc.save(),"fidelity"));
  const maskResources=maskOutput.getPages()[0].node.Resources().lookup(N("XObject"));
  assert.notEqual(maskResources.get(N("A")),maskResources.get(N("B")),"different masks cannot share a resource");
  assert.notEqual(maskResources.get(N("B")),maskResources.get(N("C")),"different background pixels cannot share a resource");
  await assert.rejects(()=>optimizePdfBytes(new Uint8Array([1,2,3]),"fidelity"),"invalid baseline must never be returned as a safe fallback");
  const second=await optimizePdfBytes(optimized,"fidelity");
  assert.ok(second.length<=optimized.length,"never return a larger candidate");
  assert.equal(events.at(-1).validationPassed,true);
  const directory=path.join(__dirname,"../tmp/pdfs");fs.mkdirSync(directory,{recursive:true});
  fs.writeFileSync(path.join(directory,"compression-baseline.pdf"),baseline);
  fs.writeFileSync(path.join(directory,"compression-fidelity.pdf"),optimized);
  console.log("Compression: lossless image bytes/resolution, text/vectors, masks, strict deduplication, cleanup and smaller-file guard passed.");
}
main().catch(error=>{console.error(error);process.exitCode=1;});

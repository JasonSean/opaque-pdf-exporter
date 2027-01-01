import { PDFDocument, PDFName, PDFNumber, PDFRef, PDFDict, PDFArray, PDFRawStream,
  PDFStream, decodePDFRawStream } from "pdf-lib";

export const COMPRESSION_PROFILES = {
  fidelity: { maxEdge: Infinity, maxPixels: Infinity, quality: 1 },
  balanced: { maxEdge: 2400, maxPixels: 4000000, quality: 0.88, maxError: 10, maxBadPixels: 0.02 },
  light: { maxEdge: 1600, maxPixels: 1800000, quality: 0.72, maxError: 18, maxBadPixels: 0.06 }
};
export function compressionMode(mode) {
  return Object.prototype.hasOwnProperty.call(COMPRESSION_PROFILES, mode) ? mode : "fidelity";
}
const name = PDFName.of;
const sameBytes = (a,b) => a.length === b.length && a.every((byte,i) => byte === b[i]);
function fingerprint(bytes) {
  let hash=2166136261;
  for(let i=0;i<bytes.length;i++)hash=Math.imul(hash ^ bytes[i],16777619);
  return bytes.length+":"+(hash>>>0);
}

// Follow actual references, including nested forms, masks, fonts and metadata.
// Do not infer visibility from page operators or remove clipped resources.
function reachableObjects(pdf) {
  const refs=new Set(), seen=new Set();
  const stack=Object.values(pdf.context.trailerInfo).filter(Boolean);
  while(stack.length) {
    const object=stack.pop();
    if(object instanceof PDFRef) {
      const key=object.toString();if(refs.has(key))continue;
      refs.add(key);stack.push(pdf.context.lookup(object));continue;
    }
    if(!object || seen.has(object))continue;
    seen.add(object);
    if(object instanceof PDFStream)stack.push(object.dict);
    else if(object instanceof PDFDict)for(const [,value] of object.entries())stack.push(value);
    else if(object instanceof PDFArray)for(let i=0;i<object.size();i++)stack.push(object.get(i));
  }
  return refs;
}
function prune(pdf) {
  const keep=reachableObjects(pdf);let count=0;
  for(const [ref] of pdf.context.enumerateIndirectObjects())if(!keep.has(ref.toString())) {
    pdf.context.delete(ref);count++;
  }
  return count;
}
function replaceReferences(pdf, replacements) {
  const stack=pdf.context.enumerateIndirectObjects().map(([,o])=>o), seen=new Set();
  const replacement=o=>o instanceof PDFRef ? replacements.get(o.toString()) || o : o;
  while(stack.length) {
    const o=stack.pop();if(!o || seen.has(o))continue;seen.add(o);
    if(o instanceof PDFStream)stack.push(o.dict);
    else if(o instanceof PDFDict)for(const [key,value] of o.entries()) {
      o.set(key,replacement(value));if(!(value instanceof PDFRef))stack.push(value);
    }
    else if(o instanceof PDFArray)for(let i=0;i<o.size();i++) {
      const value=o.get(i);o.set(i,replacement(value));if(!(value instanceof PDFRef))stack.push(value);
    }
  }
}
function deduplicate(pdf) {
  const buckets=new Map(), replacements=new Map();
  for(const [ref,o] of pdf.context.enumerateIndirectObjects()) {
    if(!(o instanceof PDFRawStream))continue;
    const dict=o.dict.entries().filter(([key])=>key !== name("Length"))
      .map(([key,value])=>[key.toString(),value.toString()]).sort((a,b)=>a[0].localeCompare(b[0]));
    const key=JSON.stringify(dict)+":"+fingerprint(o.contents);
    const bucket=buckets.get(key)||[];
    const match=bucket.find(entry=>sameBytes(entry.object.contents,o.contents));
    if(match)replacements.set(ref.toString(),match.ref);
    else {bucket.push({ref,object:o});buckets.set(key,bucket);}
  }
  replaceReferences(pdf,replacements);
  return replacements.size;
}

function canvas(width,height) {
  if(typeof OffscreenCanvas!=="undefined")return new OffscreenCanvas(width,height);
  if(typeof document!=="undefined") {
    const element=document.createElement("canvas");element.width=width;element.height=height;return element;
  }
  throw new Error("Image encoder unavailable");
}
async function jpegBlob(surface,quality) {
  return surface.convertToBlob ? surface.convertToBlob({type:"image/jpeg",quality}) :
    new Promise((resolve,reject)=>surface.toBlob(blob=>blob ? resolve(blob) : reject(new Error("JPEG encoding failed")),"image/jpeg",quality));
}

async function acceptableJpeg(source,blob,profile,width,height) {
  // Bounded visual check at a shared preview scale, not a claim of perceptual
  // identity. Downsampling is explicitly opt-in through the selected profile.
  const size=Math.min(1,256/Math.max(width,height));
  const w=Math.max(1,Math.round(width*size)),h=Math.max(1,Math.round(height*size));
  const sample=canvas(w,h),ctx=sample.getContext("2d",{willReadFrequently:true});
  let decoded;
  try {
    ctx.drawImage(source,0,0,w,h);const before=ctx.getImageData(0,0,w,h).data;
    decoded=await createImageBitmap(blob);ctx.drawImage(decoded,0,0,w,h);
    const after=ctx.getImageData(0,0,w,h).data;let total=0,bad=0;
    for(let i=0;i<before.length;i+=4) {
      let worst=0;
      for(let c=0;c<3;c++){const delta=Math.abs(before[i+c]-after[i+c]);total+=delta;worst=Math.max(worst,delta);}
      if(worst>64)bad++;
    }
    return total/(w*h*3)<=profile.maxError && bad/(w*h)<=profile.maxBadPixels;
  } finally {if(decoded)decoded.close();sample.width=1;sample.height=1;}
}

// Only independently opaque, ordinary 8-bit images can be recompressed.
// Skip masks, ICC/CMYK/indexed spaces, predictors and custom decode mappings.
export function eligibleImage(stream, protectedRefs, ref) {
  if(!(stream instanceof PDFRawStream) || protectedRefs.has(ref.toString()))return false;
  const d=stream.dict;
  if(String(d.get(name("Subtype")))!=="/Image" ||
    ["SMask","Mask","ImageMask","Decode","DecodeParms","SMaskInData","Alternates","OPI"].some(k=>d.has(name(k))))return false;
  const color=String(d.get(name("ColorSpace"))), filter=String(d.get(name("Filter")));
  const width=d.lookup(name("Width")),height=d.lookup(name("Height"));
  return d.lookup(name("BitsPerComponent"))?.asNumber?.()===8 &&
    ["/DeviceRGB","/DeviceGray"].includes(color) &&
    ["/FlateDecode","/DCTDecode","undefined"].includes(filter) &&
    width instanceof PDFNumber && height instanceof PDFNumber &&
    width.asNumber()*height.asNumber()>=65536 && width.asNumber()*height.asNumber()<=16000000;
}

async function recompressImage(pdf,ref,stream,profile) {
  const d=stream.dict, width=d.lookup(name("Width")).asNumber(),height=d.lookup(name("Height")).asNumber();
  const scale=Math.min(1,profile.maxEdge/Math.max(width,height),Math.sqrt(profile.maxPixels/(width*height)));
  const targetWidth=Math.max(1,Math.floor(width*scale)),targetHeight=Math.max(1,Math.floor(height*scale));
  let bitmap, source, output;
  try {
    if(String(d.get(name("Filter")))==="/DCTDecode") {
      bitmap=await createImageBitmap(new Blob([stream.contents],{type:"image/jpeg"}));
      if(bitmap.width!==width || bitmap.height!==height)return false;
      source=bitmap;
    } else {
      const pixels=decodePDFRawStream(stream).decode();
      const channels=String(d.get(name("ColorSpace")))==="/DeviceRGB" ? 3 : 1;
      if(pixels.length!==width*height*channels)return false;
      const rgba=new Uint8ClampedArray(width*height*4);
      for(let i=0,j=0;i<rgba.length;i+=4,j+=channels) {
        rgba[i]=pixels[j];rgba[i+1]=pixels[j+(channels===3?1:0)];rgba[i+2]=pixels[j+(channels===3?2:0)];rgba[i+3]=255;
      }
      source=canvas(width,height);source.getContext("2d").putImageData(new ImageData(rgba,width,height),0,0);
    }
    output=canvas(targetWidth,targetHeight);
    const ctx=output.getContext("2d",{alpha:false});
    ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality="high";
    ctx.drawImage(source,0,0,targetWidth,targetHeight);
    const blob=await jpegBlob(output,profile.quality);
    if(blob.type!=="image/jpeg")return false;
    const bytes=new Uint8Array(await blob.arrayBuffer());
    // Avoid trading quality for no meaningful size benefit.
    if(bytes.length>=stream.contents.length*0.95)return false;
    if(!await acceptableJpeg(source,blob,profile,width,height))return false;
    const dict=d.clone(pdf.context);
    dict.set(name("Width"),PDFNumber.of(targetWidth));dict.set(name("Height"),PDFNumber.of(targetHeight));
    dict.set(name("ColorSpace"),name("DeviceRGB"));dict.set(name("Filter"),name("DCTDecode"));
    dict.set(name("Length"),PDFNumber.of(bytes.length));
    pdf.context.assign(ref,PDFRawStream.of(dict,bytes));
    return true;
  } finally {
    if(bitmap)bitmap.close();
    if(source && source!==bitmap){source.width=1;source.height=1;}
    if(output){output.width=1;output.height=1;}
  }
}

export async function optimizePdfDocument(pdf, mode="fidelity", onProgress=()=>{}, yieldControl=async()=>{}) {
  mode=compressionMode(mode);
  const stats={mode,deduplicated:0,removed:0,losslessStreams:0,reencodedImages:0,skippedImages:0,encodingFailures:0};
  await pdf.flush();
  stats.removed+=prune(pdf);
  stats.deduplicated+=deduplicate(pdf);stats.removed+=prune(pdf);
  // Preserve every image referenced as a soft/color mask, even if it looks like
  // an otherwise eligible standalone gray image.
  const protectedRefs=new Set();
  const maskStack=[], maskSeen=new Set();
  for(const [,object] of pdf.context.enumerateIndirectObjects()) {
    const dict=object instanceof PDFStream ? object.dict : object instanceof PDFDict ? object : null;
    if(dict)for(const key of ["SMask","Mask"])maskStack.push(dict.get(name(key)));
  }
  while(maskStack.length) {
    const object=maskStack.pop();if(!object || maskSeen.has(object))continue;maskSeen.add(object);
    if(object instanceof PDFRef) {
      protectedRefs.add(object.toString());maskStack.push(pdf.context.lookup(object));
    } else if(object instanceof PDFStream)maskStack.push(object.dict);
    else if(object instanceof PDFDict)for(const [,value] of object.entries())maskStack.push(value);
    else if(object instanceof PDFArray)for(let i=0;i<object.size();i++)maskStack.push(object.get(i));
  }
  const objects=pdf.context.enumerateIndirectObjects();
  let lastYield=Date.now(),lastProgress=0;
  for(let i=0;i<objects.length;i++) {
    const [ref,object]=objects[i];
    if(!(object instanceof PDFRawStream))continue;
    if(Date.now()-lastProgress>=80) {
      onProgress({stage:"pdf-optimize",completed:i+1,total:objects.length,compression:mode});lastProgress=Date.now();
    }
    if(mode!=="fidelity" && eligibleImage(object,protectedRefs,ref)) {
      try {
        if(await recompressImage(pdf,ref,object,COMPRESSION_PROFILES[mode]))stats.reencodedImages++;
        else stats.skippedImages++;
      } catch(error) {stats.encodingFailures++;} // Keep original on unsupported encoders/data.
    }
    // Existing compressed streams stay compressed. Only unfiltered bytes are
    // newly deflated; avoid inflating and recompressing every large native PNG.
    if(pdf.context.lookup(ref)===object && !object.dict.has(name("Filter")) && object.contents.length>256 &&
      !object.dict.has(name("F")) && !object.dict.has(name("DecodeParms"))) {
      const compressed=pdf.context.flateStream(object.contents);
      if(compressed.contents.length<object.contents.length) {
        const dict=object.dict.clone(pdf.context);
        dict.set(name("Filter"),name("FlateDecode"));dict.set(name("Length"),PDFNumber.of(compressed.contents.length));
        pdf.context.assign(ref,PDFRawStream.of(dict,compressed.contents));stats.losslessStreams++;
      }
    }
    if(Date.now()-lastYield>=16) {await yieldControl();lastYield=Date.now();}
  }
  await yieldControl();
  stats.deduplicated+=deduplicate(pdf);stats.removed+=prune(pdf);
  onProgress({stage:"pdf-optimized",...stats});
  return stats;
}

export async function optimizePdfBytes(bytes, mode, onProgress, yieldControl) {
  const pdf=await PDFDocument.load(bytes,{updateMetadata:false});
  if(pdf.getPageCount()===0)throw new Error("PDF has no pages.");
  const signature=vectorSignature(pdf);
  try {
    await optimizePdfDocument(pdf,mode,onProgress,yieldControl);
    const output=await pdf.save({useObjectStreams:true,addDefaultPage:false,updateFieldAppearances:false,objectsPerTick:1000});
    let valid=false;
    try {valid=vectorSignature(await PDFDocument.load(output,{updateMetadata:false}))===signature;}
    catch(error) {valid=false;}
    const useOutput=valid && output.length<bytes.length;
    if(onProgress)onProgress({stage:"pdf-compression-result",beforeBytes:bytes.length,afterBytes:useOutput?output.length:bytes.length,
      validationPassed:valid,keptOriginal:!useOutput});
    return useOutput ? output : bytes;
  } catch(error) {
    if(/cancelled/i.test(error.message || ""))throw error;
    if(onProgress)onProgress({stage:"pdf-compression-result",beforeBytes:bytes.length,afterBytes:bytes.length,
      keptOriginal:true,optimizationError:error.message || String(error)});
    return bytes; // Only the parsed and structurally checked baseline may be used.
  }
}

// Reopen the encoded PDF and verify page geometry, page/form drawing commands
// and embedded font programs. Resource references may be deduplicated, but
// commands/text/font bytes must not change with a compression profile.
export function vectorSignature(pdf) {
  const digest=stream=>fingerprint(decodePDFRawStream(stream).decode());
  const pageSignatures=pdf.getPages().map(page=>{
    const contents=page.node.Contents();
    const streams=contents instanceof PDFArray ? Array.from({length:contents.size()},(_,i)=>contents.lookup(i)) : contents?[contents]:[];
    return [page.getSize(),streams.map(digest)];
  });
  const forms=new Set(),fonts=new Set();
  const keep=reachableObjects(pdf);
  for(const [ref,object] of pdf.context.enumerateIndirectObjects()) {
    if(!keep.has(ref.toString()))continue;
    if(object instanceof PDFRawStream && String(object.dict.get(name("Subtype")))==="/Form")forms.add(digest(object));
    if(object instanceof PDFDict)for(const key of ["FontFile","FontFile2","FontFile3"]) {
      const stream=object.lookup(name(key));if(stream instanceof PDFRawStream)fonts.add(digest(stream));
    }
  }
  return JSON.stringify([pageSignatures,[...forms].sort(),[...fonts].sort()]);
}

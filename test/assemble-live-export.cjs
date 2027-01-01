const fs = require("node:fs");
const { composeHybridPdf } = require("./hybrid-test-api.cjs");
const { PDFDocument, PDFName } = require("pdf-lib");
const input = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const prefix = process.argv[3];
async function main() {
  const decode=(value)=>new Uint8Array(input.localFiles ? fs.readFileSync(value) : Buffer.from(value,"base64"));
  const snapshots = input.snapshots.map(s => ({region:s.region,clips:s.clips,pngBytes:decode(s.png)}));
  const bytes = await composeHybridPdf(decode(input.native), {snapshots},
    input.foreground ? decode(input.foreground) : null, input);
  fs.writeFileSync(`${prefix}.pdf`, bytes);
  if (!input.localFiles) fs.writeFileSync(`${prefix}-reference.png`, Buffer.from(input.qa.reference,"base64"));
  const doc = await PDFDocument.load(bytes);
  let images=0, forms=0, fonts=0;
  for (const [,obj] of doc.context.enumerateIndirectObjects()) {
    const dict=obj.dict || obj;
    if (typeof dict.get !== "function") continue;
    const subtype=String(dict.get(PDFName.of("Subtype")));
    if(subtype==="/Image") images++;
    if(subtype==="/Form") forms++;
    if(String(dict.get(PDFName.of("Type")))==="/Font") fonts++;
  }
  console.log(JSON.stringify({name:input.name,stats:input.stats,width:input.width,height:input.height,images,forms,fonts,fontFailures:input.qa.fontFailures,pdf:`${prefix}.pdf`}));
}
main().catch(e=>{console.error(e);process.exitCode=1;});

// Optional browser integration suite. Set PLAYWRIGHT_MODULE to an installed
// playwright module when it is not available through normal Node resolution.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const { PDFDocument } = require("pdf-lib");
const root = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(root, "dist/ui.html"), "utf8");

async function main() {
  const browser = await chromium.launch({ headless: true,
    ...(process.env.BROWSER_CHANNEL ? { channel: process.env.BROWSER_CHANNEL } : {}),
    ...(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : {}) });
  console.log("Browser launched");
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 660 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const assets = new Map();
    const fixtures = {};
    for (const sample of ["01", "02"]) {
      const file = path.join(root, `tmp/pdfs/${sample}-live.json`);
      if (!fs.existsSync(file)) continue;
      const input = JSON.parse(fs.readFileSync(file));
      const register = (file) => {
        const url = "/asset/" + assets.size;
        assets.set(url, fs.readFileSync(path.resolve(root, file)));
        return url;
      };
      fixtures[sample] = { width: input.width, height: input.height,
        native: register(input.native), foreground: register(input.foreground),
        snapshots: input.snapshots.map(s => ({ region: s.region, png: register(s.png) })) };
    }
    const compressionFixture=path.join(root,"tmp/pdfs/compression-baseline.pdf");
    if(fs.existsSync(compressionFixture)) {
      assets.set("/compression-fixture",fs.readFileSync(compressionFixture));
      fixtures.compression={width:840,height:500,native:"/compression-fixture",foreground:null,snapshots:[]};
    }
    await page.route("http://opaque-pdf.test/**", route => {
      const url = new URL(route.request().url());
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: html });
      if (url.pathname === "/fixtures") return route.fulfill({ json: fixtures });
      if (assets.has(url.pathname)) return route.fulfill({ body: assets.get(url.pathname) });
      return route.abort();
    });
    await page.goto("http://opaque-pdf.test/");
    // Simulate host-supplied theme tokens for standalone visual QA.
    await page.addStyleTag({ content: `:root {
      --figma-color-text:#fff; --figma-color-text-secondary:#b3b3b3;
      --figma-color-bg:#2c2c2c; --figma-color-bg-secondary:#383838;
      --figma-color-border:#444; --figma-color-border-strong:#666;
      --figma-color-icon-secondary:#b3b3b3; --figma-color-bg-brand:#0d99ff;
      --figma-color-text-onbrand:#fff; --figma-color-bg-success:#14ae5c;
    }` });
    console.log("Built UI loaded");
    assert.equal(await page.locator(".version").textContent(), "V1.2.0");
    assert.equal(await page.locator('input[name="compression"]:checked').inputValue(),"balanced");
    await page.locator("#language-toggle").click();
    assert.equal(await page.locator("h1").textContent(), "Export Opaque PDF");
    await page.locator('label:has(input[value="light"])').click();
    assert.match(await page.locator("#compression-hint").textContent(),/reduces clarity/);
    await page.screenshot({path:path.join(root,"tmp/pdfs/v1.2.0-ui-en.png")});
    await page.locator("#language-toggle").click();
    assert.match(await page.locator("#compression-hint").textContent(),/清晰度会下降/);
    await page.locator('label:has(input[value="balanced"])').click();
    await page.screenshot({path:path.join(root,"tmp/pdfs/v1.2.0-ui-zh.png")});

    for (const sample of Object.keys(fixtures)) for(const compression of ["fidelity","balanced","light"]) {
      console.log("Composing sample", sample,compression);
      const result = await page.evaluate(async ({sample,compression}) => {
        const f = (await (await fetch("/fixtures")).json())[sample];
        const load = async url => new Uint8Array(await (await fetch(url)).arrayBuffer());
        const payload = { ...f, compression, nativePdfBytes: await load(f.native), foregroundPdfBytes: f.foreground?await load(f.foreground):null,
          snapshots: await Promise.all(f.snapshots.map(async s => ({ region:s.region, pngBytes:await load(s.png) }))) };
        let ticks = 0;
        const timer = setInterval(() => ticks++, 10);
        const stages = [];
        try {
          const result = await OpaquePdfRuntime.compose(sample, payload, p => stages.push(p.stage));
          let binary = "";
          for (let i = 0; i < result.bytes.length; i += 32768) binary += String.fromCharCode(...result.bytes.subarray(i, i + 32768));
          return { base64: btoa(binary), diagnostics: result.diagnostics, ticks, stages };
        } finally { clearInterval(timer); }
      }, {sample,compression});
      assert.equal(result.diagnostics.mode, "worker");
      assert.ok(result.ticks > 10, "UI thread remains responsive while worker encodes images");
      assert.ok(result.stages.includes("pdf-compression-result"));
      assert.ok(result.diagnostics.afterBytes<=result.diagnostics.beforeBytes);
      assert.equal(result.diagnostics.steps.some(s=>s.optimizationError),false,JSON.stringify(result.diagnostics.steps.at(-1)));
      assert.equal(result.diagnostics.steps.find(s=>s.stage==="pdf-compression-result").validationPassed,true);
      if(sample==="compression" && compression!=="fidelity")assert.ok(result.diagnostics.steps.find(s=>s.stage==="pdf-optimized").reencodedImages>0);
      const bytes = new Uint8Array(Buffer.from(result.base64, "base64"));
      assert.equal((await PDFDocument.load(bytes)).getPageCount(),1);
      fs.writeFileSync(path.join(root, `tmp/pdfs/${sample}-v1.2.0-${compression}.pdf`),bytes);
      fs.writeFileSync(path.join(root, `tmp/pdfs/${sample}-v1.2.0-${compression}.json`),JSON.stringify(result.diagnostics,null,2));
      console.log(JSON.stringify({ sample,compression,mode:result.diagnostics.mode, composeMs:result.diagnostics.composeMs,
        beforeBytes:result.diagnostics.beforeBytes,afterBytes:result.diagnostics.afterBytes,
        optimization:result.diagnostics.steps.find(s=>s.stage==="pdf-optimized") }));
    }

    if(fixtures.compression) {
      const guard=await page.evaluate(async()=>{
        const input=new Uint8Array(await (await fetch("/compression-fixture")).arrayBuffer());
        const originalWorker=window.Worker,originalEncoder=OffscreenCanvas.prototype.convertToBlob;
        window.Worker=class {constructor(){throw new Error("Force UI fallback for encoder fault injection");}};
        OffscreenCanvas.prototype.convertToBlob=function(options){
          const bad=new OffscreenCanvas(this.width,this.height);
          const ctx=bad.getContext("2d");ctx.fillStyle="#fff";ctx.fillRect(0,0,bad.width,bad.height);
          return originalEncoder.call(bad,options);
        };
        try {
          const result=await OpaquePdfRuntime.compose("visual-guard",{nativePdfBytes:input,foregroundPdfBytes:null,
            snapshots:[],width:840,height:500,compression:"balanced"});
          return result.diagnostics.steps.find(s=>s.stage==="pdf-optimized");
        } finally {window.Worker=originalWorker;OffscreenCanvas.prototype.convertToBlob=originalEncoder;}
      });
      assert.equal(guard.reencodedImages,0,"visually damaged JPEG must be discarded");
      assert.ok(guard.skippedImages>0);
    }

    // Use a small real PDF fixture for host handshake, fallback and failure paths.
    const doc=await PDFDocument.create(); doc.addPage([100,100]);
    const native=Array.from(await doc.save());
    const png=Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z0x8AAAAASUVORK5CYII=","base64"));
    const outcome=await page.evaluate(async ({native,png})=>{
      const payload=()=>({width:100,height:100,nativePdfBytes:new Uint8Array(native),foregroundPdfBytes:null,
        snapshots:[{region:{x:0,y:0,width:50,height:50},pngBytes:new Uint8Array(png)}]});
      const originalWorker=window.Worker;
      window.Worker=class {constructor(){throw new Error("CSP blocks workers");}};
      let fallback;
      try {fallback=await OpaquePdfRuntime.compose("fallback",payload());}finally{window.Worker=originalWorker;}
      let rejected=false;
      try { const p=payload();p.snapshots[0].pngBytes=new Uint8Array([1,2,3]); await OpaquePdfRuntime.compose("broken",p); }
      catch(e){rejected=true;}
      const nativePayload=payload();nativePayload.snapshots=[];
      let cancelled=false;
      try {
        await OpaquePdfRuntime.compose("cancelled",payload(),p=>{
          if(p.stage==="pdf-parse")OpaquePdfRuntime.cancel();
        });
      } catch(e) { cancelled=/cancelled/.test(e.message); }
      const direct=await OpaquePdfRuntime.compose("native",nativePayload);
      window.testPayload=payload();
      window.testPayload.stabilizedEffects=1;
      window.addEventListener("message",event=>{
        const m=event.data.pluginMessage;
        if(m && m.type==="export")window.testRequest=m;
        if(m && m.type==="compose-complete"){
          window.testAck=m;
          window.postMessage({pluginMessage:{type:"export-complete",requestId:window.testRequest.requestId,total:1}},"*");
        }
      });
      window.postMessage({pluginMessage:{type:"selection-change",total:1,supported:[{id:"test:1",name:"Test frame",nodeType:"FRAME",width:100,height:100}]}},"*");
      return {fallback:fallback.diagnostics.mode,rejected,cancelled,nativeMode:direct.diagnostics.mode,
        nativeNotLarger:direct.bytes.length<=native.length};
    },{native,png});
    assert.deepEqual(outcome,{fallback:"ui-fallback",rejected:true,cancelled:true,nativeMode:"worker",nativeNotLarger:true});
    await page.locator("#export").click();
    await page.waitForFunction(()=>window.testRequest);
    assert.equal(await page.evaluate(()=>window.testRequest.compression),"balanced");
    assert.equal(await page.locator('input[value="light"]').isDisabled(),true);
    const download=page.waitForEvent("download");
    await page.evaluate(()=>window.postMessage({pluginMessage:{type:"export-prepared",requestId:window.testRequest.requestId,
      jobId:window.testRequest.requestId+":0",name:"Test frame",index:0,total:1,startedAt:Date.now(),timings:[],warnings:[],payload:window.testPayload}},"*"));
    await download;
    await page.waitForFunction(()=>window.testAck && document.getElementById("export").disabled===false);
    assert.match(await page.locator("#status").textContent(),/导出完成/);
    await page.screenshot({ path:path.join(root,"tmp/pdfs/v1.2.0-ui.png") });
    assert.deepEqual(errors,[]);
    console.log("Browser worker, responsive UI, CSP fallback, corrupt-input failure, native fast path and download handshake passed.");
  } finally { await browser.close(); }
}
main().catch(error=>{console.error(error);process.exitCode=1;});

const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || "playwright");

async function main(){
  const browser=await chromium.launch({headless:true,...(process.env.BROWSER_EXECUTABLE?{executablePath:process.env.BROWSER_EXECUTABLE}:{})});
  try {
    const page=await browser.newPage({viewport:{width:360,height:620}});
    const errors=[];page.on("pageerror",e=>errors.push(e.message));
    await page.setContent(fs.readFileSync(path.join(__dirname,"../dist/ui.html"),"utf8"));
    await page.addStyleTag({content:`:root {--figma-color-text:#fff;--figma-color-text-secondary:#b3b3b3;
      --figma-color-bg:#2c2c2c;--figma-color-bg-secondary:#383838;--figma-color-border:#444;
      --figma-color-border-strong:#666;--figma-color-icon-secondary:#b3b3b3;--figma-color-bg-brand:#0d99ff;
      --figma-color-text-onbrand:#fff;--figma-color-bg-success:#14ae5c;}`});
    assert.equal(await page.locator('input[name="compression"]:checked').inputValue(),"balanced");
    assert.equal(await page.locator(".description").textContent(),"一键将 画框/区域/切片导出为矢量PDF并自动压缩");
    for(const lang of ["zh","en"]){
      if(lang==="en"){
        await page.locator("#language-toggle").click();
        assert.equal(await page.locator(".description").textContent(),"Export Frame, Slice, and Section as vector PDFs with automatic compression.");
      }
      for(const mode of ["fidelity","balanced","light"]){
        await page.locator(`label:has(input[value="${mode}"])`).click();
        const layout=await page.evaluate(()=>{
          const box=s=>document.querySelector(s).getBoundingClientRect();
          const options=[...document.querySelectorAll(".compression-options label")].map(e=>e.getBoundingClientRect());
          return {height:Math.ceil(box("main").height),gap:box("footer").top-box(".progress").bottom,
            bottom:box("main").bottom-box(".bottom-meta").bottom,metaGap:box(".bottom-meta").top-box("footer").bottom,
            buttonHeight:box("#export").height,optionGap:options[1].left-options[0].right,optionWidth:options[0].width};
        });
        assert.equal(layout.gap,12);assert.equal(layout.bottom,16);assert.equal(layout.metaGap,24);
        assert.equal(layout.buttonHeight,48);assert.equal(layout.optionGap,12);assert.ok(layout.optionWidth<98);
        await page.setViewportSize({width:360,height:layout.height});
        console.log(lang,mode,JSON.stringify(layout));
        if(mode==="balanced"){
          fs.mkdirSync(path.join(__dirname,"../tmp/pdfs"),{recursive:true});
          await page.screenshot({path:path.join(__dirname,`../tmp/pdfs/ui-refined-${lang}.png`)});
        }
      }
    }
    assert.deepEqual(errors,[]);
    console.log("Compression labels/default, 12px action/option gaps, 16px bottom spacing and both languages passed.");
  }finally{await browser.close();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});

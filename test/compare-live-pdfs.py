"""Compare final Poppler renders with Figma reference PNGs, without resizing for metrics."""
from pathlib import Path
import json
import sys
import numpy as np
from PIL import Image, ImageDraw

root = Path(__file__).resolve().parents[1]
for key in (sys.argv[1:] or ["01", "02"]):
    ref = Image.open(root / f"tmp/pdfs/{key}-reference.png").convert("RGB")
    out = Image.open(root / f"tmp/pdfs/{key}-fixed.png").convert("RGB")
    assert ref.size == out.size, (key, ref.size, out.size)
    differences = np.abs(np.asarray(ref, dtype=np.int16) - np.asarray(out, dtype=np.int16))
    maximum = differences.max(axis=2)
    summary = {"size":ref.size, "meanAbsoluteChannelError":float(differences.mean()),
               "pixelsAbove32":float((maximum > 32).mean()), "pixelsAbove96":float((maximum > 96).mean())}
    blocks=[]
    for y in range(0,ref.height,240):
        for x in range(0,ref.width,240):
            score=float(differences[y:y+240,x:x+240].mean())
            blocks.append((score,x,y))
    summary["largestDifferenceBlocks"]=sorted(blocks,reverse=True)[:12]
    (root/f"tmp/pdfs/{key}-comparison.json").write_text(json.dumps(summary,ensure_ascii=False,indent=2))
    small=(900,round(ref.height*900/ref.width))
    board=Image.new("RGB",(1800,small[1]+32),"white")
    board.paste(ref.resize(small),(0,32));board.paste(out.resize(small),(900,32))
    draw=ImageDraw.Draw(board);draw.text((10,8),"Figma reference",fill="black");draw.text((910,8),"Final PDF render",fill="black")
    board.save(root/f"tmp/pdfs/{key}-comparison.png")
    crops=Image.new("RGB",(480,6*264),"white")
    labels=ImageDraw.Draw(crops)
    for i, (score,x,y) in enumerate(sorted(blocks,reverse=True)[:6]):
        crops.paste(ref.crop((x,y,x+240,y+240)),(0,i*264+24))
        crops.paste(out.crop((x,y,x+240,y+240)),(240,i*264+24))
        labels.text((4,i*264+5),f"Figma {x},{y}",fill="black")
        labels.text((244,i*264+5),"PDF",fill="black")
    crops.save(root/f"tmp/pdfs/{key}-detail-comparison.png")
    print(key,json.dumps(summary))

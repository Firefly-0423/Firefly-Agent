"""Private local preparation only; extracts specific user-selected cursor frames.
Nothing generated here belongs in product source or distribution without permission.
Requires an already-present Pillow; never installs anything or modifies system cursors."""
from pathlib import Path
from io import BytesIO
from struct import unpack_from
import sys, json
from PIL import Image
source = Path(sys.argv[1]).resolve(strict=True)
dest = Path(__file__).resolve().parents[3] / ".firefly/browser-action-lab/media"
dest.mkdir(parents=True, exist_ok=True)
def chunks(b):
    off=0
    while off+8<=len(b):
        tag=b[off:off+4]; size=unpack_from("<I",b,off+4)[0]
        if off+8+size>len(b): raise ValueError("invalid RIFF chunk")
        yield tag,b[off+8:off+8+size]
        off+=8+size+(size&1)
for name in ("link","text"):
    b=(source/(name+".ani")).read_bytes()
    if len(b)>32_000_000 or b[:4]!=b"RIFF" or b[8:12]!=b"ACON": raise ValueError("unexpected format")
    header=None; rate=[]; seq=[]; frames=[]; hotspot=None
    for tag,data in chunks(b[12:]):
        if tag==b"anih": header=unpack_from("<9I", data)
        if tag in (b"rate",b"seq "):
            vals=list(unpack_from("<%dI"%(len(data)//4),data))
            if tag==b"rate": rate=vals
            else: seq=vals
        if tag!=b"LIST" or data[:4]!=b"fram": continue
        for t,icon in chunks(data[4:]):
            if t!=b"icon": continue
            reserved,kind,count=unpack_from("<3H",icon)
            if reserved or kind!=2 or count<1 or count>64: raise ValueError("not a local cursor")
            # Cursor directory entries may carry PNG or a standard Windows BGRA DIB.
            candidates=[]
            for i in range(count):
                w,h,_,_,x,y,n,pos=unpack_from("<BBBBHHII",icon,6+i*16)
                if (w or 256)==256 and (h or 256)==256 and pos+n<=len(icon) and pos>=6+16*count:
                    candidates.append(((w or 256)*(h or 256),x,y,pos,n))
            if not candidates: raise ValueError("no supported frame")
            _,x,y,pos,n=max(candidates); pixels=icon[pos:pos+n]
            if pixels.startswith(b"\x89PNG\r\n\x1a\n"):
                decoded=Image.open(BytesIO(pixels))
            else:
                header_size,w,h,planes,bits,compression=unpack_from("<IiiHHI",pixels)
                if (header_size,w,h,planes,bits,compression)!=(40,256,512,1,32,0): raise ValueError("unsupported DIB")
                w=h=256; offset=header_size+w*h*4; stride=w//8
                if len(pixels)<offset+stride*h: raise ValueError("truncated DIB")
                decoded=Image.frombytes("RGBA",(w,h),pixels[header_size:offset],"raw","BGRA",0,-1)
                a=bytearray(decoded.getchannel("A").tobytes())
                if not any(a): a=bytearray([255])*(w*h)
                and_mask=pixels[offset:offset+stride*h]
                for row in range(h):
                    for col in range(w):
                        if and_mask[(h-1-row)*stride+col//8] & (128>>(col%8)): a[row*w+col]=0
                decoded.putalpha(Image.frombytes("L",(w,h),bytes(a)))
            with decoded as im:
                if im.size!=(256,256): raise ValueError("unexpected frame dimensions")
                frames.append(im.convert("RGBA").resize((44,44),Image.Resampling.LANCZOS))
            hs=(round(44*x/256),round(44*y/256))
            if hotspot is not None and hotspot!=hs: raise ValueError("changing hotspot")
            hotspot=hs
    if not header or not frames or len(frames)>128: raise ValueError("invalid animation")
    sequence=seq or list(range(len(frames))); ordered=[frames[i] for i in sequence]
    durations=[max(16,round(1000*((rate[i] if i<len(rate) else header[7]) or 6)/60)) for i in range(len(ordered))]
    ordered[0].save(dest/(name+".png"),save_all=True,append_images=ordered[1:],duration=durations,loop=0,disposal=0,blend=0)
    (dest/(name+".json")).write_text(json.dumps(dict(x=hotspot[0],y=hotspot[1])),encoding="ascii")
    print(name,len(ordered),durations[0],hotspot)

"""python3 pack-miniatures.py OUTPUT pilot|all (Pillow, numpy)."""
import json,sys
from pathlib import Path
from PIL import Image, ImageEnhance, ImageFilter, ImageOps
import numpy as np

out = Path(sys.argv[1])
public = Path(__file__).resolve().parents[2]/'public'
base = public/'map-art/blender'
manifest = base/'atlas-manifest.json'
landmarks = 'elderCanopy stardustMere singingDunes thunderMesa mistlockGorge tidesongGrotto everfrostHollow emberCaldera'.split()
districts = 'gymDistrict researchDistrict harborDistrict powerPlantDistrict gardenDistrict'.split()
works = 'berryFarm mine observatoryCamp ranch stoneQuarry honeyHive plantation berryGrove fishery pearlBed'.split()
badges = 'headquarters meetingHall observatory pasture trainingGround workshop'.split()

def tile(key,size,pad):
    source = Image.open(out/'raw'/(key+'.png')).convert('RGBA')
    im = source.convert('RGBa').resize((size,size),Image.Resampling.LANCZOS).convert('RGBA')
    rgb = ImageEnhance.Color(im.convert('RGB')).enhance(1.26)
    rgb = ImageEnhance.Contrast(rgb).enhance(1.14)
    a = np.array(im.getchannel('A'),dtype=float)
    solid = np.clip((a-151)/100,0,1)
    shade = np.clip((a-21)/132,0,1)
    y,x = np.mgrid[:size,:size]/size
    shade *= np.maximum(solid,np.clip((.49-np.hypot(x-.5,y-.5))/.18,0,1))
    rgb = np.maximum(np.array(rgb),(1-solid[:,:,None])*[28,51,42])
    im = Image.fromarray(np.uint8(rgb))
    im.putalpha(Image.fromarray(np.uint8(255*(.29*shade+.71*solid))))
    ink = Image.new('RGBA',im.size,'#4c341f')
    ink.putalpha(Image.fromarray(np.uint8((a>215)*125)).filter(ImageFilter.MaxFilter(3 if size<384 else 5)))
    im = Image.alpha_composite(ink,im)
    t = np.clip((np.minimum(np.arange(size),np.arange(size)[::-1])-pad)/(.08*size),0,1)
    im.putalpha(Image.fromarray(np.uint8(np.array(im.getchannel('A'))*t[:,None]*t[None,:])))
    x,y,r,b=im.getbbox()
    assert min(x,y,size-r,size-b)>=pad and (r-x)*(b-y)>.12*size**2,key
    return im

def proof(keys,name):
    board=Image.new('RGB',(5*220,((len(keys)+4)//5)*300),'#a9bb71')
    for i,key in enumerate(keys):
        size=512 if key in landmarks else 384 if key in districts else 256 if key in works else 128
        im=tile(key,size,6)
        x,y=i%5*220,i//5*300
        for j,w in enumerate([220,80,80,48]):
            thumb=im.resize((w,w),Image.Resampling.LANCZOS)
            if j==2:
                ink=ImageOps.colorize(thumb.convert('L'),'#724621','#edd6a5')
                ink.putalpha(thumb.getchannel('A'))
                assert ink.getchannel('A').tobytes()==thumb.getchannel('A').tobytes()
                thumb=ink
            board.paste(thumb,(x+[0,0,80,164][j],y+(220 if j else 0)),thumb)
        print(key,im.getbbox(),np.count_nonzero(np.array(thumb)[:,:,3]>215))
    board.save(out/(name+'.png'))

if sys.argv[2]=='pilot':
    proof(landmarks[:2]+works[:2]+districts[:1],'pilot')
    sys.exit()
proof(landmarks+districts+works+badges,'sheet')
cells = [c for c in json.loads(manifest.read_text()) if c['atlas'] not in ('landmarks-atlas','works-districts-atlas')]
for name,keys,width in [('landmarks-atlas',landmarks,2048),('works-districts-atlas',districts+works,1536)]:
    sheet=Image.new('RGBA',(width,1024))
    used=Image.new('1',sheet.size)
    for i,key in enumerate(keys):
        if key in landmarks:x,y,w,p=i%4*512,i//4*512,512,6
        elif key in districts:x,y,w,p=i%4*384,i//4*384,384,4
        elif i<9:x,y,w,p=384+(i-5)*256,384,256,4
        else:x,y,w,p=(i-9)*256,768,256,4
        assert x+w<=width and y+w<=1024 and not used.crop((x,y,x+w,y+w)).getbbox()
        used.paste(1,(x,y,x+w,y+w))
        sheet.paste(tile(key,w,p),(x,y))
        cells.append(dict(atlas=name,id=key,x=x,y=y,w=w,h=w,pad=p,ax=w//2,ay=round(w*.6),unit=8))
    sheet.save(base/(name+'.webp'),quality=87,method=5)
assert len(set(c['id'] for c in cells))==len(cells)==100
manifest.write_text(json.dumps(cells,indent=2)+'\n')
folder=public/'buildings/painted'
folder.mkdir(exist_ok=True)
for key in badges:
    im=tile(key,128,4)
    im=im.crop(im.getbbox())
    im.thumbnail((124,124))
    plate=Image.new('RGBA',(128,128))
    plate.paste(im,((128-im.width)//2,(128-im.height)//2))
    plate.save(folder/(key+'.webp'),quality=86,method=5)
assert sum(p.stat().st_size for p in folder.glob('*.webp'))<=42*1024

# Preserve the full 18x14 film. No trimming or resampling of the bridge gap.
for n in [1,2,3]:
    im=Image.open(out/'raw'/f'{n}.png').convert('RGBA')
    assert im.size==(1728,1344)
    alpha=im.getchannel('A').point(lambda x: max(0,round((x-21)*255/234)) if x<218 else x)
    ink=alpha.point(lambda p:255 if p>215 else 0).filter(ImageFilter.MaxFilter(5)).filter(ImageFilter.GaussianBlur(1))
    brown=Image.new('RGBA',im.size,'#4c341f')
    brown.putalpha(ink.point(lambda p:round(p*.49)))
    rgb=ImageEnhance.Color(im.convert('RGB')).enhance(1.22)
    rgb=ImageEnhance.Contrast(rgb).enhance(1.105).filter(ImageFilter.UnsharpMask(radius=1.35,percent=58,threshold=4))
    rgb.putalpha(alpha)
    Image.alpha_composite(brown,rgb).save(public/'citadels'/f'new{n}.webp',quality=88,method=5)

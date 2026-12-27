"""Blender -b -t 4 -P miniatures.py -- OUTPUT SOURCE_MODEL.py pilot|rest|1|2|3
SOURCE_MODEL is the unmodified, already enhanced CC0 citadel generator.
"""
from pathlib import Path
import sys
folder, source, mode = sys.argv[sys.argv.index('--')+1:]
raw = Path(folder).resolve()/'raw'
raw.mkdir(parents=True, exist_ok=True)
code = Path(source).read_text()
# Reuse the same primitives, camera and rig without running any source rewriter.
sys.argv[sys.argv.index('--')+1] = mode
code = code.replace('root=os.path.dirname(os.path.abspath(__file__))', 'root=str(raw.parent)')
exec(code.split('if s:town()')[0])
if s:
    # Preserve random draws and all preceding courtyard geometry. Only the last
    # 85 attempts are wild shrubbery. Count accepted shrubs, discard before flush.
    old_blob = blob
    removed = []
    # Keep seeded randomness identical even when discarding the mesh.
    def shrub(x,y,z,r,c,h=None,sy=1,n=8):
        global layer
        before = layer
        if layer == 'Courtyard trees' and z == .105 and h == .17:
            removed.append((x,y,r))
            layer='Skirt'
        old_blob(x,y,z,r,c,h,sy,n)
        layer=before
    blob=shrub
    town()
    assert len(removed)==[57,60,56][s-1], len(removed)
    batch.pop(('Skirt',0))
    (raw/f'shrubs{s}.json').write_text(json.dumps(removed))
    exec(code[code.index('flush()\nbpy.ops.mesh.primitive_plane_add'):])
    sys.exit(0)

scene.cycles.samples=8
def ring(n,r,phase=0):
    for j in range(n):
        a=j*2*pi/n+phase
        yield r*cos(a),r*sin(a),a

def isle(c='809647',r=2.55):
    cyl(0,0,0,r,.18,c,24,r*.92)
    for x,y,a in ring(22,r*.91):
        blob(x,y,.14,U(.23,.43),tone(c,U(.8,1.3)),.21)

def crystal(x,y,z,h,c):
    cyl(x,y,z,.18*h,.73*h,c,5,.23*h)
    cyl(x,y,z+.73*h,.23*h,.34*h,tone(c,1.27),5,.005)

def fence(x,y,w,a=0):
    for i in range(5):
        u,v=tr(x,y,w*(i/4-.5),0,a)
        cyl(u,v,.05,.08,.74,wood,6,.059)
        cyl(u,v,.78,.091,.1,ivory,6)
    for z in [.34,.62]:box(x,y,z,w,.074,.106,'e1ad5b',a)

def garden():
    for j in range(6):
        for k in range(8):
            x,y=tr(0,0,(j-2.5)*.53,(k-3.5)*.42,.42)
            blob(x,y,.32,.32,C(['608531','91ae31','547932']),.32)
            for i in range(3):blob(x+U(-.17,.17),y+U(-.13,.13),.64,.104,C(['ff523d','d32839','fdb342']))
    for t in [-1,1]:fence(*tr(0,0,0,t*1.84,.42),3.6,.42)

def pilot(key):
    if key=='elderCanopy':
        isle()
        cyl(0,0,.07,.82,2.74,'804121',11,.35)
        for x,y,a in ring(11,1.86):
            beam((x,y,.15),(.21*x,.21*y,1.23),.35,'97542e')
            beam((0,0,1.37),(x,y,2.83),.28,wood)
            blob(x,y,2.89,.98,C(['3b7842','6f9b2e','a5b63f']),.92)
            for j in range(7):
                blob(x+U(-.62,.62),y+U(-.6,.6),U(3.21,3.73),U(.24,.57),C(['93b936','d8bc39','5f9839']))
            if y<0:beam((x,y,2.83),(x,y,1.65),.046,'c89948');blob(x,y,1.61,.135,'ffe793')
        for x,y,a in ring(7,1.06):blob(x,y,3.92,1.06,C(['97b231','efb32b','db8c26']))
        blob(0,0,4.68,1.01,'ffd35c')
        for j in range(3):cyl(0,0,.74+.19*j,.72-.04*j,.083,gold,11)
    if key=='stardustMere':
        isle('668991')
        for j,c in enumerate(['77ede6','2fbbd4','1665b4','443191']):
            cyl(0,0,.26+j*.032,2.32-.37*j,.044,c,32)
        for x,y,a in ring(15,2.08):
            if y>-.7:crystal(x,y,.3,U(.65,2.05),C(['98b4fc','a071da','5ee4eb']))
        for x,y,a in ring(7,1.56):
            for t in [0,pi/2]:box(x,y,.46,.54,.092,.065,'ffe793',t)
        crystal(0,0,.42,1.87,'f0c2ff')
    if key=='berryFarm':
        box(0,0,0,3.59,3.83,.17,'926038',.42)
        garden()
    if key=='mine':
        crag(-.54,.47,1.91,2.72,'756458',False)
        crag(.98,.49,1.38,1.83,'947768',False)
        box(0,-1.01,.04,1.74,.44,1.42,'241923')
        for i in [-1,1]:
            beam((i*.89,-1.34,0),(i*.71,-1.34,1.64),.28,'bf7d38')
            box(i*.46,-1.56,.12,.1,2.13,.12,'514e53')
        for j in range(5):box(0,-.92-j*.39,.06,1.34,.14,.11,wood)
        box(0,-1.34,1.5,2.29,.29,.32,'e7a34c')
        for i in range(6):crystal(1.3+U(-.51,.5),U(-1.46,-.8),.01,U(.42,.9),gold)
        blob(-.66,-1.59,1.14,.19,'ffe793')
    if key=='gymDistrict':
        for j,(r,c) in enumerate([(2.45,stone),(2.36,red),(2.21,ivory),(2.13,red),(1.74,'6b2520'),(1.44,'ce9946'),(1.24,'68a379')]):
            cyl(0,0,.16*j,r,.18,c,16)
        for x,y,a in ring(16,2.04):
            box(x,y,.54,.38,.73,.76,ivory,a)
            box(x,y,1.26,.76,.82,.22,red,a)
            box(x,y,1.48,.61,.82,.09,gold,a)
        for x in [-1.55,1.55]:flag(x,1.48,1.32,1.48,.94,red)
        cyl(0,0,1.14,.67,.06,ivory,24)
        cyl(0,0,1.21,.44,.06,red,24)
        box(0,-2,.4,1.1,.64,.87,wood)
        roof(0,-2,1.27,1.43,1,.42,blue)

def render(key,fn,res):
    global layer
    random.seed(9324+sum(map(ord,key)))
    layer=key
    fn(key)
    flush()
    meshes=[o for o in scene.objects if o.type=='MESH']
    bpy.ops.mesh.primitive_plane_add(size=48,location=(0,0,-.002))
    ground=bpy.context.object
    ground.is_shadow_catcher=True
    ground.data.materials.append(mat('cbb580'))
    cam.ortho_scale=8
    scene.camera.location=(0,-29,40)
    scene.render.resolution_x=scene.render.resolution_y=res
    scene.render.filepath=str(raw/(key+'.png'))
    bpy.ops.render.render(write_still=True)
    for ob in meshes+[ground]:bpy.data.objects.remove(ob,do_unlink=True)
if mode=='pilot':
    for i,key in enumerate(['elderCanopy','stardustMere','berryFarm','mine','gymDistrict']):
        render(key,pilot,[832,832,448,448,640][i])

def boat(x,y,a,c):
    for j in range(3):box(x,y,.11+j*.1,2.21+j*.14,.74+j*.1,.14,tone(wood,1+j*.34),a)
    cyl(x,y,.4,.05,1.91,wood)
    mesh([(x,y,.68),(*tr(x,y,1.03,0,a),.74),(x,y,2.29),
          (*tr(x,y,.38,-.24,a),1.21)],[(0,1,3),(1,2,3),(2,0,3)],c)
    flag(x,y,2.29,.38,.52,red)
    for side in [-1,1]:box(*tr(x,y,0,side*.46,a),.42,2.53,.1,.1,gold,a)

def observatory(x,y,r):
    cyl(x,y,.08,r,1.53*r,ivory,12,r*.89)
    for u,v,a in ring(12,r*.94):box(x+u,y+v,.49*r,.14*r,.21*r,.79*r,blue,a)
    for t in [.16,1.4]:cyl(x,y,t*r,r*1.07,.13*r,gold,16)
    for i in range(6):
        cyl(x,y,(1.55+i*.16)*r,r*sqrt(1-(i/6)**2),.17*r,tone(blue,1+i*.12),16,r*sqrt(1-((i+1)/6)**2))
    beam((x,y,2.21*r),(x+1.12*r,y-.41*r,3.1*r),.39*r,gold)
    blob(x+1.12*r,y-.41*r,3.1*r,.28*r,'5adbed')

def rest(key):
    if key=='singingDunes':
        isle('dc9e47')
        for i in range(3):
            for j in range(16):
                t=j/15
                x=(t-.5)*3.15
                y=1.36-i*1.27-.43*sin(t*pi)
                h=.33+(2.07-.47*i)*sin(t*pi)
                blob(x,y,h*.47,.65,tone('efad48',1+.09*i),h*.58)
            for j in range(3):cyl(-1.64+j*.4,1.33-i*.24,.08,.16,2.16+j*.61,'d28736',8,.08)
    elif key=='thunderMesa':
        for x,y,h,r in [(1.21,.42,2.08,1.21),(-.42,.3,3.42,1.52),(-1.63,-.7,1.49,.84)]:
            for j in range(7):cyl(x,y,h*j/7,r*(1.17-.065*j),h/7+.03,['9e5134','ce7244','843e32','e2a45d'][j%4],8,r*(1.13-.065*j))
            cyl(x,y,h,r*.94,.21,'e9a943',8)
        for x,y,a in ring(6,.71):crystal(x-.42,y+.31,3.52,U(.61,1.35),'ffd246')
        for p,q in [((.4,-1,3.91),(-.21,-1.32,2.17)),((-.21,-1.32,2.17),(.45,-1.46,2.2)),((.45,-1.46,2.2),(-.34,-1.8,.21))]:beam(p,q,.25,'ffe793')
    elif key in ('mistlockGorge','tidesongGrotto','everfrostHollow'):
        ice=key=='everfrostHollow'
        isle('9ecbd1' if ice else '528585')
        cyl(0,0,.29,2.11,.04,'5fd4ec' if ice else '21aeb7',24)
        for x,y,a in ring(14,2.09):
            if y<-.92:continue
            if ice:crystal(x,y,.21,U(1.1,3.21),'91c6ef');continue
            crag(x,y,.89,U(1.23,2.68),'738982' if key=='mistlockGorge' else '796895',False)
        if ice:
            for x,y,a in ring(6,1.05):
                box(0,0,.39,2.94,.109,.06,ivory,a)
                for t in [-1,1]:box(x,y,.4,.63,.087,.07,ivory,a+t*.72)
            pine(-1.54,-1.03,.67,0,True)
        elif key=='mistlockGorge':
            for x in [-1.34,1.34]:
                crag(x,.61,1.2,3.68,'53696a',False)
                pine(x,-1.21,.53)
            for j in range(6):beam((j*.17-.43,1.56,2.33),(.16*j-.56,-.53,.34),.22,['c0f7fd','73d0e3'][j%2])
            for j in range(17):blob(U(-.82,.82),U(-1.44,-.48),.42,U(.14,.36),'d3efeb',.19)
        else:
            for j in range(15):
                a=j*pi/14;blob(1.54*cos(a),-.61,2.72*sin(a),.64,C(['527788','827f98','575b83']))
            for i in range(7):crystal(-1.72+i*.54,-1.32,.18,U(.41,.94),'ef8a78')
            blob(0,-.61,.74,.59,'fff1dc')
    elif key=='emberCaldera':
        for x,y,a in ring(18,1.79):
            cyl(x,y,.01,.86,1.53+.64*sin(a),'693734',7,.51)
            crystal(x*1.2,y*1.2,.12,U(.54,1.45),'a73a18')
        for j,c in enumerate(['b71b11','f83b0f','ff9b16','ffe793']):cyl(0,0,1.33+j*.04,1.64-.31*j,.08,c,18)
        for i in range(9):crystal(U(-.68,.68),U(-.46,.46),1.51,U(.64,2.18),'ffbc4a')
    elif key in ('fishery','pearlBed','harborDistrict'):
        for j in range(9):box(-1.36+j*.28,.74,.2,.25,1.55,.18,'bd8648')
        for i in [-1,1]:cyl(i*1.22-.22,.1,0,.12,.85,wood)
        if key=='pearlBed':
            for x,y,a in ring(6,1.29):
                blob(x,y,.29,.62,'91669c',.27)
                blob(x,y,.52,.37,'fff1ed')
        else:boat(.29,-.83,-.27,ivory)
        if key=='harborDistrict':
            cyl(-1.37,.84,.21,.63,2.19,ivory,10,.39)
            for j in range(3):cyl(-1.37,.84,.79+.65*j,.63-j*.06,.23,red,10)
            cyl(-1.37,.84,2.41,.54,.54,'ffe793',10)
            cyl(-1.37,.84,2.94,.75,.56,blue,10,.04)
            house(.96,1,.3,1.42,1.28,1.14,green)
    elif key in ('observatoryCamp','researchDistrict','observatory'):
        isle('91a558' if key!='researchDistrict' else 'b29975',2.24)
        observatory(-.33,.14,1.46 if key=='observatory' else 1.18)
        if key=='researchDistrict':
            for x in [-1.33,1.32]:house(x,-1.03,.16,1.56,1.03,1,blue,.16,True)
        if key=='observatoryCamp':pine(1.49,.87,.62);fence(0,-1.45,2.61)
    elif key in ('ranch','pasture'):
        isle('92b246')
        house(-.54,.54,.11,2.52,1.64,1.27,red if key=='ranch' else green,.16)
        for i in [-1,1]:fence(1.77*i,0,2.81,pi/2)
        fence(0,-1.57,3.49)
        for j in range(4):
            x=j*.75-1.13
            blob(x,-.84,.59,.34,ivory)
            blob(x+.16,-1.06,.64,.19,dark)
    elif key=='stoneQuarry':
        for i in range(5):
            for j in range(4-i):box(i*.84-1.59,j*.85-.88,.01,.79,.79,.48*(j+1),C(['bcb29b','d5c5a1','948e84']),0,.043)
        for i in [-1,1]:beam((i*1.07+.34,1.2,0),(.34,1.2,2.65),.22,wood)
        beam((.34,1.2,2.65),(1.28,-.84,2.82),.28,'ae682d')
        cyl(1.28,-.84,1.24,.043,1.64,wood);box(1.28,-.84,.64,.89,.89,.69,stone)
    elif key=='honeyHive':
        for x,y,a in ring(3,1.12,-pi/2):
            for i in range(6):cyl(x,y,.21+i*.28,.93-i*i*.021,.31,'f4b435' if i%2 else 'cd7727',12)
            blob(x,y-.83,.64,.22,dark)
        for x,y,a in ring(22,2.13):blob(x,y,.21,.27,'fff4c0')
    elif key in ('plantation','berryGrove','gardenDistrict'):
        isle()
        for x,y,a in ring(6,1.48):
            if key=='plantation':
                cyl(x,y,0,.14,1.66,wood)
                for i in range(8):blob(*tr(x,y,.54,0,i*.785),1.75,.52,'589138',.27)
            else:
                tree(x,y,.62,.04,key=='gardenDistrict')
                for i in range(9):blob(x+U(-.5,.5),y+U(-.5,.5),1.53,.16,'ef4532' if key=='berryGrove' else 'f494ad')
        if key=='gardenDistrict':
            cyl(0,0,.2,.91,.42,ivory,12);cyl(0,0,.62,.76,.06,'56cdd7',12)
            cyl(0,0,.64,.14,1.83,gold);roof(0,0,2.41,2.29,1.73,.92,green,0,0,True)
    elif key in ('powerPlantDistrict','workshop'):
        house(-.43,-.54,.03,3.18,1.94,1.46,'914024',.06)
        for i in range(2 if key=='powerPlantDistrict' else 1):
            x=.94-1.38*i
            cyl(x,.96,.06,.55,3.06,'9c4e2b',9,.33)
            for z in [2.13,2.77]:cyl(x,.96,z,.44,.22,ivory,9)
            cyl(x,.96,3.12,.38,.05,dark,9)
        for j in range(5):box(1.72,j*.48-1.11,.08,.67,.31,.89,gold)
    elif key in ('headquarters','meetingHall','trainingGround'):
        c={'headquarters':blue,'meetingHall':green,'trainingGround':red}[key]
        house(0,0,.01,3.84,2.42,1.66,c,0,True)
        if key=='headquarters':
            house(0,.18,2.06,2.36,1.51,1.09,c,0,True)
            flag(0,.17,3.84,1.01,.94,red)
        elif key=='trainingGround':
            for w,h in [(.37,1.28),(1.26,.39)]:box(0,-1.48,1.27-h/2,w,.17,h,'fff4e4')
        else:
            for x in [-1.14,1.14]:cyl(x,-1.41,.01,.14,1.82,gold)
    else:raise ValueError(key)
if mode=='rest':
    for i,key in enumerate(('singingDunes thunderMesa mistlockGorge tidesongGrotto everfrostHollow emberCaldera '
                            'researchDistrict harborDistrict powerPlantDistrict gardenDistrict '
                            'observatoryCamp ranch stoneQuarry honeyHive plantation berryGrove fishery pearlBed '
                            'headquarters meetingHall observatory pasture trainingGround workshop').split()):
        render(key,rest,832 if i<6 else 640 if i<10 else 448 if i<18 else 288)

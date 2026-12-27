import bpy, math, random, sys, os, json
from math import sin,cos,pi,sqrt,atan2
from mathutils import Vector
from collections import defaultdict
from random import uniform as U,choice as C,randint as I
root=os.path.abspath(sys.argv[sys.argv.index("--")+1])
os.chdir(root)
s=0
random.seed(3100+s)
bpy.ops.wm.read_factory_settings(use_empty=True)
scene=bpy.context.scene
scene.render.engine='CYCLES'
scene.cycles.device='CPU';scene.render.threads_mode='FIXED';scene.render.threads=4
scene.cycles.samples=8 if s else 5;scene.cycles.max_bounces=4;scene.cycles.diffuse_bounces=2
scene.cycles.use_denoising=True
scene.render.film_transparent=True; scene.render.image_settings.file_format='PNG';scene.render.image_settings.color_mode='RGBA'
scene.view_settings.view_transform='AgX';scene.view_settings.look='AgX - Medium High Contrast'
def rgb(c):
 return [((int(c[i:i+2],16)/255+.055)/1.055)**2.4 for i in (0,2,4)]+[1]
def tone(c,k):
 return ''.join('%02x'%max(0,min(255,int(int(c[i:i+2],16)*k))) for i in (0,2,4))
def obj(n,data):
 a=bpy.data.objects.new(n,data);scene.collection.objects.link(a);return a
world=bpy.data.worlds.new('High blue sky');world.use_nodes=True;scene.world=world
bg=world.node_tree.nodes.get('Background');bg.inputs[0].default_value=rgb('D9EBFF');bg.inputs[1].default_value=.9
def sun(name,vec,c,p,ang):
 light=bpy.data.lights.new(name,'SUN'); light.energy=p;light.angle=math.radians(ang);light.color=rgb(c)[:3]
 a=obj(name,light);a.location=vec;a.rotation_euler=(-Vector(vec)).to_track_quat('-Z','Y').to_euler()
sun('Northwest sun 315 / 42',(-1,1,math.tan(math.radians(42))*sqrt(2)),'ffe1ad',5.4,7)
sun('Cool sky bounce',(0,-1,.55),'d4edff',1.15,45)
cam=bpy.data.cameras.new('Survey ortho');cam.type='ORTHO';scene.camera=obj('Map 53.13 degrees',cam)
scene.camera.location=(0,-30,40);scene.camera.rotation_euler=(math.acos(.8),0,0);cam.ortho_scale=16
scene.render.resolution_x=scene.render.resolution_y=1536
scene.render.resolution_percentage=100
mats={}
def mat(c):
 if c in mats:return mats[c]
 m=bpy.data.materials.new(c);m.use_nodes=True;m.diffuse_color=rgb(c);bs=m.node_tree.nodes.get('Principled BSDF')
 bs.inputs['Base Color'].default_value=rgb(c);bs.inputs['Roughness'].default_value=.78
 if c in ('f2b548','efbf61','cd8734'):bs.inputs['Metallic'].default_value=.42;bs.inputs['Roughness'].default_value=.35
 if c in ('ffbc4a','ffe793'):bs.inputs['Emission Color'].default_value=rgb(c);bs.inputs['Emission Strength'].default_value=1
 mats[c]=m;return m
batch=defaultdict(lambda:[[],[],[]]);layer='Courts'
def mesh(v,f,c,b=0):
 V,F,M=batch[(layer,b)];n=len(V);V.extend(v);F.extend([tuple(i+n for i in face) for face in f]);M.extend([c]*len(f) if isinstance(c,str) else c)
def flush():
 for (label,b),(v,f,m) in batch.items():
  data=bpy.data.meshes.new(label);data.from_pydata(v,[],f);data.update()
  ob=obj(label,data);ids={c:i for i,c in enumerate(dict.fromkeys(m))}
  for c in ids:data.materials.append(mat(c))
  data.polygons.foreach_set('material_index',[ids[c] for c in m])
  if b:
   be=ob.modifiers.new('Dressed edges','BEVEL');be.width=b;be.segments=2;be.use_clamp_overlap=False
 batch.clear()
def tr(x,y,u,v,a):return x+u*cos(a)-v*sin(a),y+u*sin(a)+v*cos(a)
faces=[(3,2,1,0),(4,5,6,7),(0,1,5,4),(1,2,6,5),(2,3,7,6),(3,0,4,7)]
def box(x,y,z,w,d,h,c,a=0,b=0):
 p=[tr(x,y,u*w*.5,v*d*.5,a) for u,v in [(-1,-1),(1,-1),(1,1),(-1,1)]]
 mesh([(u,v,z+k*h) for k in [0,1] for u,v in p],faces,c,b)
def beam(p,q,w,c,d=None,b=0):
 p,q=Vector(p),Vector(q);z=q-p
 if z.length<.0001:return
 a=z.to_track_quat('Z','Y');x=a@Vector((w/2,0,0));y=a@Vector((0,(d or w)/2,0))
 mesh([tuple(k+u*x+v*y) for k in (p,q) for u,v in [(-1,-1),(1,-1),(1,1),(-1,1)]],faces,c,b)
def cyl(x,y,z,r,h,c,n=10,rt=None,a=0,b=0):
 if rt is None:rt=r
 v=[(x+t*cos(a+i*2*pi/n),y+t*sin(a+i*2*pi/n),z+j*h) for j,t in enumerate([r,rt]) for i in range(n)]
 mesh(v,[tuple(reversed(range(n))),tuple(range(n,2*n))]+[(i,(i+1)%n,(i+1)%n+n,i+n) for i in range(n)],c,b)
def blob(x,y,z,r,c,h=None,sy=1,n=8):
 v=[];f=[];m=[];h=h or r
 for j,(t,k) in enumerate([(-.84,.52),(-.36,.96),(.22,1),(.72,.65),(.96,.22)]):
  for i in range(n):
   a=2*pi*(i+.32*(j%2))/n;l=U(.81,1.14)*r*k
   v.append((x+cos(a)*l,y+sin(a)*l*sy,z+h*(t+U(-.12,.12))))
   if j:
    u=(j-1)*n+i;w=(j-1)*n+(i+1)%n
    f.extend([(u,w,w+n),(u,w+n,u+n)]);m.extend([tone(c,C([.92,.96,1,1.03,1.09]))]*2)
 mesh(v,f+[tuple(reversed(range(n))),tuple(range(4*n,5*n))],m+[c,c])
wood='623822';dark='3b251d';gold='f2b548';stone='cdb289';ivory='ffedc6';green='128274';blue='135781';red='bd4221';onyx='243037'
def tree(x,y,r,z=0,kind=0):
 angle=U(0,pi);c=C(['518334','7d9e31','4c8b4a','a0ac39','467d38','669537']) if kind==0 else C(['eea12e','ce5d23','e5b632'])
 cyl(x,y,z,r*.14,r*1.65,wood,7,r*.08)
 for i in range(5):
  a=angle+i*2*pi/5;X=x+r*cos(a)*.49;Y=y+r*sin(a)*.49;h=z+r*U(1.3,1.85)
  beam((x,y,z+r*.69),(X,Y,h),r*.093,wood)
  blob(X,Y,h,r*U(.5,.71),tone(c,C([.86,1,1.1])),r*.75,n=6)
 blob(x,y,z+2.08*r,r*.72,tone(c,1.1),r*.78,n=7)
 if not s:
  for j in range(21):
   a=U(0,2*pi);rr=U(.46,1.17);X=x+rr*r*cos(a);Y=y+rr*r*sin(a)
   blob(X,Y,z+r*(2.75-.78*rr**2)+r*U(-.19,.14),U(.17,.39)*r,tone(c,U(.86,1.28)),r*U(.21,.43),n=5)
def pine(x,y,r,z=0,snow=False):
 cyl(x,y,z,r*.17,r*1.8,wood,7,r*.08);c=C(['1b5544','205c4c','366848','335f3b'])
 for i in range(5):
  t=1-i*.162;zz=z+r*(.55+i*.58);col=tone(c,1+i*.086)
  cyl(x,y,zz,.7*r*t,r*t*1.63,col,9,.009,i)
  for j in range(9):
   a=i+j*2*pi/9;w=U(.76,1.15)*t*r;h=zz+U(-.18,.17)*r
   p=(x+.16*w*cos(a),y+.16*w*sin(a),h+w*.91)
   ends=[]
   for da,k,dz in [(-.49,.48,.07),(-.25,.89,.02),(0,1.12,-.14),(.25,.89,.02),(.49,.48,.07)]:
    ends.append((x+k*w*cos(a+da),y+k*w*sin(a+da),h+dz*w))
   for l in range(4):
    q=ends[l];m=ends[l+1]
    mesh([p,q,m,(x,y,zz-.07*r)],[(0,1,2),(3,2,1)],['edf3ed' if snow else tone(col,U(.94,1.25)),tone(col,.71)])
   if i<4:
    for k in [-.23,.24]:
     X=x+.84*w*cos(a+k);Y=y+.84*w*sin(a+k)
     cyl(X,Y,h-.08*w,.21*w,.41*w,'e2f3f7' if snow else tone(col,U(.87,1.2)),5,.005)
 if snow:cyl(x,y,z+3.08*r,.26*r,.57*r,'effbfe',9,.01)
def crag(x,y,r,h,c,snow):
 n=11;V=[];F=[];M=[];a=U(0,6.28);dx=U(-.48,.38);dy=U(-.26,.39)
 ridges=[U(.7,1.24) for _ in range(n)]
 for j,(t,w) in enumerate([(-.11,1.03),(.33,.82),(.57,.59),(.75,.47),(.91,.29),(1,.12)]):
  for i in range(n):
   b=2*pi*i/n+a+U(-.075,.075);l=r*w*ridges[i]*U(.84,1.17);k=t+U(-.08,.08)
   V.append((x+dx*r*t+l*cos(b),y+dy*r*t+l*sin(b),h*k))
   if j:
    u=(j-1)*n+i;v=(j-1)*n+(i+1)%n
    F.extend([(u,v,v+n),(u,v+n,u+n)])
    for face in range(2):
     cap=snow and (j>=5 or (j==4 and i%3!=1))
     M.append(tone('e3edf7' if cap else c,U(.91,1.12)*(1 if cap else .81+j*.047)))
 mesh(V,F+[tuple(range(5*n,6*n))],M+['eff4f9' if snow else tone(c,1.13)])
# Eight projected world units per cell. The manifest and the renderer share this order.
names = """
oak oakWide linden lindenGold autumn groveOak
pine pineBlue fir firTall spruce spruceDark
cedar cedarTall cedarTwin palm palmPair palmYoung
dead deadFork snag charred charredFork ember
copse glade thicket spinney pinewood mixedWood
bush berry sage cactus saguaro pad
summit summitTwin summitWest summitEast ridge ridgeTwin
mesa spur volcano caldera lavaCone cinder
hill foothills duneHill duneRidge snowHill snowRidge
rocks boulders sandstone iceRock basalt reef
""".split()
assert len(set(names)) == len(names) == 60
os.makedirs(root+'/raw', exist_ok=True)
with open(root+'/raw/models.json','w') as file:
 json.dump(names,file)

def palm(x,y,r,lean):
 # Curved, segmented trunk with a crown of folded, tapering fronds.
 for j in range(10):
  t=j/10
  cyl(x+lean*t*t*r,y,t*2.75*r,(.18-.065*t)*r,.32*r,C(['a06b42','865332','be8950']),8,(.15-.06*t)*r)
 x+=lean*r
 for j in range(12):
  a=j*2.4; length=U(1.1,1.76)*r; lift=U(.19,.62)
  color=C(['578b35','719d2f','448543','9aba3a'])
  def tip(t,v):
   return (*tr(x,y,t*length,v*r*sin(pi*t),a),r*(2.73+lift*sin(pi*t)-.36*t-abs(v)*.6))
  for k in range(6):
   t=k/6
   for side in [-1,1]:
    mesh([tip(t,0),tip(t+.096,.24*side),tip((k+1)/6,.18*side),tip((k+1)/6,0)],
         [(0,1,2,3)],tone(color,1+side*.1))
 for i in range(4):
  blob(x+.18*r*cos(i*1.57),y+.18*r*sin(i*1.57),2.58*r,.18*r,'be8332')

def snag(x,y,r,burnt):
 bark='412e29' if burnt else '966540'
 p=(x,y,0)
 for j in range(5):
  q=(p[0]+U(-.23,.23)*r,p[1]+U(-.15,.15)*r,p[2]+.57*r)
  beam(p,q,(.34-.05*j)*r,bark)
  if j>0:
   for a in [j*2.13,j*2.13+pi]:
    u,v=tr(q[0],q[1],U(.45,.91)*r,0,a)
    elbow=(u,v,q[2]+r*U(.12,.48))
    beam(q,elbow,.13*r,bark)
    for side in [-1,1]:
     branch=(*tr(u,v,.4*r,.28*side*r,a),elbow[2]+U(.4,.72)*r)
     beam(elbow,branch,.072*r,bark)
     if burnt and I(0,4)==0: blob(*branch,.067*r,'ffbc4a')
  p=q
 for j in range(5):
  beam((x,y,.39*r),(*tr(x,y,.59*r,0,j*1.25),.02),.17*r,bark)

def volcano(x,y,style):
 # Build the crater as a ring, dark inner throat and sunlit magma pool.
 n=15; h=[3.68,2.92,4.04,3.38][style]; mouth=[.71,1.14,.52,.86][style]
 edge=[U(.84,1.14) for _ in range(n)]
 rings=[]
 for j,(w,z) in enumerate([(2.24,-.08),(1.73,.32),(mouth+.32,.78),(mouth,1),(mouth*.78,.86)]):
  ring=[]
  for i in range(n):
   a=2*pi*i/n; d=w*edge[i]
   ring.append((x+d*cos(a),y+d*sin(a),h*(z+U(-.05,.05))))
  rings.append(ring)
 for j in range(4):
  for i in range(n):
   a,b=rings[j],rings[j+1]; k=(i+1)%n
   c=tone(['58483e','625047','814c36','bf3e18'][j],U(.8,1.18))
   mesh([a[i],a[k],b[k],b[i]],[(0,1,2),(0,2,3)],[c,tone(c,1.11)])
   if j<3 and i in [1,6,9,12]:
    def line(row,t):
     return tuple(Vector(row[i]).lerp(Vector(row[k]),t)+Vector((0,0,.035)))
    mesh([line(a,.46),line(a,.54),line(b,.64),line(b,.4)],[(0,1,2,3)],'ff781d' if j<2 else 'ffbc4a')
 mesh(rings[-1], [tuple(range(n))], 'ffbc4a')
 for k in range(9):
  blob(x+U(-.4,.4)*mouth,y+U(-.4,.4)*mouth,.91*h,.16,'ffe793',.09)

def cactus(x,y,r):
 cyl(x,y,0,.24*r,3.4*r,'538348',10,.18*r)
 blob(x,y,3.4*r,.19*r,'639945')
 for j in [-1,1]:
  h=(1.46+j*.27)*r
  beam((x,y,h),(x+j*.58*r,y,h+.25*r),.29*r,'67983b')
  cyl(x+j*.58*r,y,h+.17*r,.16*r,.88*r,'7ba443',9,.14*r)
  blob(x+j*.58*r,y,h+1.04*r,.15*r,'e05823')

cam.ortho_scale=80
scene.render.resolution_x=3072
scene.render.resolution_y=5120
for i,key in enumerate(names):
 random.seed(3100+137*i)
 x=(i%6-2.5)*8
 y=((4.5-i//6)*8-1)/.8
 layer=key
 if i<6:
  tree(x,y,[1.17,1.39,1.01,1.24,1.18,1.32][i],0,int(i==4))
  if i==5: tree(x-1.05,y-.52,.72)
 elif i<15:
  pine(x,y,[1.18,1.23,.99,1.38,1.27,1.09,1.18,1.37,1.09][i-6],0,i>=12)
  if i in (10,14): pine(x-.87,y-.42,.76,0,i==14)
 elif i<18:
  palm(x,y,[1.12,1,.84][i-15],.52)
  if i==16: palm(x-.68,y-.35,.77,-.47)
 elif i<24:
  snag(x,y,[1.09,.94,.75][i%3],i>=21)
  if i%3==1: snag(x-1.1,y-.6,.62,i>=21)
 elif i<30:
  for j,(u,v) in enumerate([(-1.26,.34),(.08,.91),(1.38,.52),(-.56,-.46),(.87,-.72),(0,.1)]):
   conifer=(j*5+i)%6 < [0,1,2,3,6,4][i-24]
   fn=pine if conifer else tree
   fn(x+u+U(-.11,.11),y+v,U(.64,.91) if j!=5 else 1.11)
 elif i<33:
  for k in range(12):
   blob(x+U(-1,.95),y+U(-.6,.6),.46,U(.38,.74),C(['49763c','96b83d','66923c','91ad31']) if i!=32 else '799662')
  if i!=30:
   for k in range(18):blob(x+U(-1,1),y+U(-.65,.15),.99,.117,'ed5835' if i==31 else 'f9da64')
 elif i<35:
  cactus(x,y,1.13 if i==34 else 1)
  if i==33:
   cactus(x-1,y-.5,.57);cactus(x+.9,y+.48,.62)
 elif i==35:
  for u in [-1,0,1]:
   for j in range(3):
    xx=x+u*(.61+j*.27); zz=(.53+.78*j)*(1-abs(u)*.24)
    blob(xx,y,zz,.44,'75a040',.67,.55)
    if j==2:blob(xx,y,zz+.62,.16,'f05949')
 elif i<44:
  for u,v,r,h in [(-1.04,.31,1.07,U(2.12,3.15)),(.89,.12,1.24,U(1.68,3.45)),(0,0,1.51,U(3.98,4.72) if i<40 else U(2.66,3.91))]:
   crag(x+u,y+v,r,h,'847869' if i<40 else '998977',i<40)
  for k in range(16):blob(x+U(-1.5,1.5),y-U(.67,1.24),.16,U(.21,.43),C(['a49072','6a715a','b6a68e']))
 elif i<48:volcano(x,y,i-44)
 elif i<54:
  for dx,dy,r in [(-.68,.25,1.41),(.92,-.18,1.15),(-.4,-.67,.85)]:
   blob(x+dx*(-1 if i%2 else 1),y+dy,.075,r,['97b14e','e2b169','e0ebe9'][(i-48)//2],r*(1.1 if i%2 else .85),.82,12)
 else:
  for k in range(10):
   r=U(.34,.81)
   blob(x+U(-1.18,1.18),y+U(-.71,.71),r*.48,r,tone(['998876','81796b','d7a160','c2d6db','554944','698681'][i-54],U(.83,1.13)),r*(1.28 if i%2 else .96),n=6)
flush()
bpy.ops.mesh.primitive_plane_add(size=180,location=(0,0,-.002))
ground=bpy.context.object
ground.is_shadow_catcher=True
ground.data.materials.append(mat('cbb580'))
scene.render.filepath=root+'/raw/models.png'
bpy.ops.render.render(write_still=True)

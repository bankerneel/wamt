const {sin, cos, PI, min, max, abs, exp, hypot} = Math
const clamp = t => max(0, min(1, t))
function ease(a, b, x) {
  const t = clamp((x-a)/(b-a))
  return t*t*(3-2*t)
}

const common = `
precision highp float;
uniform vec4 view;
uniform vec3 light;
varying vec3 tint;
varying vec2 uv, screen;
varying float material;
`
const vertex = common + `
attribute vec3 position, color, data;
void main() {
  float z = position.z;
  float w = 1.-z*.32;
  vec2 q = position.xy+light.xy*z*.022;
  if (data.z < -.5) {
    w = 1.;
    z = -3.0;
    screen = q;
  } else {
    screen = vec2(.5,view.z)+q*view.xy/w;
  }
  gl_Position = vec4((screen-.5)*vec2(2.,-2.)*w, -.32*z, w);
  tint = color;
  uv = data.xy;
  material = data.z;
}
`
// Materials in order: desk, cut paper, spread, shadow, two prints, leaf,
// star, page edges, gate light, five coats and the bitten column.
const fragment = common + `
uniform sampler2D picture, midnight;
float grain() {
  vec3 a = fract(gl_FragCoord.xyx*vec3(.1031,.103,.0973));
  a += dot(a,a.yzx+33.33);
  return fract((a.x+a.y)*a.z)-.5;
}
float ink(float d) {
  return 1.-smoothstep(-.022,.022,d);
}
vec3 creature() {
  vec2 q = uv;
  float id = material-9.;
  vec3 coat = id<.5 ? vec3(.54,.245,.405) : id<1.5 ? vec3(.91,.405,.34) :
    id<2.5 ? vec3(.93,.69,.37) : id<3.5 ? vec3(.18,.56,.55) : vec3(.48,.39,.64);
  vec3 dark = vec3(.074,.065,.15), milk = vec3(1.,.963,.843);
  float head = length(q*vec2(1.+.17*q.y,1.))-.948;
  float cheek = length((q-vec2(.62,.1))*vec2(1.,1.1))-.498;
  float body = min(max(head,q.y-.75),cheek);
  float foot = length(vec2(abs(q.x)-.46,(q.y-.77)*1.42))-.235;
  float hand = length(vec2(abs(q.x)-.81,q.y-.4))-.188;
  float edge = min(min(body,foot),hand);
  vec3 c = mix(coat*.34,coat*.71,ink(foot));
  c = mix(c,coat*(.98-.21*q.y-.095*q.x),ink(body));
  c += vec3(.45,.29,.13)*ink(body)*exp(-abs(body)*17.)*max(0.,-q.y-.3*q.x);
  c += vec3(.14,.05,.01)*ink(cheek)*(.7-q.y);
  c = mix(c,coat*.54,ink(hand-.04));
  c = mix(c,coat*1.18,ink(hand));
  if (tint.z>.5) {
    vec2 s = (q-vec2(-.57,.35))*2.21;
    float cake = length(s)-.92;
    if (tint.z>1.5) cake = max(abs(s.x+.24*s.y)-.76,abs(s.y)-.78);
    float bite = min(length(s-vec2(.16,-.9)),length(s-vec2(.55,-.66)));
    cake = max(cake,.33-min(bite,length(s-vec2(.84,-.34))));
    float chip = min(length(s-vec2(-.46,-.24)),length(s-vec2(.14,.21)));
    chip = min(chip,length(s-vec2(-.29,.52)));
    vec3 fill = mix(vec3(1.,.69,.286),vec3(.41,.18,.12),ink(chip-.144));
    if (tint.z>1.5) fill = mix(vec3(.99,.72,.56),vec3(.56,.83,.92),step(.1,s.x));
    if (tint.z>2.5) fill = mix(vec3(.9,.5,.35),vec3(1.,.68,.44),step(.48,s.x));
    c = mix(c,vec3(.43,.21,.134),ink(cake-.092));
    c = mix(c,fill,ink(cake));
    c = mix(c,coat*1.19,ink(length(s-vec2(-.75,.41))-.34));
    edge = min(edge,cake-.04);
  }
  if (edge>.045) discard;
  c = mix(c,dark,ink(length((q-vec2(.055,.175))*vec2(.72,1.))-.067));
  for (int i=0;i<9;i++) {
    vec3 seed = fract((float(i)+id*13.+1.)*vec3(.437,.721,.337));
    vec2 at = vec2(.31)+(.5-seed.xy)*vec2(.83,.61);
    c = mix(c,vec3(1.,.788,.44),ink(length(q-at)-.034-.032*seed.z));
  }
  vec2 eye = q+vec2(.08,.313);
  eye.x += eye.x<0. ? .304 : -.304;
  float sleep = smoothstep(.15,.89,light.z);
  float lid = sleep*.58-.295;
  float white = max(length(eye)-.282,lid-eye.y);
  float line = max(abs(eye.y-.055+1.92*eye.x*eye.x)-.032,abs(eye.x)-.21);
  float open = 1.-smoothstep(.87,1.,sleep);
  c = mix(c,dark,ink(line)*(1.-open));
  c = mix(c,vec3(.32,.24,.29),ink(white-.033)*open);
  c = mix(c,milk*(1.-.15*exp(-abs(eye.y-lid)*21.)),ink(white)*open);
  vec2 iris = eye-tint.xy*.122;
  c = mix(c,dark,ink(length(iris)-.142)*ink(white)*open);
  c = mix(c,milk,ink(length(iris+vec2(.033,.047))-.029)*ink(white)*open);
  return mix(c,c*vec3(.57,.62,.83)+vec3(.02,.025,.09),light.z);
}
float stamp(float d) {
  return 1.-smoothstep(-.002,.002,d);
}
float paw(vec2 p) {
  float pad = length(p*vec2(1.2,1.))-.055;
  p.y = abs(p.y);
  float toes = min(length(p-vec2(-.05,.062)),length(p-vec2(-.082,.022)));
  return stamp(min(pad,toes-.02));
}
float spark(vec2 p, float r) {
  return stamp(dot(abs(p),vec2(1.5,1.))-r);
}
vec3 printPage(vec3 paper, vec2 page, float id) {
  vec2 p = vec2(abs(page.x)-.776,page.y-.51);
  p.y += .041*sign(page.x);
  float mark = 0., accent = 0.;
  if (id<.5) {
    vec2 trail = mat2(.82,.57,-.57,.82)*p;
    trail.y += .09*sin(7.*trail.x);
    float i = floor(trail.x/.17+.5);
    trail.x -= i*.17;
    trail.y += .06*cos(i*3.14159);
    mark = paw(trail);
    accent = stamp(length(trail-vec2(.03,.145))-.017)
           + stamp(length(trail-vec2(.065,.188))-.009);
  } else if (id<1.5) {
    vec2 q = p*vec2(1.14,.88);
    float cut = min(length(q-vec2(-.15,.052)),length(q-vec2(-.099,.136)));
    cut = min(cut,length(q-vec2(-.012,.17)));
    float biscuit = max(length(q)-.158,.059-cut);
    float chips = min(length(q-vec2(.081,.05)),length(q-vec2(-.055,-.088)));
    chips = min(chips,min(length(q-vec2(.047,-.072)),length(q+vec2(.043,.006))));
    mark = .58*stamp(biscuit)+stamp(abs(biscuit-.013)-.003);
    accent = stamp(chips-.023)+stamp(length(q-vec2(-.118,.13))-.019);
    float ray = abs(fract(atan(q.y,q.x)*2.865+.5)-.5);
    accent += stamp(max(abs(length(q)-.239)-.033,ray-.041));
  } else if (id<2.5) {
    vec2 q = mat2(.86,-.51,.51,.86)*p;
    q.x -= .1*sin(q.y*6.);
    mark = stamp(abs(q.x)-.005);
    q.y += .046*sign(q.x);
    q.x = abs(q.x);
    q.y = mod(q.y+.076,.152)-.076;
    vec2 l = q-vec2(.069,.011);
    l.y -= l.x*.53;
    float leaf = length(vec2(l.x,abs(l.y)+.046))-.085;
    mark += .84*stamp(leaf)*(1.-stamp(abs(l.y)-.003));
    accent = stamp(length(q-vec2(.15,-.05))-.016);
  } else if (id<3.5) {
    vec2 q = mat2(.86,.51,-.51,.86)*p;
    float wing = max(abs(q.y)-.37*(q.x+.208),q.x+.43*abs(q.y)-.174);
    mark = stamp(wing)*(.54+.46*step(0.,q.y));
    accent = stamp(max(wing,abs(q.y+.078*(q.x+.208))-.004));
    vec2 loop = (q-vec2(.27,-.138))*vec2(.9,1.);
    mark += stamp(abs(length(loop)-.119)-.004)*step(.42,fract(atan(loop.y,loop.x)*2.4));
  } else {
    vec2 q = p*vec2(1.14,.88);
    mark = stamp(max(length(q)-.168,.154-length(q+vec2(.069,-.04))));
    accent = spark(q+vec2(.062,-.025),.067)+spark(q+vec2(.16,-.122),.036);
    mark += stamp(abs(length(q)-.216)-.0025);
  }
  accent += spark(p-vec2(-.133,.307),.045)+spark(p-vec2(.062,-.329),.035);
  accent += stamp(length(p-vec2(.14,.267))-.013)+stamp(length(p+vec2(.176,.255))-.01);
  // A smaller trail crosses the part normally hidden under the picture.
  if (id>.5 && p.x<-.29) {
    vec2 trail = mat2(.94,.34,-.34,.94)*(p+vec2(.52,-.068));
    float stepNo = floor(trail.x/.15+.5);
    trail -= vec2(stepNo*.15,.046*cos(stepNo*3.14159));
    mark += .65*paw(trail*1.35);
    accent += stamp(length(trail-vec2(.04,.098))-.011);
  }
  vec3 dye = id>1.5 && id<3.5 ? vec3(.36,.25,.14) : vec3(.11,.31,.42);
  return paper*(1.-dye*min(1.,mark)*.72-vec3(.08,.22,.36)*min(1.,accent));
}
void main() {
  vec2 d = screen-vec2(.16,.55)-light.xy*.07;
  float lamp = exp(-dot(d,d)*2.4);
  vec3 c = tint;
  float alpha = 1.;
  if (material < -.5) {
    float wood = sin(uv.y*391.+sin(uv.x*5.+uv.y*32.)*2.);
    c = vec3(.111,.069,.144)+vec3(.39,.20,.11)*lamp*smoothstep(.08,.61,screen.y);
    c += wood*.006;
    c *= 1.-.58*smoothstep(view.w-.044,view.w+.036,screen.y)*(1.-smoothstep(view.w+.04,view.w+.14,screen.y));
  } else if (material < .5) {
    c *= vec3(.73,.68,.71)+lamp*vec3(.39,.37,.29);
  } else if (material < 1.5) {
    float x = abs(uv.x);
    float fold = .32*exp(-x*17.)+.31*exp(-x*180.);
    float edge = .12*exp(-abs(uv.y)*90.);
    float rule = abs(uv.y-.047);
    edge += .25*(1.-smoothstep(.001,.004,min(rule,abs(rule-.012))));
    edge += .24*smoothstep(.29,.9,uv.y)+.085*smoothstep(.47,.89,x);
    c *= (1.-fold-edge)*(.49+.58*lamp);
    if (view.x<.7) c = printPage(c,uv,(material-1.)*16.);
    c += vec3(.04,.014,.018)*exp(-abs(x-.13)*13.);
  } else if (material < 2.5) {
    alpha = tint.r*pow(max(0.,1.-dot(uv,uv)),2.);
    c = vec3(.114,.048,.105);
  } else if (material < 3.5) {
    c *= texture2D(picture,uv).rgb;
  } else if (material < 4.5) {
    c *= texture2D(midnight,uv).rgb;
  } else if (material < 5.5) {
    float back = gl_FrontFacing ? 1. : 0.;
    vec2 page = vec2(uv.x*(1.-2.*back),uv.y);
    if (view.x>.7) page.y -= .33;
    c = printPage(c,page,(material-5.)*16.+back);
    c *= .84+.22*lamp;
    c *= 1.-.69*(1.-smoothstep(.21,.48,screen.y));
  }
  if (material > 13.5) {
    float bite = min(length(uv-vec2(.006,.021)),length(uv-vec2(.027,.014)));
    if (min(bite,length(uv-vec2(.042,-.003)))<.014) discard;
    c *= vec3(.73,.68,.71)+lamp*vec3(.39,.37,.29);
    c *= 1.+.3*stamp(uv.y-.005);
  } else if (material > 8.5) {
    c = creature();
  } else if (material > 7.5) {
    alpha = .82*pow(max(0.,1.-dot(uv,uv)),2.);
  } else if (material > 6.5) {
    float line = fract(uv.y*7.);
    c *= (.72+.31*lamp-.29*uv.y)*(.72+.28*smoothstep(.0,.53,line));
  }
  if (material < 2.5 || (material>6.5 && material<8.5)) c = mix(c,c*vec3(.28,.39,.65)+vec3(.024,.033,.106),light.z);
  gl_FragColor = vec4(c+grain()*(material<2.5?.027:.009),alpha);
}
`

const ivory = 0xfff6dd, sand = 0xecd29e, gold = 0xffc46c, ink = 0x17304a
const coral = 0xe6805a, rose = 0xc45d61, teal = 0x3f7284, plum = 0x7d466a
const colors = [0x9fcde3, 0xbcd3d2, sand, 0xf4bf7a, coral, rose, plum]
const heights = [.13,.14,.15,.14,.06,.16,.22]
const counts = [2,4,1,3,2]

export function createBook(gl, options) {
  const program = gl.createProgram()
  function attach(type, source) {
    const shader = gl.createShader(type)
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader))
    gl.attachShader(program, shader)
    gl.deleteShader(shader)
  }
  attach(gl.VERTEX_SHADER, vertex)
  attach(gl.FRAGMENT_SHADER, fragment)
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program))
  const view = gl.getUniformLocation(program, 'view')
  const light = gl.getUniformLocation(program, 'light')
  const picture = gl.getUniformLocation(program, 'picture')
  const midnight = gl.getUniformLocation(program, 'midnight')
  const attrs = ['position','color','data'].map(n => gl.getAttribLocation(program, n))
  const buffer = gl.createBuffer()
  const vertices = new Float32Array(9*3*2048)
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.bufferData(gl.ARRAY_BUFFER, vertices.byteLength, gl.DYNAMIC_DRAW)
  let disposed = false
  function bind(i, texture) {
    gl.activeTexture(gl.TEXTURE2+i)
    gl.bindTexture(gl.TEXTURE_2D, texture)
  }
  const textures = [...options.pages, options.dark].map((url, i) => {
    const tex = gl.createTexture()
    bind(i, tex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
    const pixel = i===5 ? [30,35,73,255] : [255,246,221,255]
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(pixel))
    options.load(url).then(img => {
      if (disposed) return
      bind(i, tex)
      if (img.data) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, img.width, img.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, img.data)
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img)
      gl.generateMipmap(gl.TEXTURE_2D)
      options.changed()
    }).catch(() => {})
    return tex
  })

  let sx, sy, base, phone, near, far, dx, dy, tracking, opening, flip
  let width, height, lastCard
  function resize(w, h, ratio) {
    width = w
    height = h
    phone = w<h
    sx = min(phone ? .9 : .56, .84*h/w)
    sy = sx*w/h
    base = (phone ? .32 : .29)+.625*sy
    const front = (.948-base)/sy
    near = front/(.57+.262*front)
    const back = max(.18,(base-(phone ? .414 : .46))/sy)
    far = -back/(.57-.262*back)
  }

  // Local y points down a cutout. Rotate its foot from the page toward the viewer.
  const flat = .963
  // Reserve the start of the stream for shadows, drawn without depth writes.
  const shadowSpace = 20*6*9
  let shadowEnd, paperEnd
  let ox, oy, oz, ca, sa, n, red, green, blue, kind
  function hinge(x, d, h=0, angle=flat) {
    ox = x
    oy = .57*d-.822*h
    oz = .822*d+.57*h
    ca = cos(angle)
    sa = sin(angle)
  }
  function paint(c, shade=1, material=0) {
    red = (c>>16)*shade/255
    green = (c>>8&255)*shade/255
    blue = (c&255)*shade/255
    kind = material
  }
  function point(x, y, z, u=0, v=0, shade=1) {
    vertices[n++] = ox+x
    vertices[n++] = oy+ca*y-sa*z
    vertices[n++] = oz+sa*y+ca*z
    vertices[n++] = red*shade
    vertices[n++] = green*shade
    vertices[n++] = blue*shade
    vertices[n++] = u
    vertices[n++] = v
    vertices[n++] = kind
  }
  function repeat(offset) {
    vertices.copyWithin(n,n-offset,n-offset+9)
    n += 9
  }
  function rect(x, y, w, h, z=0, u=0, v=0, r=1, b=1) {
    point(x,y,z,u,v)
    point(x+w,y,z,r,v)
    point(x+w,y+h,z,r,b)
    repeat(27)
    repeat(18)
    point(x,y+h,z,u,b)
  }
  function box(x,y,w,h,z,t,c,shade=1) {
    paint(c,shade)
    rect(x,y,w,h,z)
    paint(c,shade*.57)
    for (let k=0;k<2;k++) {
      const a = x+w*k, b = y+h*k
      point(a,y,z)
      point(a,y+h,z)
      point(a,y+h,z-t)
      repeat(27)
      repeat(18)
      point(a,y,z-t)
      point(x,b,z)
      point(x+w,b,z)
      point(x+w,b,z-t)
      repeat(27)
      repeat(18)
      point(x,b,z-t)
    }
  }
  function disc(x,y,r,z,c,ry=r,steps=32,shade=1) {
    paint(c,shade)
    for (let i=0;i<steps;i++) {
      const a = i*2*PI/steps, b = (i+1)*2*PI/steps
      point(x,y,z)
      point(x+r*cos(a),y+ry*sin(a),z)
      point(x+r*cos(b),y+ry*sin(b),z)
    }
  }
  function strip(x,y,a,b,w,z,c,shade=1) {
    const s = w*.5/hypot(x-a,y-b)
    const u = (y-b)*s, v = (a-x)*s
    paint(c,shade)
    point(x+u,y+v,z)
    point(a+u,b+v,z)
    point(a-u,b-v,z)
    repeat(27)
    repeat(18)
    point(x-u,y-v,z)
  }
  function shadow(x,d,w,h,strength,z=.004) {
    const end = n
    n = shadowEnd
    paint(0xffffff,strength,2)
    rect(x-w,d-h,2*w,2*h,z,-1,-1)
    shadowEnd = n
    n = end
  }
  function pop(i) {
    const t = clamp((opening-.035*(i*3%7))/.79)
    return ease(0,.85,t)+.103*sin(PI*ease(.54,1,t))
  }
  function pageHeight(x) {
    return -.069*exp(-abs(x)*16)-.059*x*x
  }
  function book(left,right) {
    hinge(0,0,0,0)
    paint(ink,1,-1)
    rect(0,0,1,1)
    hinge(0,0)
    box(-1.32,near-.04,2.64,.082,-.119,.034,plum)
    paint(plum)
    rect(-1.32,far-.16,2.64,.23,-.116)
    for (let i=0;i<64;i++) {
      const x = (i-32)*.04, r = x+.04
      const a = pageHeight(x), b = pageHeight(r)
      paint(0xffe6b9,1,1+(x<0 ? left : right)/16)
      point(x,far,a,x,near-far)
      point(r,far,b,r,near-far)
      point(r,near,b,r,0)
      repeat(27)
      repeat(18)
      point(x,near,a,x,0)
      paint(sand,1,7)
      point(x,near,a,0,0)
      point(r,near,b,1,0)
      point(r,near,-.119,1,1)
      repeat(27)
      repeat(18)
      point(x,near,-.119,0,1)
    }
    // A silk marker comes out of the binding.
    paint(rose)
    const end = near+.114
    rect(-.041,near-.012,.082,.064,-.053)
    point(-.041,near+.052,-.053)
    point(.041,near+.052,-.053)
    point(0,end-.052,-.09)
    for (let s=-1;s<=1;s+=2) {
      point(.041*s,near+.052,-.053)
      point(0,end-.052,-.09)
      point(.041*s,end,-.09)
    }
    paperEnd = n
    shadow(.21,.116,.86,.318,.48*opening)
    shadow(.015,.013,.73,.071,.87*opening)
    if (flip) shadow(.8*cos(flip)+.21*sin(flip),0,1.14,1.7,.83*sin(flip))
  }

  // Integrate tangent angles along the curl so the sheet keeps its length.
  function leaf(left) {
    if (!flip) return
    hinge(0,0)
    const bend = sin(flip), sweep = bend*(phone ? .38 : .91)
    let x = 0, z = -.07
    for (let i=0;i<80;i++) {
      const t = i/80
      const angle = flip+bend*(1.04*cos(t*PI)-.54)
      const a = x+.016*cos(angle)
      const b = z+.016*sin(angle)+(1-bend)*(pageHeight(a)-pageHeight(x))
      const shade = .78+.21*cos(angle-.82)+.12*sin(7*t)
      paint(0xffe7ba,shade,5+left/16)
      point(x,far,z,t*1.28,near-far)
      point(a,far,b,(t+.0125)*1.28,near-far)
      point(a,near+sweep*(t+.0125),b,(t+.0125)*1.28,0)
      repeat(27)
      repeat(18)
      point(x,near+sweep*t,z,t*1.28,0)
      paint(sand,shade*.65)
      point(x,near+sweep*t,z)
      point(a,near+sweep*(t+.0125),b)
      point(a,near+sweep*(t+.0125),b-.008)
      repeat(27)
      repeat(18)
      point(x,near+sweep*t,z-.008)
      x = a
      z = b
    }
  }

  // Project the frame at local z=0 with the same hinge and divide as the shader.
  // Each CSS pixel down the link adds a constant to x, y and w before division.
  function project(f) {
    const scale = sy*height
    const x = width*.5, y = base*height
    const z = oz-sa*.643-.064*(1-f)
    const w = 1-.32*z, dw = -.32*sa/scale
    const matrix = [
      f,0,0,0,
      x*dw+dx*.022*sa,y*dw+ca+dy*.022*sa,0,dw,
      0,0,1,0,
      x*w+scale*(-.518*f+dx*.022*z),
      y*w+scale*(oy-ca*.643+.09*(1-f)+dy*.022*z),0,w
    ]
    if (lastCard && matrix.every((v,i) => v===lastCard[i])) return
    lastCard = matrix
    options.project(1.036*sx*width,.658*scale,matrix)
  }

  function card(night) {
    hinge(0,0,.009,flat*(1-pop(0)))
    box(-.518,-.643,1.036,.658,-.022,.022,ivory)
    paint(ivory)
    rect(-.518,-.643,1.036,.018,0)
    rect(-.518,0,1.036,.015,0)
    rect(-.518,-.625,.018,.625,0)
    rect(.5,-.625,.018,.625,0)
    paint(0x443244)
    rect(-.5,-.625,1,.625,-.021)
    for (let i=0;i<25;i++) {
      const angle = PI*ease(i*.028,i*.028+.32,night)
      const a = cos(angle), b = sin(angle), x = (i-12)*.04
      const k = a<0 ? -1 : 1
      const w = .02001*abs(a), z = .02*b*k
      const u = i/25, r = (i+1)/25
      paint(0xffffff,1-.33*b+.12*sin(angle*2),k===1 ? 3 : 4)
      point(x-w,-.625,.004+z,u,0)
      point(x+w,-.625,.004-z,r,0)
      point(x+w,0,.004-z,r,1)
      repeat(27)
      repeat(18)
      point(x-w,0,.004+z,u,1)
      if (b>.001) {
        paint(sand)
        const edge = x-w*k
        point(edge,-.625,.004+abs(z))
        point(edge,0,.004+abs(z))
        point(edge-.004*b,0,.004+abs(z)-.004*abs(a))
        repeat(27)
        repeat(18)
        point(edge-.004*b,-.625,.004+abs(z)-.004*abs(a))
      }
    }
  }

  // Reuse the color channels for the gaze and the snack on each cutout.
  function face(id,x,y,r,z,side,food=0,gaze=0,down=-.58,bottom=1) {
    const w = 1-.32*(oz+sa*y+ca*z)
    const tx = dx*.5*w/sx-ox-x
    const ty = (dy*.5+.5-base)*w/sy-oy-ca*y+sa*z
    const dist = max(r,hypot(tx,ty))
    red = side*(tracking ? tx/dist : gaze)
    green = tracking ? ty/dist : down
    blue = food
    kind = 9+id
    rect(x-1.19*r,y-r,2.38*r,(1+bottom)*r,z,-1.19*side,-1,1.19*side,bottom)
  }
  function friend(i,x,d,r,flag) {
    const t = pop(i+1)
    hinge(0,0)
    shadow(x+r*.55,d+r*.28,2*r,r,.64)
    shadow(x,d,r*1.45,r*.45,.92,.006)
    hinge(x,d,.008,flat*(1-t)+.085*t)
    if (flag) {
      const a = flag*r*.81, b = flag*r*(phone ? 1.09 : 1.24)
      const top = i===0 ? (phone ? 2.13 : 2.39) : phone ? 2.19 : 2.84
      strip(a,-r*.48,b,-r*top,.079*r,.009,ink)
      paint(i===1 ? gold : rose)
      point(b,-r*top,.01)
      point(b+flag*r*.89,-r*(top-.39),.01)
      point(b-flag*r*.132,-r*(top-.65),.01)
    }
    face(i,0,-r,r,.012,flag ? -flag : Math.sign(x),flag ? 0 : 1,-x)
  }
  function now() {
    if (phone) {
      friend(3,-.343,near*.42,.103,1)
      friend(1,.29,near*.44,.113,-1)
      friend(4,-.037,near*.45,.12,0)
      friend(2,-.218,near*.76,.111,0)
      friend(0,.118,near*.83,.13,1)
    } else {
      friend(3,-.726,-.365,.118,-1)
      friend(1,.736,-.405,.116,1)
      friend(2,-.697,.022,.099,0)
      friend(4,.664,.057,.103,0)
      friend(0,-.304,near*.97,.066,-1)
    }
  }

  function spend() {
    for (let i=0;i<7;i++) {
      const x = (i-3)*(phone ? .118 : .202)
      const w = phone ? .091 : .15, d = near*(phone ? .83 : .91)
      const t = pop(i), h = heights[i]*(phone ? 1.53 : .86)
      hinge(0,0)
      shadow(x+.032,d,w*1.24,.095,.74)
      hinge(x,d,.004,flat*(1-t)+t*.16)
      if (i===4) {
        paint(coral,1,14)
        rect(-w/2,-h,w,h,0,0,0,w,h)
      } else {
        box(-w/2,-h,w,h,0,.048*t,colors[i])
        paint(colors[i],1.3)
        rect(-w/2,-h,w,.005,.001)
      }
      paint(colors[i],.73)
      point(w/2,-h,0)
      point(w/2,0,0)
      point(w/2+.022*t,0,-.018*t)
      repeat(27)
      repeat(18)
      point(w/2+.022*t,-h+.01,-.018*t)
      if (i===4) {
        const r = phone ? .063 : .046
        face(3,w*(phone ? .04 : .16),-h-r*.88,r,.006,1,3,-.44,.86)
        for (let j=0;j<3;j++) {
          disc(-w*.5+.008*j,-h+.013-.012*j,.004,.008,j===1 ? gold : coral,.004,6)
        }
      }
      if (i===6) {
        for (let j=0;j<9;j++) {
          const a = PI*(j/8-1)
          strip(.058*cos(a),-h-.031+.058*sin(a),.071*cos(a),-h-.031+.071*sin(a),.006,.002,gold)
        }
        disc(0,-h-.031,.052,.003,ivory)
        disc(0,-h-.031,.041,.005,gold)
      }
    }
  }
  function node(x,y,r,c,z) {
    disc(x,y+.006,r,z,ink)
    disc(x,y,r,z+.002,ivory)
    disc(x,y,r*.87,z+.003,c)
    disc(x,y,r*.19,z+.005,gold)
  }
  function tree() {
    const d = near*(phone ? .85 : .95)
    hinge(0,0)
    shadow(0,d,.85,.15,.72)
    const root = phone ? -.063 : -.014
    for (let i=-1;i<=1;i++) {
      const t = pop(i+2), x = phone ? i*.272 : i*.52
      const y = phone ? -.236 : -.12
      hinge(0,d,.008,flat*(1-t))
      strip(0,root,x,y,.038,0,teal)
      strip(0,root,x,y,.02,.002,sand)
      for (let s=-1;s<=1;s+=2) {
        const a = x+s*(phone ? .074 : i ? .092 : .157)+(phone ? 0 : i*.082)
        const b = y-(phone ? .136 : i ? (s*i>0 ? .102 : .198) : .008)*pop(i+4+s)
        strip(x,y,a,b,.024,.003,teal)
        strip(x,y,a,b,.012,.004,sand)
        node(a,b,phone ? .043 : .033,coral,.006)
      }
      node(x,y,phone ? .058 : .045,plum,.014)
    }
    hinge(0,d,.008,flat*(1-pop(0)))
    face(0,0,root,phone ? .104 : .079,.024,-1,0,.31,-.91)
  }
  function roads() {
    const w = phone ? .236 : .438
    for (let s=-1;s<=1;s+=2) {
      hinge(0,0)
      for (let lane=0;lane<3;lane++) {
        const radius = lane===0 ? .041 : lane===1 ? .032 : .003
        const z = .005+lane*.001
        paint(lane===0 ? ink : lane===1 ? teal : ivory)
        let x = 0, y = 0, u = radius, v = 0
        for (let i=1;i<=48;i++) {
          const f = i/48, a = w*s*sin(PI*f)**2, b = f*near
          const slope = w*s*PI*sin(2*PI*f)/near
          const r = radius/hypot(1,slope), t = -slope*r
          if (lane<2 || i%3===1) {
            point(x+u,y+v,z)
            point(x-u,y-v,z)
            point(a-r,b-t,z)
            repeat(27)
            repeat(18)
            point(a+r,b+t,z)
          }
          x = a
          y = b
          u = r
          v = t
        }
      }
      const d = near*.65, t = pop(s+2)
      const h = phone ? .223 : .117
      shadow(s*w+.058,d+.03,.21,.115,.64,.009)
      if (s<0) {
        paint(gold,1,8)
        rect(-w*.79-.107,d-.102,.214,.204,.01,-1,-1)
      }
      hinge(s*w*.79,d,.013,flat*(1-t))
      const c = s<0 ? teal : rose
      for (let j=-1;j<=1;j+=2) {
        box(.099*j-.014,-h,.028,h,.005,.024,c)
        box(.099*j-.022,-.027,.044,.027,.013,.04,ink)
      }
      box(-.127,-h,.254,.035,.014,.037,c)
      if (s>0) {
        for (let j=-2;j<=2;j++) box(j*.032-.01,-h+.033,.02,h-.033,.001,.012,plum)
        box(-.093,-h*.5,.186,.024,.012,.027,rose)
      } else {
        for (let j=-1;j<=1;j+=2) {
          box(.055*j-.033,-h+.035,.066,.012,.018,.014,gold)
          paint(gold,1,6)
          rect(j*.099-.006,-h,.012,.091,.012)
        }
      }
      disc(0,-h+.01,.033,.02,ink)
      disc(0,-h+.01,.024,.021,s<0 ? gold : rose)
      if (s>0) {
        const r = phone ? .079 : .066
        face(2,.125,-r*.87,r,.034,1,2,-.91,-.34)
      }
      if (s<0) disc(0,-h+.01,.015,.022,ivory)
    }
  }
  function board(night) {
    const w = phone ? .14 : .204
    for (let i=0;i<5;i++) {
      const x = (i-2)*w*1.19, d = near*(phone ? .84 : .974), t = pop(i)
      hinge(0,0)
      shadow(x+.038,d,w,.126,.82)
      hinge(x,d,.008,flat*(1-t)+.19*t)
      const c = i%2 ? teal : 0x235066
      box(-w/2,-.065,w,.065,-.084,.012,c)
      for (let s=-1;s<=1;s+=2) box(s*w*.47-.005,-.065,.01,.065,0,.09,c)
      for (let j=0;j<counts[i];j++) {
        const h = (phone ? .204 : .119)+(phone ? .031 : .017)*(counts[i]-1-j)
        const a = -.41*w+.009*sin(j*4+i), z = -.077+.019*j
        box(a,-h,w*.82,h,z,.006,colors[(i+j+2)%7])
        paint(colors[(i+j+2)%7])
        rect(a+.007,-h-.012,w*.32,.014,z)
        paint(ivory)
        rect(a+.012,-h+.012,w*.27,.007,z+.001)
        paint(ink,.86)
        rect(a+.012,-h+.029,w*.53,.003,z+.001)
        rect(a+.012,-h+.038,w*.36,.003,z+.001)
      }
      const lip = phone ? .112 : .062
      const peek = i===2 ? 1 : ease(.04+.055*i,.64+.055*i,night)
      if (peek) {
        const r = w*(phone ? .436 : .306)
        const bottom = 1.34*peek-1
        face(i,0,-lip-r*bottom,r,.001,i%2 ? -1 : 1,0,-.62,-.58,bottom+.04)
      }
      box(-w/2,-lip,w,lip,.006,.01,c)
      paint(0x9fcde3)
      rect(-w/2,-lip,w,.005,.007)
      box(-w*.194,-lip*.72,.388*w,.027,.012,.005,sand)
      paint(ink)
      rect(-w*.125,-lip*.72+.009,w*.25,.009,.014)
    }
  }
  function stars(p,time) {
    hinge(0,0,0,0)
    // On a phone the threads hang in the margins, beside the words.
    for (let i=0;i<(phone ? 4 : 8);i++) {
      const t = ease(.918+.007*(i%5),.984+.004*(i%5),p)
      if (!t) continue
      const s = i%2 ? 1 : -1
      const x = s*(.5-(phone ? .012+.018*(i>>1) : .042+.046*(i>>1)))/sx
      const y = ((phone ? .286-.01*(i>>1) : .36+.071*(i%4))-.72*(1-t)-base)/sy
      const r = (.024+.009*cos(i*7))*(phone ? .7 : 1)
      const a = x+.009*sin(time+i)
      strip(x,-base/sy,a,y,phone ? .003 : .0018,0,sand)
      for (let j=0;j<10;j++) {
        const b = j*PI/5-PI/2+.13*sin(time+i)
        const l = j%2 ? r*.45 : r, m = j%2 ? r : r*.45
        paint(j%2 ? ivory : gold,1,6)
        point(a,y,.001)
        point(a+l*cos(b),y+l*sin(b),.001)
        point(a+m*cos(b+PI/5),y+m*sin(b+PI/5),.001)
      }
    }
  }
  const pieces = [now,spend,tree,roads,board]
  function draw(state) {
    if (disposed) return
    const {p,pointer,time} = state
    tracking = pointer.on
    dx = pointer.x*pointer.on
    dy = pointer.y*pointer.on
    const index = min(4,max(0,Math.floor((p-.02)/.17)))
    const start = .05+index*.17
    const since = p-start
    let turn = 0
    if (index>0 && since<0) turn = (since+.06)/.06
    if (index<4 && since>.11) turn = (since-.11)/.06
    flip = turn>.18 && turn<.82 ? PI*ease(.18,.82,turn) : 0
    opening = index===0 && p<.04 ? .319+.681*p/.04 :
      turn>0 ? clamp((abs(turn-.5)-.115)/.385) : 1
    const night = clamp((p-.9)*10)
    shadowEnd = 0
    n = shadowSpace
    // During a turn the exposed pages stay put until the leaf lands.
    const left = flip && since<0 ? index-1 : index
    book(left,flip ? left+1 : left)
    if (opening>0) {
      const first = n
      const before = shadowEnd
      const f = ease(0,.16,opening)
      card(night)
      if (options.project) project(f)
      pieces[index](night)
      // The last fold draws the flat inserts into the binding.
      if (f<1) {
        for (let j=before;j<shadowEnd;j+=9) vertices[j+3] *= f*f*f
        for (let j=first;j<n;j+=9) {
          vertices[j] *= f
          vertices[j+1] += .09*(1-f)
          vertices[j+2] -= .064*(1-f)
        }
      }
    }
    leaf(left)
    stars(p,time)
    gl.useProgram(program)
    gl.enable(gl.DEPTH_TEST)
    gl.depthFunc(gl.LEQUAL)
    gl.depthMask(true)
    gl.disable(gl.CULL_FACE)
    gl.enable(gl.BLEND)
    gl.blendEquation(gl.FUNC_ADD)
    gl.blendFuncSeparate(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA,gl.ONE,gl.ONE_MINUS_SRC_ALPHA)
    gl.clear(gl.DEPTH_BUFFER_BIT)
    gl.bindBuffer(gl.ARRAY_BUFFER,buffer)
    gl.bufferSubData(gl.ARRAY_BUFFER,0,vertices)
    for (let i=0;i<3;i++) {
      gl.enableVertexAttribArray(attrs[i])
      gl.vertexAttribPointer(attrs[i],3,gl.FLOAT,false,36,i*12)
    }
    bind(index,textures[index])
    bind(5,textures[5])
    gl.uniform1i(picture,index+2)
    gl.uniform1i(midnight,7)
    gl.uniform4f(view,sx,sy,base,base+sy*far*.57/(1-.262*far))
    gl.uniform3f(light,dx,dy,ease(0,1,night))
    gl.drawArrays(gl.TRIANGLES,shadowSpace/9,(paperEnd-shadowSpace)/9)
    gl.depthMask(false)
    gl.drawArrays(gl.TRIANGLES,0,shadowEnd/9)
    gl.depthMask(true)
    gl.drawArrays(gl.TRIANGLES,paperEnd/9,(n-paperEnd)/9)
    for (let i=0;i<3;i++) gl.disableVertexAttribArray(attrs[i])
    gl.disable(gl.BLEND)
  }
  function destroy() {
    disposed = true
    for (const tex of textures) gl.deleteTexture(tex)
    gl.deleteProgram(program)
    gl.deleteBuffer(buffer)
  }
  return {resize,draw,destroy}
}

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
// star, page edges and the pool of light under the open gate.
const fragment = common + `
uniform sampler2D picture, midnight;
float grain() {
  vec3 a = fract(gl_FragCoord.xyx*vec3(.1031,.103,.0973));
  a += dot(a,a.yzx+33.33);
  return fract((a.x+a.y)*a.z)-.5;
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
    vec2 page = vec2(x,uv.y);
    float arc = length((page-vec2(.78,.64))*vec2(1.,.85));
    float foil = 1.-smoothstep(.001,.0035,abs(arc-.2));
    c *= 1.-.22*foil*smoothstep(.52,.63,x);
    c += vec3(.04,.014,.018)*exp(-abs(x-.13)*13.);
  } else if (material < 2.5) {
    alpha = tint.r*pow(max(0.,1.-dot(uv,uv)),2.);
    c = vec3(.114,.048,.105);
  } else if (material < 3.5) {
    c *= texture2D(picture,uv).rgb;
  } else if (material < 4.5) {
    c *= texture2D(midnight,uv).rgb;
  } else if (material < 5.5) {
    c *= .84+.22*lamp;
    c *= 1.-.69*(1.-smoothstep(.21,.48,screen.y));
  }
  if (material > 7.5) {
    alpha = .82*pow(max(0.,1.-dot(uv,uv)),2.);
  } else if (material > 6.5) {
    float line = fract(uv.y*7.);
    c *= (.72+.31*lamp-.29*uv.y)*(.72+.28*smoothstep(.0,.53,line));
  }
  if (material < 2.5 || material>6.5) c = mix(c,c*vec3(.28,.39,.65)+vec3(.024,.033,.106),light.z);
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
  const vertices = new Float32Array(9*3*3584)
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

  let sx, sy, base, phone, near, far, dx, dy, opening, flip
  function resize(w, h, ratio) {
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
  function book() {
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
      paint(0xffe6b9,1,1)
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
    if (!phone) {
      for (let s=-1;s<=1;s+=2) {
        for (let i=0;i<6;i++) {
          const a = i*1.047+.32
          const x = s*(.78+.2*cos(a)), y = near-.64+.235*sin(a)
          const r = i%2 ? .011 : .024
          const z = pageHeight(x)+.005
          paint(0xd6ad72,.86)
          for (let j=-1;j<=1;j+=2) {
            point(x,y-r*1.8,z)
            point(x+r*.63*j,y,z)
            point(x,y+r*1.8,z)
          }
        }
      }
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
  function leaf() {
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
      paint(0xffe7ba,shade,5)
      point(x,far,z)
      point(a,far,b)
      point(a,near+sweep*(t+.0125),b)
      repeat(27)
      repeat(18)
      point(x,near+sweep*t,z)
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

  function friend(i,x,d,r,c,flag) {
    const t = pop(i+1)
    hinge(0,0)
    shadow(x+r*.55,d+r*.28,2*r,r,.64)
    shadow(x,d,r*1.45,r*.45,.92,.006)
    hinge(x,d,.008,flat*(1-t)+.085*t)
    if (flag) {
      const a = flag*r*.83, b = flag*r*(phone ? 1.09 : 1.24)
      const top = i===4 ? (phone ? 2.13 : 2.39) : 2.84
      strip(a,-r*.57,b,-r*top,.079*r,.009,ink)
      paint(i===1 ? gold : rose)
      point(b,-r*top,.01)
      point(b+flag*r*.89,-r*(top-.39),.01)
      point(b-flag*r*.132,-r*(top-.65),.01)
      disc(a,-r*.57,r*.21,.013,c)
    }
    for (let j=0;j<2;j++) {
      const y = (.065*j-1)*r, z = .006*j, shade = j===0 ? .58 : 1
      disc(0,y,.93*r,z,c,1.07*r,40,shade)
      paint(c,shade)
      rect(-.93*r,y,1.86*r,.81*r,z)
      disc(0,y+.81*r,.93*r,z,c,.19*r,32,shade)
      disc(.62*r,y+.37*r,.5*r,z,c,.51*r,32,shade)
    }
    for (let s=-1;s<=1;s+=2) {
      const a = s*.365*r, b = -1.19*r
      disc(a,b+.038*r,.358*r,.008,ink,r*.36,32,.68)
      disc(a,b,.35*r,.009,ivory)
      const px = a+(.119*dx-.11*x)*r, py = b+(.115*dy-.035)*r
      disc(px,py,.172*r,.01,ink)
      disc(px-.052*r,py-.069*r,.047*r,.011,ivory,.047*r,12)
    }
    disc(.23*r,-.62*r,.09*r,.01,ink,.063*r,16)
    for (let j=0;j<5;j++) {
      disc((.42+.168*j)*r,(-.56+.32*sin(j*5))*r,.061*r,.012,j%2 ? gold : 0x80432d,.06*r,6)
    }
  }
  function now() {
    if (phone) {
      friend(0,-.333,near*.4,.103,teal,1)
      friend(1,.29,near*.39,.113,coral,-1)
      friend(2,-.062,near*.45,.12,plum,0)
      friend(3,-.218,near*.76,.111,rose,0)
      friend(4,.108,near*.81,.13,0x9fcde3,-1)
    } else {
      friend(0,-.688,-.365,.118,teal,-1)
      friend(1,.704,-.405,.116,rose,1)
      friend(2,-.697,.022,.099,coral,0)
      friend(3,.664,.057,.103,0x9fcde3,0)
      friend(4,-.392,near*.81,.081,plum,-1)
    }
  }

  function spend() {
    for (let i=0;i<7;i++) {
      const x = (i-3)*(phone ? .118 : .202)
      const w = phone ? .091 : .15, d = near*.83
      const t = pop(i), h = heights[i]*(phone ? 1.53 : .86)
      hinge(0,0)
      shadow(x+.032,d,w*1.24,.095,.74)
      hinge(x,d,.004,flat*(1-t)+t*.16)
      box(-w/2,-h,w,h,0,.048*t,colors[i])
      paint(colors[i],.73)
      point(w/2,-h,0)
      point(w/2,0,0)
      point(w/2+.022*t,0,-.018*t)
      repeat(27)
      repeat(18)
      point(w/2+.022*t,-h+.01,-.018*t)
      paint(colors[i],1.3)
      rect(-w/2,-h,w,.005,.001)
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
    node(0,root,phone ? .076 : .061,teal,.024)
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
      if (s<0) disc(0,-h+.01,.015,.022,ivory)
    }
  }
  function board() {
    const w = phone ? .14 : .204
    for (let i=0;i<5;i++) {
      const x = (i-2)*w*1.19, d = near*.84, t = pop(i)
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
      const lip = phone ? .112 : .07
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
    for (let i=0;i<8;i++) {
      const t = ease(.918+.007*(i%5),.984+.004*(i%5),p)
      if (!t) continue
      const s = i%2 ? 1 : -1
      const x = s*(.5-(.042+.046*(i>>1)))/sx
      const y = ((phone ? .286-.01*(i>>1) : .36+.071*(i%4))-.72*(1-t)-base)/sy
      const r = .024+.009*cos(i*7)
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
    book()
    if (opening>0) {
      const first = n
      const before = shadowEnd
      card(night)
      pieces[index]()
      // The last fold draws the flat inserts into the binding.
      if (opening<.16) {
        const f = ease(0,.16,opening)
        for (let j=before;j<shadowEnd;j+=9) vertices[j+3] *= f*f*f
        for (let j=first;j<n;j+=9) {
          vertices[j] *= f
          vertices[j+1] += .09*(1-f)
          vertices[j+2] -= .064*(1-f)
        }
      }
    }
    leaf()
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

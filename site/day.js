export const SLATS = 25

const sky = [
  0xf6d3bd, 0xf6e2c8, 0xdfe9e1, 0xc2dfe6, 0xacd5e5,
  0x9fcde3, 0x9ccae0, 0xa8cedb, 0xbcd3d2, 0xd6d8bf,
  0xecd29e, 0xf4bf7a, 0xf2a263, 0xe6805a, 0xc45d61,
  0x7d466a, 0x4b3561, 0x302c56, 0x242750, 0x1e2349,
  0x1e2349, 0x242750, 0x302c56, 0x4d3c66, 0x8f5777
]
const night = sky[19]
const {sin, cos, min, max, abs, PI} = Math
const mix = (a, b, t) => a + (b - a) * t
const clamp = x => max(0, min(1, x))
function ease(a, b, x) {
  const t = clamp((x - a) / (b - a))
  return t * t * (3 - 2 * t)
}
function turn(t) {
  return PI * (ease(0, .84, t) + .027 * ease(.67, .84, t) * ease(1, .84, t))
}

// One interleaved buffer and one program for all materials. The per-vertex
// data and info fields describe the cut, ridge or dot for that material.
const common = `
precision highp float;
precision highp int;
uniform vec3 view;
uniform vec4 param, extra;
uniform int kind;
uniform vec3 front, back;
varying vec3 local, detail;
varying vec2 pixel;
`

const vertex = common + `
attribute vec3 position, data;
attribute vec4 info;
uniform vec3 origin, axisX, axisY, axisZ;
uniform vec2 drift;
void main() {
  vec3 q = position;
  detail = data;
  vec3 world;
  if (kind == 3) {
    float t = smoothstep(0., 1., (param.x - data.x * .14) / .86);
    vec2 start = info.xy;
    start.y *= extra.w;
    float target = step(0., info.z);
    vec2 end = mix(start, vec2(.5, .46) + (info.zw - .5) * extra.xy, target);
    vec2 at = mix(start, end, t);
    at.y -= target*sin(t*3.14159) * (.08 + .12 * data.x);
    float reveal = smoothstep(.72*(1.-start.x), .72*(1.-start.x)+.28, param.y);
    float light = mix(smoothstep(.64, .72, start.x)*max(0., data.z), 1., reveal);
    light *= 1.-smoothstep(start.x*.76, start.x*.76+.24, param.z);
    float hold = smoothstep(.16, .88, t);
    light *= mix(1., data.z < 0. ? 0. : 1., hold);
    float pulse = .85+.15*sin(param.w*(1.+data.x)+data.y*51.);
    float size = mix(.7 + 1.55*data.y*data.y, extra.z, t*target);
    float depth = .046 + .035*data.x;
    world = vec3(((at-.5)*view.xy+q.xy*size*light*pulse)*(1.-depth), depth*view.z);
    detail.x = pulse * mix(1., .42, hold*(1.-target));
  } else {
    if (kind == 1 && data.x < -1.5) {
      q.y += data.y*extra.x;
      q.x += (position.x-info.x)*extra.y;
    }
    if (kind == 10) q.xy += data.xy*extra.xy;
    if (kind == 4) {
      float t = smoothstep(data.x-.024, data.x+.024, param.x);
      q.xy = (info.xy-.5)*view.xy + position.xy*param.y*(1.-t);
    }
    world = origin + axisX*q.x + axisY*q.y + axisZ*q.z;
  }
  local = q;
  float w = 1. - world.z/view.z;
  world.xy += drift * world.z/view.z;
  pixel = world.xy/w;
  gl_Position = vec4(world.xy*vec2(2., -2.)/view.xy, -world.z/view.z, w);
}
`

const fragment = common + `
uniform sampler2D darkBoard, lightBoard;
uniform vec3 sun;
uniform vec3 lamp0, lamp1, lamp2, lamp3, lamp4;
uniform vec2 scale;
uniform int room;
float grain(vec2 p) {
  vec3 h = fract(vec3(floor(p).xyx)*vec3(.1031, .1030, .0973));
  h += dot(h, h.yzx+33.33);
  return fract((h.x+h.y)*h.z)-.5;
}
float pool(vec3 source) {
  vec2 d = (pixel-source.xy)/max(1., extra.x);
  return source.z*exp(-dot(d, d)*1.65);
}
void main() {
  vec3 c = front;
  float alpha = 1.;
  vec2 paper = local.xy*scale;
  if (kind == 1 || kind == 2) {
    bool rear = detail.x < -.5;
    vec2 uv = vec2(rear ? -local.x : local.x, local.y)+.5;
    c = rear ? back : front;
    if (kind == 2) {
      uv.x = (param.z + uv.x)/25.;
      c = rear ? texture2D(lightBoard, uv).rgb : texture2D(darkBoard, uv).rgb;
    }
    vec3 rest = c;
    if (abs(detail.x)<.5) {
      c = mix(front, back, .5-local.z);
      c = c*.72 + vec3(.23, .205, .165) + .065*detail.y;
      paper.x = local.z*12.;
    } else {
      float edge = min(.5-local.x, .5+local.x);
      c *= param.x * (1.-.23*param.y*exp(-edge*9.));
      c += .08*param.y*max(0., param.x-.75);
      if (detail.x < -1.5) c = vec3(1., .94, .79);
    }
    if (room == 1) {
      vec2 d = (pixel-sun.xy)/max(1., sun.z);
      float shade = 1.-smoothstep(.78, 1.42, length(d-vec2(.08, .16)));
      c *= 1.-.24*shade;
    } else if (room == 2) {
      float glow = pool(lamp0)+pool(lamp1)+pool(lamp2)+pool(lamp3)+pool(lamp4);
      c += vec3(.36, .185, .064)*glow;
    } else if (room == 3) {
      c *= (1.-.17*smoothstep(.32, .51, local.y))*(1.-.18*param.y);
    }
    if (abs(detail.x)>.5) c = max(c, .61*rest);
  } else if (kind == 10) {
    c = detail.z < 0. ? back : front*detail.z;
  } else if (kind == 3) {
    c = mix(back, front, detail.x);
  } else if (kind == 5) {
    float dy = (local.y-detail.x)*scale.y;
    float gap = (detail.y-local.y)*scale.y + param.x;
    c *= 1.-param.y*.38*exp(-max(0., gap)/param.z);
    c += extra.rgb*exp(-dy/(scale.y*.35))*exp(-pow(abs(local.x-extra.w)*3., 2.));
    c += vec3(.13, .16, .15)*(1.-smoothstep(param.w-.45, param.w+.45, dy));
  } else if (kind == 6) {
    c = detail.x < .5 ? back : front;
    c *= detail.y;
  } else if (kind == 7) {
    float a = detail.x;
    float y = local.y;
    float rib = abs(fract((y+.5)*param.y+.5)-.5);
    float seam = abs(fract(a*12.+.5)-.5);
    float glow = max(0., cos(y*3.14))*max(0., cos(a*6.283));
    c = mix(front, back, param.x);
    c *= .72+.28*cos(a*6.283+.48);
    c += param.x*glow*vec3(.32, .42, .29);
    c *= .79+.21*smoothstep(.018, .06, rib);
    c += .065*(1.-smoothstep(.025, .09, seam));
  } else if (kind == 8) {
    alpha = param.x*max(0., 1.-dot(local.xy, local.xy));
    alpha *= alpha;
  } else if (kind == 9) {
    c = mix(front, back, smoothstep(-.5, .5, local.y));
  } else if (kind == 11) {
    c = .68*mix(front, back, param.x);
  }
  c += grain(paper*1.42)*.011;
  gl_FragColor = vec4(c, alpha);
}
`

// The three outlines use the same horizontal samples so each card can
// carry the height of its neighbour, even where the curves cross.
const paths = [
  [46, 250, -26, 376, 31, 607, 41, 838, 51, 939, 9, 1200, 68, 1280, 72, 1360, 76, 1440, 80],
  [39, 165, 35, 274, 108, 511, 85, 748, 62, 722, 61, 945, 67, 1168, 73, 1224, 16, 1440, 57],
  [92, 309, 139, 363, 41, 610, 76, 857, 111, 843, 86, 1100, 99, 1357, 112, 1340, 90, 1440, 77]
]
function cubic(a, b, c, d, t) {
  const s = 1-t
  return a*s*s*s + 3*b*s*s*t + 3*c*s*t*t + d*t*t*t
}
function ridge(i, x) {
  if (i < 3) x = 1-x
  const path = paths[i%3]
  x = clamp(x)*1440
  let k = 0
  while (path[k+5] < x) k += 6
  let lo = 0, hi = 1
  for (let n=0; n<16; n++) {
    const t = (lo+hi)/2
    if (cubic(k ? path[k-1] : 0, path[k+1], path[k+3], path[k+5], t) < x) lo = t
    else hi = t
  }
  return cubic(path[k], path[k+2], path[k+4], path[k+6], lo)/200
}

function geometry(word) {
  const vertices = []
  let seed = 732
  function random() {
    seed = (Math.imul(1664525, seed)+1013904223) >>> 0
    return seed/4294967296
  }
  let first = 0
  function mesh() {
    const end = vertices.length/10
    const part = {first, count:end-first}
    first = end
    return part
  }
  function point(x, y, z, a=0, b=1, c=0, u=0, v=0, s=0, t=0) {
    return [x, y, z, a, b, c, u, v, s, t]
  }
  function tri(a, b, c) {
    vertices.push(...a, ...b, ...c)
  }
  function quad(a, b, c, d) {
    tri(a, b, c)
    tri(c, d, a)
  }
  function box() {
    for (const s of [-1, 1]) {
      const m = s*.5
      quad(point(-.5, -.5, m, s), point(.5, -.5, m, s), point(.5, .5, m, s), point(-.5, .5, m, s))
      quad(point(m, -.5, -.5, 0, -s), point(m, -.5, .5, 0, -s), point(m, .5, .5, 0, -s), point(m, .5, -.5, 0, -s))
      quad(point(-.5, m, -.5, 0, -s), point(.5, m, -.5, 0, -s), point(.5, m, .5, 0, -s), point(-.5, m, .5, 0, -s))
    }
  }
  box()
  const slat = mesh()
  const fan = []
  for (let i=0; i<25; i++) {
    box()
    for (let j=0; j<4; j++) {
      const x = random()*.72-.36, y = (j+random()*.8)/4-.47
      const r = .034+.028*random()
      const rim = a => point(x+r*cos(a), y, -.505, -2, r*sin(a), 0, x)
      for (let k=0; k<10; k++) tri(point(x, y, -.505, -2, 0, 0, x), rim(k*PI/5), rim((k+1)*PI/5))
    }
    fan.push(mesh())
  }
  const hills = []
  for (let i=0; i<6; i++) {
    function row(j, bottom) {
      const x = j/240, y = ridge(i, x)
      return point(x-.5, bottom ? 4 : y, 0, y, ridge(i+1, x))
    }
    for (let j=-30; j<270; j++) quad(row(j, 0), row(j+1, 0), row(j+1, 1), row(j, 1))
    hills.push(mesh())
  }
  function circle(n, ...args) {
    const rim = a => point(cos(a), sin(a), 0, ...args)
    for (let j=0; j<n; j++) tri(point(0, 0, 0, ...args), rim(2*PI*j/n), rim(2*PI*(j+1)/n))
  }
  // A pooled buffer can include padding outside the run of valid pairs.
  let start = 0, count = 0, run = 0, padded = false
  for (let j=0; j<word.length; j+=2) {
    const x = word[j], y = word[j+1]
    const valid = x>=0 && x<=1 && y>=0 && y<=1
    if (!valid) padded = true
    if (!valid || x+y<.00001) run = j+2
    else if (j+2-run>count) {
      start = run
      count = j+2-run
    }
  }
  const targets = padded ? word.subarray(start, start+count) : word
  let left = 1, right = 0, top = 1, bottom = 0
  for (let i=0; i<targets.length; i+=2) {
    left = min(left, targets[i])
    right = max(right, targets[i])
    top = min(top, targets[i+1])
    bottom = max(bottom, targets[i+1])
  }
  const n = targets.length/2
  for (let i=0; i<max(500, n+180); i++) {
    const x = i<n ? (targets[2*i]-left)/(right-left || 1) : -1
    const y = i<n ? (targets[2*i+1]-top)/(bottom-top || 1) : 0
    circle(12, random(), random(), i<130 ? 1 : i<n+180 ? 0 : -1, random(), random(), x, y)
  }
  const stars = mesh()
  for (let j=1; j<=24; j++) {
    const t = j/24
    circle(12, t, 0, 0, .4+.183*t, .62+.16*t*t)
  }
  const trail = mesh()
  circle(32)
  const spot = mesh()
  function disc(x, y, z, r, h, n, chip=false, bite=false) {
    function edge(i, d, face, shade) {
      const a = i*2*PI/n
      let size = r
      if (bite && abs(a)<.74) size -= (.33+.12*Math.sqrt(max(0, 1-(a/.74)**2))-.11*cos(13*a)) * (1-(a/.74)**4)
      return point(x+size*cos(a), y+size*sin(a), z+d, face, shade)
    }
    for (let i=-n/2; i<n/2; i++) {
      const shade = .99-.14*sin(i*2*PI/n)
      quad(edge(i, 0, 0, shade), edge(i+1, 0, 0, shade), edge(i+1, h, 0, shade), edge(i, h, 0, shade))
      const face = chip ? 0 : 1
      tri(point(x, y, z+h, face), edge(i, h, face), edge(i+1, h, face))
    }
  }
  disc(0, 0, 0, 1, 1, 112)
  const sun = mesh()
  disc(0, 0, 0, 1, 1, 96, false, true)
  for (const [x, y, r] of [[-.52, -.37, .14], [.07, -.61, .11], [-.13, -.06, .16], [.31, .35, .12], [-.39, .53, .1], [-.72, .1, .07]]) {
    disc(x, y, 1, r, .26, 16, true)
  }
  const cookie = mesh()
  const lanterns = []
  for (const profile of [
    [.42, .72, .91, .98, 1, .98, .91, .72, .42],
    [.59, .96, 1, 1, 1, 1, 1, .96, .59],
    [.34, .51, .67, .84, 1, .84, .67, .51, .34],
    [.48, .88, .96, .87, .78, .87, .96, .88, .48],
    [.42, .6, .79, .94, 1, .99, .93, .75, .42]
  ]) {
    function ring(i, j) {
      const a = i/48
      return point(sin(a*PI*2)*profile[j], j/8-.5, cos(a*PI*2)*profile[j], a)
    }
    for (let j=0; j<8; j++) {
      for (let i=-24; i<24; i++) quad(ring(i, j), ring(i+1, j), ring(i+1, j+1), ring(i, j+1))
    }
    lanterns.push(mesh())
  }
  // Join the arcs of two equal discs at their intersections.
  function arc(j, inner, z, face) {
    const a = (j/40-1)*Math.acos(inner ? .21 : -.21)
    return point(inner ? .42-cos(a) : -cos(a), sin(a), z, face)
  }
  for (let j=0; j<80; j++) {
    quad(arc(j, 0, 1, 1), arc(j+1, 0, 1, 1), arc(j+1, 1, 1, 1), arc(j, 1, 1, 1))
    for (let k=0; k<2; k++) {
      quad(arc(j, k, 0, 0), arc(j+1, k, 0, 0), arc(j+1, k, 1, 0), arc(j, k, 1, 0))
    }
  }
  const moon = mesh()
  const groves = [
    [.12,.15,.19,.64,.67,.82,.84],
    [.24,.27,.49,.51,.55,.89],
    [.08,.11,.36,.39,.72,.75,.78],
    [.15,.18,.23,.58,.61,.83,.86],
    [.09,.12,.42,.45,.47,.71,.75,.77],
    [.27,.31,.34,.64,.68,.91]
  ]
  const trees = []
  let house
  for (let i=0; i<6; i++) {
    // Store the foot in ridge coordinates and the cut in tree heights.
    function card(x, size, shade, l, r, base, peak, tip=0) {
      const y = ridge(i, x)
      function v(u, t, z, light) {
        return point(x-.5, y, z, u*size, t*size, light)
      }
      const a = v(l,base,1,shade), b = v(r,base,1,shade)
      const c = v(tip ? 0 : r,peak,1,shade), d = v(tip ? 0 : l,peak,1,shade)
      quad(a,b,c,d)
      quad(a,d,v(tip ? 0 : l,peak,0,1.42),v(l,base,0,1.42))
      quad(b,c,v(tip ? 0 : r,peak,0,.72),v(r,base,0,.72))
    }
    for (const x of groves[i]) {
      const size = .68+.53*random(), shade = random()<.5 ? .78 : 1.18
      card(x,size,shade,-.045,.045,.015,-.24)
      card(x,size,shade,-.27,.27,-.14,-.7,1)
      card(x,size,shade,-.21,.21,-.4,-.86,1)
      card(x,size,shade,-.15,.15,-.64,-1,1)
    }
    trees.push(mesh())
    if (!i) {
      card(.744,1.45,.76,-.41,.41,.14,-.53)
      card(.744,1.45,.51,-.54,.54,-.51,-.96,1)
      card(.744,1.45,-1,-.12,.12,-.13,-.38)
      house = mesh()
    }
  }
  return {vertices:new Float32Array(vertices), trees, house, moon, slat, fan, hills, stars, trail, spot, sun, cookie, lanterns}
}

const hillColors = [0x708da0, 0x608398, 0x50798e, 0x3f7284, 0x235066, 0x17304a]
const moonColors = [0x515981, 0x414f76, 0x334768, 0x293e61, 0x1d3153, 0x101f3c]
const widths = [1, .66, .88, .75, .84]
const lengths = [1, 1.25, 1.34, 1.2, 1.14]
const caps = [.42, .59, .34, .48, .42]
const ribs = [10, 8, 6, 12, 9]
const shades = [0xa9605e, 0xc18a63, 0xa85e72, 0x887699, 0xad6557]
const lit = [0xff9850, 0xffc46c, 0xff8752, 0xffb978, 0xff9152]

export function createDay(canvas, options) {
  const attrs = {antialias:true, alpha:false}
  const gl = canvas.getContext('webgl2', attrs) || canvas.getContext('webgl', attrs)
  if (!gl) return null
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
  gl.useProgram(program)
  const u = {}
  for (const name of 'view param extra kind front back origin axisX axisY axisZ drift sun lamp0 lamp1 lamp2 lamp3 lamp4 scale room darkBoard lightBoard'.split(' ')) {
    u[name] = gl.getUniformLocation(program, name)
  }
  const shapes = geometry(options.stars)
  const buffer = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.bufferData(gl.ARRAY_BUFFER, shapes.vertices, gl.STATIC_DRAW)
  shapes.vertices = null
  function attribute(name, size, offset) {
    const i = gl.getAttribLocation(program, name)
    gl.enableVertexAttribArray(i)
    gl.vertexAttribPointer(i, size, gl.FLOAT, false, 40, offset)
  }
  attribute('position', 3, 0)
  attribute('data', 3, 12)
  attribute('info', 4, 24)
  gl.enable(gl.DEPTH_TEST)
  gl.depthFunc(gl.LEQUAL)
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
  let disposed = false
  function lost(e) {
    e.preventDefault()
    options.lost()
  }
  canvas.addEventListener('webglcontextlost', lost)
  function texture(index, color) {
    const tex = gl.createTexture()
    gl.activeTexture(gl.TEXTURE0+index)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
      new Uint8Array([color>>16, color>>8, color, 255]))
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    return tex
  }
  const dark = texture(0, night)
  const light = texture(1, 0xfff6dd)
  let boardSize, boardWidth
  function upload(index, tex, url, size) {
    options.load(url, size).then(img => {
      if (disposed || size!==boardSize) return
      gl.activeTexture(gl.TEXTURE0+index)
      gl.bindTexture(gl.TEXTURE_2D, tex)
      if (img.data) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, img.width, img.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, img.data)
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img)
        img.width = img.height = 0
      }
      gl.generateMipmap(gl.TEXTURE_2D)
      options.changed?.()
    }).catch(() => {})
  }
  gl.uniform1i(u.darkBoard, 0)
  gl.uniform1i(u.lightBoard, 1)

  let w, h, focal, portrait
  function resize(width, height, ratio) {
    w = max(1, width)
    h = max(1, height)
    portrait = w<h
    focal = max(w, h)*1.65
    boardWidth = min(w*(portrait ? .92 : .74), h*1.248)
    const size = boardWidth*ratio<=1024 ? 1024 : 2048
    if (size!==boardSize) {
      boardSize = size
      upload(0, dark, options.board.dark, size)
      upload(1, light, options.board.light, size)
    }
    canvas.width = Math.round(w*ratio)
    canvas.height = Math.round(h*ratio)
    gl.viewport(0, 0, canvas.width, canvas.height)
    gl.uniform3f(u.view, w, h, focal)
  }

  // A depth of zero is the sky. Coordinates are in CSS pixels at
  // the object's depth, before the small parallax from the pointer.
  function place(x, y, z) {
    gl.uniform3f(u.origin, (x-.5)*w*(1-z), (y-.5)*h*(1-z), z*focal)
  }
  function axes(z, width, height, thickness, yaw=0, pitch=0, roll=0) {
    const a = cos(yaw), b = sin(yaw), c = cos(pitch), d = sin(pitch)
    const r = cos(roll), s = sin(roll)
    const x = width*(1-z), y = height*(1-z), t = thickness*(1-z)
    gl.uniform3f(u.axisX, x*r*a, x*s*a, -x*b)
    gl.uniform3f(u.axisY, y*(r*b*d-s*c), y*(s*b*d+r*c), y*a*d)
    gl.uniform3f(u.axisZ, t*(r*b*c+s*d), t*(s*b*c-r*d), t*a*c)
    gl.uniform2f(u.scale, width, height)
  }
  function color(loc, a, b=a, t=0, adjust=0) {
    gl.uniform3f(loc, (mix(a>>16, b>>16, t)+adjust)/255,
      (mix(a>>8&255, b>>8&255, t)+adjust)/255, (mix(a&255, b&255, t)+adjust)/255)
  }
  // 0 plain, 1 slat, 2 board, 3 stars, 4 trail, 5 ridge, 6 disc,
  // 7 lantern paper, 8 soft shadow, 9 floor or wall, 10 ridge cutouts, 11 lining.
  function paint(shape, kind) {
    gl.uniform1i(u.kind, kind)
    gl.drawArrays(gl.TRIANGLES, shape.first, shape.count)
  }
  function shade(angle, index) {
    const side = abs(sin(angle))
    const facing = abs(cos(angle))
    const flash = sin(2*angle)*.165
    gl.uniform4f(u.param, .73+.27*facing+flash, side, index, 0)
  }
  function shadow(x, y, z, rx, ry, strength) {
    gl.enable(gl.BLEND)
    gl.depthMask(false)
    place(x, y, z)
    axes(z, rx, ry, 0)
    color(u.front, 0x311a30)
    gl.uniform4f(u.param, strength, 0, 0, 0)
    paint(shapes.spot, 8)
    gl.depthMask(true)
    gl.disable(gl.BLEND)
  }
  function stars(gather, appear, fade, time, writing=false) {
    const width = min(w*(portrait ? .84 : .56), writing ? 2*h : w)
    color(u.front, 0xfff8e6)
    color(u.back, 0x8089b3)
    gl.uniform4f(u.param, gather, appear, fade, time)
    gl.uniform4f(u.extra, width/w, width/(4*h), max(2.28, width*.0044), writing ? .73-2.25/h : 1)
    paint(shapes.stars, 3)
  }
  function wall(scene, p, pointer) {
    const hero = scene==='hero', dawn = scene==='dawn', lamps = scene==='lamps'
    const step = w/25
    gl.uniform1i(u.room, lamps ? 2 : hero || dawn ? 1 : 0)
    for (let i=0; i<25; i++) {
      const f = i/24
      const alt = (i%2 ? 1 : -1)
      let angle = 0
      if (hero) {
        angle = turn((p-(1-f)*.29)/.11) + turn((p-.68-f*.16)/.096)
        color(u.front, sky[i], sky[4], ease(.42, .67, p), alt*ease(.42, .67, p)*1.45)
        color(u.back, night, night, 0, alt)
      } else if (dawn) {
        angle = turn((p-.05-f*.36)/.14)
        color(u.front, night, night, 0, alt)
        color(u.back, sky[0], sky[3], ease(.16, 1, f), alt*1.35)
      } else if (lamps) {
        color(u.front, sky[15], sky[17], f, alt*1.4)
        color(u.back, night)
      } else {
        color(u.front, night, night, 0, alt)
        color(u.back, night)
      }
      const distance = (i-12)-pointer.x*12.5
      angle += .118*pointer.on*distance*Math.exp(-distance*distance*.26)
      if (abs(sin(angle))>.04) {
        // A darker lining shows through the opening as the card turns.
        const z = -step/focal
        place((i+.5)/25, .5, z)
        axes(z, step*1.08, h*1.12, 0)
        gl.uniform4f(u.param, .5-.5*cos(angle), 0, 0, 0)
        paint(shapes.slat, 11)
      }
      const thick = step*.096
      gl.uniform3f(u.origin, (i-12)*step, 0, -thick*.5)
      axes(0, step+.035, h*1.12, thick, angle)
      shade(angle, i)
      paint(shapes.slat, 1)
    }
    gl.uniform1i(u.room, 0)
  }
  function sunshine(x, y, r, warm) {
    const z = .13
    place(x, y, z)
    axes(z, r, r, r*.14, -.18, .24)
    color(u.front, 0xfff6dd, 0xffdf94, warm)
    color(u.back, 0xe9bf88)
    paint(shapes.sun, 6)
    axes(z, r*.8, r*.8, r*.23, -.18, .24)
    color(u.front, 0xffdf94, sky[12], warm)
    color(u.back, 0xe09862)
    paint(shapes.sun, 6)
  }

  const levels = new Float32Array(6)
  function hills(flight, blue, sunset, growth, dawn) {
    const lift = ease(0, .45, flight)
    const spread = sin(PI*flight)**2
    const height = .222*h
    for (let i=0; i<6; i++) {
      const near = i/5
      const pass = ease(.39-.21*near, 1-.34*near, flight)
      levels[i] = .747 + (i<3 ? .19*(1-lift) : 0)
        - lift*(.46-.38*near) + pass*(.78-.22*near)
    }
    for (let i=5; i>=0; i--) {
      if (levels[i]>1.24) continue
      const z = .322+i*(.014+.016*spread)
      place(.5+(i-2.5)*.018*spread, levels[i], z)
      const width = w*(1+.21*spread*i/5)
      const size = min(w*.094, h*.089)*(.42+.13*i)*(1+ease(.5, 1, levels[i])*spread)
      axes(z, width, height, 0)
      color(u.front, hillColors[i], moonColors[i], blue)
      gl.uniform2f(u.scale, w, height)
      const gap = i<5 ? (levels[i+1]-levels[i])*h : 0
      gl.uniform4f(u.param, gap, i===5 ? 0 : 1-.65*spread, max(6, h*.018), max(1.3, h*.0028))
      const glow = spread*ease(.25, .6, flight)
      gl.uniform4f(u.extra, .17*sunset+.08*glow, .073*sunset+.18*glow, .25*glow, .56)
      paint(shapes.hills[i], 5)
      if (!growth || (dawn && i!==3 && i!==4)) continue
      axes(z, width, height, size*.06)
      gl.uniform4f(u.extra, size/width, size*growth/height, 0, 0)
      paint(shapes.trees[i], 10)
      if (!i) {
        color(u.back, 0xffda85)
        paint(shapes.house, 10)
      }
    }
  }
  function board(p) {
    const enter = ease(.417, .674, p)
    const square = ease(.68, .94, p)
    const width = boardWidth*(.47+.41*enter+.12*square)
    const height = width/1.6
    const z = .19+.055*enter
    const yaw = -.44*(1-square), pitch = .23*(1-square)
    const cx = .5+.045*(1-square), cy = 1.25-.75*enter
    const step = width/25
    const thick = step*.125
    shadow(cx+.008, cy+.023, z-.097, width*.77, height*.85, .59)
    for (let i=0; i<25; i++) {
      const angle = turn((p-.69-i*.0062)/.1)
      const offset = (i-12)*step
      const depth = z*focal - offset*sin(yaw)*(1-z)
      gl.uniform3f(u.origin, ((cx-.5)*w+offset*cos(yaw))*(1-z), (cy-.5)*h*(1-z), depth)
      // Each strip turns in the board's own tilted frame.
      const a = cos(angle), b = sin(angle), c = cos(yaw), d = sin(yaw)
      const s = sin(pitch), r = cos(pitch)
      const x = (step+.04)*(1-z), y = height*(1-z), t = thick*(1-z)
      gl.uniform3f(u.axisX, x*(a*c-b*d*r), x*b*s, x*(-a*d-b*c*r))
      gl.uniform3f(u.axisY, y*s*d, y*r, y*s*c)
      gl.uniform3f(u.axisZ, t*(b*c+a*d*r), -t*a*s, t*(-b*d+a*c*r))
      gl.uniform2f(u.scale, boardWidth/25, boardWidth/1.6)
      color(u.front, 0x334063)
      color(u.back, 0xe5ccb0)
      shade(angle, i)
      paint(shapes.slat, 2)
    }
  }
  function landscape(state) {
    const {scene, p, time, pointer} = state
    const dawn = scene==='dawn'
    const flight = dawn ? 0 : clamp((p-.4)/.28)
    const set = ease(0, .36, p)
    const rise = ease(dawn ? .12 : .68, dawn ? .55 : .94, p)
    const x = dawn ? .72 : .4+.183*set+.125*rise
    const sink = .62+.16*set*set+.19*ease(.23, .4, p)
    const r = min(.057*w, .12*h)
    const behind = mix(sink, 1.25-.75*ease(.417, .674, p), ease(.4, .525, p))
    const y = dawn ? .96-.56*rise : behind-(.5-max(.11, r/h+.02))*rise
    gl.uniform3f(u.sun, (x-.5)*w, (y-.5)*h, r)
    wall(scene, p, pointer)
    stars(0, dawn ? 1 : clamp(p/.4), dawn ? (p-.05)/.5 : (p-.68)/.26, time)
    if (!dawn && set<1) {
      place(.5, .5, .1)
      axes(.1, 1, 1, 0)
      color(u.front, 0xffffff)
      gl.uniform4f(u.param, set, max(1.2, min(2.15, w*.0016)), 0, 0)
      paint(shapes.trail, 4)
    }
    sunshine(x, y, r, dawn ? 1-rise : set*(1-rise))
    if (!dawn && p>.3 && p<.68) {
      const up = ease(.3, .45, p), exit = ease(.52, .68, p)
      place(.79, .94-.72*up-.33*exit, .105)
      axes(.105, r*.72, r*.72, r*.075, -.2, .16, -.58)
      color(u.front, 0xfff6dd)
      color(u.back, 0xa7add0)
      paint(shapes.moon, 6)
    }
    if (!dawn && p>.4) board(p)
    hills(flight, dawn ? 1-rise : ease(.08, .4, p), dawn ? 0 : sin(PI*set),
      dawn ? .57 : ease(.28, .42, p), dawn)
  }

  function agents(state) {
    const {p, agents, dark, time} = state
    place(.5, .31, 0)
    axes(0, w, .62*h, 0)
    color(u.front, sky[10])
    color(u.back, 0xd3aa76)
    paint(shapes.slat, 9)
    place(.5, .81, 0)
    axes(0, w, .38*h, 0)
    color(u.front, 0xe3bf89)
    color(u.back, 0xf4dfb8)
    paint(shapes.slat, 9)
    const step = w*.89/25
    const height = h*.38
    const used = (1-dark/25)*ease(0, 1, agents)
    const sr = min(.067*w, .079*h)
    const sx = .91-.84*used
    // Lower the whole rim clear of the heading before crossing its edge.
    const low = ease(.61+sr/w, .47+sr/w, sx)
    const sy = mix(.231, .292+sr/h, low)
    sunshine(sx, sy, sr, used)
    gl.uniform1i(u.room, 3)
    for (let i=0; i<25; i++) {
      const f = (i-12)/12
      const x = .5+f*.427
      const y = .7+.039*f*f
      const z = .16+.066*f*f
      const rise = ease(i*.0058, i*.0058+.11, p)
      const pitch = (1-rise)*1.48
      const yaw = turn(i+1-dark)-f*.47
      const a = cos(yaw), b = sin(yaw), c = cos(pitch), d = sin(pitch)
      const breadth = step*(.93+.24*f*f)
      const thickness = step*.19
      shadow(x+.13*step/w, y+.003, .08, step*1.16, h*.022, .63)
      color(u.front, sky[Math.floor(i*14/24)], sky[Math.ceil(i*14/24)], (i*14/24)%1)
      color(u.back, sky[17], sky[19], (i%4)/3)
      const k = 1-z
      gl.uniform3f(u.origin, (x-.5)*w*k, ((y-.5)*h-height*c*.5)*k, z*focal-height*d*.5*k)
      gl.uniform3f(u.axisX, breadth*a*k, breadth*b*d*k, -breadth*b*c*k)
      gl.uniform3f(u.axisY, 0, height*c*k, height*d*k)
      gl.uniform3f(u.axisZ, thickness*b*k, -thickness*a*d*k, thickness*a*c*k)
      gl.uniform2f(u.scale, breadth, height)
      const radius = max(breadth, 18)
      gl.uniform4f(u.extra, radius/height, radius/breadth-1, 0, 0)
      shade(yaw, i)
      paint(shapes.fan[i], 1)
    }
    gl.uniform1i(u.room, 0)
    const r = min((portrait ? .042 : .031)*w, .049*h)
    const span = (agents-1)*2.13*r/w
    const end = .055+dark*step/w+(agents-1)*r/w
    const beside = sx+(sr+1.18*r)/w+span
    const start = min(.945-r/w, max(.053+r/w+span, mix(end, beside, low)))
    for (let i=0; i<6; i++) {
      const size = r*ease(i, i+1, agents)*ease(.18, .25, p)
      if (!size) continue
      const phase = time*2.4+i*3.2
      const x = start-i*r*2.13/w
      const y = .321+.039*((x-.5)/.427)**2-size*(.86+.085*sin(phase))/h
      place(x, y, .29)
      axes(.29, size, size, .28*size, -.27, .27, -.41+.12*sin(phase))
      color(u.front, 0xf0af55)
      color(u.back, 0x773c31)
      paint(shapes.cookie, 6)
      for (let j=0; j<3; j++) {
        const t = (time*.64+i*.32+j/3)%1
        const radius = size*(.055+.024*j)*sin(PI*t)
        place(x+size*(.66+t*.72)/w, y+size*(t*t*1.4-.29)/h, .3)
        axes(.3, radius, radius, 1)
        color(u.front, j===1 ? 0x773c31 : 0xe59744)
        paint(shapes.spot, 0)
      }
    }
  }

  const sources = [u.lamp0, u.lamp1, u.lamp2, u.lamp3, u.lamp4]
  const lights = new Float32Array(10)
  const tilt = new Float32Array(5)
  function lanterns(state) {
    const {lamps, p, pointer} = state
    const size = min(w*.126, h*.176)
    for (let i=0; i<5; i++) {
      const t = clamp((p-i*.009)/.114)
      const angle = (.094-i*.012)*sin(PI*t*3)*(1-t)
      const x = .5+(i-2)*.1824
      const y = (portrait ? .29 : .4)-.64*(1-ease(0, .68, t))+.023*sin(PI*t*3)*(1-t)
      tilt[i] = angle
      lights[i*2] = (x-.5)*w-angle*size*1.6
      lights[i*2+1] = (y-.5)*h
      gl.uniform3f(sources[i], lights[i*2], lights[i*2+1], lamps[i])
    }
    gl.uniform4f(u.extra, size*1.28, 0, 0, 0)
    wall('lamps', p, pointer)
    for (let i=0; i<5; i++) {
      const x = .5+lights[i*2]/w, y = .5+lights[i*2+1]/h
      const angle = tilt[i]
      const width = widths[i]*size
      const height = lengths[i]*size
      const cap = height*.065
      const z = .18
      shadow(x+.008, y+.022, .039, width*.92, height*.84, .56-.25*lamps[i])
      color(u.front, 0x302450)
      place(x+sin(angle)*.5*h/w, y-.5*cos(angle), z)
      axes(z, max(1, size*.009), h, 1, 0, 0, angle)
      paint(shapes.slat, 0)
      place(x, y, z)
      axes(z, width*.5, height, width*.5, 0, 0, angle)
      gl.uniform4f(u.param, lamps[i], ribs[i], 0, 0)
      color(u.front, shades[i])
      color(u.back, lit[i])
      paint(shapes.lanterns[i], 7)
      for (let j=-1; j<=1; j+=2) {
        const offset = j*(height+cap*.72)*.5
        place(x-sin(angle)*offset/w, y+cos(angle)*offset/h, z)
        axes(z, width*caps[i]*1.14, cap, width*.37, 0, 0, angle)
        color(u.front, 0x38223b)
        paint(shapes.slat, 0)
        const trim = offset+j*cap*.22
        place(x-sin(angle)*trim/w, y+cos(angle)*trim/h, z+.026)
        axes(z+.026, width*caps[i]*1.13, max(.75, cap*.13), 1, 0, 0, angle)
        color(u.front, 0xd59a60)
        paint(shapes.slat, 0)
      }
      const drop = height*.5+cap+size*.046
      place(x-sin(angle)*drop/w, y+cos(angle)*drop/h, z)
      axes(z, size*.013, size*.12, 1, 0, 0, angle)
      color(u.front, 0xd59a60)
      paint(shapes.slat, 0)
      const bead = drop+size*.061
      place(x-sin(angle)*bead/w, y+cos(angle)*bead/h, z+.004)
      axes(z+.004, size*.026, size*.034, size*.009, 0, 0, angle)
      color(u.front, 0xd18a59, 0xffde8f, lamps[i])
      color(u.back, 0x67323e)
      paint(shapes.sun, 6)
    }
  }

  // Only visible stars and cookies need another frame at rest.
  function draw(state) {
    if (disposed) return
    const {scene, p, pointer, time} = state
    const dx = pointer.x*pointer.on*min(28, w*.04)
    const dy = pointer.y*pointer.on*min(24, h*.032)
    gl.uniform2f(u.drift, dx, dy)
    gl.clearColor(.064, .07, .156, 1)
    gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT)
    if (scene==='agents') agents(state)
    else if (scene==='lamps') lanterns(state)
    else if (scene==='night') {
      wall(scene, p, pointer)
      stars((p-.1)/.5, 1, 0, time, true)
    } else landscape(state)
    if (scene==='agents') return state.agents>0 && p>.18
    if (scene==='hero') return p<.94
    if (scene==='dawn') return p<.55
    return scene==='night'
  }
  function destroy() {
    disposed = true
    canvas.removeEventListener('webglcontextlost', lost)
    gl.deleteTexture(dark)
    gl.deleteTexture(light)
    gl.deleteBuffer(buffer)
    gl.deleteProgram(program)
  }
  return {resize, draw, destroy}
}

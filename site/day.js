import {createBook} from './book.js'

export const SLATS = 25

// Indexed by orientation (0 wide, 1 portrait), then in scroll order.
// Radius uses the longer side. Turn is in radians, clockwise from right.
export const BITES = [
  [
    [1.03, .39, .246, .05, 6, .25],
    [.758, .88, .245, .093, 7, .55],
    [.664, -.043, .293, .136, 6, .18],
    [.033, -.07, .213, .179, 5, .37],
    [.312, .19, .212, .222, 7, .07],
    [.045, .665, .286, .265, 6, .5]
  ],
  [
    [1.14, .42, .225, .05, 6, .25],
    [.91, .802, .232, .093, 7, .55],
    [.86, .038, .213, .136, 6, .18],
    [-.16, .04, .228, .179, 5, .37],
    [.372, .302, .207, .222, 7, .07],
    [-.14, .634, .247, .265, 6, .5]
  ]
]
// The page selects a named layout for its title mask.
BITES.wide = BITES[0]
BITES.tall = BITES[1]

export function biteOpen(i, p) {
  const start = BITES[0][i][3]
  const t = clamp((p-start-.011)/.032)
  return ease(start,start+.013,p)*(1-.038*sin(10*t)**2*(1-t)**2)
}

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
varying float tag;
`

const vertex = common + `
attribute vec3 position, data;
attribute vec4 info;
uniform vec3 origin, axisX, axisY, axisZ;
uniform vec2 drift;
void main() {
  tag = info.w;
  if (kind>=12 && kind!=14) {
    local = data;
    detail = info.xyz;
    pixel = position.xy;
    gl_Position = vec4(pixel*vec2(2.,-2.)/view.xy,-position.z,1.);
    return;
  }
  vec3 q = position;
  detail = data;
  vec3 world;
  if (kind == 3) {
    float t = smoothstep(0., 1., (param.x - data.x * .14) / .86);
    vec2 start = info.xy;
    start.y *= extra.w;
    float target = step(0., info.z);
    vec2 end = mix(start, vec2(.5, .425) + (info.zw - .5) * extra.xy, target);
    vec2 at = mix(start, end, t);
    at.y -= target*sin(t*3.14159) * (.08 + .12 * data.x);
    float reveal = smoothstep(.72*(1.-start.x), .72*(1.-start.x)+.28, param.y);
    float light = mix(smoothstep(.64, .72, start.x)*max(0., data.z), 1., reveal);
    light *= 1.-smoothstep(start.x*.76, start.x*.76+.24, param.z);
    float hold = smoothstep(.16, .88, t);
    light *= mix(1., data.z < 0. ? 0. : 1., hold);
    if (data.z< -1.5) light = smoothstep(.84,1.,t);
    float pulse = .85+.15*sin(param.w*(1.+data.x)+data.y*51.);
    float grade = data.z< -1.5 ? .54 : data.y<.25 ? .78 : data.y<.85 ? 1. : 1.31;
    pulse = mix(pulse, .98+.02*sin(param.w*2.+data.x*38.), t*target);
    float size = mix(.7 + 1.55*data.y*data.y, extra.z*grade, t*target);
    float wave = length((at-vec2(.5,.425))*view.xy)/max(view.x,view.y);
    float ring = (param.x-.81)*.97;
    float flash = (1.-smoothstep(.0,.073,abs(wave-ring)))*(1.-target)*step(.8,param.x);
    pulse += flash*1.45;
    float depth = .046 + .035*data.x;
    world = vec3(((at-.5)*view.xy+q.xy*size*light*pulse)*(1.-depth), depth*view.z);
    detail.x = min(1.,pulse * mix(1., .42, hold*(1.-target))+flash);
  } else {
    if (kind == 1 && data.x < -1.5) {
      q.y += data.y*extra.x;
      q.x += (position.x-info.x)*extra.y;
    }
    if (kind == 10) q.xy += data.xy*extra.xy;
    // Stop behind the next ridge instead of filling the whole foreground.
    if (kind == 5 && q.y>2. && param.x>0. && param.y>0.) {
      q.y = max(data.x,data.y+param.x*(1.-origin.z/view.z)/axisY.y+.08);
    }
    if (kind == 4) {
      float t = smoothstep(data.x-.024, data.x+.024, param.x);
      q.xy = (info.xy-.5)*view.xy + position.xy*param.y*(1.-t);
    }
    world = origin + axisX*q.x + axisY*q.y + axisZ*q.z;
    if (kind == 1 && param.w>0.) world.xy -= axisX.xy*q.x*q.y*param.w;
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
uniform vec4 cuts[7], story;
uniform vec2 gaze;

float grain(vec2 p);
float scallop(vec2 d, float n, float angle) {
  float f = fract((atan(d.y, d.x)-angle)*n/6.283185+.5)*2.-1.;
  return .88+.12*sqrt(max(0., 1.-f*f));
}
vec3 torn(vec3 card) {
  vec2 uv = pixel/view.xy+.5;
  float unit = max(view.x, view.y);
  float gap = 1.;
  vec2 normal = vec2(0.);
  if (story.x<.39) {
    gap = -1.;
    for (int i=0; i<7; i++) {
      vec4 cut = cuts[i];
      vec2 d = (uv-cut.xy)*view.xy/unit;
      float len = length(d);
      if (len<cut.z) {
        float inset = cut.z*scallop(d, floor(cut.w), fract(cut.w))-len;
        if (inset>gap) {
          gap = inset;
          normal = d/max(.00001,len);
        }
      }
    }
    if (gap<=0.) return card;
  }
  float edge = gap*unit/max(1.25, unit*.0028);
  if (edge<4.) {
    float light = dot(normal, vec2(.48,.65));
    vec3 paper = mix(vec3(.98,.85,.69), card, .32);
    return paper*(.86+.21*light-.105*floor(edge)-.12*fract(edge));
  }
  vec3 dusk = mix(vec3(30.,35.,73.),vec3(20.,24.,51.),uv.y)/255.;
  float flash = story.y*exp(-dot((uv-vec2(.49,.82))*vec2(2.,3.6),
    (uv-vec2(.49,.82))*vec2(2.,3.6)));
  dusk += vec3(.99,.55,.21)*flash;
  for (int j=0; j<2; j++) {
    float layer = float(j);
    vec2 pos = (pixel+gaze*(.48+layer)+vec2(15.,58.)*story.x*(1.+layer))/(59.+layer*34.);
    vec2 id = floor(pos);
    vec2 at = vec2(grain(id),grain(id+51.))*.83;
    float r = length(fract(pos)-.5-at);
    float shine = .72+.24*sin(story.z+id.x*18.+id.y);
    float quiet = smoothstep(.392,.407,story.x)*(1.-smoothstep(.49,.51,story.x));
    shine *= 1.-.87*quiet*smoothstep(.17,.31,uv.y);
    dusk += vec3(.92,.88,.78)*shine*(1.-smoothstep(.006,.021,r))*(.52+.44*layer);
  }
  return dusk*(1.-.61*exp(-(edge-4.)*.15));
}
float grain(vec2 p) {
  vec3 h = fract(vec3(floor(p).xyx)*vec3(.1031, .1030, .0973));
  h += dot(h, h.yzx+33.33);
  return fract((h.x+h.y)*h.z)-.5;
}
float pool(vec3 source) {
  vec2 d = (pixel-source.xy)/max(1., extra.x);
  return source.z*exp(-dot(d, d)*1.65);
}
float ink(float d) {
  return 1.-smoothstep(-extra.w,extra.w,d);
}
// Each fold carries the same continuous landscape. A second sheet of
// midnight paper is visible through the holes in the illustrated one.
vec3 feast() {
  vec2 at = pixel+view.xy*.5;
  float x = (at.x-story.x)/story.y;
  float y = .5+.5*local.y;
  float fold = local.x*local.z;
  float dusk = story.z;
  float edge = at.x-story.w;
  float gap = -edge;
  float hole = view.x;
  float notch = view.x;
  float shade = 0.;
  for (int i=0; i<6; i++) {
    vec4 bite = cuts[i];
    if (bite.z<=0.) continue;
    vec2 v = at-bite.xy;
    bool top = bite.w>0.;
    if (top) v.x *= bite.w;
    float d = length(v);
    if (d<bite.z*1.6) {
      float rim = d-bite.z*scallop(v,10.,float(i)*.7);
      if (top) {
        notch = min(notch,rim+.31*bite.z);
        hole = min(hole,rim);
      } else {
        hole = min(hole,max(rim,edge));
      }
      shade = max(shade,1.-smoothstep(.0,1.52,d/bite.z));
    }
  }
  if (notch<0.) discard;
  gap = min(gap,hole);
  float m = y+.085*sin(x*10.)+.052*sin(x*23.+.7);
  float n = y+.079*sin(x*13.-1.)+.027*sin(x*32.);
  float l = y+.034*sin(x*17.+.2);
  vec3 c;
  float thick = extra.x;
  if (gap<0.) {
    c = mix(vec3(.105,.126,.278),vec3(.365,.25,.437),y*y);
    vec2 cell = at/extra.y;
    vec2 key = floor(cell);
    float r = grain(key);
    vec2 a = abs(fract(cell)-.5-vec2(r,grain(key.yx+7.))*.62);
    float star = length(a)+min(a.x,a.y)*3.;
    if (r>.31 && star<.158) c = vec3(1.,.86,.58);
    else if (length(a)<.017+.021*r) c = vec3(.96,.94,.85);
    if (m>.68) c = vec3(.176,.192,.358);
    if (n>.79) c = vec3(.102,.142,.286);
    if (l>.92) c = vec3(.071,.086,.194);
    c *= .62+.38*smoothstep(0.,thick*4.,-gap);
    if (hole<0.) {
      c *= .76;
      if (notch<thick || (hole> -thick && edge<0.)) c = mix(detail*.59,vec3(1.,.8,.59),.7+.28*sin(at.x*.06));
    }
  } else {
    c = mix(detail,vec3(1.,.773,.538),y*.67);
    c = mix(c,vec3(.92,.409,.35),dusk*(.32+.59*y));
    vec2 d = (at-sun.xy)/sun.z;
    float dist = length(d);
    c += vec3(.18,.104,.032)*max(0.,1.-dist*.37);
    if (dist<1.85) c += vec3(.04,.042,.028);
    if (dist<1.42) c += vec3(.047,.046,.034);
    if (dist<1.05) c *= .9;
    if (dist<1.) c = vec3(1.,.973,.858);
    if (dist<.82) c = vec3(1.,.862,.51);
    if (m>.68) c = mix(vec3(.298,.53,.58),vec3(.498,.285,.421),dusk);
    if (n>.79) c = mix(vec3(.138,.317,.405),vec3(.252,.196,.37),dusk);
    if (l>.92) c = vec3(.09,.188,.29);
    if (min(abs(m-.68),min(abs(n-.79),abs(l-.92)))<.004) c += .089;
    if (gap<thick*.55) c = vec3(1.,.942,.762);
  }
  c *= 1.-.38*shade;
  c *= .953+.048*local.z+.047*fold-.13*smoothstep(.8,1.,fold);
  if (1.-abs(local.x)<extra.z) c *= fold<0. ? 1.17 : .68;
  if (y<extra.w) c += .126;
  return c*(1.-.16*smoothstep(.92,1.,y));
}
vec3 creature() {
  vec2 q = local.xy*1.37;
  float id = floor(tag+.5);
  float tint = mod(id,5.);
  vec3 plum = vec3(.54,.245,.405);
  vec3 coat = tint<.5 ? plum : tint<1.5 ? vec3(.91,.405,.34) :
    tint<2.5 ? vec3(.93,.69,.37) : tint<3.5 ? vec3(.18,.56,.55) : vec3(.48,.39,.64);
  if (room == 8 && id>4.5) coat = vec3(.275,.52,.748);
  vec3 dark = vec3(.074,.065,.15);
  vec3 milk = vec3(1.,.963,.843);
  float light = param.x;
  float open = local.z;
  float wake = room == 8 ? 0. : detail.z;
  bool mirror = room == 8 ? id>4.5 : mod(id,2.)>.5;
  q.x *= mirror ? -1. : 1.;
  vec2 g = q;
  g.x *= 1.+.17*q.y;
  float head = length(g)-.948;
  float cheek = length((q-vec2(.62,.1))*vec2(1.,1.1))-.498;
  float body = min(max(head,q.y-.75),cheek);
  float stride = room == 8 ? max(0.,-detail.z-1.) : 0.;
  float lift = stride>0. ? (stride-.5)*sign(q.x)*.36 : 0.;
  float foot = length(vec2(abs(q.x)-.46,(q.y-.77+lift)*1.42))-.235;
  float shape = min(foot, body);
  float rim = ink(shape-.045);
  vec3 c = mix(coat*.44,coat*.71,ink(foot));
  c = mix(c,coat*(.98-.21*q.y-.095*q.x),ink(body));
  c += vec3(.45,.29,.13)*ink(body)*exp(-abs(body)*17.)*max(0.,-q.y-.3*q.x);
  c += vec3(.14,.05,.01)*ink(cheek)*(.7-q.y);
  float cover = rim;
  float stretch = sin(wake*3.14159);
  vec2 arm = vec2(abs(q.x)-.81-.2*stretch,q.y-.4+.85*stretch);
  float hand = length(arm)-.188;
  c = mix(c,coat*.59,ink(hand-.04));
  c = mix(c,coat*1.18,ink(hand));
  cover = max(cover,ink(hand-.04));
  vec2 carry = vec2(-.57,.35+param.z*step(34.5,id));
  if (room == 8) carry += vec2(.21,-.12)*max(0.,detail.z);
  vec2 snack = (q-carry)*2.21;
  float biscuit = length(snack)-.92;
  bool scrap = room == 8 || mod(id,3.)<.8;
  if (scrap) biscuit = max(abs(snack.x+.24*snack.y)-.76,abs(snack.y)-.78);
  float cut = min(length(snack-vec2(.16,-.9)),length(snack-vec2(.55,-.66)));
  cut = min(cut,length(snack-vec2(.84,-.34)));
  biscuit = max(biscuit,.33-cut);
  float hold = 1.-smoothstep(.05,.74,stretch);
  cover = max(cover,hold*ink(biscuit-.092));
  if (cover<.5) discard;
  float crumb = min(length(snack-vec2(-.46,-.24)),length(snack-vec2(.14,.21)));
  crumb = min(crumb,length(snack-vec2(-.29,.52)));
  vec3 cake = mix(vec3(1.,.69,.286),vec3(.41,.18,.12),ink(crumb-.144));
  if (scrap) cake = mix(vec3(.99,.72,.56),vec3(.56,.83,.92),step(.1,snack.x));
  c = mix(c,vec3(.43,.21,.134),hold*ink(biscuit-.092));
  c = mix(c,cake,hold*ink(biscuit));
  float paw = length(snack-vec2(-.75,.41))-.34;
  c = mix(c,coat*1.19,ink(paw)*hold*(1.-step(34.5,id)*smoothstep(.0,.32,param.z)));
  float mouth = length((q-vec2(.055,.175))*vec2(.72,1.))-.067;
  if (room == 8) mouth -= .097*max(0.,detail.z);
  c = mix(c,dark,ink(mouth));
  for (int i=0; i<9; i++) {
    float k = float(i)+id*13.;
    vec2 at = vec2(.31+grain(vec2(k,3.))*.83,.31+grain(vec2(k,6.))*.61);
    c = mix(c,vec3(1.,.788,.44),ink(length(q-at)-.034-.032*grain(vec2(k,5.))));
  }
  c = mix(vec3(.044,.055,.127),c,light);
  c += vec3(.31,.15,.041)*param.y*max(0.,.3-q.y)*rim;
  vec2 eye = q+vec2(.08,.313);
  eye.x = abs(eye.x)-.304;
  float pupil = .142-.065*param.y;
  vec2 look = detail.xy;
  if (mirror) look.x *= -1.;
  if (q.x<-.08) eye.x *= -1.;
  float ball = length(eye)-.282;
  float lid = .285-.58*open;
  float white = max(ball,lid-eye.y);
  float visible = smoothstep(0.,.09,open);
  float line = max(abs(eye.y-.055+.12*(eye.x*eye.x*16.))-.023,abs(eye.x)-.21);
  c = mix(c,dark,ink(line)*(1.-visible));
  c = mix(c,vec3(.32,.24,.29),ink(white-.033)*visible);
  c = mix(c,milk*(1.-.15*exp(-abs(eye.y-lid)*21.)),ink(white)*visible);
  vec2 iris = eye-look*(.122+.047*param.y);
  float dotEye = length(iris)-pupil;
  c = mix(c,dark,ink(dotEye)*ink(white)*visible);
  c = mix(c,milk,ink(length(iris+vec2(.033,.047))-.026)*ink(white)*visible);
  return c;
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
    if (room == 1 || (room == 4 && story.x<.39)) {
      vec2 d = (pixel-sun.xy)/max(1., sun.z);
      float shade = 1.-smoothstep(.78, 1.42, length(d-vec2(.08, .16)));
      c *= 1.-.24*shade;
    } else if (room == 2) {
      float glow = pool(lamp0)+pool(lamp1)+pool(lamp2)+pool(lamp3)+pool(lamp4);
      c += vec3(.36, .185, .064)*glow;
      float high = clamp(pixel.y/view.y+.5,0.,1.);
      c += story.y*vec3(.69,.308,.097)*high*high*high;
      c += story.y*.024*sin(param.z*1.73);
    } else if (room == 6) {
      float r = length(pixel+vec2(0.,view.y*.075))/max(view.x,view.y);
      float delta = abs(r-(story.x-.505)*1.94);
      c += vec3(.125,.116,.139)*(1.-smoothstep(.0,.065,delta))*smoothstep(.5,.54,story.x);
    } else if (room == 3) {
      c *= (1.-.17*smoothstep(.32, .51, local.y))*(1.-.18*param.y);
    }
    if (abs(detail.x)>.5) c = max(c, .61*rest);
    if (room == 4 || (room == 7 && !rear)) c = torn(c);
  } else if (kind == 10) {
    c = front*detail.z;
  } else if (kind == 3) {
    c = mix(back, front, detail.x);
  } else if (kind == 5) {
    float dy = (local.y-detail.x)*scale.y;
    float gap = (detail.y-local.y)*scale.y + param.x;
    c *= 1.-param.y*.38*exp(-max(0., gap)/param.z);
    c += extra.rgb*exp(-dy/(scale.y*.35))*exp(-pow(abs(local.x-extra.w)*3., 2.));
    c += vec3(.13, .16, .15)*(1.-.96*smoothstep(.23,.4,story.x)*(1.-story.w))*(1.-smoothstep(param.w-.45, param.w+.45, dy));
  } else if (kind == 6) {
    if (room == 5) {
      vec2 d = pixel-sun.xy-gaze*.157;
      d /= sun.z;
      float last = smoothstep(.366,.379,story.x);
      vec2 v = d-vec2(.33,-.23);
      float hole = length(v)-last*mix(scallop(v,7.,.3),1.,smoothstep(.375,.397,story.x));
      vec2 first = d-vec2(.84,-.29);
      vec2 second = d-vec2(.47,-.68);
      if (length(first)<.49*scallop(first,6.,.1)*smoothstep(.31,.321,story.x) ||
          length(second)<.49*scallop(second,6.,.36)*smoothstep(.338,.35,story.x) || hole<0.) discard;
      if (story.x>=.397) {
        vec3 edge = vec3(.62,.67,.82);
        vec3 face = vec3(1.,.965,.867);
        c = detail.x<.5 || hole<.061 ? edge : face;
        gl_FragColor = vec4(c+grain(pixel)*.011,1.);
        return;
      }
    }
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
    if (room == 9) {
      vec2 q = pixel+view.xy*.5;
      float dusk = story.z;
      float reach = view.y*(.014+.032*dusk);
      float t = max(0.,(q.y-story.w)/reach);
      float x = (q.x-story.x-reach*t*(.46+1.26*dusk))/story.y;
      float foot = abs(fract(x*12.5)*2.-1.);
      float dy = q.y-story.w-extra.x*(2.*x-1.)*(2.*x-1.)+extra.y*(2.*foot-1.);
      float shade = 1.-smoothstep(.72,1.05,dy/reach);
      shade *= smoothstep(-.01,.01,x)*(1.-smoothstep(.99,1.01,x));
      c = mix(c,vec3(.17,.115,.237),shade*(.23+.34*dusk));
    }
  } else if (kind == 11) {
    c = .68*mix(front, back, param.x);
    if (room == 4) c = torn(c);
  }
  if (kind == 18) {
    c = feast();
    paper = pixel;
  } else if (kind == 17) {
    vec2 q = local.xy;
    vec3 rim = mix(vec3(.61,.72,.93),vec3(1.,.56,.22),param.x);
    float d;
    if (tag<0.) {
      d = -q.y-.24*cos(q.x*3.2)+.09*sin(q.x*7.);
      rim *= .35;
    } else {
      q *= vec2(1.62,1.32);
      float turn = detail.x;
      vec2 head = q-vec2(turn*.12,-.15);
      head.x *= 1.+.13*q.y;
      d = length(head)-.82;
      d = min(d,length((q-vec2(.49*turn,.12))*vec2(1.,1.2))-.49);
      d = min(d,length((q-vec2(0.,.49))*vec2(.96,1.55))-.91);
      d = min(d,length(vec2(abs(q.x)-.83,q.y-.52))-.208);
      if (tag>.5) {
        vec2 v = q-vec2(.78,.46);
        vec2 arm = vec2(.39,-1.1);
        d = min(d,length(v-arm*clamp(dot(v,arm)/dot(arm,arm),0.,1.))-.125);
        d = min(d,length(v-arm)-.196);
        d = min(d,length((v-arm-vec2(-.035,-.176))*vec2(1.,.37))-.074);
      }
      rim *= clamp(.48-q.y*.56-.28*q.x,.05,1.);
    }
    if (d>0.) discard;
    c = mix(vec3(17.,21.,47.)/255.,rim, .99*smoothstep(-local.z,0.,d));
    if (tag>=0. && abs(detail.x)>.68) {
      vec2 eye = q-vec2(.85*detail.x,-.29);
      c += rim*.78*(1.-smoothstep(.072,.093,length(eye*vec2(1.55,1.))));
    }
    paper = pixel;
  } else if (kind == 16) {
    vec2 q = local.xy;
    float line = abs(q.y)*4.+.59-.48*q.x;
    float head = length((q-vec2(.94,0.))*vec2(tag,1.));
    alpha = local.z*max(1.-smoothstep(.34,.82,head),
      (1.-smoothstep(.48,1.,line))*(q.x*.5+.5));
    c = vec3(1.,.925,.738);
    paper = pixel;
  } else if (kind == 15) {
    vec2 q = local.xy;
    q.y = q.y*1.37+.13;
    float form = floor(tag);
    float rib = 7.+mod(form*3.,6.);
    float y = abs(q.y);
    float radius = sqrt(max(0.,1.-.83*q.y*q.y));
    if (form==1.) radius = 1.-.47*pow(y,9.);
    if (form==2.) radius = 1.-.63*y;
    if (form==3.) radius = .85-.158*cos(4.7*q.y)-.33*pow(y,5.);
    float cap = form==1. ? .6 : .45;
    float x = abs(q.x);
    float a = q.x/max(.01,radius);
    float frame = abs(fract(q.y*rib*.5+.5)-.5);
    float arc = abs(fract(a*2.9+.5)-.5);
    float shine = max(0.,1.-a*a)*max(0.,1.-q.y*q.y);
    c = detail*(.73+.28*max(0.,1.-a*a));
    c += vec3(.42,.51,.32)*shine;
    c *= .79+.21*smoothstep(.01,.072,frame);
    c += vec3(.085,.053,.036)*(1.-smoothstep(.015,.07,arc));
    alpha = 1.-smoothstep(-.014,.014,max(x-radius,y-1.));
    if (y>.98 && y<1.12 && x<cap) {
      c = abs(y-1.066)<.016 ? vec3(1.,.74,.38) : vec3(.23,.106,.207);
      alpha = 1.;
    }
    if (q.y>1.11 && q.y<1.44 && x<.027+.062*step(1.26,q.y)) {
      c = vec3(.98,.575,.24);
      alpha = 1.;
    }
    if (alpha<.5) discard;
    c = mix(vec3(.249,.155,.309),c,local.z);
    paper = pixel;
  } else if (kind == 14) {
    float radial = length(local.xy);
    float ring = (1.-radial)/.039;
    c = ring>3. ? vec3(1.,.875,.58) : ring>1. && ring<2. ?
        vec3(1.,.74,.455) : vec3(1.,.965,.867);
    if (ring<3. && fract(ring)<.13) c *= vec3(.96,.837,.775);
    if (ring<3.) c *= 1.-.058*fract(ring);
  } else if (kind == 13) {
    c = creature();
    paper = pixel;
  } else if (kind == 12) {
    vec2 d = abs(local.xy);
    float tear = .09*sin(8.*local.x+tag)+.06*sin(17.*local.x);
    float dist = tag<.4 ? length(d) : max(d.x, d.y+tear);
    alpha = (1.-smoothstep(.68-local.z, .72+local.z, dist))*extra.x;
    c = detail*(.94+.1*local.y)+vec3(.49,.39,.28)*step(.51,dist)*(1.-smoothstep(.02,.12,local.z));
    paper = pixel;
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
  // Y points down, so reverse outward faces for WebGL's winding order.
  function face(side, a, b, c, d) {
    if (side>0) quad(d,c,b,a)
    else quad(a,b,c,d)
  }
  function box() {
    for (const s of [-1, 1]) {
      const m = s*.5
      face(s, point(-.5, -.5, m, s), point(.5, -.5, m, s), point(.5, .5, m, s), point(-.5, .5, m, s))
      face(-s, point(m, -.5, -.5, 0, -s), point(m, -.5, .5, 0, -s), point(m, .5, .5, 0, -s), point(m, .5, -.5, 0, -s))
      face(-s, point(-.5, m, -.5, 0, -s), point(.5, m, -.5, 0, -s), point(.5, m, .5, 0, -s), point(-.5, m, .5, 0, -s))
    }
  }
  quad(point(-.5,-.5,.5,1),point(.5,-.5,.5,1),point(.5,.5,.5,1),point(-.5,.5,.5,1))
  const flat = mesh()
  quad(point(-.5,-.5,-.5,-1),point(.5,-.5,-.5,-1),point(.5,.5,-.5,-1),point(-.5,.5,-.5,-1))
  const reverse = mesh()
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
  for (let i=3; i<6; i++) {
    function row(j, bottom) {
      const x = j/240, y = ridge(i, x)
      return point(x-.5, bottom ? 4 : y, 0, y, ridge(i+1, x))
    }
    for (let j=-30; j<270; j++) quad(row(j, 0), row(j+1, 0), row(j+1, 1), row(j, 1))
    hills[i] = mesh()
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
  // Join nearby points on a stroke with smaller pinpricks of light.
  for (let i=0; i<targets.length; i+=2) {
    for (let j=0; j<i; j+=2) {
      const dx = (targets[i]-targets[j])*4, dy = targets[i+1]-targets[j+1]
      if (dx*dx+dy*dy>.00345) continue
      const x = ((targets[i]+targets[j])*.5-left)/(right-left || 1)
      const y = ((targets[i+1]+targets[j+1])*.5-top)/(bottom-top || 1)
      circle(8, .95, .12, -2, x, y, x, y)
    }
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
  const groves = [
    [.15,.18,.23,.58,.61,.83,.86],
    [.09,.12,.42,.45,.47,.71,.75,.77],
    [.27,.31,.34,.64,.68,.91]
  ]
  const trees = []
  for (let i=3; i<6; i++) {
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
    for (const x of groves[i-3]) {
      const size = .68+.53*random(), shade = random()<.5 ? .78 : 1.18
      card(x,size,shade,-.045,.045,.015,-.24)
      card(x,size,shade,-.27,.27,-.14,-.7,1)
      card(x,size,shade,-.21,.21,-.4,-.86,1)
      card(x,size,shade,-.15,.15,-.64,-1,1)
    }
    trees[i] = mesh()
  }
  return {vertices:new Float32Array(vertices), flat, reverse, trees, slat, fan, hills, stars, trail, spot, sun, cookie, lanterns}
}

const hillColors = [0x708da0, 0x608398, 0x50798e, 0x3f7284, 0x235066, 0x17304a]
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
  for (const name of 'view param extra kind front back origin axisX axisY axisZ drift sun lamp0 lamp1 lamp2 lamp3 lamp4 scale room cuts story gaze darkBoard lightBoard'.split(' ')) {
    u[name] = gl.getUniformLocation(program, name==='cuts' ? 'cuts[0]' : name)
  }
  const shapes = geometry(options.stars)
  const buffer = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.bufferData(gl.ARRAY_BUFFER, shapes.vertices, gl.STATIC_DRAW)
  shapes.vertices = null
  const attributes = {}
  for (const name of ['position','data','info']) attributes[name] = gl.getAttribLocation(program,name)
  function attribute(name, size, offset) {
    const i = attributes[name]
    gl.enableVertexAttribArray(i)
    gl.vertexAttribPointer(i, size, gl.FLOAT, false, 40, offset)
  }
  function bindBuffer(source) {
    gl.bindBuffer(gl.ARRAY_BUFFER, source)
    attribute('position', 3, 0)
    attribute('data', 3, 12)
    attribute('info', 4, 24)
  }
  function restore() {
    gl.useProgram(program)
    bindBuffer(buffer)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, dark)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, light)
    gl.enable(gl.DEPTH_TEST)
    gl.depthRange(0, 1)
    gl.clearDepth(1)
    gl.depthMask(true)
    gl.depthFunc(gl.LEQUAL)
    gl.colorMask(true, true, true, true)
    gl.disable(gl.CULL_FACE)
    gl.frontFace(gl.CCW)
    gl.cullFace(gl.BACK)
    gl.disable(gl.POLYGON_OFFSET_FILL)
    gl.disable(gl.BLEND)
    gl.blendEquation(gl.FUNC_ADD)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
  }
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

  const pages = Array.isArray(options.book) ? options.book : options.book?.pages
  const book = pages?.length ? createBook(gl, {
    load:options.load, pages, dark:options.book.dark ?? options.board.dark,
    project:options.book.project, changed:options.changed ?? (() => {})
  }) : null
  restore()
  let w, h, focal, portrait
  function resize(width, height, ratio) {
    w = max(1, width)
    h = max(1, height)
    portrait = w<h
    focal = max(w, h)*1.65
    boardWidth = min(w*(portrait ? .92 : .74), h*1.344)
    const size = boardWidth*ratio<=1024 ? 1024 : 2048
    if (size!==boardSize) {
      boardSize = size
      upload(0, dark, options.board.dark, size)
      upload(1, light, options.board.light, size)
    }
    canvas.width = Math.round(w*ratio)
    canvas.height = Math.round(h*ratio)
    if (book) {
      book.resize(w, h, ratio)
      restore()
    }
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
  // 7 lantern paper, 8 soft shadow, 9 floor or wall, 10 ridge cutouts, 11 lining,
  // 12 scraps, 13 creatures, 14 sunrise, 15 festival, 16 shooting star, 17 audience,
  // 18 the folded day.
  function paint(shape, kind) {
    gl.uniform1i(u.kind, kind)
    if (shape===shapes.slat) gl.enable(gl.CULL_FACE)
    gl.drawArrays(gl.TRIANGLES, shape.first, shape.count)
    if (shape===shapes.slat) gl.disable(gl.CULL_FACE)
  }
  // One reusable stream for moving paper pieces. Coordinates here are
  // projected, so a single batch can span the whole depth of the scene.
  const stream = gl.createBuffer()
  const batch = new Float32Array(60*448)
  gl.bindBuffer(gl.ARRAY_BUFFER,stream)
  gl.bufferData(gl.ARRAY_BUFFER,batch.byteLength,gl.DYNAMIC_DRAW)
  gl.bindBuffer(gl.ARRAY_BUFFER,buffer)
  const group = {first:0, count:0}
  const corners = [-1,-1, 1,-1, 1,1, 1,1, -1,1, -1,-1]
  let used = 0
  function piece(x, y, depth, rx, ry, angle, a, b, c, d, e) {
    if (x+rx+ry<0 || x-rx-ry>w || y+rx+ry<0 || y-rx-ry>h) return
    const co = cos(angle), si = sin(angle)
    for (let i=0; i<12; i+=2) {
      const u = corners[i], v = corners[i+1]
      batch[used++] = x-w*.5 + co*rx*u-si*ry*v
      batch[used++] = y-h*.5 + si*rx*u+co*ry*v
      batch[used++] = depth
      batch[used++] = u
      batch[used++] = v
      batch[used++] = a
      batch[used++] = b
      batch[used++] = c
      batch[used++] = d
      batch[used++] = e
    }
  }
  function flush(kind) {
    if (!used) return
    bindBuffer(stream)
    gl.bufferSubData(gl.ARRAY_BUFFER,0,batch)
    group.count = used/10
    if (kind===13 || kind===15 || kind===17 || kind===18) paint(group, kind)
    else {
      gl.enable(gl.BLEND)
      gl.depthMask(false)
      paint(group, kind)
      gl.depthMask(true)
      gl.disable(gl.BLEND)
    }
    bindBuffer(buffer)
    used = 0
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
    const width = w*(portrait ? .92 : .8)
    color(u.front, 0xfff8e6)
    color(u.back, 0x8089b3)
    gl.uniform4f(u.param, gather, appear, fade, time)
    gl.uniform4f(u.extra, width/w, width/(4*h), max(1.7, width*.0059), writing ? .646-2.25/h : 1)
    paint(shapes.stars, 3)
  }
  const cuts = new Float32Array(28)
  function wall(scene, p, pointer, shake=0) {
    const hero = scene==='hero', dawn = scene==='dawn', lamps = scene==='lamps'
    const step = w/25
    const eaten = hero && p>.05 && p<.84
    gl.uniform1i(u.room, eaten ? 4 : lamps ? 2 : hero && p>=.84 ? 7 : hero || dawn ? 1 : 6)
    if (eaten && p>=.39) {
      gl.uniform4f(u.param,1,0,0,0)
      place(.5, .5, 0)
      axes(0, w, h, 0)
      paint(shapes.flat, 1)
      gl.uniform1i(u.room, 0)
      return
    }
    for (let i=0; i<25; i++) {
      const f = i/24
      const alt = (i%2 ? 1 : -1)
      let angle = 0
      if (hero) {
        angle = turn((p-.84-f*.068)/.041)+shake*.22*sin(i*3.8)
        color(u.front, sky[i], night, ease(.38,.4,p))
        color(u.back, sky[4], sky[3], f, alt*1.45)
      } else if (dawn) {
        angle = turn((p-.09-abs(f-.5)*.74)/.13)
        color(u.front, night, night, 0, alt)
        const edge = abs(f-.5)*2
        color(u.back, i%2 ? sky[10] : sky[0], sky[4], ease(.48,1,edge),alt*4)
      } else if (lamps) {
        const darken = ease(.04,.88,p)
        color(u.front,sky[15],sky[17],f,alt*1.4)
        if (darken) gl.uniform3f(u.front,mix(125-77*f,45,darken)/255,
          mix(70-26*f,29,darken)/255,mix(106-20*f,66,darken)/255)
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
        paint(shapes.flat, 11)
      }
      const thick = step*.096
      gl.uniform3f(u.origin, (i-12)*step+shake*w*.006, shake*h*.017, -thick*.5)
      axes(0, step+.035, h*1.12, thick, angle)
      if (dawn) {
        // Fan the upper ends apart as the sun rises.
        const fan = .55*ease(.08,.59,p)
        gl.uniform3f(u.axisY, -(i-12)*step*fan, h*1.12, 0)
        const side = abs(sin(angle))
        gl.uniform4f(u.param,.73+.27*abs(cos(angle))+sin(2*angle)*.165,side,i,.55*ease(.08,.59,p))
      } else shade(angle, i)
      paint(!angle ? shapes.flat : angle===PI ? shapes.reverse : shapes.slat, 1)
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
  function hills(p, day, shake, growth, dawn) {
    const nightfall = dawn ? 1 : ease(.225,.4,p)
    const crowd = dawn ? 0 : ease(.47,.59,p)*(1-day)
    const lit = dawn ? day : ease(.68,.78,p)*(1-day)
    const height = .222*h
    for (let i=3; i<6; i++) {
      levels[i] = .747-.015*abs(shake)-crowd*(.36-.135*(i-3))
        +(dawn ? (portrait ? -.112 : -.105) : .118*day+lit*(6-i)*(portrait ? .068 : .051))
    }
    for (let i=5; i>=3; i--) {
      const z = .322+i*.014
      place(.5,levels[i],z)
      const size = min(w*.094,h*.089)*(.42+.13*i)
      axes(z,w,height,0)
      color(u.front,hillColors[i],0x0c1024,nightfall*(1-day),lit*(6-i)*3)
      const gap = i<5 ? (levels[i+1]-levels[i])*h : 0
      gl.uniform4f(u.param,gap,i===5 ? 0 : 1,max(6,h*.018),max(1.3,h*.0028))
      gl.uniform4f(u.extra,.41*lit,.17*lit,.066*lit,lit ? 0 : .56)
      paint(shapes.hills[i],5)
      if (!growth) continue
      axes(z,w,height,size*.06)
      gl.uniform4f(u.extra,size/w,size*growth*(dawn ? .64 : 1)/height,0,0)
      paint(shapes.trees[i],10)
    }
  }
  function board(p, pointer, shake) {
    const enter = ease(.68, .784, p)
    const square = ease(.84, .947, p)
    const width = boardWidth*(.94+.32*enter-.26*square)
    const height = width/1.6
    const z = .19+.055*enter
    const yaw = -.39*(1-square), pitch = .24*(1-square)
    const cx = .5+.04*(1-square)
    const high = .285+height*.478/h
    const cy = mix(mix(1.54,high,enter),portrait ? .46 : .452,square)
    const step = width/25
    const thick = step*.125
    for (let i=0; i<25; i++) {
      const angle = turn((p-.84-i*.0026)/.045)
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
      paint(!angle ? shapes.flat : angle===PI ? shapes.reverse : shapes.slat, 2)
    }
    wall('hero',p,pointer,shake)
    shadow(cx+.008,cy+.023,.095,width*.69,height*.76,.56)
  }
  function noise(i) {
    const n = sin(i*74.312+1.3)*18478.125
    return n-Math.floor(n)
  }
  function scraps(p, bites, r) {
    const size = max(w,h)
    for (let i=0; i<10; i++) {
      const solar = i>=6 && i<9
      const start = i<6 ? bites[i][3] : solar ? .31+(i-6)*.028 : .366
      const age = (p-start)/.086
      if (age<=0 || age>1.5) continue
      const x = i<6 ? bites[i][0]*w : (solar ? .444 : .46)*w
      const y = i<6 ? bites[i][1]*h : (solar ? .606 : .54)*h
      const radius = i<6 ? bites[i][2]*size : solar ? .5*r : .22*size
      for (let j=0; j<76; j++) {
        const k = i*197+j*7
        const loose = j%3===1
        const t = age-(loose ? .44*noise(k+6) : 0)
        if (t<=0) continue
        const a = noise(k)*PI*2
        const near = j%19===0 && !solar
        const drift = radius*(loose ? .93 : .4+.52*noise(k+1))
        const flight = t*size*(.09+noise(k+2)*.38)*(loose ? .21 : solar ? .51 : 1)
        const xx = clamp((x+cos(a)*drift)/w)*w
        const col = solar ? j%2 ? 0xffea99 : 0xfff6dd : sky[Math.floor(clamp(xx/w)*24.999)]
        const cx = xx+cos(a)*flight+(.5*w-x)*t*.34
        const cy = clamp((y+sin(a)*drift)/h)*h+sin(a)*flight+h*t*(loose ? 1.65*t-.08 : 1.58*t-.56)
        const scale = (solar ? .004 : .01)*size*(.21+noise(k+3))*ease(0,.07,t)
          *(near ? 1+10*t*t : 1)
        const spin = t*(6+noise(k+4)*9)
        const light = .91+.31*cos(spin)
        piece(cx, cy, .82, scale*(.2+abs(sin(spin))), scale*(.44+noise(k+5)), a+spin*.51,
          near ? .32 : .015, (col>>16)*light/255, (col>>8&255)*light/255, (col&255)*light/255, noise(k+6))
      }
    }
    gl.uniform4f(u.extra,1-ease(.388,.40,p),0,0,0)
    flush(12)
  }
  function cast(state, dawn, light, day) {
    const {pointer, p, time} = state
    const shock = dawn ? 0 : light*(1-day)
    const drop = dawn ? 0 : ease(.77,.825,p)
    const crowd = dawn ? 1 : ease(.48,.61,p)
    gl.uniform4f(u.param,light,shock,drop*2.1,0)
    gl.uniform4f(u.extra,0,0,0,.012)
    for (let i=35; i>=0; i--) {
      const big = i===35
      const start = i===21 ? .51 : i===5 || i===28 ? .535 : big ? .585 : .546+.052*noise(i*37)
      const wakeAt = .6+.34*noise(133+i)
      const wake = dawn ? ease(wakeAt,wakeAt+.06,p) : 1
      const blink = (time+noise(i+44)*7)%(2.1+2.9*noise(i+374))
      let open = dawn ? wake : ease(start,start+(big ? .035 : .0045),p)
      open *= 1-ease(.135,0,abs(blink-.135))*(1-shock)
      if (!dawn && p<start) continue
      const row = i<10 ? 0 : i<19 ? 1 : i<26 ? 2 : 3
      const index = i-(row===0 ? 0 : row===1 ? 10 : row===2 ? 19 : 26)
      let depth = .76+i*.005
      const keep = i>=25
      const width = row===0 ? .024 : row===1 ? .036 : row===2 ? .052 : .044
      let x = (index+.5+.32*(noise(i+34)-.5))/(row===0 ? 10 : row===1 ? 9 : row===2 ? 7 : 11.6)
      if (big) x = .874
      let r = w*(big ? .139 : width*(.75+.39*noise(i+66)))
      let y = .462+.143*row+.049*noise(i*24)
      if (row>=2 && !big) x *= .90
      if (i===25) {
        x = .927
        y = .571
      }
      if (i===21) {
        x = .321
        if (portrait && !dawn) r *= 1+.36*(1-crowd)
      }
      if (big) y = portrait ? .918 : .865
      if (dawn) {
        y = .73+.074*row+.04*noise(i*24)
        r *= portrait ? (big ? 1 : 1.29) : (big ? .7 : .8)
        y -= r/h*.36
        r *= 1+.035*sin(time*2+i)*(i%3===0 ? 1-wake : 0)
      } else {
        y += (1-crowd)*.049
        if (!big) {
          y += (3-row)*shock*(portrait ? .057 : .044)
          r *= 1+shock*(portrait ? .3 : -.12)
          if (row===3) y = min(y,.966)
        }
        if (i%4===0 && row<3) y += .038*shock
        if (keep) {
          const slot = big ? 10 : i===25 ? 9 : i-26
          const settle = ease(.84+.009*noise(i),.899+.011*noise(i+3),p)
          x = mix(x,(slot+.5)/11,settle)
          r = mix(r,w*(.033+.009*noise(i+22)),settle)
          y = mix(y,1-.72*r/h,settle)-.36*r/h*sin(PI*settle)
        } else if (p>.84) {
          const hop = clamp((p-.84-((i*7)%25)*.00198)/.012)
          if (hop===1) continue
          if (hop>0) {
            // Cross the ridge at the top of the jump, then sink behind its card.
            const hill = row+3
            const z = .322+hill*.014
            const lip = levels[hill]+.222*ridge(hill,x)
            const peak = min(y-.38*r/h,lip-1.14*r/h-.005)
            y = mix(y,peak,1-(1-min(1,hop*2))**2)
            if (hop>=.5) {
              depth = z/(1-z)-.008
              y = mix(peak,lip+1.6*r/h+.02,(hop*2-1)**2)
            }
          }
        }
      }
      const idle = Math.floor(time*.67)
      const dart = ease(.79,.97,time*.67-idle)
      let gx = mix(noise(idle),noise(idle+1),dart)*1.8-.9
      let gy = -.12+.37*sin(time*1.33)
      if (idle%4===2) gx = i%2 ? .92 : -.92
      if (!dawn && i===21 && p<.535) {
        gx = .08
        gy = 0
        open *= 1-ease(.003,0,abs(p-.525))
      }
      const tx = (pointer.x*.5+.5-x)*w
      const ty = (pointer.y*.5+.5-y)*h
      const dist = max(r,Math.sqrt(tx*tx+ty*ty))
      const look = dawn ? 1 : day
      gx = mix(gx*(1-shock),(.5-x)*1.2,look)
      gy = mix(gy*(1-shock),-.85,look)
      gx = mix(gx,tx/dist,pointer.on)
      gy = mix(gy,ty/dist,pointer.on)
      const tilt = (noise(i+9)-.5)*.44*(1-shock*.7)+(dawn ? (1-wake)*.26 : 0)
      const stretch = sin(wake*PI)
      piece(x*w,y*h-r*.16*stretch,depth,r*1.37,r*1.37*(1+.22*stretch),tilt,open,gx,gy,wake,i)
    }
    flush(13)
  }
  function hero(state) {
    const {p, pointer, time} = state
    const bites = portrait ? BITES.tall : BITES.wide
    const caught = ease(.68,.78,p)
    const day = ease(.84,.95,p)
    let shake = 0
    for (let i=0; i<6; i++) {
      const bite = bites[i]
      cuts[i*4] = bite[0]
      cuts[i*4+1] = bite[1]
      cuts[i*4+2] = bite[2]*biteOpen(i,p)
      cuts[i*4+3] = bite[4]+bite[5]
      const t = (p-bite[3]-.009)/.032
      if (t>0 && t<1) shake = sin(t*19)*(1-t)**1.4
    }
    cuts[24] = .46
    cuts[25] = .54
    cuts[26] = ease(.366,.389,p)*1.1
    cuts[27] = 6.22
    gl.uniform4fv(u.cuts, cuts)
    gl.uniform4f(u.story, p, caught*(1-day), time, day)
    const swing = ease(.365,.40,p)
    const x = .4+.448*swing
    const y = .62-.48*swing-.115*sin(PI*swing)-.35*ease(.68,.81,p)
    const r = min(.057*w,.12*h)*(1+(portrait ? .50 : -.14)*swing)
    gl.uniform3f(u.sun, (x-.5)*w, (y-.5)*h, r)
    hills(p,day,shake,ease(.29,.41,p),false)
    if (p>.51) cast(state,false,caught,day)
    if (p>.68) board(p,pointer,shake)
    else wall('hero',p,pointer,shake)
    if (p<.34) stars(0,0,ease(.05,.34,p),time)
    if (p<.19) {
      place(.5,.5,.1)
      axes(.1,1,1,0)
      color(u.front,0xffffff)
      gl.uniform4f(u.param,ease(.05,.19,p),max(1.2,min(2.15,w*.0016)),0,0)
      paint(shapes.trail,4)
    }
    if (p<.31) sunshine(x,y,r,0)
    else if (p<.81) {
      gl.uniform1i(u.room,5)
      const cool = ease(.36,.398,p)
      place(x,y,.13)
      axes(.13,r,r,.14*r,-.18,.24)
      color(u.front,0xfff6dd)
      color(u.back,0xe9bf88,0xa7add0,cool)
      paint(shapes.sun,6)
      if (p<.397) {
        axes(.13,r*.8,r*.8,r*.23,-.18,.24)
        color(u.front,0xffdf94,0xfff6dd,cool)
        color(u.back,0xe09862,0xfff6dd,cool)
        paint(shapes.sun,6)
      }
      gl.uniform1i(u.room,0)
    }
    if (p>.05 && p<.4) scraps(p,bites,r)
  }
  function sunrise(state) {
    const {p,pointer,time} = state
    const rise = ease(.08,.6,p)
    const r = w*(portrait ? .75 : .55)
    // Keep the inner disc behind the whole heading even on tall phones.
    const summit = min(.68,.265+.558*w/h)
    const y = mix(.78+r/h,summit,rise)
    gl.uniform4f(u.story,1,0,time,rise)
    gl.uniform3f(u.sun,0,(y-.5)*h,r)
    cast(state,true,.46+.54*rise,1)
    hills(p,rise,0,1,true)
    if (rise) {
      place(.5,y,.1)
      axes(.1,r,r,0)
      paint(shapes.sun,14)
    }
    wall('dawn',p,pointer)
    if (p<.56) stars(0,1,ease(.09,.56,p),time)
  }

  const diners = new Float32Array(6*5)
  function agents(state) {
    const {p, agents, dark, time, pointer} = state
    const dusk = clamp((25-dark)/19)*ease(0,1,agents)
    const width = w*(portrait ? .948 : .926)
    const left = (w-width)*.5
    const step = width/25
    const edge = left+width*mix(1,dark/25,ease(0,1,agents))
    const high = h*(portrait ? .302 : .34)
    const height = h*(portrait ? .398 : .423)
    const bow = h*(portrait ? .024 : .038)
    const pleat = min(step*.112,h*.008)
    const r = min(width*.088,height*.145)
    const base = high+height
    const horizon = .61
    gl.uniform2f(u.drift,0,0)
    place(.5,horizon*.5,0)
    axes(0,w,h*horizon,0)
    color(u.front,0xf9e9d0,0xf6d3bd,dusk)
    color(u.back,0xe6be83,0x935071,dusk)
    paint(shapes.flat,9)
    gl.uniform1i(u.room,9)
    gl.uniform4f(u.story,left,width,dusk,base)
    gl.uniform4f(u.extra,bow,pleat,0,0)
    place(.5,.5+horizon*.5,0)
    axes(0,w,h*(1-horizon),0)
    color(u.front,0xe6ba81,0x623e61,dusk)
    color(u.back,0xffebc6,0xf3c198,dusk)
    paint(shapes.flat,9)

    gl.uniform1i(u.room,0)
    for (let i=0; i<6; i++) {
      const t = clamp(agents-i)
      const side = i===1 || i===3
      const seat = i===0 ? 0 : i===2 ? 1 : i-2
      const spacing = min(.205*width,4.06*r)
      const start = min(edge-1.04*r,left+width-r*1.32-max(0,min(3,(agents-1)*.56))*spacing)
      const x = side ? edge : start+spacing*seat
      const top = high+bow*((x-w*.5)/(.5*width))**2
      const y = top+(side ? height*(i===1 ? .365 : .742) : 0)
      const k = i*4
      const depth = ease(.79,1,t)*(1.12+.39*ease(i,i+3,agents)+.44*p)
      cuts[k] = x+r*(side ? .34 : -.62)
      cuts[k+1] = y
      cuts[k+2] = r*depth*(side ? .91 : i===2 ? 1.24 : i===4 ? .77 : 1)
      cuts[k+3] = side ? 0 : (portrait ? 1.48 : .93)

      // Reversing the same arc lets a departing diner hop to the table.
      const run = ease(0,.62,t)
      const up = ease(.55,.96,t)
      const gait = t*PI*13
      const foot = base+bow+r*.36
      const cx = mix(w+1.6*r,x,run)+r*(side ? 1.87-.67*depth : .26)*up
      const cy = mix(foot-r*(.97+.19*abs(sin(gait))),y+(side ? 0 : cuts[k+2]-.88*r),up)
        -r*sin(PI*up)*1.21
      const a = i*5
      diners[a] = cx
      diners[a+1] = cy
      diners[a+2] = up
      const dx = (.5+.5*pointer.x)*w-cx, dy = (.5+.5*pointer.y)*h-cy
      diners[a+3] = pointer.on*ease(4*r,2.55*r,Math.sqrt(dx*dx+dy*dy))
      if (t>0 && up<1) shadow(cx/w,foot/h,.28,r*1.4,r*.25,.78*(1-up))
      diners[a+4] = t
    }
    for (let i=0; i<25; i++) {
      const f = (i-12)/12.5
      const x = left+(i+.5)*step
      const y = base+bow*f*f
      shadow((x+step*(.08+dusk*.18))/w,y/h+.002+.003*dusk,.04,
        step*1.42,h*(.017+.014*dusk),.71)
      const sign = i%2 ? 1 : -1
      const index = i*14/24
      const a = sky[Math.floor(index)], b = sky[Math.ceil(index)]
      const t = index%1
      const first = used
      piece(x,y-height*.5,.22,step*.5,height*.5,0,sign,
        mix(a>>16,b>>16,t)/255,mix(a>>8&255,b>>8&255,t)/255,mix(a&255,b&255,t)/255,0)
      for (let j=first; j<used; j+=10) {
        const side = batch[j+3]
        batch[j+1] += bow*((f+side/25)**2-f*f)+side*sign*pleat
        batch[j+2] += side*sign*.012
      }
    }
    const sr = min(width*.083,height*.18)
    gl.uniform3f(u.sun,mix(left+width*.69,edge-sr*1.59,ease(0,.68,dusk)),
      high+height*(.276+dusk*.235+p*.033),sr)
    gl.uniform4f(u.story,left,width,dusk,edge)
    gl.uniform4f(u.extra,max(1.6,r*.104),r*.94,.048,.008)
    gl.uniform4fv(u.cuts,cuts)
    flush(18)

    gl.uniform1i(u.room,8)
    gl.uniform4f(u.param,1,.14*dusk,0,0)
    gl.uniform4f(u.extra,0,0,0,.85/r)
    for (let i=0; i<6; i++) {
      const a = i*5
      if (!diners[a+4]) continue
      const x = diners[a], y = diners[a+1], up = diners[a+2]
      const dx = (.5+.5*pointer.x)*w-x, dy = (.5+.5*pointer.y)*h-y
      const dist = Math.sqrt(dx*dx+dy*dy)
      const look = diners[a+3]
      const phase = time*(7.5+i*.41)+i*4
      const chew = (.5+.5*sin(phase))**2*(1-look)*up
      const blink = ease(.09,.018,abs((time*.33+i*.39)%1-.5))*(1-look)
      const gait = sin(diners[a+4]*PI*13)
      const tilt = mix(.14*gait,(i===5 ? -.32 : i%2 ? -.13 : .18)+.11*chew,up)*(1-look)
      const gx = mix(i%2 ? -.85 : -.42,dx/max(r,dist),look)
      const gy = mix(.71,dy/max(r,dist),look)
      const size = r*1.37
      piece(x,y+chew*r*.104,.64+i*.01,size*(1+.065*chew),size*(1-.097*chew),
        tilt,1-blink,gx,gy,up<1 ? -1.5-.49*gait : chew,i)
    }
    flush(13)
    gl.uniform1i(u.room,0)
    gl.uniform4f(u.extra,1,0,0,0)
    for (let i=0; i<6; i++) {
      const a = i*5
      if (diners[a+4]<=.94) continue
      const x = diners[a], y = diners[a+1]
      const stop = diners[a+3]
      const scatter = r*ease(.94,1,diners[a+4])
      for (let j=0; j<14; j++) {
        const k = i*14+j
        const t = (time*.94+noise(k))%1
        const s = scatter*(.05+.115*noise(k+2))*sin(PI*t)*(1-stop)
        const px = x+r*((i===5 ? .6 : -.6)+(noise(k+4)-.5)*3*t)
        const py = y+.51*r+(base+bow-y-.51*r)*t*t
        piece(px,py,.54,s,s*.72,k+t*6,.04,1,.66+.29*noise(k+3),.34+.38*noise(k+1),j%3)
      }
      for (let j=0; j<10; j++) {
        const k = i*17+j
        const px = x+r*((noise(k)-.5)*3.1-.36)
        const py = base+bow*((px-w*.5)/(.5*width))**2+r*(.2+.42*noise(k+1))
        const s = scatter*(.05+.17*noise(k+3))
        piece(px+s*.41,py+s*.32,.42,s*1.42,s*.46,0,.26,.22,.12,.19,0)
        piece(px,py,.51,s,s*.62,noise(k+6)*1.6,.045,1,.6+.3*noise(k+2),.42,j%3)
      }
    }
    flush(12)
  }

  const sources = [u.lamp0, u.lamp1, u.lamp2, u.lamp3, u.lamp4]
  const lights = new Float32Array(10)
  const tilt = new Float32Array(5)
  function audience(time, festival=0) {
    const warm = festival>0
    const base = warm ? 1.08-.085*festival : .952
    const r = h*(warm ? .032 : portrait ? .059 : .069)
    const count = min(100,max(3,Math.floor(w/(r*2.05))))
    gl.uniform4f(u.param,warm ? 1 : 0,0,0,0)
    for (let i=0; i<count; i++) {
      let x = (i+.5+.17*(noise(i+81)-.5))/count
      if (i===Math.floor(count*.28)) x -= .115/count
      const size = r*(.73+.37*noise(i+12))
      const point = !warm && i===Math.floor(count*.28)
      const glance = (i%5===2 && i+1<count) || i%5===3 || i===count-1 ? ease(.43,.94,sin(time*.76+i*.16-.95)) : 0
      const turn = mix((.5-x)*1.17, i%5===2 && i+1<count ? 1 : -1, glance)
      const y = base*h-size*(.52+.21*cos((x-.5)*6.4))
      piece(x*w,y,.83,size*1.62,size*1.32,.12*turn,max(.066,2.6/size),turn,0,0,point ? 1 : 0)
    }
    piece(.5*w,base*h,.81,w*.5,h*.084,0,.056,0,0,0,-1)
    flush(17)
  }
  function festival(t, time, pointer) {
    for (let j=351; j>=0; j--) {
      const i = j<104 ? (j%2 ? 300 : 0)+Math.floor(j/2) : j-52
      const layer = (i%300)/300
      const k = i*11
      const close = layer**11
      const phase = time*(.46+.31*noise(k))+i*23
      const tilt = .097*sin(phase)
      const size = min(w,h)*(.012+.026*layer+.158*close)*(1+noise(k+8))
      const travel = t*(1.08+close*1.2+.12*noise(k+1))
      const start = (i>=300 ? 1.04+.23*noise(k+2) : noise(k+2)*1.13)+1.42*close*noise(k+2)
      const y = (1+start-travel)*h+size*.72+sin(phase)*size*.14
      const x = w*(noise(k+3)*1.08-.04+.049*sin(phase*.56+t*3))+
        pointer.x*pointer.on*size*.22
      const type = Math.floor(noise(k+4)*5)
      const col = lit[type]
      piece(x,y,.12+layer*.12,size*widths[type]*.5,size*lengths[type]*.685,tilt,
        .54+.46*layer,(col>>16)/255,(col>>8&255)/255,(col&255)/255,type+.1)
    }
    const far = ease(0,.32,t)
    for (let i=0; i<64; i++) {
      const size = min(w,h)*(.007+.013*noise(i+32))
      const y = 1.045-far*(.107+.056*noise(i+132))+.004*sin(i+time)
      piece(w*(i+.5)/64,h*y,.093,size*.48,size*.84,0,.78,1,.69,.29,i%4)
    }
    flush(15)
  }
  function lanterns(state) {
    const {lamps, pointer, time} = state
    const p = min(1,state.p/.72)
    const t = clamp((state.p-.72)/.28)
    const lift = t*ease(0,.24,t)
    const size = min(w*.126, h*.176)
    for (let i=0; i<5; i++) {
      const t = clamp((p-i*.009)/.114)
      const angle = (.094-i*.012)*sin(PI*t*3)*(1-t)+lift*.1*sin(time+i)
      const x = .5+(i-2)*(.1824+lift*.117)
      const y = (portrait ? .29 : .4)-.64*(1-ease(0, .68, t))+.023*sin(PI*t*3)*(1-t)
        -lift*(.66+.3*sin(i*3.7))
      tilt[i] = angle
      lights[i*2] = (x-.5)*w-angle*size*1.6
      lights[i*2+1] = (y-.5)*h
      gl.uniform3f(sources[i], lights[i*2], lights[i*2+1], lamps[i])
    }
    gl.uniform4f(u.extra, size*1.28, 0, 0, 0)
    gl.uniform4f(u.story,0,ease(0,.43,t),time,0)
    if (t) {
      audience(time,ease(0,.28,t))
      festival(t,time,pointer)
    }
    wall('lamps', t, pointer)
    for (let i=0; i<5; i++) {
      const x = .5+lights[i*2]/w, y = .5+lights[i*2+1]/h
      if (y<-.31 || x<-.21 || x>1.21) continue
      const angle = tilt[i]
      const width = widths[i]*size
      const pitch = -.37*lift
      const height = lengths[i]*size*cos(pitch)
      const cap = height*.065
      const z = .18
      shadow(x+.008, y+.022, .039, width*.92, height*.84, .56-.25*lamps[i])
      color(u.front, 0x302450)
      place(x+sin(angle)*.5*h/w, y-.5*cos(angle), z)
      axes(z, max(1, size*.009), h, 1, 0, 0, angle)
      paint(shapes.slat, 0)
      place(x, y, z)
      axes(z, width*.5, lengths[i]*size, width*.5, 0, pitch, angle)
      gl.uniform4f(u.param, lamps[i], ribs[i], 0, 0)
      color(u.front, shades[i])
      color(u.back, lit[i])
      paint(shapes.lanterns[i], 7)
      for (let j=-1; j<=1; j+=2) {
        const offset = j*(height+cap*.72)*.5
        place(x-sin(angle)*offset/w, y+cos(angle)*offset/h, z)
        axes(z, width*caps[i]*1.14, cap, width*.37, 0, pitch, angle)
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

  function draw(state, top=0, bottom=h) {
    if (disposed) return false
    const height = canvas.height
    const from = Math.round(clamp(top/h)*height)
    const to = Math.round(clamp(bottom/h)*height)
    if (from>=to) return false
    gl.enable(gl.SCISSOR_TEST)
    gl.scissor(0, height-to, canvas.width, to-from)
    try {
      gl.clearColor(.064, .07, .156, 1)
      gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT)
      if (state.scene==='book') {
        if (!book) return false
        return book.draw(state) ?? state.p>.9
      }
      return drawScene(state)
    } finally {
      if (state.scene==='book' && book) restore()
      gl.disable(gl.SCISSOR_TEST)
    }
  }
  function drawScene(state) {
    const {scene, p, pointer, time} = state
    const dx = pointer.x*pointer.on*min(28, w*.04)
    const dy = pointer.y*pointer.on*min(24, h*.032)
    const motion = scene==='hero' ? 1-ease(.84,.95,p) : 1
    gl.uniform2f(u.drift, dx*motion, dy*motion)
    gl.uniform2f(u.gaze, dx, dy)
    if (scene==='agents') agents(state)
    else if (scene==='lamps') lanterns(state)
    else if (scene==='night') {
      gl.uniform4f(u.story,p,0,time,0)
      audience(time)
      wall(scene, p, pointer)
      stars((p-.1)/.5, 1, 0, time, true)
      const cycle = Math.floor(time/6.3)
      const t = (time-cycle*6.3-2.55)/.89
      if (t>0 && t<1) {
        const side = cycle%2 ? -1 : 1
        const len = w*.093
        const size = max(3,w*.003)
        piece(w*(.5+side*(t-.5)*1.26),h*(.043+.13*noise(cycle)+.204*t),
          .22,len,size,Math.atan2(h*.204,w*side*1.26),sin(PI*t),0,0,0,len/size)
        flush(16)
      }
    } else if (scene==='hero') hero(state)
    else sunrise(state)
    if (scene==='agents') return state.agents>0
    return scene!=='lamps' || p>.72
  }
  function destroy() {
    disposed = true
    book?.destroy()
    canvas.removeEventListener('webglcontextlost', lost)
    gl.deleteTexture(dark)
    gl.deleteTexture(light)
    gl.deleteBuffer(buffer)
    gl.deleteBuffer(stream)
    gl.deleteProgram(program)
  }
  return {resize, draw, destroy}
}

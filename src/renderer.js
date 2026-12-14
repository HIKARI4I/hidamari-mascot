// キャラのウィンドウ: VRMの表示・ふるまい・視線・つかまれた時の揺れ・クリック反応
// ウィンドウそのものの移動 (ドラッグ・落下・歩き) はメイン側 (main.js) が行う
// 関節の角度を計算して作る内蔵モーションは pose.js にある
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';
import { VRMAnimationLoaderPlugin, createVRMAnimationClip } from '@pixiv/three-vrm-animation';
import { applyPose, WALK_SPEED, WALK_SWING, STRETCH_SECONDS, WAVE_SECONDS } from './pose.js';

const FPS = 30;
// くり返し再生する動き。ここに無い名前の .vrma は「1回きりの仕草」として扱う
const LOOPING = new Set(['idle', 'walk', 'sit', 'drag', 'fall', 'pat', 'sleep']);
const isOneShot = (name) => !LOOPING.has(name);
// 待機中にひとりでにする仕草 (名前: 選ばれやすさ)。その名前の .vrma が motions にある時だけ使う
const FIDGETS = {
  stretch: 3, 'look-around': 3, hair: 3, yawn: 2, skirt: 2, 'peek-up': 2, reach: 1.5, crouch: 1.5,
  doze: 1, heart: 1, 'wave-both': 1, 'joy-jump': 0.8, bow: 0.5, dance: 0.5,
};
// 仕草の間の表情 (名前: [表情の候補, 始まり, 終わり])。候補は前から順に、モデルが持っている最初のものを使う。
// 始まりと終わりは動き全体に対する割合
const ACTION_FACE = {
  yawn: [['yawn'], 0.25, 0.85], heart: [['joy', 'happy'], 0.15, 0.9], 'joy-jump': [['joy', 'happy'], 0.1, 0.9],
  'wave-both': [['smile', 'happy'], 0.1, 0.9], dance: [['winkRight'], 0.2, 0.2667], bow: [['smile', 'relaxed'], 0.25, 0.8],
  doze: [['sleepy', 'blink'], 0.2, 0.75], angry: [['rage', 'angry'], 0.1, 0.9], startled: [['fear', 'surprised'], 0, 0.6],
  'look-around': [['puzzled'], 0.15, 0.85], hair: [['shy', 'smile'], 0.2, 0.85], skirt: [['shy'], 0.2, 0.85],
  'peek-up': [['surprisedO', 'awe'], 0.25, 0.8], reach: [['serious'], 0.2, 0.8], crouch: [['thinking'], 0.2, 0.8],
  pose: [['winkRight', 'happy'], 0.14, 0.86],
};
// 何もしていない時に、ときどき浮かべる表情 (名前: 選ばれやすさ)。モデルが持っているものだけ使う
const AMBIENT_FACES = {
  idle: { smile: 4, smirk: 2, puff: 2, thinking: 2, puzzled: 1.5, confident: 2, winkRight: 1.5, grin: 2, doubt: 1, whistle: 1, tongueOut: 0.8, worried: 0.6, happy: 1 },
  walk: { smile: 4, confident: 2, whistle: 2, grin: 1.5, happy: 1 },
  sit: { smile: 3, relief: 2, thinking: 2, sleepy: 1.5, puff: 1, happy: 1 },
};
// 目の形を自分で変える表情 (出している間は、まばたきを止める)
const EYE_FACES = new Set(['winkRight', 'winkLeft', 'relief', 'squeeze', 'kiss', 'cry', 'joy', 'sleepy', 'grin', 'smile', 'happy']);
const FADE_SECONDS = { sit: 0.6, sleep: 0.8, drag: 0.15, fall: 0.15 }; // モーションを切り替える時のつなぎの長さ (既定 0.3秒)
const GRAVITY = 9.8; // m/s^2
const mate = window.mate;
const notice = document.getElementById('notice');

// ---------- シーン ----------
const canvas = document.getElementById('stage');
const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
renderer.setClearColor(0x000000, 0);
renderer.setPixelRatio(window.devicePixelRatio);

const scene = new THREE.Scene();
scene.add(new THREE.AmbientLight(0xffffff, 0.6));
const sun = new THREE.DirectionalLight(0xffffff, Math.PI * 0.8);
sun.position.set(0.5, 1, 2);
scene.add(sun);

// ウィンドウのピクセルをそのままメートルに換算する正投影カメラ (モデルは実寸のまま)
const camera = new THREE.OrthographicCamera(0, 1, 1, 0, 0.1, 100);
camera.position.z = 20;

const rig = new THREE.Group(); // 揺れ・跳ね・体の向きはここで動かす (足元が原点)
rig.rotation.order = 'ZXY'; // 左右の向き → 上下の向き → 傾き の順にかける (傾きは常に画面に対して付く)
scene.add(rig);
const lookTarget = new THREE.Object3D();
scene.add(lookTarget);

const loader = new GLTFLoader();
loader.register((parser) => new VRMLoaderPlugin(parser));
loader.register((parser) => new VRMAnimationLoaderPlugin(parser));

// ---------- 状態 ----------
let settings = { heightPx: 450, lookAtCursor: true, wander: true, landing: 'fall' };
let vrm = null;
let isV0 = false;
let modelHeight = 1.5; // m
let hipsHeight = 0.85; // m (腰の高さ。歩幅と、しゃがむ・座る時に下げる量に使う)
const hipsRest = new THREE.Vector3();
let ppm = 300; // 1メートルあたりのピクセル数
let mixer = null;
const actions = {}; // 名前 → AnimationAction (motions フォルダの .vrma)
let currentAction = null;
let currentName = null;

const mouse = { x: -1, y: -1, mx: 0, my: 0, known: false }; // ウィンドウ内の px と m
let overCharacter = false;
let clickThrough = true;
let cursorSpeed = 0; // px/s

let dragging = false;
let falling = false;
const grab = { x: 0, y: 0, px: 0, py: 0 }; // つかんだ点 (足元基準) と、その画面上の位置
const dragFrom = { x: 0, y: 0 };
const winPrev = { x: window.screenX, y: window.screenY };
let winVx = 0; // ウィンドウの横移動の速さ (m/s)
let tilt = 0;
let peeking = 0; // 画面の左右の端からのぞいている: -1 = 左端 / 1 = 右端 / 0 = していない
let peekEdge = null; // のぞいている端: 'left' | 'right' | 'top' | 'bottom' | null
let grabPart = 'body'; // つかまれた場所: 'head' | 'body' | 'armL' | 'armR' | 'legL' | 'legR'
let flip = 0; // 逆さの度合い (0〜1)。足をつかまれた時と、上の端からぶら下がる時
let flipTop = 0; // 上の端からぶら下がる度合い (足元をウィンドウの上端へ移す)
const pin = { x: 0, y: 0 }; // つかまれた手がカーソルに付いてくるよう、体全体をずらす量 (m)
let swingTurns = []; // 振り回された時の、向きが変わった時刻
let swingSign = 0;
let dizzy = 0; // 目を回している残り秒数
const rub = { face: 0, belly: 0, chest: 0, hand: 0, leg: 0 }; // 場所ごとの、なでられ続けている秒数
const rubCool = { chest: 0, leg: 0 };
const reactFace = { name: null, weight: 0, until: 0 }; // さわられた時などに、しばらく出す表情
let testDrop = false; // 開発用: つかんだ後、少しして離す
let testMouse = null; // 開発用: カーソルがウィンドウのこの位置 (m) にあることにする
const PEEK_TILT = 0.36; // のぞく時に体を画面の内側へ倒す角度
let hopY = 0;
let hopV = 0;
let hopPrep = 0; // 跳ねる前に沈み込む残り時間
let landHold = 0; // 着地で沈み込んでいる残り時間
let landAmount = 0;
let happyTimer = 0;
let blinkTimer = 2;
let blinkPhase = -1;
const head = { yaw: 0, pitch: 0 };
let time = 0;

// ふるまい: 待機の合間に、ときどき歩く・座る・伸びをする
let behavior = 'idle'; // idle | walk | sit | stretch
let behaviorTimer = 6;
let walkDir = 1;
let walkingActive = false; // メイン側でウィンドウを歩かせている最中か
let faceYaw = 0;
let patHold = 0;
let demoScale = 1; // デモの間だけの見た目の倍率 (足元が基準)
let viewYaw = 0; // 右クリックしたままドラッグで変えられる、キャラの向き: 左右 (0 = 正面)
let viewPitch = 0; // 同じく上下 (プラスで上から見下ろす)
const MAX_PITCH = 1.5;
let rotating = null; // 向きを変えている最中 { startX, startY, startYaw, startPitch, moved }
let asleep = false; // PCをしばらく触っていない間は座って眠る
let lastCursor = null;
let polledPrev = null;
let eventCursor = null; // このウィンドウに届いたマウスの動きから分かった、画面上のカーソル位置
let clickTimes = []; // 最近クリックされた時刻
let preview = null; // 設定画面からのお試し再生 { name, until }
const ambient = { name: null, weight: 0, hold: 0, wait: 4 }; // ふとした表情の状態
let shownAction = null; // 仕草に合わせて出している表情の名前
let previewExpression = null; // 設定画面からの表情のお試し { name, until }
let shownExpression = null;
let talkUntil = 0; // 吹き出しでしゃべっている間は口を動かす
let grabNotified = false;
let patNotified = false;
let frameCount = 0;

// pose.js に渡す、いまの動きの状態 (各動きの効き具合は 0〜1 で、少しずつ近づける)
const m = {
  time: 0,
  walk: 0, sit: 0, drag: 0, fall: 0, pat: 0, sleep: 0,
  walkPhase: 0,
  stretchT: -1, // 伸びを始めてからの秒数 (-1 = していない)
  waveT: -1, // 手を振り始めてからの秒数 (-1 = していない)
  grabAge: 0, // つかまれてからの秒数
  pendulum: 0, // ぶら下がった脚の振れ角
  pendulumV: 0,
  crouch: 0, // しゃがみ込み (着地・跳ねる前)
  hopLift: 0, // 跳ねている高さに応じた腕の上がり
  tilt: 0,
  huffT: -1, // むくれ始めてからの秒数 (-1 = していない)
  peek: 0, // 左右の端からのぞき見の度合い (0〜1)
  peekBottom: 0, // 下の端から頭だけ出している度合い
  flip: 0, // 逆さの度合い
  hangTop: 0, // 上の端からぶら下がっている度合い
  grabArm: 0, // 手をつかまれて、ぶら下がっている度合い
  grabSide: 1, // つかまれた側: 1 = 左 / -1 = 右
  grabLeg: 0, // 足をつかまれて、逆さになっている度合い
  shy: 0, tickle: 0, huff: 0, dizzy: 0, // ほっぺ・おなか・胸をなでられた時、目を回した時
  peekSide: -1, // -1 = 画面の左端から / 1 = 右端から
};

const toArrayBuffer = (u8) => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const rand = (lo, hi) => lo + Math.random() * (hi - lo);
const approach = (value, target, rate, dt) => value + (target - value) * (1 - Math.exp(-rate * dt));
const parse = (buffer) => new Promise((ok, ng) => loader.parse(buffer, '', ok, ng));
const bone = (name) => vrm.humanoid.getNormalizedBoneNode(name);

function layout() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  renderer.setSize(w, h, false);
  ppm = (settings.heightPx / modelHeight) * demoScale; // デモの間は、カメラの寄り引きで大きさを変える (体は縮めないので髪や服が乱れない)
  camera.right = w / ppm;
  camera.top = h / ppm;
  camera.updateProjectionMatrix();
  if (!dragging) releaseGrab();
}

// つかんでいない時の基準位置 = ウィンドウ下端の中央に足元
// つかんでいた手を離した時: 軸を腰に移して、そこから元の立ち位置へ戻す。
// (つかんだ点を軸にしたままだと、離した後に体を傾けたり逆さから戻したりする時に、体がウィンドウの外へ振り出される)
let returning = false;
function dropGrab() {
  const rot = tilt + Math.PI * flip;
  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  const hx = rig.position.x + (0 * cos - hipsHeight * sin);
  const hy = rig.position.y - hopY - flipTop * (camera.top - 0.02) + (0 * sin + hipsHeight * cos);
  grab.x = 0;
  grab.y = hipsHeight;
  grab.px = hx;
  grab.py = hy;
  pin.x = 0;
  pin.y = 0;
  returning = true;
}

function releaseGrab() {
  returning = false;
  grab.x = 0;
  grab.y = 0;
  grab.px = camera.right / 2;
  grab.py = 0;
}

function showNotice(text) {
  notice.textContent = text;
  notice.style.display = text ? 'block' : 'none';
}

// ---------- モデルとモーションの読み込み ----------
async function loadModel() {
  const file = await mate.getModel();
  if (!file) {
    showNotice('右下のトレイアイコンを右クリック →「VRMを選ぶ…」');
    return false;
  }
  try {
    const gltf = await parse(toArrayBuffer(file.data));
    const next = gltf.userData.vrm;
    if (!next) throw new Error('VRMとして読み込めませんでした');
    VRMUtils.removeUnnecessaryVertices(gltf.scene);
    VRMUtils.combineSkeletons(gltf.scene);
    VRMUtils.rotateVRM0(next);
    next.scene.traverse((o) => { o.frustumCulled = false; });

    if (vrm) {
      rig.remove(vrm.scene);
      VRMUtils.deepDispose(vrm.scene);
    }
    vrm = next;
    isV0 = vrm.meta?.metaVersion === '0';
    rig.position.set(0, 0, 0);
    rig.rotation.set(0, 0, 0);
    rig.add(vrm.scene);
    if (vrm.lookAt) vrm.lookAt.target = lookTarget;

    vrm.update(0);
    rig.updateMatrixWorld(true);
    const h = new THREE.Box3().setFromObject(vrm.scene).max.y;
    modelHeight = h > 0.2 && h < 5 ? h : 1.5;
    const hipsNode = bone('hips');
    const hipsY = hipsNode?.getWorldPosition(new THREE.Vector3()).y ?? 0;
    hipsHeight = hipsY > 0.1 ? hipsY : modelHeight * 0.55;
    if (hipsNode) hipsRest.copy(hipsNode.position);

    layout();
    vrm.springBoneManager?.reset();
    await loadMotions();
    setBehavior('idle', 5);
    // このモデルが持っている表情を知らせる (設定画面の「表情を試す」に並ぶ)
    const skip = new Set(['neutral', 'lookUp', 'lookDown', 'lookLeft', 'lookRight']);
    mate.expressions(Object.keys(vrm.expressionManager?.expressionMap ?? {}).filter((name) => !skip.has(name)));
    showNotice('');
    return true;
  } catch (err) {
    console.error(err);
    showNotice(`${file.name} を読み込めませんでした: ${err.message}`);
    return false;
  }
}

// 歩きモーションの「接地している足が後ろへ送られる速さ」(m/秒) を測る。その場歩きのモーションが前提。
// これが実際の移動の速さと合っていないと、足が地面をすべって見える。
let walkClipSpeed = 0;
function measureWalkSpeed(clip) {
  try {
    const sampler = (boneName) => {
      const node = vrm.humanoid.getNormalizedBoneNode(boneName);
      const track = node && clip.tracks.find((tr) => tr.name === `${node.name}.quaternion`);
      return track ? track.createInterpolant() : null;
    };
    const offset = (boneName) => vrm.humanoid.getNormalizedBoneNode(boneName)?.position.clone() ?? new THREE.Vector3();
    const hipsQ = sampler('hips');
    const legs = ['left', 'right'].map((side) => ({
      upper: sampler(`${side}UpperLeg`), lower: sampler(`${side}LowerLeg`),
      o1: offset(`${side}UpperLeg`), o2: offset(`${side}LowerLeg`), o3: offset(`${side}Foot`),
    }));
    if (!hipsQ || legs.some((l) => !l.upper || !l.lower)) return 0;
    const steps = 96;
    const quat = (interp, t) => new THREE.Quaternion().fromArray(interp.evaluate(t));
    const feet = [];
    for (let i = 0; i <= steps; i++) {
      const t = (clip.duration * i) / steps;
      const qh = quat(hipsQ, t);
      feet.push(legs.map((l) => {
        const qu = quat(l.upper, t);
        const ql = quat(l.lower, t);
        const p = l.o3.clone().applyQuaternion(ql).add(l.o2).applyQuaternion(qu).add(l.o1).applyQuaternion(qh);
        return p;
      }));
    }
    // 各時刻で低いほうの足を「接地している足」とみなし、その足の水平の速さを集める
    const speeds = [];
    const dt = clip.duration / steps;
    for (let i = 1; i <= steps; i++) {
      const k = feet[i][0].y <= feet[i][1].y ? 0 : 1;
      if ((feet[i - 1][0].y <= feet[i - 1][1].y ? 0 : 1) !== k) continue; // 踏みかえの瞬間は使わない
      speeds.push(Math.hypot(feet[i][k].x - feet[i - 1][k].x, feet[i][k].z - feet[i - 1][k].z) / dt);
    }
    if (speeds.length < 8) return 0;
    speeds.sort((a, b) => a - b);
    return speeds[Math.floor(speeds.length / 2)]; // 真ん中の値 (はずれ値に引っぱられない)
  } catch {
    return 0;
  }
}

async function loadMotions() {
  mixer = new THREE.AnimationMixer(vrm.scene);
  for (const key of Object.keys(actions)) delete actions[key];
  currentAction = null;
  for (const motion of await mate.getMotions()) {
    try {
      const gltf = await parse(toArrayBuffer(motion.data));
      const anim = gltf.userData.vrmAnimations?.[0];
      if (!anim) continue;
      const action = mixer.clipAction(createVRMAnimationClip(anim, vrm));
      if (isOneShot(motion.name)) {
        // 1回だけ再生して、最後のポーズで止める
        action.setLoop(THREE.LoopOnce, 1);
        action.clampWhenFinished = true;
      }
      actions[motion.name] = action;
      if (motion.name === 'walk') walkClipSpeed = measureWalkSpeed(action.getClip());
    } catch (err) {
      console.warn(`モーション ${motion.name} を読み込めませんでした`, err);
    }
  }
}

// 状態名と同じ名前の .vrma があればそれを再生し、なければ内蔵モーションにまかせる
function playMotion(name) {
  const next = actions[name] ?? null;
  if (next === currentAction) return;
  if (next) {
    // 座りから立つ時などは、いま再生中の動きに合わせてゆっくりつなぐ
    const fade = Math.max(FADE_SECONDS[name] ?? 0.3, FADE_SECONDS[currentName] ?? 0.3);
    next.reset().fadeIn(fade).play();
    currentAction?.fadeOut(fade);
  } else {
    mixer.stopAllAction();
    vrm.humanoid.resetNormalizedPose();
  }
  currentAction = next;
  currentName = name;
}

// ---------- ふるまい ----------
const canWander = () => settings.wander && settings.landing === 'fall';

// その動きの長さ (.vrma があればその長さ、なければ内蔵モーションの長さ)
const clipSeconds = (name, fallback) => actions[name]?.getClip().duration ?? fallback;

// 1回きりの仕草を始める
function doAction(name) {
  setBehavior(name, clipSeconds(name, name === 'stretch' ? STRETCH_SECONDS : 3));
  actions[name]?.reset();
}

// いま出来る仕草の中から、重みに応じて1つ選ぶ (伸びは内蔵モーションがあるのでいつでも選べる)
function pickFidget() {
  const names = Object.keys(FIDGETS).filter((n) => n === 'stretch' || actions[n]);
  let r = Math.random() * names.reduce((sum, n) => sum + FIDGETS[n], 0);
  for (const n of names) {
    r -= FIDGETS[n];
    if (r <= 0) return n;
  }
  return 'stretch';
}

function setBehavior(next, seconds) {
  behavior = next;
  behaviorTimer = seconds;
  if (next === 'walk') walkDir = Math.random() < 0.5 ? -1 : 1;
  if (next === 'stretch') m.stretchT = 0;
}

function updateBehavior(dt) {
  if (preview) {
    if (performance.now() > preview.until) {
      preview = null;
      setBehavior('idle', rand(4, 8));
    }
    return;
  }
  if (dragging || falling) {
    if (behavior !== 'idle') setBehavior('idle', rand(4, 8));
    return;
  }
  if (peekEdge) {
    // 端からのぞいている間は、歩いたり座ったりしない。クリックなどへの反応が終わったら立ち姿へ戻る
    behaviorTimer -= dt;
    if (behavior !== 'idle' && (!isOneShot(behavior) || behaviorTimer <= 0)) setBehavior('idle', 999);
    return;
  }
  if (asleep) {
    if (behavior !== 'sit') setBehavior('sit', 5);
    return;
  }
  if (demo) {
    updateDemo(dt);
    return;
  }
  if (behavior === 'walk' && !canWander()) setBehavior('idle', rand(4, 8));
  behaviorTimer -= dt;
  if (behaviorTimer > 0) return;
  if (behavior !== 'idle') {
    setBehavior('idle', rand(5, 12));
    return;
  }
  const r = Math.random();
  if (canWander() && r < 0.4) setBehavior('walk', rand(3, 6));
  else if (canWander() && r < 0.55) setBehavior('sit', rand(10, 18));
  else if (r < 0.9) doAction(pickFidget());
  else setBehavior('idle', rand(4, 8));
}

// いまの動きの名前 (.vrma のファイル名と対応)
function motionName() {
  // 足をつかまれて逆さの間は、待機の姿勢を土台にして、逆さ用の腕と脚を重ねる (つかまれ用の腕の形だと、垂れ下がらない)
  if (dragging) return grabPart.startsWith('leg') && actions.idle ? 'idle' : 'drag';
  if (falling) return 'fall';
  if (preview) return preview.name;
  // 座っている間の手振り・なでられは、座りモーションの上に重ねる (立ち上がらせない)
  if (asleep && behavior === 'sit' && actions.sleep) return 'sleep';
  if (behavior === 'sit' || m.sit > 0.5) return behavior;
  if (m.waveT >= 0) return 'react';
  if (m.pat > 0.5 && actions.pat) return 'pat';
  // 歩きは、体を進行方向へ向け終わって足が動き出してから切り替える
  if (behavior === 'walk' && m.walk <= 0.35 && !preview) return 'idle';
  return behavior;
}

function updateMotionState(dt) {
  m.time = time;
  m.tilt = tilt;
  m.peek = approach(m.peek, peeking ? 1 : 0, 5, dt);
  if (peeking) m.peekSide = peeking;
  m.peekBottom = approach(m.peekBottom, peekEdge === 'bottom' && !dragging ? 1 : 0, 5, dt);
  m.flip = flip;
  m.hangTop = flipTop;
  const armGrab = dragging && grabPart.startsWith('arm');
  if (armGrab) m.grabSide = grabPart === 'armL' ? 1 : -1;
  if (dragging && grabPart.startsWith('leg')) m.grabSide = grabPart === 'legL' ? 1 : -1;
  m.grabArm = approach(m.grabArm, armGrab ? 1 : 0, armGrab ? 12 : 7, dt);
  m.grabLeg = approach(m.grabLeg, dragging && grabPart.startsWith('leg') ? 1 : 0, 8, dt);
  m.dizzy = approach(m.dizzy, dizzy > 0 && !dragging && !falling ? 1 : 0, 4, dt);
  // つかまれた場所で表情を変える
  if (dragging && m.grabAge > 0.25) {
    if (grabPart.startsWith('leg')) showFace(['fear', 'cry', 'surprisedO'], 0.3);
    else if (grabPart.startsWith('arm')) showFace(['worried', 'puzzled', 'sad'], 0.3);
    else if (grabPart === 'head' && m.grabAge > 1.2) showFace(['squeeze', 'holdTears', 'sad'], 0.3);
  }
  // お試し再生の間は、ふだんのふるまいの代わりにその動きを見せる
  const mode = preview ? preview.name : behavior;
  const held = dragging || mode === 'drag';
  m.walk = approach(m.walk, mode === 'walk' ? 1 : 0, 5, dt);
  m.sit = approach(m.sit, mode === 'sit' ? 1 : 0, 2.6, dt);
  m.drag = approach(m.drag, held ? 1 : 0, 10, dt);
  m.fall = approach(m.fall, falling || mode === 'fall' ? 1 : 0, 9, dt);
  m.sleep = approach(m.sleep, asleep && !preview && !dragging && !falling ? 1 : 0, 2, dt);
  m.grabAge = held ? m.grabAge + dt : 0;

  if (m.stretchT >= 0) {
    m.stretchT += dt;
    if (m.stretchT > clipSeconds('stretch', STRETCH_SECONDS) || dragging || falling) m.stretchT = -1;
    if (m.stretchT < 0 && mode === 'stretch' && preview) restartOneShot('stretchT');
  }
  if (m.waveT >= 0) {
    m.waveT += dt;
    if (m.waveT > clipSeconds('react', WAVE_SECONDS)) m.waveT = -1;
    if (m.waveT < 0 && mode === 'react' && preview) restartOneShot('waveT');
  }

  // 歩き: まず進む方向へ体を向け、向き終わってから歩き出す。止まる時も足を止めてから正面へ戻る
  const speedScale = clamp((m.walk - 0.35) / 0.65, 0, 1);
  const stepLength = 2 * hipsHeight * Math.sin(WALK_SWING);
  m.walkPhase += (WALK_SPEED * speedScale * Math.PI / stepLength) * dt;
  if (!preview) {
    if (speedScale > 0) {
      walkingActive = true;
      mate.walkStart(walkDir * WALK_SPEED * speedScale * ppm);
    } else if (walkingActive) {
      walkingActive = false;
      mate.walkStop();
    }
  }
  faceYaw = approach(faceYaw, mode === 'walk' ? walkDir * 1.15 : 0, 6, dt);

  // しゃがみ込み: 跳ねる前の溜めと、着地の受け止め
  landHold = Math.max(0, landHold - dt);
  const crouchTarget = hopPrep > 0 ? 0.55 : landHold > 0 ? landAmount : 0;
  m.crouch = approach(m.crouch, crouchTarget, crouchTarget > m.crouch ? 22 : 7, dt);
  m.hopLift = approach(m.hopLift, clamp(hopY * 7, 0, 1), 14, dt);

  // なでる: カーソルが体の上で動いている間。場所で反応が変わる
  //   頭 = うっとり / ほっぺ = 照れる / おなか = くすぐったがる / 胸 = むくれる / 手 = にっこり / 足 = びっくりして跳ねる
  patHold = Math.max(0, patHold - dt);
  const settled = ['idle', 'sit'].includes(behavior) && !preview && !demo && m.walk < 0.05 && hopY === 0 && hopPrep <= 0; // 立っているか座っている時だけ
  const zoneNow = overCharacter && !dragging && !falling && !peekEdge && cursorSpeed > 60 ? partAt().zone : null;
  const rubbing = zoneNow === 'head' || settled ? zoneNow : null;
  if (rubbing === 'head') patHold = 0.6;
  for (const key of Object.keys(rub)) rub[key] = key === rubbing ? rub[key] + dt : Math.max(0, rub[key] - dt * 2);
  for (const key of Object.keys(rubCool)) rubCool[key] = Math.max(0, rubCool[key] - dt);
  if (rub.face > 0.35) showFace(['shy', 'smile', 'relaxed'], 0.9);
  if (rub.belly > 0.35) showFace(['joy', 'grin', 'happy'], 0.7);
  if (rub.hand > 0.3) showFace(['smile', 'happy'], 0.8);
  if (rub.chest > 0.45 && rubCool.chest <= 0) {
    rubCool.chest = 7;
    m.huffT = 0;
    showFace(['puff', 'annoyed', 'angry'], 2.4);
    mate.sayText('もう…！');
  }
  if (rub.leg > 0.4 && rubCool.leg <= 0 && behavior !== 'sit') { // 座っている時は足をすくめない
    rubCool.leg = 3;
    showFace(['surprisedO', 'surprised'], 0.9);
    landAmount = 0.22; // ひざを軽くすくめる (跳ねると、なでている手から逃げてしまう)
    landHold = 0.18;
  }
  if (m.huffT >= 0) {
    m.huffT += dt;
    if (m.huffT > 2.4) m.huffT = -1;
  }
  m.shy = approach(m.shy, rub.face > 0.35 ? 1 : 0, 6, dt);
  m.tickle = approach(m.tickle, rub.belly > 0.35 ? 1 : 0, 7, dt);
  m.huff = approach(m.huff, m.huffT >= 0 ? 1 : 0, 6, dt);
  m.pat = approach(m.pat, patHold > 0 || mode === 'pat' ? 1 : 0, 5, dt);

  // 出来事をメイン側に知らせる (たまにしゃべる)
  if (patHold > 0 && !patNotified) mate.event('pat');
  patNotified = patHold > 0;
  if (dragging && !grabNotified && Math.hypot(window.screenX - dragFrom.x, window.screenY - dragFrom.y) > 5) {
    grabNotified = true;
    mate.event('grab');
  }
}

// 1回きりの動き (伸び・手振り) を最初からやり直す
function restartOneShot(key) {
  m[key] = 0;
  currentAction?.reset().play();
}

function startPreview({ name, seconds }) {
  if (!vrm || typeof name !== 'string') return;
  if (walkingActive) {
    walkingActive = false;
    mate.walkStop();
  }
  // 1回きりの仕草は、その動きの長さだけ見せる
  const length = isOneShot(name) && actions[name] ? actions[name].getClip().duration + 0.2 : seconds;
  preview = { name, until: performance.now() + length * 1000 };
  walkDir = 1;
  if (name === 'react') restartOneShot('waveT');
  if (name === 'stretch') restartOneShot('stretchT');
  if (name !== 'react') m.waveT = -1;
  if (name !== 'stretch') m.stretchT = -1;
  actions[name]?.reset();
}

// 頭のてっぺんがウィンドウのどこにあるかを知らせる (吹き出しを頭の上に出すため)
function reportHead() {
  const node = bone('head');
  if (!node) return;
  const pos = node.getWorldPosition(new THREE.Vector3());
  mate.headPosition({
    x: clamp((pos.x * ppm) / window.innerWidth, 0, 1),
    y: clamp(1 - ((pos.y + 0.16) * ppm) / window.innerHeight, 0, 1),
  });
}

// ---------- 毎フレームの動き ----------
// 顔をカーソルのほうへ少し向ける (目は lookAt が追う)
function followCursor(dt) {
  const headNode = bone('head');
  if (!headNode) return;
  const pos = headNode.getWorldPosition(new THREE.Vector3());
  const busy = Math.max(m.walk, m.pat, m.stretchT >= 0 ? 1 : 0, flip, m.dizzy); // 逆さの間と目を回している間は、カーソルを追わない
  const follow = settings.lookAtCursor && mouse.known && busy < 0.3;
  const dx = follow ? mouse.mx - pos.x : 0;
  const dy = follow ? mouse.my - pos.y : 0;
  // 体が横を向いている時は、そのぶんを差し引いてカーソルのほうへ首を回す (真後ろ向きの時は追わない)
  const bodyYaw = Math.atan2(Math.sin(rig.rotation.y), Math.cos(rig.rotation.y));
  const wanted = Math.abs(bodyYaw) > 1.9 ? 0 : clamp(dx * 0.5, -0.6, 0.6) - bodyYaw;
  head.yaw = approach(head.yaw, clamp(wanted, -0.7, 0.7), 5, dt);
  head.pitch = approach(head.pitch, clamp(dy * 0.4, -0.35, 0.35), 5, dt);

  // 首 → 頭 → 少しだけ胸、の順に分けて向けると首だけが回る不自然さが減る
  const pitchSign = isV0 ? 1 : -1;
  for (const [name, weight] of [['chest', 0.12], ['neck', 0.35], ['head', 0.53]]) {
    const node = bone(name);
    if (!node) continue;
    node.rotation.y += head.yaw * weight;
    node.rotation.x += pitchSign * head.pitch * weight;
  }
  lookTarget.position.set(pos.x + dx, pos.y + dy, 3);
}

// 表情をしばらく出す。候補のうち、モデルが持っている最初のものを使う
function showFace(candidates, seconds) {
  const em = vrm?.expressionManager;
  const name = em ? candidates.find((n) => em.getExpression(n)) : null;
  if (!name) return;
  if (reactFace.name && reactFace.name !== name) em.setValue(reactFace.name, 0);
  reactFace.name = name;
  reactFace.until = performance.now() + seconds * 1000;
}

function updateFace(dt, face) {
  const em = vrm.expressionManager;
  if (!em) return;
  // 表情のお試し中は、その表情だけを見せる
  if (previewExpression && performance.now() > previewExpression.until) previewExpression = null;
  const wanted = previewExpression?.name ?? null;
  if (shownExpression && shownExpression !== wanted) em.setValue(shownExpression, 0);
  shownExpression = wanted;
  if (wanted) {
    for (const name of ['happy', 'surprised', 'relaxed', 'blink', 'aa', 'yawn']) if (name !== wanted) em.setValue(name, 0);
    em.setValue(wanted, 1);
    return;
  }
  happyTimer = Math.max(0, happyTimer - dt);
  const happyBase = Math.min(1, happyTimer * 4);
  // 仕草に合わせた表情 (その表情を持つモデルだけ)
  reactFace.weight = approach(reactFace.weight, performance.now() < reactFace.until ? 1 : 0, 9, dt);
  if (reactFace.name && reactFace.weight < 0.01 && performance.now() >= reactFace.until) {
    em.setValue(reactFace.name, 0);
    reactFace.name = null;
  }
  const reacting = reactFace.name ? reactFace.weight : 0;
  const actDef = currentAction && !reactFace.name ? ACTION_FACE[currentName] : null;
  let actName = actDef ? actDef[0].find((name) => em.getExpression(name)) : null;
  let actWeight = 0;
  if (reactFace.name) {
    actName = reactFace.name; // さわられた時の表情は、仕草の表情より優先する
    actWeight = reactFace.weight;
  } else if (actName) {
    const k = currentAction.time / currentAction.getClip().duration;
    const ramp = Math.min(0.08, 0.15 / currentAction.getClip().duration); // 出入りは長くても0.15秒
    actWeight = clamp(Math.min((k - actDef[1]) / ramp, (actDef[2] - k) / ramp), 0, 1);
  }
  // 何もしていない時の、ふとした表情
  const calm = !actName && happyBase === 0 && face.surprised < 0.05 && m.pat < 0.05 && !dragging && !falling && !asleep && (face.yawn ?? 0) === 0
    && ['idle', 'walk', 'sit'].includes(behavior);
  if (!calm) {
    ambient.hold = 0;
    ambient.wait = Math.max(ambient.wait, 3);
  } else if (ambient.hold > 0) {
    ambient.hold -= dt;
  } else if (ambient.weight < 0.01) {
    ambient.wait -= dt;
    if (ambient.wait <= 0) {
      const table = AMBIENT_FACES[behavior] ?? AMBIENT_FACES.idle;
      const names = Object.keys(table).filter((name) => em.getExpression(name) && name !== ambient.name);
      let r = Math.random() * names.reduce((sum, name) => sum + table[name], 0);
      ambient.name = names.find((name) => (r -= table[name]) <= 0) ?? names[0] ?? null;
      ambient.hold = ambient.name ? 2.5 + Math.random() * 3 : 0;
      ambient.wait = 5 + Math.random() * 9;
    }
  }
  ambient.weight = approach(ambient.weight, calm && ambient.hold > 0 ? 1 : 0, 5, dt);
  const moodName = actName ?? (ambient.weight > 0.01 ? ambient.name : null);
  const moodWeight = actName ? actWeight : ambient.weight * 0.85;
  const actFace = (name) => (moodName === name ? moodWeight : 0);
  if (shownAction && shownAction !== moodName) em.setValue(shownAction, 0);
  shownAction = moodName && !['happy', 'surprised', 'relaxed', 'yawn', 'blink'].includes(moodName) ? moodName : null;
  if (shownAction) em.setValue(shownAction, moodWeight);
  const moodEyes = moodName && EYE_FACES.has(moodName) ? moodWeight : 0;
  const happy = Math.max(happyBase * (1 - reacting), actFace('happy'));
  const surprised = happy > 0 ? 0 : Math.max(face.surprised * (1 - reacting), actFace('surprised'));
  em.setValue('happy', happy);
  em.setValue('surprised', surprised);
  em.setValue('relaxed', happy > 0 || surprised > 0.3 ? 0 : Math.max(m.pat * (1 - reacting), actFace('relaxed'))); // なでられている間のうっとり顔
  // 伸びの間は、あくびの表情があればあくびをする (なければ目を閉じるだけ)
  const canYawn = Boolean(em.getExpression('yawn'));
  const yawn = canYawn && happy === 0 ? Math.max(face.yawn ?? 0, actFace('yawn')) : 0;
  em.setValue('yawn', yawn);
  // しゃべっている間の口の開け閉め (ほかの表情で口が動いている間はしない)
  const talking = performance.now() < talkUntil && yawn === 0 && surprised < 0.3 && !reactFace.name;
  em.setValue('aa', talking ? 0.2 + 0.45 * (0.5 + 0.5 * Math.sin(time * 15)) * (0.6 + 0.4 * Math.sin(time * 4.3)) : 0);

  // まばたき (表情で目の形が変わっている間は止める)
  let blink = 0;
  if (happy === 0 && m.pat < 0.5 && surprised < 0.3 && moodEyes < 0.3) {
    if (blinkPhase < 0) {
      blinkTimer -= dt;
      if (blinkTimer <= 0) blinkPhase = 0;
    } else {
      blinkPhase += dt / 0.16;
      blink = Math.sin(Math.min(1, blinkPhase) * Math.PI);
      if (blinkPhase >= 1) {
        blinkPhase = -1;
        // たまに二度まばたきする
        blinkTimer = Math.random() < 0.2 ? 0.12 : 2 + Math.random() * 4;
      }
    }
    blink = Math.max(blink, yawn > 0 ? 0 : face.eyesClosed, actFace('blink')); // あくびの表情は自分で目を閉じる
  }
  em.setValue('blink', blink);
}

function updateBody(dt) {
  // ウィンドウが横に動いた速さで、つかまれた体が傾く
  const vx = (window.screenX - winPrev.x) / ppm / Math.max(dt, 1e-3);
  winPrev.x = window.screenX;
  winPrev.y = window.screenY;
  const prevVx = winVx;
  winVx += (vx - winVx) * 0.3;

  const legGrab = dragging && grabPart.startsWith('leg');
  const armGrab = dragging && grabPart.startsWith('arm');
  const topHang = peekEdge === 'top' && !dragging;
  // 足をつかまれた時と、上の端からぶら下がる時は、体を逆さにする (つかんだ点 / 足元が軸)
  flip = approach(flip, legGrab || topHang ? 1 : 0, legGrab ? 7 : 5, dt);
  flipTop = approach(flipTop, topHang ? 1 : 0, 5, dt);
  // 手や足をつかまれている間は、カーソルの今の位置を軸にする (ウィンドウがカーソルに対してずれても付いてくる)
  const cur = testMouse ?? (mouse.known ? { x: mouse.mx, y: mouse.my } : null);
  if ((legGrab || armGrab) && cur) {
    grab.px = cur.x;
    grab.py = cur.y;
  }
  if (returning && !dragging) {
    // 離した後: 腰を、立っている時の位置へ戻していく
    grab.px = approach(grab.px, camera.right / 2, 9, dt);
    grab.py = approach(grab.py, hipsHeight, 9, dt);
    if (Math.abs(grab.px - camera.right / 2) < 0.002 && Math.abs(grab.py - hipsHeight) < 0.002 && flip < 0.01) releaseGrab();
  }
  const hang = grab.y > modelHeight / 2 || flip > 0.5 ? -1 : 1;
  // のぞき見の間は、足元を軸に体を画面の内側へ倒す (左端なら右へ = 負の向き)。ぶら下がっている間は、ゆっくり揺れる
  const restTilt = topHang ? Math.sin(time * 1.3) * 0.07 : peeking * PEEK_TILT;
  tilt = approach(tilt, dragging ? clamp(hang * winVx * 0.1, -0.45, 0.45) : restTilt, dragging ? 8 : 5, dt);

  // 振り回されると目を回す: 速く動かしながら向きを何度も変えた回数を数える
  if (dragging && Math.abs(winVx) > 1.4) {
    const sign = Math.sign(winVx);
    if (swingSign && sign !== swingSign) swingTurns.push(performance.now());
    swingSign = sign;
  }
  swingTurns = swingTurns.filter((at) => performance.now() - at < 2600);
  if (dragging && swingTurns.length >= 6 && dizzy <= 0) {
    dizzy = 4.5;
    swingTurns = [];
    mate.sayText('め、目がまわる〜…');
  }
  if (!dragging) dizzy = Math.max(0, dizzy - dt);
  if (dizzy > 0) showFace(['squeeze', 'fedUp', 'worried', 'sad'], 0.3);

  // ぶら下がった脚は振り子として揺らす (動かした勢いで振れて、少しずつ収まる)
  const accel = dragging ? (winVx - prevVx) / Math.max(dt, 1e-3) : 0;
  const omega = 7;
  m.pendulumV += (-omega * omega * m.pendulum - 2 * 0.2 * omega * m.pendulumV - hang * -1.1 * accel) * dt;
  m.pendulum = clamp(m.pendulum + m.pendulumV * dt, -0.9, 0.9);

  // クリックされた時の小さなジャンプ: 沈み込んで溜めてから跳ぶ
  if (hopPrep > 0) {
    hopPrep -= dt;
    if (hopPrep <= 0) hopV = 1.9;
  }
  if (hopV !== 0 || hopY > 0) {
    hopV -= GRAVITY * dt;
    hopY += hopV * dt;
    if (hopY <= 0) {
      land(-hopV);
      hopY = 0;
      hopV = 0;
    }
  }

  // つかんだ点が画面上の同じ場所に留まるように、傾きに合わせて足元の位置を決める
  const rot = tilt + Math.PI * flip;
  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  rig.position.x = grab.px - (grab.x * cos - grab.y * sin) + pin.x;
  rig.position.y = grab.py - (grab.x * sin + grab.y * cos) + hopY + pin.y;
  rig.position.y += flipTop * (camera.top - 0.02); // 上の端からぶら下がる時は、足元をウィンドウの上端に置く
  if (settings.landing === 'float' && !dragging) rig.position.y += 0.02 + Math.sin(time * 1.5) * 0.015; // ふわふわ浮く
  rig.rotation.y = faceYaw + viewYaw * (1 - clamp(m.walk, 0, 1)); // 歩く時は進む方向を向く
  rig.rotation.x = viewPitch;
  // 大きく見下ろす・見上げる時は、体が下にはみ出さないよう体の中心を軸にする (少しの傾きなら足元はほぼ動かない)
  rig.position.y += modelHeight * 0.5 * (1 - Math.cos(viewPitch));
  rig.rotation.z = rot;
}

// 下の端からのぞく時: 両手で画面の端をつかむ。
// 手を「端の線の上、顔の両わき」に置くと決めて、そこへ届くように肩とひじの角度を解く (ひじは下・外向き)。
// 手首は線のすぐ下に置き、指を線の上へ出して手前へ曲げる。見えるのは線より上なので、端にかけた指だけがのぞく
const PEEK_BOTTOM_LINE = 0.87; // 端の線の高さ (身長に対する割合)。メイン側の PEEK_BOTTOM_SHOW = 0.13 と対になる
const _ik = { s: new THREE.Vector3(), e: new THREE.Vector3(), h: new THREE.Vector3(), t: new THREE.Vector3(), p: new THREE.Vector3(), a: new THREE.Vector3(), q: new THREE.Quaternion(), q2: new THREE.Quaternion(), q3: new THREE.Quaternion() };
function turnBone(node, from, to) {
  // node を、向き from が向き to に重なるように回す (どちらも世界座標での向き)
  _ik.q.setFromUnitVectors(from.normalize(), to.normalize());
  node.getWorldQuaternion(_ik.q2).premultiply(_ik.q);
  node.parent.getWorldQuaternion(_ik.q3).invert();
  node.quaternion.copy(_ik.q3.multiply(_ik.q2));
  node.updateMatrixWorld(true);
}
function gripEdge(k) {
  if (k < 0.01) return;
  rig.updateMatrixWorld(true);
  const lineY = modelHeight * PEEK_BOTTOM_LINE;
  for (const [side, sx] of [['left', 1], ['right', -1]]) {
    const upper = bone(`${side}UpperArm`);
    const lower = bone(`${side}LowerArm`);
    const hand = bone(`${side}Hand`);
    if (!upper || !lower || !hand) continue;
    const before = [upper.quaternion.clone(), lower.quaternion.clone(), hand.quaternion.clone()];
    upper.getWorldPosition(_ik.s);
    lower.getWorldPosition(_ik.e);
    hand.getWorldPosition(_ik.h);
    const l1 = _ik.s.distanceTo(_ik.e);
    const l2 = _ik.e.distanceTo(_ik.h);
    // 手首を置く場所: 線の少し下 (手の甲と指が線の上に出る)、顔の横、体より手前
    rig.localToWorld(_ik.t.set(sx * 0.17, lineY - 0.03, 0.12));
    rig.localToWorld(_ik.p.set(sx * 0.42, lineY - 0.45, 0.0)); // ひじの向く先
    const reach = _ik.t.clone().sub(_ik.s);
    const d = Math.min(reach.length(), (l1 + l2) * 0.999);
    reach.normalize();
    const pole = _ik.p.clone().sub(_ik.s);
    pole.addScaledVector(reach, -pole.dot(reach)).normalize();
    const cosA = clamp((l1 * l1 + d * d - l2 * l2) / (2 * l1 * d), -1, 1);
    const elbow = _ik.s.clone().addScaledVector(reach, l1 * cosA).addScaledVector(pole, l1 * Math.sqrt(1 - cosA * cosA));
    const wrist = _ik.s.clone().addScaledVector(reach, d);
    turnBone(upper, _ik.e.clone().sub(_ik.s), elbow.clone().sub(_ik.s));
    lower.getWorldPosition(_ik.e);
    hand.getWorldPosition(_ik.h);
    turnBone(lower, _ik.h.clone().sub(_ik.e), wrist.clone().sub(_ik.e));
    // 手の向き: 手首は線のすぐ下。指は線の上へ出て手前へ倒れ、先を曲げて端に引っかける (手のひらは端の面に当たる向き)
    const want = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -0.95)
      .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), -sx * Math.PI / 2));
    rig.getWorldQuaternion(_ik.q2).multiply(want);
    hand.parent.getWorldQuaternion(_ik.q3).invert();
    hand.quaternion.copy(_ik.q3.multiply(_ik.q2));
    // のぞき見に入る・出る時は、元の腕の形となめらかにつなぐ
    upper.quaternion.copy(before[0].slerp(upper.quaternion, k));
    lower.quaternion.copy(before[1].slerp(lower.quaternion, k));
    hand.quaternion.copy(before[2].slerp(hand.quaternion, k));
    // 指を曲げて端にかける
    for (const finger of ['Index', 'Middle', 'Ring', 'Little']) {
      for (const [part, amount] of [['Proximal', 0.45], ['Intermediate', 1.15], ['Distal', 0.6]]) {
        const node = bone(`${side}${finger}${part}`);
        if (node) node.rotation.z += -sx * amount * k;
      }
    }
  }
}

// 手をつかまれている間は、その手がカーソルの位置に来るように体全体をずらす
// (腕を上げるポーズで手の位置が変わるので、姿勢が決まった後に合わせる)
const _pinAt = new THREE.Vector3();
function updatePin(dt) {
  const cur = testMouse ?? (mouse.known ? { x: mouse.mx, y: mouse.my } : null);
  const node = dragging && grabPart.startsWith('arm') && cur ? bone(grabPart === 'armL' ? 'leftHand' : 'rightHand') : null;
  if (node) {
    rig.updateMatrixWorld(true);
    node.getWorldPosition(_pinAt);
    const k = 1 - Math.exp(-16 * dt);
    const dx = (cur.x - _pinAt.x) * k;
    const dy = (cur.y - _pinAt.y) * k;
    pin.x += dx;
    pin.y += dy;
    rig.position.x += dx;
    rig.position.y += dy;
  } else {
    pin.x = approach(pin.x, 0, 8, dt);
    pin.y = approach(pin.y, 0, 8, dt);
  }
}

// 逆さの間は、髪とスカートが重力どおり地面のほうへ垂れるようにする。
// ふだんは形を保つために固めで重力も弱いので、逆さの間だけやわらかくして重力を強める
let hangingLoose = false;
function updateSkirt() {
  const want = flip > 0.25;
  if (want === hangingLoose) return;
  hangingLoose = want;
  for (const joint of vrm.springBoneManager?.joints ?? []) {
    const name = joint.bone?.name ?? '';
    const hair = /bob|hair|tail|lock/i.test(name);
    if (!hair && !/skirt/i.test(name)) continue;
    const st = joint.settings;
    if (st._rest === undefined) st._rest = { stiffness: st.stiffness, gravityPower: st.gravityPower, dragForce: st.dragForce };
    st.stiffness = want ? st._rest.stiffness * (hair ? 0.12 : 0.1) : st._rest.stiffness;
    st.gravityPower = want ? (hair ? 1.3 : 1.1) : st._rest.gravityPower;
    st.dragForce = want ? Math.min(st._rest.dragForce, 0.3) : st._rest.dragForce;
  }
}

// カーソルが体のどこにあるかを返す (いちばん近い骨の区間で決める)
function partAt() {
  let best = -1;
  let bestScore = Infinity;
  let along = 0;
  HIT_SEGMENTS.forEach(([from, to, radius], index) => {
    if (!boneScreen(from, _hitA) || !boneScreen(to, _hitB)) return;
    if (from === 'head') _hitA.y -= 0.09 * ppm;
    const dx = _hitB.x - _hitA.x;
    const dy = _hitB.y - _hitA.y;
    const t = clamp(((mouse.x - _hitA.x) * dx + (mouse.y - _hitA.y) * dy) / Math.max(dx * dx + dy * dy, 1e-6), 0, 1);
    let score = Math.hypot(mouse.x - (_hitA.x + dx * t), mouse.y - (_hitA.y + dy * t)) / (radius * ppm);
    // 下ろした手は太ももの前に重なるので、手の上にカーソルがある時は手を優先する
    if ((index === 3 || index === 5) && score < 1.15) score *= 0.4;
    if (score < bestScore) {
      bestScore = score;
      best = index;
      along = t;
    }
  });
  // 区間の並び: 0 頭 / 1 胴 / 2,3 左腕 / 4,5 右腕 / 6,7 左脚 / 8,9 右脚
  if (best === 0) return { grab: 'head', zone: along < 0.45 ? 'head' : 'face' };
  if (best === 1) return { grab: 'body', zone: along < 0.1 ? null : along < 0.4 ? 'chest' : along < 0.8 ? 'belly' : null };
  if (best === 3) return { grab: 'armL', zone: along > 0.45 ? 'hand' : null };
  if (best === 5) return { grab: 'armR', zone: along > 0.45 ? 'hand' : null };
  if (best === 2 || best === 4) return { grab: 'body', zone: null };
  if (best === 7) return { grab: 'legL', zone: 'leg' };
  if (best === 9) return { grab: 'legR', zone: 'leg' };
  if (best === 6 || best === 8) return { grab: 'body', zone: null };
  return { grab: 'body', zone: null };
}

// 着地: 落ちてきた勢いに応じてひざで受け止める
function land(impact) {
  landAmount = clamp(impact * 0.14, 0.15, 0.85);
  landHold = 0.16;
  // 高い所から落ちた時は、びっくりする
  if (impact > 3.5 && actions.startled && !asleep && !preview) doAction('startled');
}

// 描画した絵の透明度を1ピクセル読んで、カーソルがキャラの上にあるか調べる
function hitTest() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  if (!mouse.known || mouse.x < 0 || mouse.y < 0 || mouse.x >= w || mouse.y >= h) return false;
  const gl = renderer.getContext();
  const dpr = renderer.getPixelRatio();
  const x = Math.floor(mouse.x * dpr);
  const y = Math.max(0, Math.floor((h - mouse.y) * dpr) - 1);
  // カーソルの周り 5×5 ピクセルを読み、どこかにキャラが描かれていれば「上にいる」とする (細い髪や指でも反応しやすい)
  const size = 5;
  const x0 = clamp(x - 2, 0, Math.max(0, gl.drawingBufferWidth - size));
  const y0 = clamp(y - 2, 0, Math.max(0, gl.drawingBufferHeight - size));
  const px = new Uint8Array(size * size * 4);
  gl.readPixels(x0, y0, size, size, gl.RGBA, gl.UNSIGNED_BYTE, px);
  for (let i = 3; i < px.length; i += 4) if (px[i] > 16) return true;
  // 絵が読めない環境でも反応できるように、骨の位置からも判定する
  return boneHit();
}

// カーソルが、体の骨に沿った太い線の近くにあるか (頭は大きめの円)
const HIT_SEGMENTS = [
  ['head', 'neck', 0.11], ['neck', 'hips', 0.1],
  ['leftUpperArm', 'leftLowerArm', 0.05], ['leftLowerArm', 'leftHand', 0.045], ['rightUpperArm', 'rightLowerArm', 0.05], ['rightLowerArm', 'rightHand', 0.045],
  ['leftUpperLeg', 'leftLowerLeg', 0.075], ['leftLowerLeg', 'leftFoot', 0.065], ['rightUpperLeg', 'rightLowerLeg', 0.075], ['rightLowerLeg', 'rightFoot', 0.065],
];
const _hitA = new THREE.Vector3();
const _hitB = new THREE.Vector3();
function boneScreen(name, out) {
  const node = vrm?.humanoid?.getNormalizedBoneNode(name);
  if (!node) return false;
  node.getWorldPosition(out).project(camera);
  out.x = (out.x * 0.5 + 0.5) * window.innerWidth;
  out.y = (1 - (out.y * 0.5 + 0.5)) * window.innerHeight;
  return true;
}
function boneHit() {
  for (const [from, to, radius] of HIT_SEGMENTS) {
    if (!boneScreen(from, _hitA) || !boneScreen(to, _hitB)) continue;
    if (from === 'head') _hitA.y -= 0.09 * ppm; // 頭の骨は首の付け根にあるので、頭の中心まで上げる
    const dx = _hitB.x - _hitA.x;
    const dy = _hitB.y - _hitA.y;
    const t = clamp(((mouse.x - _hitA.x) * dx + (mouse.y - _hitA.y) * dy) / Math.max(dx * dx + dy * dy, 1e-6), 0, 1);
    if (Math.hypot(mouse.x - (_hitA.x + dx * t), mouse.y - (_hitA.y + dy * t)) < radius * ppm) return true;
  }
  return false;
}

let clickThroughSent = 0;
function setClickThrough(ignore) {
  // 状態が変わった時に加えて、0.5秒ごとにも送り直す (メイン側と食い違ったままにならないように)
  const now = performance.now();
  if (ignore === clickThrough && now - clickThroughSent < 500) return;
  clickThrough = ignore;
  clickThroughSent = now;
  mate.setClickThrough(ignore);
}

let last = performance.now();
function frame(now) {
  requestAnimationFrame(frame);
  try {
    step(now);
  } catch (err) {
    // 途中で失敗しても、次のコマとクリックの判定は続ける
    mate.reportError(err?.stack ?? String(err));
  }
  if (vrm) {
    try {
      overCharacter = hitTest();
    } catch (err) {
      mate.reportError(err?.stack ?? String(err));
    }
    setClickThrough(!(overCharacter || dragging || rotating));
  }
}

function step(now) {
  const elapsed = (now - last) / 1000;
  if (elapsed < 1 / FPS - 0.002) return;
  last = now;
  const dt = Math.min(elapsed, 0.1);
  time += dt;

  if (vrm) {
    updateBehavior(dt);
    updateBody(dt);
    updateMotionState(dt);
    playMotion(motionName());
    let face = { surprised: 0, eyesClosed: 0, yawn: 0 };
    const body = { isV0, hipsHeight, hipsRest };
    if (currentAction) {
      // 歩きモーションは、足の運びが移動の速さと合うように再生速度を合わせる
      if (currentName === 'walk') {
        const speedScale = clamp((m.walk - 0.35) / 0.65, 0, 1);
        if (walkClipSpeed > 0.05) {
          // モーションの中で足が地面を送る速さを測ってあるので、ウィンドウの移動と同じ速さになるよう合わせる (足がすべらない)
          currentAction.timeScale = (WALK_SPEED / walkClipSpeed) * speedScale;
        } else {
          const cycle = (2 * 2 * hipsHeight * Math.sin(WALK_SWING)) / WALK_SPEED;
          currentAction.timeScale = (currentAction.getClip().duration / cycle) * speedScale;
        }
      }
      // 胸・首・頭はモーションに含まれない場合があるので、毎フレーム戻してから再生する
      for (const name of ['chest', 'neck', 'head']) bone(name)?.rotation.set(0, 0, 0);
      mixer.update(dt);
      // その場の状況で決まる動きだけ、再生中のポーズの上に足す
      const only = new Set(['crouch']);
      if (!dragging && !falling) only.add('breath');
      if (m.peek > 0.01 && !dragging) only.add('peek');
      if (m.peekBottom > 0.01) only.add('peekBottom');
      if (m.hangTop > 0.01) only.add('hangTop');
      if (m.grabArm > 0.01) only.add('grabArm');
      if (m.grabLeg > 0.01) only.add('grabLeg');
      if (m.shy > 0.01) only.add('shy');
      if (m.tickle > 0.01) only.add('tickle');
      if (m.huff > 0.01) only.add('huff');
      if (m.dizzy > 0.01) only.add('dizzy');
      if (m.drag > 0.01) only.add('swing');
      if (currentName !== 'react' && m.waveT >= 0 && !dragging && !falling) only.add('wave');
      if (currentName !== 'pat' && m.pat > 0.01 && !dragging && !falling) only.add('pat');
      if (m.sleep > 0.01 && currentName !== 'sleep') only.add('sleep');
      face = applyPose(vrm, m, body, { only });
      face.eyesClosed = Math.max(face.eyesClosed, m.sleep);
    } else {
      face = applyPose(vrm, m, body);
    }
    followCursor(dt);
    updateFace(dt, face);
    gripEdge(m.peekBottom);
    updateSkirt();
    vrm.update(dt);
    updatePin(dt);
    frameCount += 1;
    if (frameCount % 6 === 0) reportHead();
  }
  renderer.render(scene, camera);
}

// ---------- 入力 ----------
// カーソル位置はメイン側から画面全体の座標で届く (ウィンドウの外にいても視線が追える)
let cursorPrev = null;
mate.onCursor((p) => {
  const now = performance.now();
  if (cursorPrev) {
    const speed = Math.hypot(p.x - cursorPrev.x, p.y - cursorPrev.y) / Math.max((now - cursorPrev.t) / 1000, 1e-3);
    cursorSpeed += (speed - cursorSpeed) * 0.2;
  }
  cursorPrev = { x: p.x, y: p.y, t: now };
  lastCursor = p;
  // メイン側の位置が前回から動いていない間は、このウィンドウに届いたマウスの動きのほうを信じる
  const polledMoved = !polledPrev || polledPrev.x !== p.x || polledPrev.y !== p.y;
  polledPrev = { x: p.x, y: p.y };
  if (polledMoved || !eventCursor) eventCursor = null;
  const cx = eventCursor ? eventCursor.x : p.x;
  const cy = eventCursor ? eventCursor.y : p.y;
  mouse.x = cx - (p.wx ?? window.screenX);
  mouse.y = cy - (p.wy ?? window.screenY);
  mouse.mx = mouse.x / ppm;
  mouse.my = (window.innerHeight - mouse.y) / ppm;
  mouse.known = true;

  // 右クリックしたまま動かすと、キャラの向きが変わる: 左右で横回転、上下で見下ろす・見上げる
  // (ウィンドウの外まで動かしても続く)
  if (rotating) {
    const dx = p.x - rotating.startX;
    const dy = p.y - rotating.startY;
    if (Math.hypot(dx, dy) > 4) rotating.moved = true;
    if (rotating.moved) {
      viewYaw = rotating.startYaw + dx * 0.012;
      viewPitch = clamp(rotating.startPitch + dy * 0.012, -MAX_PITCH, MAX_PITCH);
    }
  }
});

// ---------- デモ (紹介動画の撮影用) ----------
// 決まった順番で動きを見せる。トレイのメニューか Ctrl+Alt+D で始まり、キャラをクリックすると途中で止まる。
//   action: 1回きりの仕草 (その .vrma が無ければ飛ばす) / behavior: idle・walk・sit を dur 秒
//   size: 大きさの変化 [[進み具合 0〜1, 倍率], …] (設定は変えず、デモの間だけの見た目)
//   spin: その間に左右へ回す量 (ラジアン。2π で1回転) / tilt: 途中で上からのぞき込む角度 / sway: 左右に振る幅 / say: 吹き出し
const DEMO = [
  { action: 'bow', say: 'はじめまして！' },
  { action: 'wave-both', dur: 4 },
  { behavior: 'idle', dur: 5, spin: Math.PI * 2, tilt: 0.3, say: 'くるっと回れるよ' },
  { behavior: 'idle', dur: 5, size: [[0, 1], [0.28, 0.55], [0.42, 0.55], [0.72, 1.18], [0.86, 1.18], [1, 1]], say: '大きさも変えられるよ' },
  { action: 'heart', dur: 4.5 },
  { behavior: 'walk', dir: -1, dur: 2.2 },
  { behavior: 'walk', dir: 1, dur: 2.2 },
  { action: 'joy-jump', dur: 4.5 },
  { action: 'dance', dur: 8, sway: 0.6 },
  { action: 'pose', say: 'よろしくね！' },
];
let demo = null;

// [[進み具合, 値], …] をなめらかにつないだ時の、k での値
function alongKeys(keys, k) {
  for (let i = 1; i < keys.length; i++) {
    if (k <= keys[i][0]) {
      const u = clamp((k - keys[i - 1][0]) / (keys[i][0] - keys[i - 1][0]), 0, 1);
      return keys[i - 1][1] + (keys[i][1] - keys[i - 1][1]) * u * u * (3 - 2 * u);
    }
  }
  return keys[keys.length - 1][1];
}

function setDemoScale(value) {
  if (value === demoScale) return;
  demoScale = value;
  layout();
}

function startDemo(from = 0) {
  if (!vrm || dragging || falling) return;
  preview = null;
  demo = { index: from - 1, t: 0, dur: 0, yaw0: 0, home: { yaw: viewYaw, pitch: viewPitch } };
  viewYaw = 0;
  viewPitch = 0;
  nextDemoStep();
}

function stopDemo() {
  if (!demo) return;
  viewYaw = demo.home.yaw;
  viewPitch = demo.home.pitch;
  setDemoScale(1);
  demo = null;
  setBehavior('idle', rand(4, 8));
}

function nextDemoStep() {
  demo.index += 1;
  const stepDef = DEMO[demo.index];
  if (!stepDef) {
    stopDemo();
    return;
  }
  demo.t = 0;
  demo.yaw0 = viewYaw;
  if (stepDef.action) {
    if (!actions[stepDef.action]) {
      nextDemoStep(); // そのモーションが無い時は飛ばす
      return;
    }
    doAction(stepDef.action);
    demo.dur = Math.min(stepDef.dur ?? Infinity, clipSeconds(stepDef.action, 3));
  } else {
    setBehavior(stepDef.behavior, 999);
    if (stepDef.behavior === 'walk') walkDir = stepDef.dir;
    demo.dur = stepDef.dur;
  }
  if (stepDef.say) mate.sayText(stepDef.say);
}

function updateDemo(dt) {
  if (dragging || falling) {
    stopDemo();
    return;
  }
  const stepDef = DEMO[demo.index];
  demo.t += dt;
  const k = clamp(demo.t / demo.dur, 0, 1);
  const ease = k * k * (3 - 2 * k);
  if (stepDef.spin) viewYaw = demo.yaw0 + stepDef.spin * ease;
  if (stepDef.sway) viewYaw = demo.yaw0 + stepDef.sway * Math.sin(k * Math.PI * 4) * Math.sin(k * Math.PI);
  if (stepDef.tilt) viewPitch = stepDef.tilt * Math.sin(k * Math.PI);
  if (stepDef.size) setDemoScale(alongKeys(stepDef.size, k));
  if (demo.t >= demo.dur) {
    viewYaw = Math.atan2(Math.sin(viewYaw), Math.cos(viewYaw));
    viewPitch = 0;
    setDemoScale(1);
    nextDemoStep();
  }
}
mate.onPeek(({ side, edge }) => {
  peeking = side;
  peekEdge = edge ?? (side < 0 ? 'left' : side > 0 ? 'right' : null);
  if (peekEdge) {
    releaseGrab(); // のぞき見は足元が軸。ウィンドウの位置は「足元がウィンドウの下の中央」の前提で決めている
    if (demo) stopDemo();
    falling = false;
    setBehavior('idle', 999);
  } else if (behavior === 'idle') {
    behaviorTimer = rand(3, 6);
  }
});
// 開発用: つかまれた時・なでられた時の見た目を、実際の操作なしで出す
mate.onTestGrab((what) => {
  if (what === 'prepeek') {
    // 頭をつかんで離した直後の状態をまねる (この後のぞき見が始まる)
    grab.x = 0.02; grab.y = 1.42; grab.px = camera.right / 2 + 0.02; grab.py = 1.42;
    dropGrab();
    return;
  }
  setTimeout(() => {
    setBehavior('idle', 999); // 起動時のおじぎを止める
    if (what.endsWith('+drop')) { testDrop = true; what = what.slice(0, -5); }
    if (/^(arm|leg)[LR]$/.test(what)) {
      const name = { armL: 'leftHand', armR: 'rightHand', legL: 'leftFoot', legR: 'rightFoot' }[what];
      const at = bone(name).getWorldPosition(new THREE.Vector3());
      grab.x = at.x - rig.position.x;
      grab.y = at.y - rig.position.y;
      testMouse = { x: camera.right / 2, y: what.startsWith('leg') ? camera.top - (grab.y + 0.12) - 14 / ppm : camera.top * 0.87 };
      grabPart = what;
      dragging = true;
      setTimeout(() => { if (testDrop) { dragging = false; dropGrab(); } }, 3500);
    } else if (what === 'dizzy') {
      dizzy = 999;
    } else {
      setInterval(() => { rub[what === 'shy' ? 'face' : what === 'tickle' ? 'belly' : what === 'huff' ? 'chest' : what] = 1; }, 30);
    }
  }, 1500);
});
mate.onDemo((data) => (demo ? stopDemo() : startDemo(data?.from ?? 0)));

// ウィンドウに届いた本物のクリックを覚えておく
const domSeen = {};
for (const type of ['mousedown', 'mouseup']) {
  window.addEventListener(type, (e) => {
    if (e.isTrusted) domSeen[`${type}${e.button}`] = performance.now();
  }, true);
}
// OS から直接見たボタンの動き。ウィンドウに同じクリックが届いていなければ、こちらで代わりに処理する
mate.onButton(({ button, down }) => {
  const type = down ? 'mousedown' : 'mouseup';
  const at = performance.now();
  const wanted = down ? overCharacter : (button === 0 ? dragging : Boolean(rotating));
  if (!vrm || !wanted) return;
  setTimeout(() => {
    if ((domSeen[`${type}${button}`] ?? 0) > at - 150) return; // 本物が届いている
    if (down) mate.clickMissed();
    const sx = (lastCursor?.x ?? 0);
    const sy = (lastCursor?.y ?? 0);
    window.dispatchEvent(new MouseEvent(type, { button, clientX: mouse.x, clientY: mouse.y, screenX: sx, screenY: sy }));
  }, 120);
});
window.addEventListener('mousemove', (e) => {
  eventCursor = { x: e.screenX, y: e.screenY };
});
window.addEventListener('mousedown', (e) => {
  if (e.button === 2 && vrm && overCharacter && !dragging) {
    rotating = { startX: e.screenX, startY: e.screenY, startYaw: viewYaw, startPitch: viewPitch, moved: false };
    return;
  }
  if (e.button !== 0 || !vrm || !overCharacter) return;
  if (demo) stopDemo(); // デモの途中でさわったら、そこで終わり
  // つかんだ点を、キャラの足元から見た位置として覚える
  const px = e.clientX / ppm;
  const py = (window.innerHeight - e.clientY) / ppm;
  const dx = px - rig.position.x;
  const dy = py - rig.position.y;
  const cos = Math.cos(-(tilt + Math.PI * flip));
  const sin = Math.sin(-(tilt + Math.PI * flip));
  grabPart = partAt().grab;
  grab.x = dx * cos - dy * sin;
  grab.y = dx * sin + dy * cos;
  grab.px = px;
  grab.py = py;
  dragFrom.x = window.screenX;
  dragFrom.y = window.screenY;
  dragging = true;
  grabNotified = false;
  hopY = 0;
  hopV = 0;
  hopPrep = 0;
  mate.dragStart();
  // 手や足をつかんだ時は、体がカーソルの下にぶら下がる。体がウィンドウからはみ出さないよう、
  // カーソルがウィンドウの上のほうに来る位置までウィンドウをずらしてもらう
  // 足の時は、つかんだ点より先 (足先) が上にはみ出さないだけの余白を取る
  if (grabPart !== 'head' && grabPart !== 'body') {
    const y = grabPart.startsWith('arm') ? window.innerHeight * 0.13 : (grab.y + 0.12) * ppm + 14;
    mate.dragAnchor({ x: window.innerWidth / 2, y });
  }
});

window.addEventListener('mouseup', (e) => {
  if (e.button === 2 && rotating) {
    // 動かさずに離した時はメニューを出す。動かした時は向きを保存する
    const { moved } = rotating;
    rotating = null;
    if (moved) {
      viewYaw = Math.atan2(Math.sin(viewYaw), Math.cos(viewYaw));
      mate.applySettings({ viewYaw, viewPitch });
    } else {
      mate.showContextMenu();
    }
    return;
  }
  if (e.button !== 0 || !dragging) return;
  dragging = false;
  dropGrab();
  const moved = Math.hypot(window.screenX - dragFrom.x, window.screenY - dragFrom.y) > 5;
  mate.dragEnd();
  if (!moved) {
    // 動かさずに離した = クリック。笑って、跳ねるか手を振る
    // 短い間に何度もつつかれたら怒る
    const now = performance.now();
    clickTimes = clickTimes.filter((t) => now - t < 3000);
    clickTimes.push(now);
    if (clickTimes.length >= 4 && actions.angry && behavior !== 'sit') {
      clickTimes = [];
      doAction('angry');
    } else if (behavior !== 'angry') {
      happyTimer = 1.8;
      if (behavior === 'sit' || peekEdge || Math.random() < 0.5) m.waveT = 0;
      else hopPrep = 0.14;
    }
    mate.event('click');
  }
  // 傾きが戻るのに合わせて、足元を基準位置へなめらかに戻す
  const home = { x: camera.right / 2, y: 0 };
  grab.px += home.x - (grab.px - grab.x);
  grab.py += home.y - (grab.py - grab.y);
});

// 右クリックのメニューは、ボタンを離した時に自分で出す (上の mouseup)
window.addEventListener('error', (e) => mate.reportError(e.error?.stack ?? e.message));
window.addEventListener('unhandledrejection', (e) => mate.reportError(e.reason?.stack ?? String(e.reason)));
window.addEventListener('contextmenu', (e) => e.preventDefault());

// VRM (キャラの入れ替え) や VRMA (モーションの追加) をキャラの上にドロップできる
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  const file = e.dataTransfer?.files?.[0];
  if (file) mate.dropFile(file);
});

window.addEventListener('resize', layout);

mate.onReloadModel(loadModel);
mate.onSettingsChanged((next) => {
  settings = next;
  layout();
});
mate.onFallStart(() => {
  falling = true;
});
mate.onLanded((impact) => {
  falling = false;
  land(impact);
});
mate.onPreview(startPreview);
mate.onTalk((ms) => { talkUntil = performance.now() + ms; });
mate.onPreviewExpression((name) => {
  previewExpression = { name, until: performance.now() + 3000 };
});
mate.onResetView(() => {
  viewYaw = 0;
  viewPitch = 0;
});
mate.onSleep((next) => {
  asleep = Boolean(next);
  // 起きたら伸びをする
  if (!asleep && !dragging && !falling && !preview) doAction('stretch');
});
mate.onCheer(() => {
  // タイマーやリマインダーを知らせる時: 笑って手を振る
  happyTimer = 2.5;
  m.waveT = 0;
});
mate.onDoStretch(() => {
  if (!dragging && !falling && !asleep && !preview) doAction('stretch');
});
mate.onWalkBlocked(() => {
  if (demo && DEMO[demo.index]?.behavior === 'walk') demo.t = demo.dur; // 端に来たら、デモは次の動きへ
  // 画面の端に着いた、または歩けない状況だった
  walkingActive = false;
  if (behavior === 'walk') setBehavior('idle', rand(3, 6));
});

// ---------- 起動 ----------
(async () => {
  settings = await mate.getSettings();
  viewYaw = settings.viewYaw ?? 0;
  viewPitch = clamp(settings.viewPitch ?? 0, -MAX_PITCH, MAX_PITCH);
  layout();
  requestAnimationFrame(frame);
  const loaded = await loadModel();
  if (!loaded && !settings.modelName) mate.pickModel();
  // 起動のあいさつ: おじぎの動きがあれば、最初に1回おじぎする
  if (loaded && actions.bow) doAction('bow');

  // バッテリーの残量と充電の状態を知らせる (PCの状態に反応するため)
  try {
    const power = await navigator.getBattery();
    const report = () => mate.battery({ level: power.level, charging: power.charging });
    power.addEventListener('levelchange', report);
    power.addEventListener('chargingchange', report);
    report();
  } catch {
    // バッテリーの情報が取れない環境では何もしない
  }
})();

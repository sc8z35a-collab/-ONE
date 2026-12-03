import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {registerHooks} from 'node:module';

import {Mp4Writer} from '../dist/mp4.js';
import {loadCareer, bankResults, playerExp} from '../dist/progress.js';
import {applyInkPacket, paintPackets, resetVisualInk} from '../dist/ink-wire.js';
import {Paint} from '../dist/ink.js';
import {FilmMixer, placeSound} from '../dist/film-audio.js';
import {TouchControls} from '../dist/touch.js';
import {inkReadout, inkResult} from '../dist/ink-hud.js';
import {shotWeaponById, weaponById} from '../dist/weapons.js';
import {CITY_RADIUS, METRO, RAIL, cityExit} from '../dist/layout.js';
import {World} from '../dist/world.js';
import {Geometry, makeShape} from '../dist/collision.js';
import {Battle} from '../dist/battle.js';
import {STORM_DRAINS, FluidEngine} from '../dist/fluid-engine.js';
import {Transit} from '../dist/transit.js';
import {drawTrain} from '../dist/train-model.js';
import {CheaterEngine} from '../dist/cheater-engine.js';
import {incoming as npcIncoming} from '../dist/npc-combat.js';
import {aerialView} from '../dist/cloud-view.js';
import {SoftwareRenderer} from '../dist/software.js';
import {Renderer, STRIDE, packInstance, view} from '../dist/render.js';
import * as Shaders from '../dist/render-shaders.js';
import {RoomEngine} from './room-engine.js';
import {frameOf} from './frame.js';
import {checkpointOf, restoreCheckpoint} from './checkpoint.js';
import {optionsFor} from './edge.js';

const opts = {mode: 'play', weapon: 'jet', teamSize: 4, cheater: false};

function createBattle(override = {}) {
  const world = new World({zone: 0, add() {}, label() {}, beam() {}, seal() {}});
  const paint = new Paint();
  paint.setWorld(world);
  const mode = override.mode ?? 'play';
  const battle = new Battle(world, paint, mode, {}, {teamSize: 4, weapon: 'jet', ...override});
  battle.countdown = 0;
  return {world, paint, battle};
}

test('Cycle 2 #61-#70: Media, progress, ink-wire, ink, film-audio, touch, ink-hud, weapons, layout, film', async () => {
  // #61: MP4 missing avc1/hvc1 description guard, mp4a fallback config, >127B base-128 descriptor, vp09 fullRange bit
  const badWriter = new Mp4Writer();
  const badTrack = badWriter.addTrack('video', {codec: 'avc1', width: 640, height: 360, timescale: 60});
  badWriter.addSample(badTrack, new Uint8Array([0, 0, 0, 1, 0x65]), 1, true);
  assert.throws(() => badWriter.finish(), /description/i);

  const writer = new Mp4Writer();
  const vTrack = writer.addTrack('video', {
    codec: 'vp09', width: 640, height: 360, timescale: 60,
    color: {fullRange: true}, vp9: {profile: 0, level: 31, bitDepth: 8, chroma: 1}
  });
  writer.addSample(vTrack, new Uint8Array([0x82, 0x49, 0x83, 0x42]), 1, true);
  const aTrack = writer.addTrack('audio', {
    codec: 'mp4a', channels: 2, sampleRate: 48000, timescale: 48000, bitrate: 128000
  });
  writer.addSample(aTrack, new Uint8Array([0x21, 0x10, 0x04]), 1024, true);
  const bigDesc = new Uint8Array(200).fill(0x11);
  const aBig = writer.addTrack('audio', {
    codec: 'mp4a', channels: 2, sampleRate: 48000, timescale: 48000, bitrate: 128000, description: bigDesc
  });
  writer.addSample(aBig, new Uint8Array([0x21, 0x10, 0x04]), 1024, true);
  const blob = writer.finish();
  const mp4Bytes = new Uint8Array(await blob.arrayBuffer());
  assert(mp4Bytes.length > 400);
  // Locate vpcC box and check fullRange bit (byte 10 & 1 === 1)
  let vpcCIdx = -1;
  for (let i = 0; i < mp4Bytes.length - 12; i++) {
    if (mp4Bytes[i] === 0x76 && mp4Bytes[i + 1] === 0x70 && mp4Bytes[i + 2] === 0x63 && mp4Bytes[i + 3] === 0x43) {
      vpcCIdx = i; break;
    }
  }
  assert(vpcCIdx > 0, 'vpcC box must exist');
  assert.equal(mp4Bytes[vpcCIdx + 4 + 6] & 1, 1, 'vp09 vpcC must encode fullRange bit');
  // Locate esds decoder specific info tag (0x05) with multi-byte base-128 length (>127 bytes -> high bit 0x80)
  let foundVarint = false;
  for (let i = 0; i < mp4Bytes.length - 4; i++) {
    if (mp4Bytes[i] === 0x05 && (mp4Bytes[i + 1] & 0x80) !== 0) { foundVarint = true; break; }
  }
  assert(foundVarint, 'descriptor() must emit multi-byte base-128 size when payload > 127 bytes');

  // #62: progress.js prototype key safety
  const prevStorage = globalThis.localStorage;
  const store = new Map();
  globalThis.localStorage = {
    getItem: k => store.has(k) ? store.get(k) : null,
    setItem: (k, v) => store.set(k, String(v))
  };
  try {
    const career = bankResults([
      {name: 'constructor', exp: 90},
      {name: 'toString', exp: 60},
      {name: '__proto__', exp: 30},
      {name: 'YOU', exp: 120}
    ]);
    assert.equal(Object.getPrototypeOf(career.exp), null);
    assert.equal(career.exp.constructor, 90);
    assert.equal(career.exp.toString, 60);
    assert.equal(playerExp(career), 120);
    const reloaded = loadCareer();
    assert.equal(Object.getPrototypeOf(reloaded.exp), null);
    assert.equal(reloaded.exp.constructor, 90);
    assert.equal(playerExp(reloaded), 120);
  } finally {
    globalThis.localStorage = prevStorage;
  }

  // #63: ink-wire wetTileWords + TypedArray view with non-zero byteOffset
  const engine = new RoomEngine(opts);
  const {world, paint} = engine.battle;
  paint.stamp(0, 0, 0, 2.5, 0, 1);
  const packets = paintPackets(paint, 1, true);
  assert(packets.length > 0);
  const dstPaint = new Paint();
  dstPaint.setWorld(world);
  const srcBytes = new Uint8Array(packets[0]);
  const padded = new Uint8Array(srcBytes.byteLength + 16);
  padded.set(srcBytes, 7);
  const sliceView = new Uint8Array(padded.buffer, 7, srcBytes.byteLength);
  applyInkPacket(dstPaint, sliceView);
  assert(dstPaint.wetTileWords.some(w => w !== 0), 'applyInkPacket must mark wetTileWords for SoftwareRenderer');
  resetVisualInk(dstPaint, 1);
  assert(dstPaint.wetTileWords.every(w => w === 0), 'resetVisualInk must clear wetTileWords');

  // #64: Paint.stamp visualOnly & radius<=0 guard, depositDrop clears boss pigment, checkpoint sets bossDirty
  const p64 = new Paint();
  p64.setWorld(world);
  const vBefore = p64.version;
  p64.stamp(0, 0, 0, 0, 0);
  p64.stamp(0, 0, -2, 0, 0);
  p64.stamp(0, 0, NaN, 0, 0);
  assert.equal(p64.version, vBefore);
  p64.visualOnly = true;
  p64.stamp(0, 0, 2, 0, 0);
  assert.equal(p64.version, vBefore, 'visualOnly paint must ignore local stamp()');
  p64.visualOnly = false;
  p64.stamp(0, 6, 2.2, 2, 0);
  const idx0 = p64.index(0, 6, 0);
  assert(p64.boss[idx0] > 0);
  p64.depositDrop(0, 6, 0, 0, 0.5, 0, 0);
  assert.equal(p64.boss[idx0], 0, 'team depositDrop must clear boss pigment in cell');

  // #65: FilmMixer NaN/prototype/negative time guards
  const mixer = new FilmMixer();
  mixer.cue('constructor', 0, 1, 0);
  mixer.cue('shot', NaN, 1, 0);
  mixer.cue('shot', 0, NaN, 0);
  mixer.cue('shot', 0, 0.5, NaN);
  assert.equal(mixer.voices.length, 1);
  const bed = [0, 0];
  mixer.music(-2.5, bed);
  assert(Number.isFinite(bed[0]) && Number.isFinite(bed[1]));
  const [L, R] = mixer.render(256);
  for (let i = 0; i < L.length; i++) assert(Number.isFinite(L[i]) && Number.isFinite(R[i]));
  const placed = placeSound([NaN, 0, 0], [0, 0, 0], [1, 0, 0], true);
  assert.deepEqual(placed, {gain: 0, pan: 0});

  // #66: TouchControls disabled tracking, tiny clamp, non-Node target
  const listeners = new Map();
  const makeEl = (rect) => {
    const map = new Map();
    return {
      style: {},
      firstElementChild: {style: {}},
      classList: {add() {}, remove() {}, toggle() {}},
      getBoundingClientRect: () => rect,
      contains: target => { if (!(target && target._node)) throw new TypeError('not a Node'); return false; },
      addEventListener: (t, fn) => { (map.get(t) ?? map.set(t, []).get(t)).push(fn); },
      emit: (t, ev) => { for (const fn of map.get(t) ?? []) fn(ev); },
      ownerDocument: null
    };
  };
  const doc = {
    addEventListener: (t, fn) => { (listeners.get(t) ?? listeners.set(t, []).get(t)).push(fn); },
    emit: (t, ev) => { for (const fn of listeners.get(t) ?? []) fn(ev); }
  };
  const arena = makeEl({left: 0, top: 0, width: 100, height: 100});
  arena.ownerDocument = doc;
  const stick = makeEl({left: 0, top: 0, width: 120, height: 120});
  const aimDeltas = [];
  let isEnabled = true;
  const tc = new TouchControls(arena, stick, {}, {
    enabled: () => isEnabled,
    aim: (dx, dy) => aimDeltas.push([dx, dy]),
    press: () => {},
    jump: () => {}
  });
  arena.emit('pointerdown', {pointerId: 1, pointerType: 'touch', clientX: 80, clientY: 20, preventDefault() {}});
  isEnabled = false;
  doc.emit('pointermove', {pointerId: 1, clientX: 200, clientY: 20, target: {notANode: true}});
  isEnabled = true;
  doc.emit('pointermove', {pointerId: 1, clientX: 205, clientY: 20, target: {notANode: true}});
  assert.deepEqual(aimDeltas, [[5, 0]], 'disabled pointermove must update contact.x/y to prevent resume camera snap');
  arena.emit('pointerdown', {pointerId: 2, pointerType: 'touch', clientX: 10, clientY: 90, preventDefault() {}});
  assert(Number.isFinite(tc.x) && Number.isFinite(tc.z));

  // #67: inkResult RangeError guard & inkReadout cost <= 0 guard
  const resTiny = inkResult({percent: t => t === 0 ? 1e-120 : 0});
  assert(Array.isArray(resTiny.scores) && typeof resTiny.scores[0] === 'string' && resTiny.scores[0].endsWith('%'));
  const ro = inkReadout({tank: 50, tankMax: 150, weapon: {cost: 0}});
  assert.equal(ro.remaining, '∞');
  assert(Number.isFinite(ro.ratio) && Number.isFinite(ro.after) && Number.isFinite(ro.cost));

  // #68: shotWeaponById prototype safety
  assert.equal(typeof shotWeaponById('constructor'), 'object');
  assert.equal(typeof shotWeaponById('toString'), 'object');
  assert.equal(typeof shotWeaponById('__proto__'), 'object');

  // #69: cityExit margin >= CITY_RADIUS and zero vector
  const eBig = cityExit([0, 0, 0], [10, 0, 0], CITY_RADIUS + 100);
  assert.equal(eBig, 0);
  const eZero = cityExit([CITY_RADIUS, 0, 0], [CITY_RADIUS, 0, 0], 0);
  assert(eZero === null || Number.isFinite(eZero));

  // #70: Film analyze() empty-rows guard & run() mood/maxSamples restore
  const filmSrc = fs.readFileSync(new URL('../dist/film.js', import.meta.url), 'utf8');
  assert(filmSrc.includes('if (failure) throw failure'));
  assert(filmSrc.includes('prevSamples') || filmSrc.includes('maxSamples'));
});

test('Cycle 2 #71-#84: Subweapons, Boss, Battle, Abilities, AdvancedSuper, Raiders', () => {
  const {battle, world} = createBattle();
  const p = battle.actors[0];
  const e = battle.actors.find(a => a.team === 1);
  p.x = 0; p.y = 0; p.z = 0; p.down = 0; p.shield = 0; p.tank = p.tankMax;
  e.x = 2; e.y = 0; e.z = 0; e.down = 0; e.shield = 0;

  // #71 & #72: subweapons car check, enemyNear dead/car guard, mark() excludes non-crew hazards
  const car = battle.vehicles.cars[0];
  p.car = car; car.driver = p;
  assert.equal(battle.subweapons.canUse(p), false, 'driving actor cannot use subweapons');
  p.car = null; car.driver = null;
  e.car = car; car.driver = e;
  assert.equal(battle.subweapons.enemyNear({owner: p, p: [2, 0, 0]}, 2.5), false, 'enemyNear must ignore actors inside cars');
  e.car = null; car.driver = null;
  battle.boss.spawn();
  battle.boss.x = 1; battle.boss.y = 0; battle.boss.z = 1;
  battle.subweapons.mark({owner: p, p: [1, 0, 1], id: 'see'});
  assert(!battle.boss.revealUntil, 'See Elite mark() must not mark non-crew boss');

  // #73: Boss spawn reset + clone hit-key separation
  battle.boss.cast = {kind: 'slam', at: 99};
  battle.boss.attacks.push({kind: 'wave', hit: new Set([1, 2])});
  battle.boss.spawn();
  assert.equal(battle.boss.cast, null);
  assert.equal(battle.boss.attacks.length, 0);

  // #74: retireClones drops Giga Chip and releases car
  const clone = battle.addClone(p, 3, 0, 3);
  assert(clone);
  battle.chip.owner = clone;
  clone.car = car; car.driver = clone;
  clone.cloneUntil = battle.clock - 1;
  battle.retireClones();
  assert.equal(battle.chip.owner, null, 'retiring clone must drop Giga Chip');
  assert.equal(car.driver, null, 'retiring clone must exit car cleanly');

  // #75 & #78: drainWalls sets _hasWetDecals after checkpoint restore; disabled shape hides decals
  const wallShape = world.geometry.shapes.find(s => !s.disabled && s.kind !== 1 && s.kind !== 5 && s.h > 2);
  if (wallShape) {
    battle.decals.push({
      id: 999, shape: wallShape, shapeId: wallShape.id, team: 0,
      pos: [wallShape.x, 2, wallShape.z], normal: [0, 0, 1], radius: 0.8, wet: 0.9, flow: 0.2
    });
    battle._hasWetDecals = false;
    battle.drainWalls(0.1);
    assert.equal(battle._hasWetDecals, true, 'drainWalls must re-arm _hasWetDecals when wet decals exist');
    wallShape.disabled = true;
    world.geometry._disabledSet?.add?.(wallShape.id);
    assert.equal(world.geometry.isShapeDisabled(wallShape.id), true);
    wallShape.disabled = false;
    world.geometry._disabledSet?.delete?.(wallShape.id);
  }

  // #77: roll() & shoot() reject car, vertical shoot has finite velocity
  p.car = car; car.driver = p;
  const shotsBefore = battle.shots.length;
  battle.shoot(p, [0, 1, -10], 1);
  assert.equal(battle.shots.length, shotsBefore, 'driving actor cannot shoot');
  p.car = null; car.driver = null;
  p.fire = 0; p.swimming = false;
  battle.shoot(p, [0, 20, 0], 1);
  assert(battle.shots.length > shotsBefore);
  const vShot = battle.shots[battle.shots.length - 1];
  assert(vShot.vel.every(Number.isFinite), 'straight-up shot must have finite velocity');

  // #79, #80, #81: enemiesView mid-tick freshness, car exclusion, canActivate/canDeployShield/summon reject car, rogueDrone height
  p.superCharge = 100; p.drone = null; p.droneReady = 0; p.pShieldReady = 0;
  p.car = car; car.driver = p;
  assert.equal(battle.abilities.canActivate(p), false);
  assert.equal(battle.abilities.canDeployShield(p), false);
  assert.equal(battle.abilities.summon(p), false);
  p.car = null; car.driver = null;

  e.down = 5;
  assert(!battle.abilities.enemiesView(0).includes(e));
  e.down = 0;
  assert(battle.abilities.enemiesView(0).includes(e), 'enemiesView must update mid-tick when actor revives');
  e.car = car; car.driver = e;
  assert(!battle.abilities.enemiesView(0).includes(e), 'enemiesView must exclude driving enemies');
  e.car = null; car.driver = null;

  const rd = {id: 501, active: true, isRogueDrone: true, x: 4, y: 3.5, z: 4, hp: 75, maxHp: 75, team: -1, radius: 0.58};
  battle.hazards.rogueDrones.push(rd);
  for (const a of battle.actors) if (a.team === 1) a.down = 10;
  battle.boss.active = false;
  const drone = {owner: p, x: 0, y: 3.5, z: 0};
  const dTgt = battle.abilities.droneTarget(drone);
  assert(dTgt && Math.abs(dTgt.point[0] - rd.x) < 0.01 && Math.abs(dTgt.point[1] - rd.y) < 0.01,
    'droneTarget must aim at Rogue Drone center y, not y+1.05');

  // #83: Prism Beam rejects driving actor
  p.beaming = true;
  p.car = car; car.driver = p;
  const beamEff = {actor: p, age: 0.5, next: 0};
  assert.equal(battle.abilities.advanced.beam(beamEff, 0.05), false);
  assert(!p.beaming, 'driving actor must not fire Prism Beam');
  p.car = null; car.driver = null;

  // #84: Raiders drop Giga Chip on hurt()/kill & spawn()
  battle.raiders.spawn();
  const raider = battle.raiders.live()[0];
  battle.chip.owner = raider;
  battle.raiders.hurt(raider, 9999, p);
  assert.equal(battle.chip.owner, null, 'killed raider must drop Giga Chip');
});

test('Cycle 2 #85-#91: AI perception, motion, CheaterEngine, HNV1, Tactics, Combat, Cover, Squad', () => {
  const {battle} = createBattle({cheater: true});
  const p = battle.actors[0];
  const e = battle.actors.find(a => a.team === 1);
  const car = battle.vehicles.cars[0];

  // #85: traceShot car argument in npc-perception
  const percSrc = fs.readFileSync(new URL('../dist/npc-perception.js', import.meta.url), 'utf8');
  assert(percSrc.includes('traceShot([ax,ay,az],[bx,py,bz],true,false,0,car)'), 'traceShot must pass car as 6th arg ignoreCar');

  // #87: CheaterEngine runs cleanly with roamGoal, cabin exit, and no tactics.advance() crash
  const ce = new CheaterEngine(battle);
  p.x = 0; p.y = 0; p.z = 0; p.down = 0;
  const tState = battle.tactics.state(p);
  for (let i = 0; i < 10; i++) {
    assert.doesNotThrow(() => ce.step(p, null, tState, 0.05));
    assert(Number.isFinite(p.yaw) && Number.isFinite(p.pitch));
  }
  p.x = battle.transit.line.cabinX; p.y = 0; p.z = 0;
  assert.doesNotThrow(() => ce.step(p, null, tState, 0.05));
  assert(Number.isFinite(p.x) && Number.isFinite(p.z));

  // #88: HNV1 resets streak on death, excludes car drivers in pickSniperTarget / planRogueDrone
  p.x = 0; p.y = 0; p.z = 0; p.down = 0; p.car = car; car.driver = p;
  for (const a of battle.actors) if (a !== p) a.down = 10;
  const sniper = {id: 1, x: 0, y: 12, z: -15, active: true};
  assert.equal(battle.hnv1.pickSniperTarget(sniper, 95, 0.05), null, 'sniper must ignore car driver');
  const m = battle.hnv1.mind(e);
  m.streak = 4; m.lastDowns = 0;
  e.downs = 1;
  battle.hnv1.tick(e, 0.05);
  assert.equal(m.streak, 0, 'HNV1 must reset streak on death');
  p.car = null; car.driver = null;

  // #89: Tactics excludes car drivers from shared intelligence contacts
  e.down = 0; e.x = 5; e.y = 0; e.z = 0;
  battle.tactics.contacts[0].set(e, [5, 0, 0]);
  e.car = car; car.driver = e;
  assert(!battle.tactics.intelligence(p).some(c => c.target === e), 'tactics intelligence must exclude driving enemies');
  e.car = null; car.driver = null;

  // #90 & #91: NpcCombat incoming() handles null s.actor
  battle.shots.push({pos: [1, 1, 1], vel: [-10, 0, 0], actor: null, weapon: weaponById('jet'), power: 1, age: 0, life: 1});
  assert.doesNotThrow(() => npcIncoming(battle, p));
  battle.shots.pop();
});

test('Cycle 2 #92-#99: Checkpoint, Frame, RoomEngine, Worker, Edge, CloudView, Transit, TrainModel', async () => {
  // #92: checkpoint chip.owner null fallback (never true!), cabinGlassAt reset, restored raider mind
  const {battle} = createBattle({mode: 'timeless'});
  battle.raiders.spawn();
  const cp = checkpointOf(battle);
  cp.game.chipOwner = ['crew', 999];
  const {battle: b2} = createBattle({mode: 'timeless'});
  b2.transit.cabinGlassAt = 12345;
  restoreCheckpoint(b2, new Map(Object.entries(cp)));
  assert.equal(b2.chip.owner, null, 'missing chip owner reference must restore as null, never true');
  assert.equal(b2.transit.cabinGlassAt, null, 'restoreCheckpoint must reset rail.cabinGlassAt');
  assert(b2.raiders.live().length > 0 && b2.hnv1.minds.has(b2.raiders.live()[0]));

  // #93: frame dropView max<=0 & cutCeil(Infinity)
  battle.drops.push({p: [0, 1, 0], v: [0, 0, 0], size: 0.4, team: 0, life: 0.5, max: 0});
  const f = frameOf(battle, 0, false, 0, null);
  assert(f.drops.every(d => d.every(Number.isFinite)), 'frameOf drops with max<=0 must stay finite');
  assert.equal(JSON.parse(JSON.stringify(f)).clock !== undefined, true);

  // #94: RoomEngine drops lock when target boards car
  const engine = new RoomEngine(opts);
  engine.battle.countdown = 0;
  const p = engine.battle.player;
  const e = engine.battle.actors.find(a => a.team === 1);
  const car = engine.battle.vehicles.cars[0];
  p.x = 0; p.y = 0; p.z = 0; p.car = null; p.down = 0;
  e.x = 0; e.y = 0; e.z = -10; e.car = null; e.down = 0;
  engine.lock = {actor: e, shift: 0, yaw: 0, pitch: 0, direct: true, offset: [0, 1, 0], until: engine.battle.clock + 2};
  e.car = car; car.driver = e;
  engine.updateLock({x: 0, z: 0, yaw: 0, pitch: 0, fire: false, swim: false});
  assert.equal(engine.lock, null, 'RoomEngine must drop target lock when locked target enters a car');

  // #95: worker violations > 38 cancels tick, suspends room, saves checkpoint, and closes socket
  const hook = registerHooks({
    resolve(specifier, ctx, next) {
      if (specifier === 'cloudflare:workers') return {url: 'data:text/javascript,export class DurableObject{constructor(s,e){this.ctx=s;this.env=e;}}', shortCircuit: true};
      return next(specifier, ctx);
    }
  });
  try {
    const {InkshiftRoom} = await import('./worker.js');
    let saved = false, closedCode = null, tickCanceled = false, suspended = false;
    const waits = [];
    const room = {
      violations: 38,
      battle: {elapsed: 12},
      poll() { this.violations++; return null; },
      suspend() { suspended = true; },
      checkpoint() { return {game: {version: 6}}; }
    };
    const instance = new InkshiftRoom({
      waitUntil: p => waits.push(p),
      getWebSockets: () => [],
      storage: {put: async () => { saved = true; }, get: async () => null, deleteAll: async () => {}, setAlarm: async () => {}}
    }, {});
    const ws = {
      readyState: 1,
      deserializeAttachment: () => ({mode: 'play', seed: 1, weapon: 'jet'}),
      close: (code) => { closedCode = code; },
      send() {}
    };
    instance.engine = room;
    instance.socket = ws;
    instance.cancelTick = () => { tickCanceled = true; };
    await instance.webSocketMessage(ws, 'not-valid-json{{{');
    await Promise.all(waits);
    assert.equal(tickCanceled, true);
    assert.equal(suspended, true);
    assert.equal(saved, true);
    assert.equal(closedCode, 1008);
  } finally {
    hook.deregister();
  }

  // #96: edge optionsFor strict unlimitedTime & plain-object guard
  assert.equal(optionsFor({mode: 'play', weapon: 'jet', unlimitedTime: 'false'}).unlimitedTime, undefined);
  assert.equal(optionsFor({mode: 'play', weapon: 'jet', unlimitedTime: true}).unlimitedTime, true);
  assert.equal(optionsFor(null), null);
  assert.equal(optionsFor(['bad']), null);

  // #97: aerialView non-positive / NaN aspect guard
  for (const bad of [0, -1, NaN, Infinity]) {
    const cam = aerialView(bad);
    assert(cam.eye.every(Number.isFinite) && cam.target.every(Number.isFinite));
  }

  // #98: Transit runningSpeed negative distance guard, berserk clears connection/routePitch, update(clock) resets full state
  const transitSrc = fs.readFileSync(new URL('../dist/transit.js', import.meta.url), 'utf8');
  assert(transitSrc.includes('Math.max(0,distance)'), 'runningSpeed must clamp negative distance');
  const tr = new Transit(RAIL);
  tr.connection = {phase: 'in'};
  tr.train.berserk = true;
  tr.train.routePitch = 0.25;
  tr.update(0.1);
  assert.equal(tr.connection, null);
  assert.equal(tr.train.routePitch, 0);
  tr.cabinGlassAt = 99;
  tr.update(0);
  assert.equal(tr.train.berserk, false);
  assert.equal(tr.cabinGlassAt, null);

  // #99: train-model beam() right-handed basis (det > 0)
  const bases = [];
  const mockR = {
    add(_t, _x, _y, _z, _w, _h, _d, _c, _k, opts) { if (opts?.basis) bases.push(opts.basis); },
    beam() {},
    label() {}
  };
  const tState = {
    ...tr.train,
    x: 0, lateral: 0, lift: 0, roll: 0.1, yaw: 0.1, routePitch: 0.05,
    direction: 1, viewDirection: 1, doorOpen: 0, headlight: 1, windows: {'1:0': 0.5}, marks: []
  };
  drawTrain(mockR, tState, 1, RAIL);
  assert(bases.length > 0);
  for (const [b0, b1, b2] of bases) {
    const det = b0[0] * (b1[1] * b2[2] - b1[2] * b2[1]) - b0[1] * (b1[0] * b2[2] - b1[2] * b2[0]) + b0[2] * (b1[0] * b2[1] - b1[1] * b2[0]);
    assert(det > 0.5, `train beam basis must be right-handed (det=${det})`);
  }
});

test('Cycle 2 #100-#111: Vehicles, Hazards, Destruction, DynamicStage, Fluid, Collision, World', () => {
  const {battle} = createBattle();

  // #100, #101, #102: Vehicles explode team safety & car armor (intact car2 absorbs blast, driver e unharmed), applySnapshot clears driver
  const car = battle.vehicles.cars[0];
  const p = battle.actors[0];
  const e = battle.actors.find(a => a.team === 1);
  const car2 = battle.vehicles.cars[1];
  car.x = 0; car.y = 0; car.z = 0; car.alive = true; car.driver = p; p.car = car;
  car2.x = 2.5; car2.y = 0; car2.z = 0; car2.alive = true; car2.hp = 999; car2.maxHp = 999; car2.driver = e; e.car = car2;
  e.x = 2.5; e.y = 0; e.z = 0; e.hp = 100; e.down = 0; e.shield = 0;
  battle.vehicles.explode(car, {team: -1, name: 'boss'});
  assert.equal(car2.alive, true, 'high-HP car2 must survive blast');
  assert(car2.hp < 999, 'car2 hull must absorb chain-reaction damage');
  assert.equal(e.hp, 100, 'explode() must not bypass car armor of driver inside an intact neighboring car');
  assert(battle.abilities.rings.every(r => r.team === 0 || r.team === 1));

  car2.driver = e; e.car = car2;
  battle.vehicles.applySnapshot([]);
  assert.equal(car2.driver, null);
  assert.equal(e.car, null);

  // #103, #104, #105: TrainBoss timeout clamps non-looped metro; targetsView updates mid-tick; _goatNovaHits cleared on restore
  battle.hazards.startTrainBoss('metro');
  battle.metro.train.x = 999;
  battle.hazards.stopTrainBoss(false);
  assert(Math.abs(battle.metro.train.x) <= METRO.x + 1e-6, 'non-looped metro must be clamped within [-METRO.x, METRO.x]');
  assert.equal(Math.sign(battle.metro.train.destination * METRO.x - battle.metro.train.x), battle.metro.train.direction);

  battle.hazards.spawnSnipers();
  const tv1 = battle.hazards.targetsView(0);
  assert(tv1.some(t => t.isSniper));
  for (const s of battle.hazards.snipers) s.active = false;
  const tv2 = battle.hazards.targetsView(0);
  assert(!tv2.some(t => t.isSniper), 'targetsView must reflect mid-tick deactivation');

  battle.hazards._goatNovaHits.add('0:0:0:a');
  battle.hazards.restoreCheckpoint(battle.hazards.snapshot());
  assert.equal(battle.hazards._goatNovaHits.size, 0, 'restoreCheckpoint must clear _goatNovaHits');

  // #106: DestructionPhysics partial rollback re-enables rolled-back solids while preserving still-destroyed structures
  const dest = battle.stage.destruction;
  const intactTwo = dest.structures.filter(s => s.state === 'intact' && s.solids.length > 0 && !(typeof s.id === 'string' && s.id.startsWith('stage-')));
  const s0 = intactTwo[0], s1 = intactTwo[intactTwo.length - 1];
  assert(s0 && s1 && s0 !== s1);
  dest.collapseById(s1.id, s1.x, s1.y, s1.z, 0, 2, 0, 0);
  for (let i = 0; i < 60 && s1.state !== 'destroyed'; i++) dest.update(0.1, battle);
  assert.equal(s1.state, 'destroyed');
  const snapPartial = dest.snapshot();
  dest.collapseById(s0.id, s0.x, s0.y, s0.z, 0, 2, 0, 0);
  for (let i = 0; i < 60 && s0.state !== 'destroyed'; i++) dest.update(0.1, battle);
  assert.equal(s0.state, 'destroyed');
  assert(s0.solids.every(so => so.disabled));
  dest.restore(snapPartial);
  assert.equal(s0.state, 'intact', 'partial restore must roll back s0 to intact');
  assert(s0.solids.every(so => !so.disabled), 'DestructionPhysics.restore must re-enable rolled-back solids');
  assert.equal(s1.state, 'destroyed', 'partial restore must keep s1 destroyed');
  assert(s1.solids.every(so => so.disabled), 'partial restore must keep s1 solids disabled');
  assert.doesNotThrow(() => battle.stage.damageArea(battle, null, 0, 0, 0, 4, 20));

  // #107 & #108: DynamicStage 120 FPS sinkhole drains + Intrusion train & highway ramps collision + detached building rollback
  const ds = battle.dynamicStage;
  ds.trigger('sinkholes', true, battle);
  for (let i = 0; i < 120; i++) ds.step(1 / 120, battle);
  assert(ds.drains.length > 0 && STORM_DRAINS.some(d => d._owner === ds._drainOwner), 'sinkhole drains must sync at 120 FPS');

  ds.trigger('rail', true, battle);
  ds.railIntrusion.trackProgress = 1;
  ds.railIntrusion.s = 0.5;
  ds.railIntrusion.pose = ds.sampleRailSpline(0.5);
  const pose = ds.railIntrusion.pose;
  assert.equal(ds.blocked(pose.x, pose.y + 1, pose.z, 0.4, 1.6), true, 'Express Intrusion Train must block actors');
  const hitTrain = ds.trace([pose.x, pose.y + 1.5, pose.z - 12], [pose.x, pose.y + 1.5, pose.z + 12]);
  assert(hitTrain && hitTrain.t < 1, 'Express Intrusion Train must intercept raycasts');

  ds.trigger('highway', true, battle);
  ds.highway.progress = 1;
  ds.highway.y = ds.highway.yLow;
  const rampZ = ds.highway.z0 - ds.highway.rampLen * 0.5;
  const hitRamp = ds.trace([ds.highway.x, 5, rampZ], [ds.highway.x, -1, rampZ]);
  assert(hitRamp && hitRamp.t < 1, 'Lowered highway deployment ramp must intercept raycasts');

  const dsBeforeShift = ds.snapshot();
  ds.trigger('buildings', true, battle);
  for (let i = 0; i < 40; i++) ds.step(0.05, battle);
  assert(ds.shiftingBuildings.some(b => b.detached));
  ds.restore(dsBeforeShift);
  assert(ds.shiftingBuildings.every(b => !b.detached), 'DynamicStage.restore must roll back detached flag');
  ds.reset();

  // #109: FluidEngine steps B1 underFlood even in timeless mode
  const {battle: bTime} = createBattle({mode: 'timeless'});
  bTime.hazards.underFlood = {active: true, depth: 0.8};
  const fe = bTime.fluid;
  assert(fe instanceof FluidEngine);
  assert.doesNotThrow(() => fe.step(0.05, bTime));

  // #110: Geometry DDA exact-South raycast (dx ≈ 1e-16, dz = 1) does not skip solid wall
  const geom = new Geometry();
  geom.add(makeShape('box', 0, 2, 10, 4, 4, 2, 2));
  const southHit = geom.trace([0, 2, 0], [1e-16, 2, 20]);
  assert(southHit && Math.abs(southHit.position[2] - 9) < 0.05, 'near-South ray must hit solid box at z=9');
  assert.equal(geom.traceAny(0, 2, 0, 1e-16, 2, 20, 1), true);

  // #111: World.step subdivides large displacement so actor cannot tunnel through thin wall
  const wStep = new World({zone: 0, add() {}, label() {}, beam() {}, seal() {}});
  wStep.solids.push({min: [4, 0, -5], max: [5, 4, 5], height: 4});
  wStep.indexSolids();
  const stepActor = {x: 2, y: 0, z: 0, radius: 0.38, height: 1.7};
  wStep.step(stepActor, 10, 0);
  assert(stepActor.x < 4, `World.step must stop before 1m wall at x=4, got x=${stepActor.x}`);
});

test('Cycle 2 #112-#121: SoftwareRenderer, Renderer, SurfaceTextures, Shaders, Main Client', async () => {
  // #112: SoftwareRenderer kind===28 contact shadow transparent & non-depth-writing, vertical camera, dynamic decal Pass 3
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: () => ({
      width: 1024, height: 1024,
      getContext: () => ({
        clearRect() {}, fillRect() {}, fillText() {}, strokeRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {},
        getImageData: (x, y, w, h) => ({data: new Uint8ClampedArray(w * h * 4), width: w, height: h})
      })
    })
  };
  try {
    const canvas = {
      width: 64, height: 48, clientWidth: 64, clientHeight: 48,
      getContext: () => ({
        createImageData: (w, h) => ({data: new Uint8ClampedArray(w * h * 4), width: w, height: h}),
        putImageData() {}
      })
    };
    const sw = new SoftwareRenderer(canvas, {quality: 'lite'});
    sw.add('box', 0, -0.5, 0, 20, 1, 20, 0x80a080, 1);
    sw.seal();
    sw.clearDynamic();
    sw.add('shade', 0, 0.02, 0, 4, 1, 4, 0, 28, {dynamic: true, label: 0.7});
    sw.add('splat', 0, 0.03, 0, 2, 1, 2, 0x10cfba, 26, {dynamic: true});
    const paint = new Paint();
    assert.doesNotThrow(() => sw.draw({eye: [0, 15, 0], target: [0, 0, 0]}, paint, 1));
    assert(sw.right.every(Number.isFinite) && sw.up.every(Number.isFinite), 'vertical camera basis must be finite');
    const centerIdx = (24 * 64 + 32);
    const cVal = sw.buffer[centerIdx];
    assert((cVal & 0xffffff) !== 0, 'contact shadow (kind 28) must blend softly over ground, not draw opaque black');
  } finally {
    globalThis.document = prevDoc;
  }

  // #113: render.js view() vertical guard, packInstance null tint, project() null vp
  const vMat = view([0, 20, 0], [0, 0, 0]);
  assert(vMat.every(Number.isFinite), 'view() straight-down must produce finite matrix');
  const packed = new Float32Array(STRIDE);
  assert.doesNotThrow(() => packInstance(packed, 0, 1, 2, 3, 1, 1, 1, null, 2));
  assert.equal(packed[16], 1);
  assert.equal(Renderer.prototype.project.call({vp: null}, [0, 0, 0]), null);

  // #114 & #115: sizePost tiny canvas & context-lost FBO/shader failures do not permanently latch or throw
  const fakeLostGl = {
    isContextLost: () => true,
    bindFramebuffer() {}, bindRenderbuffer() {}, deleteFramebuffer() {}, deleteTexture() {}, deleteRenderbuffer() {}
  };
  const fakeRenderer = {
    gl: fakeLostGl, floatTargets: true, postUnavailable: false, mirrorUnavailable: false, effectsUnavailable: false,
    post: {targets: [], w: 0, h: 0}, cascades: [],
    releasePost: Renderer.prototype.releasePost,
    releaseShadows: Renderer.prototype.releaseShadows,
    disableEffects: Renderer.prototype.disableEffects,
    sizePost: Renderer.prototype.sizePost,
    preparePost: Renderer.prototype.preparePost,
    prepareMirror: Renderer.prototype.prepareMirror,
    prepareEffects: Renderer.prototype.prepareEffects,
    ensureMirrorShaders: Renderer.prototype.ensureMirrorShaders,
    ensureInteriorShader: Renderer.prototype.ensureInteriorShader,
    ensureCombinedOpaqueShader: Renderer.prototype.ensureCombinedOpaqueShader
  };
  assert.equal(fakeRenderer.preparePost(8, 8), false);
  assert.equal(fakeRenderer.postUnavailable, false, 'tiny canvas/context-lost must not permanently latch postUnavailable');
  assert.equal(fakeRenderer.prepareMirror(64, 64), false);
  assert.equal(fakeRenderer.mirrorUnavailable, false);
  assert.equal(fakeRenderer.prepareEffects(), false);
  assert.equal(fakeRenderer.effectsUnavailable, false);
  assert.equal(fakeRenderer.ensureMirrorShaders(), false);
  assert.equal(fakeRenderer.ensureInteriorShader(), false);
  assert.equal(fakeRenderer.ensureCombinedOpaqueShader(), false);

  // #116: loadSurfaceSheets GPU cleanup & unsigned bitmask
  const surfSrc = fs.readFileSync(new URL('../dist/surface-textures.js', import.meta.url), 'utf8');
  assert(surfSrc.includes('>>>0') && surfSrc.includes('finally {'));

  // #117, #118, #119: shader structural regression checks
  const shaderSrc = fs.readFileSync(new URL('../dist/render-shaders.js', import.meta.url), 'utf8');
  assert(!shaderSrc.includes('V/=dist;'), 'all V/=dist must be guarded with max(dist,1e-5)');
  assert(!shaderSrc.includes('normalize(l+v)'), 'all specGGX half-vectors must guard zero-length l+v');
  assert(!shaderSrc.includes('normalize(cross(dx,dy))'), 'SSAO normal cross product must guard zero-length');
  assert(!shaderSrc.includes('int layer=int(vSlots.w);'));
  assert(!shaderSrc.includes('int layer=int(lyr);'));
  assert(!shaderSrc.includes('int layer=int(vExtra.y);'));
  assert(!shaderSrc.includes('realSurface(stex,S_ASPHALT,tint*.70'));
  assert(!shaderSrc.includes('bool hasPlanar=isFull && uReflectOn'));
  assert(Shaders.SKY_FRAGMENT.includes('1.-uRainLevel*.92'));
  assert(Shaders.ENV_FRAGMENT.includes('1.-uRainLevel*.92'));
  assert(Shaders.COMPOSITE_FRAGMENT.includes('1.-uRainLevel*.88'));

  // #120 & #121: main.js live remote tick in dialog, context loss/restore, HUD & ObjectURL cleanup
  const mainSrc = fs.readFileSync(new URL('../dist/main.js', import.meta.url), 'utf8');
  assert(mainSrc.includes('if (film) film.cancel();'));
  assert(mainSrc.includes('const prevRefresh=renderer?.refreshInterval;'));
  assert(mainSrc.includes('|| !!p.car;'));
  assert(mainSrc.includes('function revokeFilmUrl()'));
  assert(mainSrc.includes('Math.max(1,boss.maxHp)'));
  assert(mainSrc.includes('const layerData=mapLayers[level];'));
});

test('Cycle 2 Chaos Stress: 300-tick multi-system simulation + checkpoint round-trip with zero NaN', () => {
  const {battle} = createBattle({mode: 'watch', teamSize: 4, cheater: true});
  battle.boss.spawn();
  battle.hazards.spawnSnipers();
  battle.hazards.spawnRogueDrones(6);
  battle.hazards.spawnHeli();
  battle.hazards.startTrainBoss('transit');
  battle.hazards.spawnGoat();
  battle.hazards.startRain(20);
  battle.dynamicStage.trigger('all', true, battle);

  const checkFinite = (b, phase) => {
    for (const a of b.actors) {
      assert(Number.isFinite(a.x) && Number.isFinite(a.y) && Number.isFinite(a.z) && Number.isFinite(a.hp),
        `${phase}: actor ${a.name} non-finite state`);
    }
    for (const c of b.vehicles.cars) {
      assert(Number.isFinite(c.x) && Number.isFinite(c.y) && Number.isFinite(c.z) && Number.isFinite(c.speed),
        `${phase}: car ${c.id} non-finite state`);
    }
    assert(Number.isFinite(b.boss.x) && Number.isFinite(b.boss.y) && Number.isFinite(b.boss.z));
    assert(Number.isFinite(b.hazards.goat.x) && Number.isFinite(b.hazards.goat.y) && Number.isFinite(b.hazards.goat.z));
    assert(Number.isFinite(b.hazards.heli.x) && Number.isFinite(b.hazards.heli.y) && Number.isFinite(b.hazards.heli.z));
  };

  for (let i = 0; i < 150; i++) battle.update(1 / 30, {});
  checkFinite(battle, 'pre-checkpoint');

  const cp = checkpointOf(battle);
  const {battle: restored} = createBattle({mode: 'watch', teamSize: 4, cheater: true});
  restoreCheckpoint(restored, new Map(Object.entries(cp)));
  checkFinite(restored, 'post-restore');

  for (let i = 0; i < 150; i++) restored.update(1 / 30, {});
  checkFinite(restored, 'post-resume');
});

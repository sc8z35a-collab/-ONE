import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {registerHooks} from 'node:module';
import {RoomEngine} from './room-engine.js';
import {frameOf} from './frame.js';
import {checkpointOf, restoreCheckpoint} from './checkpoint.js';
import {AVATAR_FIELDS} from '../dist/cloud-view.js';
import {Paint} from '../dist/ink.js';
import {World} from '../dist/world.js';
import {Geometry} from '../dist/collision.js';
import {Battle} from '../dist/battle.js';
import {StageObjects} from '../dist/stage-objects.js';
import {DynamicStage} from '../dist/dynamic-stage.js';
import {STORM_DRAINS} from '../dist/fluid-engine.js';
import {Transit} from '../dist/transit.js';
import {Tactics} from '../dist/tactics.js';
import {HNV1} from '../dist/hnv1.js';
import {SoftwareRenderer} from '../dist/software.js';
import {Renderer, STRIDE, packInstance} from '../dist/render.js';
import * as Shaders from '../dist/render-shaders.js';
import {weaponById} from '../dist/weapons.js';
import {RAIL, SCENE_FILE, TRACK_LAYER} from '../dist/layout.js';

const opts = {mode: 'play', weapon: 'jet', teamSize: 4, cheater: false};
function createField() {
  const world = new World({zone: 0, add() {}, label() {}, beam() {}, seal() {}});
  const paint = new Paint();
  paint.setWorld(world);
  return {world, paint};
}

test('Cycle 1 #1-#6: RoomEngine isolation, frame feet/deep-clone, hazard locks, checkpoint homing/clone', () => {
  // #1: Per-room World isolation
  const e1 = new RoomEngine(opts);
  const e2 = new RoomEngine(opts);
  assert.notEqual(e1.battle.world, e2.battle.world, 'each room must own an isolated World instance');
  assert.notEqual(e1.battle.world.dynamicStage, e2.battle.world.dynamicStage);
  const s0 = e1.battle.stage.destruction.structures[0];
  e1.battle.stage.destruction.applySplashDamage(s0.x, s0.y, s0.z, 20, 99999, 0, 20);
  assert.equal(e2.battle.stage.destruction.structures[0].state, 'intact');

  // #2: frameOf serializes all 8 feet floats
  const a0 = e1.battle.actors[0];
  a0.feet = [1.1, 2.2, 3.3, 4.4, 5.5, 6.6, 7.7, 8.8];
  const f = frameOf(e1.battle, 0, false, 0, null);
  const feetIdx = AVATAR_FIELDS.indexOf('feet');
  assert(feetIdx >= 0);
  assert.equal(f.actors[0][feetIdx].length, 8, 'actor feet must serialize all 8 floats');
  assert(Math.abs(f.actors[0][feetIdx][7] - 8.8) < 0.02);

  // #3: frameOf deep-clones mutable nested structures (events, windows, zoneBossCount)
  e1.battle.events.push({label: 'TEST', team: 0, until: 99});
  e1.battle.paint.zoneBossCount[0] = 123;
  e1.battle.transit.train.x = 0;
  e1.battle.transit.train.windows = {0: 1};
  const fBefore = frameOf(e1.battle, 0, false, 0, null);
  e1.battle.events[0].label = 'MUTATED';
  e1.battle.paint.zoneBossCount[0] = 999;
  e1.battle.transit.train.windows[0] = 0;
  assert.equal(fBefore.events[0].label, 'TEST');
  assert.equal(fBefore.zoneBossCount[0], 123);
  assert.equal(fBefore.transit.train.windows[0], 1);

  // #4a: RoomEngine updateLock & lockView support goat/heli/sniper/rogueDrone and reject driving/inactive
  const b = e1.battle;
  b.countdown = 0;
  const p = b.player;
  p.x = 0; p.y = 0; p.z = 0; p.car = null; p.down = 0; p.swimming = false;
  b.hazards.goat.active = true;
  b.hazards.goat.x = 0; b.hazards.goat.y = 0; b.hazards.goat.z = -12; b.hazards.goat.hp = 500;
  e1.lock = {actor: b.hazards.goat, shift: 0, yaw: 0, pitch: 0, direct: true, offset: [0, 2, 0], until: b.clock + 1};
  assert.equal(e1.lockView().type, 'goat');
  p.car = {alive: true};
  e1.updateLock({x: 0, z: 0, yaw: 0, pitch: 0, fire: false, swim: false});
  assert.equal(e1.lock, null, 'lock must clear while player is driving a car');
  p.car = null;

  // #5 & #6: checkpointOf/restoreCheckpoint serializes shot.homing.target and deep-clones v5+ payload
  const sniper = {id: 77, active: true, isSniper: true, x: 5, y: 8, z: 5, yaw: 0, pitch: 0, hp: 120, maxHp: 120, aim: 0, targetPos: null, flash: 0, recoil: 0};
  b.hazards.snipers.push(sniper);
  b.shots.push({
    pos: [0, 1, 0], vel: [0, 0, -20], team: 0, radius: 0.4, damage: 25,
    age: 0.1, life: 2, actor: p, weapon: p.weapon,
    homing: {target: sniper, turn: 5, cone: 1.5, reach: 60}
  });
  const cp = checkpointOf(b);
  const cpSnap = structuredClone(cp);
  const restoredField = createField();
  const restored = new Battle(restoredField.world, restoredField.paint, 'play', {}, {teamSize: 4});
  restoreCheckpoint(restored, new Map(Object.entries(cp)));
  assert.equal(restored.shots[0].homing.target.isSniper, true);
  assert.equal(restored.shots[0].homing.target.id, 77);
  // Mutating restored battle must not mutate stored checkpoint cp (#6)
  restored.shots[0].pos[0] = 999;
  assert.deepEqual(cp, cpSnap, 'restoreCheckpoint must not mutate the input checkpoint object');
});

test('Cycle 1 #7-#9: worker.js poll error containment, safeClose RFC6455 & detach, coalesced save/alarm', async () => {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'cloudflare:workers') return {url: 'data:text/javascript,export class DurableObject{constructor(ctx,env){this.ctx=ctx;this.env=env;}}', shortCircuit: true};
      return nextResolve(specifier, context);
    },
  });
  const {InkshiftRoom} = await import('./worker.js');
  const storage = new Map();
  let deletedAll = false;
  const ctx = {
    storage: {
      async get(k) { return storage.get(k); },
      async put(k, v) { storage.set(k, v); },
      async deleteAll() { deletedAll = true; storage.clear(); },
      async setAlarm() {},
      async deleteAlarm() {},
    },
    getWebSockets() { return []; },
    acceptWebSocket() {},
    waitUntil(p) { Promise.resolve(p).catch(() => {}); },
  };
  const roomObj = new InkshiftRoom(ctx, {});

  // #8: webSocketClose sanitizes invalid RFC 6455 close code & long UTF-8 reason and runs detach in finally
  let closeArgs = null;
  let detached = false;
  const fakeSock = {
    readyState: 1,
    close(code, reason) { closeArgs = [code, reason]; },
    deserializeAttachment() { return opts; },
  };
  roomObj.detach = async () => { detached = true; };
  await roomObj.webSocketClose(fakeSock, 1006, 'あ'.repeat(60));
  assert.equal(closeArgs[0], 1000, 'invalid close code 1006 must be mapped to 1000');
  assert(new TextEncoder().encode(closeArgs[1]).length <= 123, 'UTF-8 close reason must be <= 123 bytes');
  assert.equal(detached, true, 'detach must run inside finally on webSocketClose');

  // #7: webSocketMessage catches room.poll() throw and closes socket cleanly with 1011
  let errCloseCode = null;
  const badSock = {
    readyState: 1,
    close(code) { errCloseCode = code; },
    send() {},
    deserializeAttachment() { return opts; },
  };
  const roomObj2 = new InkshiftRoom(ctx, {});
  roomObj2.ensure = async () => ({
    poll() { throw new Error('corrupt state'); },
    suspend() {},
    checkpoint() { return {state: {version: 5}}; },
    battle: {elapsed: 1},
  });
  roomObj2.save = async () => {};
  await roomObj2.webSocketMessage(badSock, '{}');
  assert.equal(errCloseCode, 1011, 'poll error must suspend & close client socket cleanly with 1011');

  // #9: forced save coalesces into single savePending chain and alarm waits before deleteAll
  const roomObj3 = new InkshiftRoom(ctx, {});
  let puts = 0;
  ctx.storage.put = async (k, v) => {
    puts++;
    await new Promise(r => setTimeout(r, 15));
    storage.set(k, v);
  };
  const fakeRoom = {
    battle: {elapsed: 5, finished: false},
    savedAt: 0,
    checkpoint() { return {state: {version: 5, elapsed: this.battle.elapsed}}; },
    running: false,
    paused: false,
  };
  roomObj3.engine = fakeRoom;
  const p1 = roomObj3.save(fakeRoom, false);
  const p2 = roomObj3.save(fakeRoom, true);
  await Promise.all([p1, p2]);
  assert.equal(puts, 2, 'coalesced forced save must run second write after in-flight save completes');
  deletedAll = false;
  await roomObj3.alarm();
  assert.equal(deletedAll, true);
});

test('Cycle 1 #10-#12: Vehicles in RemoteMatch, actor.car sync, and driving prediction guard', () => {
  const {world, paint} = createField();
  const b = new Battle(world, paint, 'play', {}, {teamSize: 4});
  // #11: Vehicles.applySnapshot links actor.car & driver
  const car = b.vehicles.cars[0];
  const actor = b.actors[0];
  car.driver = actor;
  actor.car = car;
  const snap = b.vehicles.snapshot(0);
  car.driver = null;
  actor.car = null;
  b.vehicles.applySnapshot(snap);
  assert.equal(actor.car, car, 'applySnapshot must re-link actor.car');
  assert.equal(car.driver, actor, 'applySnapshot must re-link car.driver');

  // #10 & #12: verify RemoteMatch source constructs Vehicles and skips on-foot prediction while inCar
  const rmSrc = fs.readFileSync('dist/remote-match.js', 'utf8');
  assert(rmSrc.includes('b.vehicles=new Vehicles(b)'), 'RemoteMatch makeScene must instantiate Vehicles');
  assert(rmSrc.includes('&& !row.inCar'), 'RemoteMatch predict must skip on-foot prediction while inCar');
});

test('Cycle 1 #13-#16: World _idx/resetDynamicState, Geometry includeGround & traceAny limit', () => {
  // #13: indexSolids populates raw._idx so disableSolid works on deserialized scene-07-v17.json worlds
  const sceneData = JSON.parse(fs.readFileSync('dist/' + SCENE_FILE, 'utf8'));
  const world = new World({zone: 0, add() {}, label() {}, beam() {}, seal() {}}, sceneData);
  assert(world.solids.length > 0);
  const firstSolid = world.solids[0];
  assert.equal(typeof firstSolid._idx, 'number');
  const idx = firstSolid._idx;
  world.disableSolid(firstSolid);
  assert.equal(world._boxes[idx].disabled, true);
  assert.equal(world._solidDisabled[idx], 1);

  // #14a: resetDynamicState restores disabled solids & geometry
  world.resetDynamicState();
  assert.equal(world._boxes[idx].disabled, false);
  assert.equal(world._solidDisabled[idx], 0);

  // #15: Geometry.disableRegion respects includeGround=false vs includeGround=true
  const geom = new Geometry();
  const rec = geom.track({zone: 0, add() {}, label() {}, beam() {}, seal() {}});
  rec.add('box', 0, 0, 0, 4, 0.2, 4, 0, 1); // ground (kind=1)
  rec.add('box', 0, 2, 0, 2, 4, 2, 0, 2);   // wall (kind=2)
  const disabledNoGround = geom.disableRegion(0, -5, 5, -1, 5, -5, 5, false);
  assert.equal(disabledNoGround, 1, 'default disableRegion must skip ground shapes');
  const disabledWithGround = geom.disableRegion(0, -5, 5, -1, 5, -5, 5, true);
  assert.equal(disabledWithGround, 1, 'includeGround=true must disable remaining ground shape');
  geom.resetDisabled();
  assert(geom.traceAny(0, 2, -5, 0, 2, 5, 1), 'resetDisabled must restore wall collision');

  // #16: Geometry.traceAny honors limit < 1 (no false hit behind target)
  const hitBeyond = geom.traceAny(0, 2, -5, 0, 2, 5, 0.2);
  assert.equal(hitBeyond, false, 'traceAny with limit=0.2 must not hit box centered at t=0.5');
  const hitInside = geom.traceAny(0, 2, -5, 0, 2, 5, 0.6);
  assert.equal(hitInside, true, 'traceAny with limit=0.6 must hit box at t=0.4');
});

test('Cycle 1 #17-#26: DynamicStage, StageObjects, and Destruction fixes', () => {
  const {world, paint} = createField();
  const b = new Battle(world, paint, 'play', {}, {teamSize: 4});
  const ds = b.dynamicStage;

  // #17 & #18: DynamicStage restore rebuilds risingWalls shapes and replays static hides
  ds.active = true;
  ds.risingWalls[0].h = 3.0;
  ds.risingWalls[0].targetH = 3.0;
  const snap = ds.snapshot();
  const ds2 = new DynamicStage(createField().world, new Paint());
  ds2.restore(snap);
  assert(ds2.risingWalls[0].shape != null, 'DynamicStage.restore must rebuild risingWalls collision shape');

  // #21: Depressed ground plate (y < -0.04) traces to lowered floor instead of y=0 ceiling
  const plate = ds.plates[0];
  const px = (plate.x0 + plate.x1) * 0.5, pz = (plate.z0 + plate.z1) * 0.5;
  plate.y = -2.0;
  plate.active = true;
  const rayDown = ds.trace([px, 2, pz], [px, -4, pz], 0, 1);
  assert(rayDown && rayDown.position[1] < -1.5, 'depressed ground plate trace must hit sunken floor, not y=0');
  plate.y = 0;

  // #22 & #23: Intrusion train knockback respects shield > 0, sets airborne=true, and sinkhole drops raiders & clears route
  const actor = b.actors[0];
  ds.railIntrusion.trainActive = true;
  ds.railIntrusion.pose = {x: 0, y: 0, z: 0, yaw: 0, pitch: 0};
  actor.x = 0; actor.y = 0.5; actor.z = 0; actor.shield = 2; actor.vy = 0; actor.down = 0; actor.airborne = false;
  ds.applyActorInteractions(b, 0.05);
  assert.equal(actor.vy, 0, 'shielded actor must not be launched by intrusion train');
  actor.shield = 0;
  ds.applyActorInteractions(b, 0.05);
  assert.equal(actor.airborne, true, 'launched actor must set airborne=true');
  ds.railIntrusion.trainActive = false;
  ds.railIntrusion.pose = null;

  // #20 & #19: Per-world sinkhole drains cleaned on reset & raider drops through sinkhole clearing route
  const drainsBefore = STORM_DRAINS.length;
  ds.sinkholes[0].active = true;
  ds.sinkholes[0].radius = 3.5;
  ds.sinkholes[0].target = 3.5;
  ds._syncSinkholeDrains();
  assert(ds.drains.length >= 1);
  assert(STORM_DRAINS.length > drainsBefore);
  const raider = {active: true, isRaider: true, x: ds.sinkholes[0].x, y: -2.5, z: ds.sinkholes[0].z, vy: 0, down: 0, route: [{x: 1, z: 1}], travelGoal: {x: 1}};
  b.raiders.members = [raider];
  ds.applyActorInteractions(b, 0.05);
  assert(raider.x > 1000, 'raider must teleport underground through sinkhole');
  assert.equal(raider.route.length, 0, 'teleported raider must have route cleared');
  assert.equal(raider.travelGoal, null, 'teleported raider must have travelGoal cleared');
  b.raiders.members = [];
  ds.reset();
  assert.equal(ds.drains.length, 0);
  assert.equal(STORM_DRAINS.length, drainsBefore, 'DynamicStage.reset must clean its owned STORM_DRAINS entries');

  // #24 & #25: StageObjects.strike collapses only its own 'stage-' + id structure & snapshot/restore preserves destruction
  const st = b.stage;
  const obj = st.parts[0];
  const intactSnap = st.snapshot();
  assert(Array.isArray(intactSnap) && intactSnap.length === 0, 'intact StageObjects snapshot remains empty Array');
  // Place a nearby building struct and ensure breaking stage object does NOT collapse the neighbor
  const neighbor = st.destruction.registerStructure({
    id: 'neighbor-bldg', kind: 'shop', material: 'concrete',
    x: obj.x + 0.2, y: obj.y, z: obj.z + 0.2, w: 3, h: 6, d: 3, hp: 500
  });
  st.strike(obj, obj.style.hp * 2, b.clock, 0);
  assert.equal(st.broken[obj._idx], 1);
  assert.equal(neighbor.state, 'intact', 'StageObjects.strike must not damage adjacent buildings');
  const reg = st.destruction.byId.get('stage-' + obj.id);
  assert(reg && (reg.state === 'collapsing' || reg.state === 'destroyed'));
  // Damage a world-registered building and confirm snapshot/restore preserves destruction state
  const bldg = st.destruction.structures.find(s => !s.id.startsWith('stage-') && s.id !== 'neighbor-bldg');
  st.destruction.collapseById(bldg.id, bldg.x, bldg.y, bldg.z, 0, 2, 0, 1);
  const dmgSnap = st.snapshot();
  assert(dmgSnap.some(row => row[0] === '__dest__'), 'StageObjects snapshot must include destruction records');
  const {world: w2} = createField();
  const st2 = new StageObjects(w2);
  st2.restore(dmgSnap);
  const bldg2 = st2.destruction.byId.get(bldg.id);
  assert(bldg2.state === 'collapsing' || bldg2.state === 'destroyed', 'StageObjects.restore must restore destruction state');

  // #26: Destruction chunk cap does not exceed maxTotalChunks
  st.destruction.chunks.length = 0;
  for (let i = 0; i < 65; i++) st.destruction.chunks.push({life: 5});
  st.destruction._spawnDebrisBurst(0, 1, 0, 2, 2, 2, [0.5, 0.5, 0.5], 1, 0, 10);
  assert.equal(st.destruction.chunks.length, 65, '_spawnDebrisBurst must not exceed maxTotalChunks when already full');
});

test('Cycle 1 #27-#29: FluidEngine ShallowGrid backRowDirty, tsunami car physics, rain track wash', () => {
  const {world, paint} = createField();
  const b = new Battle(world, paint, 'play', {}, {teamSize: 4});
  // #27: ShallowGrid backRowDirty halo cleanup
  const sg = b.fluid.surface;
  sg.addFluidAt(0, 0, 1.5, 0.25, 0);
  sg.step(0.05);
  assert(sg.meanWaterDepth > 0);
  sg.reset();
  assert.equal(sg.meanWaterDepth, 0);
  assert.equal(sg.backRowDirty.some(v => v !== 0), false);

  // #28 & #29: Tsunami skips dead wrecks & rain washes elevated track layer 4
  const deadCar = b.vehicles.cars[0];
  deadCar.alive = false;
  deadCar.x = 0; deadCar.z = 0;
  b.hazards.tsunami.phase = 'wave';
  b.hazards.tsunami.x = 0;
  b.hazards.tsunami.dir = 1;
  b.fluid.stepTsunamiFluid(b.hazards, b, 0.05);
  assert.equal(deadCar.x, 0, 'tsunami must not move dead car wrecks');

  // Stamp ink on elevated track layer 4 and wash with rain
  b.paint.reset();
  b.paint.stamp(0, RAIL.z, 3.0, 0, TRACK_LAYER, 0, 0.08);
  b.paint.advance(2);
  const trackBefore = b.paint.count[0];
  assert(trackBefore > 0);
  b.hazards.startRain(10);
  for (let i = 0; i < 80; i++) b.fluid.stepRain(b.hazards, b.paint, 0.1);
  assert(b.paint.count[0] < trackBefore, 'rain must wash ink on elevated track layer 4');
});

test('Cycle 1 #30-#44: Combat, Abilities, Super, Raiders, Hazards, Vehicles, Transit', () => {
  const {world, paint} = createField();
  const b = new Battle(world, paint, 'play', {}, {teamSize: 4});
  b.countdown = 0;

  // #30: neutral shots (team < 0) cannot hit boss
  b.boss.spawn();
  const neutralHit = b.findActor([b.boss.x, b.boss.y + 1.5, b.boss.z], [b.boss.x, b.boss.y + 1.5, b.boss.z + 0.1], -1, 2);
  assert.equal(neutralHit, null, 'neutral team=-1 must not hit boss');

  // #31 & #32: guideShot handles anti-parallel velocity without NaN & RogueDrone targets
  const p0 = b.actors[0];
  const drone = {id: 1, active: true, isRogueDrone: true, x: 0, y: 5, z: -10, hp: 50, maxHp: 50};
  const shot = {pos: [0, 5, 0], vel: [0, 0, 20], actor: p0, homing: {target: drone, turn: 8, cone: Math.PI, reach: 60}};
  b.guideShot(shot, 0.05);
  assert(Number.isFinite(shot.vel[0]) && Number.isFinite(shot.vel[1]) && Number.isFinite(shot.vel[2]), 'guideShot anti-parallel slerp must not produce NaN');

  // #33: Abilities.enemiesView handles >2 team keys & filters dead actors
  const viewA = b.abilities.enemiesView(0, 0);
  const viewB = b.abilities.enemiesView(1, 0);
  assert.notEqual(viewA, viewB);
  const enemy = b.actors.find(a => a.team === 1);
  enemy.down = 5;
  const viewAfterDown = b.abilities.enemiesView(0, 0);
  assert(!viewAfterDown.includes(enemy), 'enemiesView must exclude downed actors');
  enemy.down = 0;

  // #34 & #36: blast() skips car drivers for knockback and damages vehicles
  const car = b.vehicles.cars[0];
  car.alive = true; car.hp = car.maxHp; car.x = 2; car.y = 0; car.z = 2;
  const driver = b.actors[4];
  driver.x = 2; driver.y = 0; driver.z = 2; driver.car = car; car.driver = driver; driver.down = 0;
  const prevWeapon = p0.weapon;
  p0.weapon = weaponById('td');
  b.blast(p0, [2, 0.8, 2], [{origin: [0, 1.1, 0], tip: [0, 1.1, 0], hit: false, crossesStair: false}]);
  p0.weapon = prevWeapon;
  assert(car.hp < car.maxHp, 'TD Shock Cannon blast must damage vehicles');
  driver.car = null; car.driver = null;

  // #35: advanced-super beam damages metro at wall.position, not muzzle start
  const superSrc = fs.readFileSync('dist/advanced-super.js', 'utf8');
  assert(superSrc.includes('b.damageMetro(wall.position[0],wall.position[1],wall.position[2]'), 'Prism Beam must pass wall.position to damageMetro');

  // #37: Raiders deterministic seed & drop Giga Chip on retreat
  const bSeed1 = new Battle(createField().world, new Paint(), 'timeless', {}, {teamSize: 4, seed: 424242});
  const bSeed2 = new Battle(createField().world, new Paint(), 'timeless', {}, {teamSize: 4, seed: 424242});
  assert.equal(bSeed1.raiders.next, bSeed2.raiders.next, 'Raiders spawn timer must be deterministic for same seed');
  const raider = {active: true, isRaider: true, index: 1, x: 0, y: 0, z: 0, down: 0};
  bSeed1.raiders.members = [raider];
  bSeed1.raiders.retreatAt = bSeed1.elapsed - 1;
  bSeed1.chip.owner = raider;
  bSeed1.raiders.update(0.05);
  assert.equal(bSeed1.chip.owner, null, 'retreating raider must drop Giga Chip');

  // #38 & #39: Hazards restoreCheckpoint underFlood & snapshot deep-clone
  b.hazards.goat.active = true;
  b.hazards.goat.cast = {kind: 'meteor', meteors: [{x: 1, y: 2, z: 3}]};
  const hSnap = b.hazards.snapshot(0, false);
  b.hazards.goat.cast.meteors[0].x = 999;
  assert.equal(hSnap.goat.cast.meteors[0].x, 1, 'Hazards.snapshot must deep-clone goat.cast.meteors');
  b.hazards.restoreCheckpoint({underFlood: {active: true, phase: 'hold', depth: 1.7}});
  assert.equal(b.hazards.underFlood.active, true);
  assert.equal(b.hazards.underFlood.depth, 1.7);

  // #40: Hazards tsunami/trainBoss/goat do not knock shielded actors or car drivers
  driver.shield = 3; driver.x = 0; driver.z = 0; driver.vx = 0; driver.vz = 0; driver.vy = 0;
  b.hazards.tsunami.phase = 'wave'; b.hazards.tsunami.x = 0; b.hazards.tsunami.dir = 1;
  b.hazards.updateTsunamiAndFlood(0.05);
  assert.equal(driver.vx, 0, 'shielded actor must not be knocked by tsunami');

  // #41: Vehicles.option picks strictly nearest car
  const v = b.vehicles;
  v.cars[0].alive = true; v.cars[0].driver = null; v.cars[0].x = 0; v.cars[0].z = 4.0; v.cars[0].y = 0;
  v.cars[1].alive = true; v.cars[1].driver = null; v.cars[1].x = 0; v.cars[1].z = 1.5; v.cars[1].y = 0;
  for (let i = 2; i < v.cars.length; i++) v.cars[i].alive = false;
  const pTest = {x: 0, y: 0, z: 0, down: 0, swimming: false, ride: null, lift: null, car: null};
  const opt = v.option(pTest);
  assert.equal(opt.car, v.cars[1], 'Vehicles.option must choose the nearest reachable car');

  // #44: Transit posedTrain cache invalidates when train moves laterally/yaw
  const tr = new Transit(world);
  tr.train.x = 0;
  const railY = RAIL.y + 1.5;
  const p1 = tr.trace([0, railY, RAIL.z - 5], [0, railY, RAIL.z + 5], true);
  tr.train.x = 22;
  const p2 = tr.trace([22, railY, RAIL.z - 5], [22, railY, RAIL.z + 5], true);
  assert(p1 && p2, 'Transit.trace must invalidate posedTrain cache when train x changes');
});

test('Cycle 1 #45-#47: AI Tactics valid(), HNV1 Goat survival, CheaterEngine cabin nav', () => {
  const {world, paint} = createField();
  const b = new Battle(world, paint, 'play', {}, {teamSize: 4});
  // #45: Tactics intelligence keeps active sniper (undefined .down) and drops inactive sniper
  const tac = new Tactics(b);
  const sActive = {active: true, isSniper: true, x: 2, y: 5, z: 2};
  const sDead = {active: false, isSniper: true, x: 4, y: 5, z: 4};
  tac.contacts[0].set(sActive, {x: 2, y: 5, z: 2, until: b.clock + 10});
  tac.contacts[0].set(sDead, {x: 4, y: 5, z: 4, until: b.clock + 10});
  tac.intelligence(b.actors[0], 0);
  assert.equal(tac.contacts[0].has(sActive), true, 'Tactics must keep active sniper with undefined .down');
  assert.equal(tac.contacts[0].has(sDead), false, 'Tactics must prune inactive sniper');

  // #46: HNV1 survivalAction handles Goat gravity/meteor/lightning
  const hnv = new HNV1(b);
  const actor = b.actors[1];
  actor.x = 5; actor.y = 0; actor.z = 5; actor.down = 0;
  b.hazards.goat.active = true;
  b.hazards.goat.cast = {kind: 'gravity', wx: 5, wz: 5, at: b.clock + 0.5, end: b.clock + 2};
  assert.equal(hnv.survivalAction(actor, 0.05), true, 'HNV1 must react to Goat gravity well');
  b.hazards.goat.cast = {kind: 'meteor', meteors: [{x: 5, y: 6, z: 5, r: 4.5, impactAt: b.clock + 0.5, hit: false}], at: b.clock + 0.5, end: b.clock + 2};
  assert.equal(hnv.survivalAction(actor, 0.05), true, 'HNV1 must evade Goat meteor impact');
  b.hazards.goat.cast = {kind: 'lightning', bolts: [[5, 0, 5]], at: b.clock + 0.5, end: b.clock + 2};
  assert.equal(hnv.survivalAction(actor, 0.05), true, 'HNV1 must evade Goat lightning bolt');

  // #47: CheaterEngine indexes b.navs[level] without Math.min(1, level)
  const cxSrc = fs.readFileSync('dist/cheater-engine.js', 'utf8');
  assert(!cxSrc.includes('b.navs[Math.min(1,level)]'), 'CheaterEngine must not clamp cabin navs to index 1');
});

test('Cycle 1 #48-#54: Renderer hide/restoreStaticRegions, mirror fallback, GLSL shaders, SoftwareRenderer', () => {
  // #48: Renderer.prototype.hideStaticRegion & restoreStaticRegions work on _sealedData
  const r = Object.create(Renderer.prototype);
  r.gl = null;
  r.occluder = null;
  const raw = new Float32Array(STRIDE * 2);
  // Instance 0: building wall (kind=2) at (10, 5, 10)
  packInstance(raw, 0, 10, 5, 10, 4, 8, 4, 0xb0b0b0, 2);
  // Instance 1: ground floor (kind=1) at (10, 0, 10)
  packInstance(raw, STRIDE, 10, 0, 10, 4, 0.2, 4, 0x808080, 1);
  const batch = {count: 2, _sealedData: raw, _hiddenBackup: null, buffer: null};
  const pair = {static: batch, under: {count: 0}, cabin: {count: 0}, railCabin: {count: 0}};
  r.batchEntries = [{type: 'box', pair}];
  r.batches = {box: pair};
  assert.equal(r.hideStaticRegion(0, 5, 15, -1, 10, 5, 15), 1, 'default hideStaticRegion hides building but preserves ground');
  assert.equal(raw[13], -9000);
  assert.equal(raw[STRIDE + 13], 0);
  assert.equal(r.hideStaticRegion(0, 5, 15, -1, 10, 5, 15, {includeGround: true}), 1, 'includeGround=true hides ground slab');
  assert.equal(raw[STRIDE + 13], -9000);
  assert.equal(r.restoreStaticRegions(), 2, 'restoreStaticRegions restores all hidden instances');
  assert.equal(raw[13], 5);
  assert.equal(raw[STRIDE + 13], 0);

  // #49: mirrorPass forward fallback guards mirrorDeferred depth & _deferredSkippedUpload
  const rSrc = fs.readFileSync('dist/render.js', 'utf8');
  assert(rSrc.includes('this._deferredSkippedUpload=!!deferBaked'));
  assert(rSrc.includes('if (this.mirrorDeferred) {'));

  // #50, #51, #52: GLSL shader checks
  assert(Shaders.ARCH_OUTDOOR_FRAGMENT.includes('kind==22'));
  assert(Shaders.ARCH_INTERIOR_FRAGMENT.includes('kind==22'));
  assert(Shaders.ARCH_LITE_FRAGMENT.includes('kind==22'));
  assert(Shaders.DEFERRED_ARCH_FRAGMENT.includes('kind==22'));
  assert(Shaders.LITE_FRAGMENT.includes('*(1.-uRainLevel*.75)'));
  assert(Shaders.COMPOSITE_FRAGMENT.includes('dot(cr,cr)>1e-12'));
  // Every abs(area)*n bump-map line must be guarded
  const allShaders = Object.values(Shaders).filter(v => typeof v === 'string').join('\n');
  const unguarded = allShaders.split('\n').filter(line => line.includes('normalize(abs(area)*n') && !line.includes('if (abs(area)>1e-10)'));
  assert.equal(unguarded.length, 0, 'all bump-map normalizes must guard abs(area) > 1e-10');

  // #53 & #54: SoftwareRenderer boss ink owner=3 & hide/restoreStaticRegions & seal reset & zero-size guard
  let lastFrame = null;
  const fakeCtx = {
    imageSmoothingEnabled: false,
    createImageData: (w, h) => ({width: w, height: h, data: new Uint8ClampedArray(w * h * 4)}),
    getImageData: (x, y, w, h) => ({width: w, height: h, data: new Uint8ClampedArray(w * h * 4)}),
    putImageData(img) { lastFrame = img; }, fillRect() {}, fillText() {}, beginPath() {}, arc() {}, fill() {}, stroke() {},
  };
  const fakeCanvas = {width: 64, height: 64, clientWidth: 0, clientHeight: 0, getContext: () => fakeCtx};
  const prevDoc = globalThis.document;
  globalThis.document = {createElement: () => fakeCanvas};
  try {
    const sw = new SoftwareRenderer(fakeCanvas);
    const {paint} = createField();
    paint.reset();
    paint.stamp(6, 6, 4.0, 2, 0, 0, 0.08); // team 2 = boss black ink (owner 3) on open street
    paint.advance(2);
    assert.equal(paint.get(6, 6, 0), 3, 'boss ink must occupy open street cell (6, 6)');
    sw.add('box', 6, -0.1, 6, 14, 0.2, 14, 0xd8d8d8, 1, {layer: 0});
    sw.add('box', 10, 5, 10, 2, 4, 2, 0x808080, 2, {});
    sw.seal();
    assert.equal(sw.static[0].length, 2);
    assert.equal(sw.hideStaticRegion(0, 8, 12, 0, 10, 8, 12), 1);
    assert.equal(sw.static[0][1].hidden, true);
    assert.equal(sw.restoreStaticRegions(), 1);
    assert.equal(sw.static[0][1].hidden, false);
    // Draw with zero clientWidth/clientHeight must not crash/NaN, and with valid size must render dark boss ink!
    sw.draw({eye: [6, 3, 8], target: [6, 0, 6]}, paint, 1);
    fakeCanvas.clientWidth = 160; fakeCanvas.clientHeight = 120;
    sw.draw({eye: [6, 3, 8], target: [6, 0, 6]}, paint, 1);
    assert(lastFrame && lastFrame.data.length > 0);
    const mid = ((lastFrame.height >> 1) * lastFrame.width + (lastFrame.width >> 1)) * 4;
    assert(lastFrame.data[mid] < 60 && lastFrame.data[mid + 1] < 60 && lastFrame.data[mid + 2] < 75,
      'SoftwareRenderer must shade boss black ink (owner=3) dark instead of unpainted gray');
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test('Cycle 1 #55-#60: main.js, film.js, and Android packaging/lifecycle checks', () => {
  const mainSrc = fs.readFileSync('dist/main.js', 'utf8');
  assert(mainSrc.includes('input.pshield=false'), '#55: pshield tap cleared between substeps');
  assert(mainSrc.includes('battle?.stage?.destruction?.replayHides?.(renderer)'), '#56: replay hides on webglcontextrestored');
  assert(mainSrc.includes('p.car || p.inCar'), '#4b: drawFocus hides lock while driving');

  const filmSrc = fs.readFileSync('dist/film.js', 'utf8');
  assert(filmSrc.includes('this.world?.resetDynamicState?.()'), '#57: Film resets world between passes');
  assert(filmSrc.includes('this._wakeDequeue?.()'), '#58: Film wakes dequeue wait on cancel/error');
  assert(filmSrc.includes('inkResult(paint,battle)'), '#59: Film finale passes battle to inkResult');
  assert(filmSrc.includes('renderer.setMood?.('), '#59: Film updates renderer mood per frame');

  // #60: Android MainActivity.java & build-apk.sh
  const javaSrc = fs.readFileSync('android/src/studio/icesmoker/inkshift/MainActivity.java', 'utf8');
  const apkSrc = fs.readFileSync('android/build-apk.sh', 'utf8');
  const match = javaSrc.match(/ASSET_PATH\s*=\s*Pattern\.compile\("([^"]+)"\)/);
  assert(match, 'ASSET_PATH pattern must exist');
  const re = new RegExp('^' + match[1] + '$');
  assert(re.test('/index.html'));
  assert(re.test('/textures/sheet_0.webp'), 'ASSET_PATH must allow nested textures/*.webp');
  assert(!re.test('/../secret'), 'ASSET_PATH must reject parent traversal');
  assert(javaSrc.includes('image/webp'), 'MainActivity must map .webp MIME type');
  assert(javaSrc.includes('if (isFinishing() || isDestroyed()) return;'), 'MainActivity must guard AlertDialog lifecycle');
  assert(javaSrc.includes('if (game == null)'), 'MainActivity must null-guard game');
  assert(apkSrc.includes('dist/textures'), 'build-apk.sh must bundle dist/textures');
});

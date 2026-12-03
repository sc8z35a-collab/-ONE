import {zoneOf} from './layout.js';
import {clamp} from './render.js';
import {stairLane,stairNeighborShift} from './stairs.js';

const angle=(a,b)=>Math.atan2(Math.sin(b-a),Math.cos(b-a));
const radius=a=>a.radius??(a.swimming?.34:.42);
const height=a=>a.height??(a.swimming?.58:1.72);
const heading=(x,z)=>Math.atan2(x,-z);
const smooth=t=>t*t*(3-2*t);

export function resetGait(a) {
  a.feet=null;
  a.gait=null;
  a.poseBank=0;
  a.brace=a.peek=a.readyPose=a.flare=0;
  a.driveX=a.driveZ=a.yawSpeed=0;
  a.bodyYaw=a.yaw;
}

export function limbJoint(root,end,upper,lower,pole) {
  const rx=root[0], ry=root[1], rz=root[2];
  const dx=end[0]-rx, dy=end[1]-ry, dz=end[2]-rz;
  const span=Math.hypot(dx,dy,dz);
  if (span<1e-5) return [rx+pole[0]*upper,ry+pole[1]*upper,rz+pole[2]*upper];
  const inv=1/span, ax=dx*inv, ay=dy*inv, az=dz*inv;
  const lo=Math.abs(upper-lower)+.001, hi=upper+lower-.001;
  const length=span<lo?lo:span>hi?hi:span;
  const along=(upper*upper-lower*lower+length*length)/(2*length);
  const bend=Math.sqrt(Math.max(0,upper*upper-along*along));
  const pd=pole[0]*ax+pole[1]*ay+pole[2]*az;
  let sx=pole[0]-pd*ax, sy=pole[1]-pd*ay, sz=pole[2]-pd*az;
  let norm=Math.hypot(sx,sy,sz);
  if (norm<1e-6) {
    if (Math.abs(ay)<.7) {sx=az;sy=0;sz=-ax;}
    else {sx=0;sy=az;sz=-ay;}
    norm=Math.hypot(sx,sy,sz);
  }
  const s=bend/norm;
  return [rx+ax*along+sx*s,ry+ay*along+sy*s,rz+az*along+sz*s];
}

const _segProbe={x:0,y:0,z:0,radius:0,height:0};
const _hopProbe={x:0,y:0,z:0,car:null,apartmentVisits:0};
const _avoidOut=[0,0];

export class NpcMotion {
  constructor(battle) {
    this.battle=battle;
    this.groups=[[],[],[],[]];
  }

  begin() {
    for (let i=0;i<4;i++) this.groups[i].length=0;
    const b=this.battle;
    const actors=b.actors;
    for (let i=0;i<actors.length;i++) {const a=actors[i];if (a.down<=0 && !a.ride && !a.lift && !a.car) this.groups[zoneOf(a.x)].push(a);}
    const raiders=b.raiders.members;
    for (let i=0;i<raiders.length;i++) {const a=raiders[i];if (a.active && !a.ride && !a.lift) this.groups[zoneOf(a.x)].push(a);}
    if (b.boss.active) this.groups[zoneOf(b.boss.x)].push(b.boss);
  }

  *neighbors(a,x,z,reach) {
    const level=zoneOf(x);
    for (const other of this.groups[level]) {
      if (other!==a && (!(other.isRaider || other.isBoss) || other.active) && zoneOf(other.x)===level && (other.down??0)<=0 && Math.abs(other.x-x)<reach &&
          Math.abs(other.z-z)<reach) yield [other,other.x];
    }
    const shift=stairNeighborShift(x,z,reach);
    if (shift) for (const other of this.groups[1-level]) {
      if (other!==a && (!(other.isRaider || other.isBoss) || other.active) && zoneOf(other.x)!==level && (other.down??0)<=0 && Math.abs(other.z-z)<reach &&
          Math.abs(other.x-shift-x)<reach) yield [other,other.x-shift];
    }
  }

  roomFor(a,x,y,z,r,h) {
    const level=zoneOf(x), reach=r+1.5;
    const shift=level!==zoneOf(a.x)?stairNeighborShift(a.x,a.z,1):0;
    const axShift=a.x+shift, az=a.z;
    const g0=this.groups[level];
    for (let i=0;i<g0.length;i++) {
      const other=g0[i];
      if (other===a || other.ride || other.lift || other.car || (other.down??0)>0 || ((other.isRaider || other.isBoss) && !other.active)) continue;
      const ox=other.x;
      if (ox-x>=reach || x-ox>=reach || other.z-z>=reach || z-other.z>=reach || zoneOf(ox)!==level) continue;
      if (y+h<=other.y+.09 || other.y+height(other)<=y+.09) continue;
      const sum=(r+radius(other))*.82, sum2=sum*sum;
      const dx=x-ox, dz=z-other.z, end=dx*dx+dz*dz;
      if (end>=sum2) continue;
      const sdx=axShift-ox, sdz=az-other.z, start=sdx*sdx+sdz*sdz;
      if (end+1e-8<(start<sum2?start:sum2)) return false;
    }
    const nShift=stairNeighborShift(x,z,reach);
    if (nShift) {
      const g1=this.groups[1-level];
      for (let i=0;i<g1.length;i++) {
        const other=g1[i];
        if (other===a || other.ride || other.lift || other.car || (other.down??0)>0 || ((other.isRaider || other.isBoss) && !other.active)) continue;
        if (other.z-z>=reach || z-other.z>=reach || zoneOf(other.x)===level) continue;
        const ox=other.x-nShift;
        if (ox-x>=reach || x-ox>=reach) continue;
        if (y+h<=other.y+.09 || other.y+height(other)<=y+.09) continue;
        const sum=(r+radius(other))*.82, sum2=sum*sum;
        const dx=x-ox, dz=z-other.z, end=dx*dx+dz*dz;
        if (end>=sum2) continue;
        const sdx=axShift-ox, sdz=az-other.z, start=sdx*sdx+sdz*sdz;
        if (end+1e-8<(start<sum2?start:sum2)) return false;
      }
    }
    return true;
  }

  avoid(a,vx,vz) {
    if (vx*vx+vz*vz<.0225) {_avoidOut[0]=vx; _avoidOut[1]=vz; return _avoidOut;}
    const b=this.battle, ax=a.x, ay=a.y, az=a.z, ra=radius(a), level=zoneOf(ax);
    let pushX=0, pushZ=0, slow=1;
    const check=(other,ox)=>{
      if (Math.abs(ay-other.y)>1.05 || other.ride || other.lift || other.car) return;
      const rx=ox-ax, rz=other.z-az, d2=rx*rx+rz*rz;
      if (d2<.0004 || d2>16.81) return;
      const dist=Math.sqrt(d2);
      const ux=vx-(other.vx??0), uz=vz-(other.vz??0), toward=rx*ux+rz*uz;
      const denom=ux*ux+uz*uz;
      let t=toward/(denom>.1?denom:.1);
      if (t<0) t=0; else if (t>.43) t=.43;
      const px=rx-ux*t, pz=rz-uz*t, near2=px*px+pz*pz;
      const limit=ra+radius(other)+.42;
      if (near2>=limit*limit || (toward<0 && dist>limit*.75)) return;
      if (dist>1.5 && b.world.blocked((ax+ox)*.5,(ay+other.y)*.5+.36,(az+other.z)*.5,.13,.68)) return;
      const near=Math.sqrt(near2);
      const cross=rx*vz-rz*vx;
      const side=Math.abs(cross)<.42?1:cross>0?1:-1;
      const invD=1/dist, f=1-near/limit, weight=f*(dist<1.6?3.6:2.3);
      pushX+=(-rx*invD*.43-rz*invD*side)*weight;
      pushZ+=(-rz*invD*.43+rx*invD*side)*weight;
      const s=1-.49*f;
      if (s<slow) slow=s;
    };
    const g0=this.groups[level];
    for (let i=0;i<g0.length;i++) {
      const other=g0[i];
      if (other===a || (other.down??0)>0 || ((other.isRaider || other.isBoss) && !other.active)) continue;
      const ox=other.x;
      if (ox-ax>=4.1 || ax-ox>=4.1 || other.z-az>=4.1 || az-other.z>=4.1 || zoneOf(ox)!==level) continue;
      check(other,ox);
    }
    const shift=stairNeighborShift(ax,az,4.1);
    if (shift) {
      const g1=this.groups[1-level];
      for (let i=0;i<g1.length;i++) {
        const other=g1[i];
        if (other===a || (other.down??0)>0 || ((other.isRaider || other.isBoss) && !other.active)) continue;
        if (other.z-az>=4.1 || az-other.z>=4.1 || zoneOf(other.x)===level) continue;
        const ox=other.x-shift;
        if (ox-ax>=4.1 || ax-ox>=4.1) continue;
        check(other,ox);
      }
    }
    _avoidOut[0]=vx*slow+pushX;
    _avoidOut[1]=vz*slow+pushZ;
    return _avoidOut;
  }

  segment(a,x,z,r=radius(a),h=height(a)) {
    const b=this.battle, dx=x-a.x, dz=z-a.z;
    const n=Math.ceil(Math.sqrt(dx*dx+dz*dz)/.36);
    if (!n) return true;
    const stairs=stairLane(a.x,a.z);
    const probe=_segProbe;
    probe.x=a.x; probe.y=a.y; probe.z=a.z; probe.radius=r; probe.height=h;
    const invN=1/n, sx=dx*invN, sz=dz*invN;
    const world=b.world, stage=b.stage, vehicles=b.vehicles, car=a.car;
    const transit=b.transit, metro=b.metro, hazards=b.hazards;
    let px=a.x, py=a.y, pz=a.z;
    for (let i=1;i<=n;i++) {
      px+=sx; pz+=sz;
      const floor=world.support(px,py,pz);
      const dy=floor.y-py;
      if (dy>.42 || dy<-.42 || (!stairs && floor.stair)) return false;
      py=floor.y;
      if (world.blocked(px,py+.028,pz,r,h) ||
          stage.blocked(px,py+.028,pz,r,h) ||
          vehicles?.blocked(px,py+.028,pz,r,h,car) ||
          hazards?.blocksTrainBoss?.(px,py+.028,pz,r,h) ||
          !stage.canEnter(a,px,py,pz)) return false;
      probe.x=px; probe.y=py; probe.z=pz;
      if (transit.blocksActor(probe) || metro.blocksActor(probe)) return false;
    }
    return true;
  }

  canHop(a,x,z) {
    if (a.airborne || a.giant || zoneOf(a.x)>=2 || stairLane(a.x,a.z)) return false;
    const b=this.battle, r=radius(a), h=height(a), sx=(a.x+x)*.5, sz=(a.z+z)*.5;
    const land=b.world.support(x,a.y+.98,z);
    if (land.y>a.y+.77 || land.y<a.y-.46 || this.segment(a,x,z,r,h)) return false;
    _segProbe.x=sx; _segProbe.y=a.y+.81; _segProbe.z=sz; _segProbe.radius=r; _segProbe.height=h;
    if (b.world.blocked(sx,a.y+.81,sz,r,h) || b.world.blocked(a.x,a.y+.73,a.z,r,h) ||
      b.stage.blocked(sx,a.y+.81,sz,r,h) || b.vehicles?.blocked(sx,a.y+.81,sz,r,h,a.car) ||
      b.hazards?.blocksTrainBoss?.(sx,a.y+.81,sz,r,h) ||
      b.transit.blocksActor(_segProbe) || b.metro.blocksActor(_segProbe)) return false;
    _hopProbe.x=sx; _hopProbe.y=land.y; _hopProbe.z=sz; _hopProbe.car=a.car??null; _hopProbe.apartmentVisits=a.apartmentVisits??0;
    return this.segment(_hopProbe,x,z,r,h);
  }

  turn(a,yaw,pitch,dt) {
    const difference=angle(a.yaw,yaw), ag=a.agility??1;
    const rate=(a.isBoss?2.6:a.weapon?.charge?6.6:8.6)*ag;
    const desired=clamp(difference*9*ag,-rate,rate);
    a.yawSpeed=(a.yawSpeed??0)+clamp(desired-(a.yawSpeed??0),-44*ag*dt,44*ag*dt);
    a.yaw=angle(0,a.yaw+Math.sign(difference)*Math.min(Math.abs(difference),Math.max(0,a.yawSpeed*dt*Math.sign(difference))));
    if (Number.isFinite(pitch)) a.pitch=(a.pitch??0)+clamp(pitch-(a.pitch??0),-3.6*ag*dt,3.6*ag*dt);
  }

  drive(a,vx,vz,dt,{swim=false,jump=false,look,pitch,brace=0,peek=0,ready=0,emergency=false}={}) {
    const b=this.battle, previous=zoneOf(a.x), oldX=a.x, oldZ=a.z;
    const desiredSpeed=Math.sqrt(vx*vx+vz*vz);
    if (look!==undefined || desiredSpeed>.09) this.turn(a,look??heading(vx,vz),pitch,dt);
    if (!a.isBoss) {
      const av=this.avoid(a,vx,vz);
      vx=av[0]; vz=av[1];
    }
    const ax=vx-(a.driveX??0), az=vz-(a.driveZ??0);
    const rate=(emergency?68:a.isBoss?8:a.airborne?8.5:desiredSpeed<.12?33:27)*(a.agility??1);
    const aMag=Math.sqrt(ax*ax+az*az);
    const fraction=Math.min(1,rate*dt/(aMag>.001?aMag:.001));
    a.driveX=(a.driveX??0)+ax*fraction;
    a.driveZ=(a.driveZ??0)+az*fraction;
    if (a.isBoss) {
      b.stepActor(a,a.driveX*dt,a.driveZ*dt);
      a.vx=(a.x-oldX)/dt; a.vz=(a.z-oldZ)/dt;
      a.steps=(a.steps??0)+Math.sqrt(a.vx*a.vx+a.vz*a.vz)*dt;
    } else b.move(a,a.driveX,a.driveZ,dt,swim,jump);
    const current=zoneOf(a.x);
    if (current!==previous) {
      resetGait(a);
      this.groups[current].push(a);
      return;
    }
    const avx=a.vx??0, avz=a.vz??0;
    const speed=Math.sqrt(avx*avx+avz*avz);
    const walkingYaw=heading(avx,avz);
    const body=a.bodyYaw??a.yaw;
    const target=speed>1?look===undefined?walkingYaw:a.yaw+clamp(angle(a.yaw,walkingYaw),-.99,.99)*.60:a.yaw;
    a.bodyYaw=angle(0,body+clamp(angle(body,target),-dt*(a.isBoss?2.4:6.1),dt*(a.isBoss?2.4:6.1)));
    const blend=1-Math.exp(-dt*13);
    a.poseBank=(a.poseBank??0)+(clamp((ax*Math.cos(a.bodyYaw)+az*Math.sin(a.bodyYaw))*.048,-.26,.26)-(a.poseBank??0))*blend;
    a.brace=(a.brace??0)+(brace-(a.brace??0))*blend;
    a.peek=(a.peek??0)+(peek-(a.peek??0))*blend;
    a.readyPose=(a.readyPose??0)+(ready-(a.readyPose??0))*blend;
    a.flare=(a.flare??0)+((a.damageAge<.11?Math.exp(-a.damageAge*15):0)-(a.flare??0))*blend;
    if (!a.isBoss && !a.isRaider) this.feet(a,dt,speed);
  }

  feet(a,dt,speed) {
    if (a.airborne || a.swimming || a.climbing || a.giant || a.ride || a.lift || a.car) {
      a.feet=a.gait=null;
      return;
    }
    const yaw=a.bodyYaw??a.yaw, b=this.battle;
    const cy=Math.cos(yaw), sy=Math.sin(yaw);
    const place=(side,reach)=>{
      const x=a.x-cy*side*.177+(a.vx??0)*reach;
      const z=a.z-sy*side*.177+(a.vz??0)*reach;
      const floor=b.stage.support(x,a.y+.19,z,b.world.support(x,a.y+.19,z));
      if (Math.abs(floor.y-a.y)>.55 || b.world.blocked(x,floor.y+.02,z,.096,.26) ||
          b.stage.blocked(x,floor.y+.02,z,.096,.26)) return [a.x,a.y+.045,a.z,yaw];
      return [x,floor.y+.045,z,yaw];
    };
    if (!a.feet || !a.gait) {
      const l=place(-1,0), r=place(1,0);
      a.feet=[l[0],l[1],l[2],l[3],r[0],r[1],r[2],r[3]];
      a.gait={leg:a.index%2,age:0,start:null,end:null,length:0};
    }
    const gait=a.gait, offset=gait.leg*4, side=gait.leg===0?-1:1, feet=a.feet;
    if (!gait.start) {
      const other=4-offset;
      const dx0=feet[offset]-a.x, dz0=feet[offset+2]-a.z, st0=Math.sqrt(dx0*dx0+dz0*dz0);
      const dx1=feet[other]-a.x, dz1=feet[other+2]-a.z, st1=Math.sqrt(dx1*dx1+dz1*dz1);
      if (st0<.35 && st1>st0+.15) {
        gait.leg=1-gait.leg;
        return;
      }
      const turn=Math.abs(angle(feet[offset+3],yaw))>.88;
      if (st0<(speed>.25?.35:.29) && !turn) {
        const nx=a.x-cy*side*.177, nz=a.z-sy*side*.177;
        const nFloor=b.stage.support(nx,a.y+.19,nz,b.world.support(nx,a.y+.19,nz));
        const ny=(Math.abs(nFloor.y-a.y)>.55 || b.world.blocked(nx,nFloor.y+.02,nz,.096,.26) ||
          b.stage.blocked(nx,nFloor.y+.02,nz,.096,.26))?a.y+.045:nFloor.y+.045;
        if (Math.abs(feet[offset+1]-ny)<.16) return;
      }
      gait.start=[feet[offset],feet[offset+1],feet[offset+2],feet[offset+3]];
      gait.end=place(side,Math.min(.115,.56/Math.max(.1,speed)));
      gait.age=0;
      gait.length=clamp(.217-speed*.019,.098,.217);
    }
    const t=clamp((gait.age+=dt)/gait.length,0,1), f=smooth(t);
    const gs=gait.start, ge=gait.end;
    if (t===1) {
      feet[offset]=ge[0]; feet[offset+1]=ge[1]; feet[offset+2]=ge[2];
    } else {
      feet[offset]=gs[0]+(ge[0]-gs[0])*f;
      feet[offset+1]=gs[1]+(ge[1]-gs[1])*f;
      feet[offset+2]=gs[2]+(ge[2]-gs[2])*f;
      const lift=Math.sin(t*Math.PI)*(.105+Math.min(speed,6)*.021);
      const x=feet[offset], z=feet[offset+2], y=feet[offset+1];
      const ground=b.stage.support(x,y+.18,z,b.world.support(x,y+.18,z));
      feet[offset+1]=Math.max(y,ground.y+.045)+lift;
    }
    feet[offset+3]=gs[3]+angle(gs[3],ge[3])*f;
    if (t===1) {
      gait.leg=1-gait.leg;
      gait.start=gait.end=null;
    }
  }
}
